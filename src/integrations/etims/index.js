// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
/**
 * KRA eTIMS integration, OSCU (online) flavour, built from KRA's "OSCU Specification Document v2.0".
 * Authentication is in the JSON body (tin, bhfId, cmcKey); cmcKey comes from device initialisation.
 * Sales are submitted from the OUTBOX, so a KRA outage never blocks invoicing: invoices are queued and retried.
 * Same invoice number (invcNo) is reused on retries, so a lost response cannot create a second fiscal receipt.
 *
 * NOT YET CERTIFIED: KRA must vet and certify the integration (self or via an approved integrator) before production use.
 * Points to confirm in KRA's sandbox are marked VERIFY below (code-list values, refund reason code, QR link, amount conventions).
 */
const crypto = require('crypto');
const C = require('../../core');
const IC = require('../core');
const { HttpError } = require('../../lib');

const OPS = ['admin', 'accountant', 'manager'];
const VIEW = ['admin', 'accountant', 'manager', 'auditor', 'clerk'];

const configFields = [
  { key: 'tin', label: 'Taxpayer PIN (tin)', type: 'text', required: true, help: 'e.g. P051234567Z' },
  { key: 'bhf_id', label: 'Branch ID (bhfId)', type: 'text', required: true, help: '2 characters, normally 00 for head office' },
  { key: 'device_serial', label: 'Device serial number (dvcSrlNo)', type: 'text', required: true, help: 'As registered for your OSCU on the eTIMS portal' },
  { key: 'cmc_key', label: 'Communication key (cmcKey)', type: 'password', secret: true, help: 'Filled automatically by "Initialise device"' },
  { key: 'sdc_id', label: 'SDC / device ID', type: 'text', readonly: true, help: 'Filled by initialisation' },
  { key: 'mrc_no', label: 'MRC number', type: 'text', readonly: true, help: 'Filled by initialisation' },
  { key: 'trade_name', label: 'Trade name on receipts', type: 'text' },
  { key: 'address', label: 'Address on receipts', type: 'text' },
  { key: 'default_cls_cd', label: 'Default item classification code', type: 'text', required: true, help: 'From KRA item classification list (selectItemClsList); applied to items without their own code' },
  { key: 'refund_reason_cd', label: 'Refund reason code', type: 'text', help: 'From KRA code list (VERIFY); default 06' },
  { key: 'auto_submit', label: 'Submit invoices automatically when approved', type: 'checkbox' },
  { key: 'submit_purchases', label: 'Also report purchases (grain bills) to KRA', type: 'checkbox' },
];
const SIM_DEFAULTS = { tin: 'P000000000A', bhf_id: '00', device_serial: 'SIM-DEVICE-001', default_cls_cd: '5020230600' };

// ---------- conversions ----------
const n2 = c => Math.round(c) / 100;                       // cents -> KES with 2 dp
const r2 = x => Math.round((x + Number.EPSILON) * 100) / 100;
const dt14 = ts => String(ts || C.now()).replace(/\D/g, '').slice(0, 14);
const d8 = ts => dt14(ts).slice(0, 8);
const TAX_OF = { S: { cd: 'B', rate: 16 }, Z: { cd: 'C', rate: 0 }, E: { cd: 'A', rate: 0 } };   // our VAT code -> eTIMS tax type
const taxOf = (vatCode, ratePct) => { const t = TAX_OF[vatCode] || TAX_OF.Z; return { cd: t.cd, rate: vatCode === 'S' ? Number(ratePct || 16) : t.rate }; };

function effective(cfg) {
  const c = { ...cfg.config };
  if (cfg.mode === 'simulator') for (const [k, v] of Object.entries(SIM_DEFAULTS)) if (!c[k]) c[k] = v;
  return { mode: cfg.mode, enabled: cfg.enabled, c };
}
const auth = (e, withKey = true) => { const o = { tin: e.c.tin, bhfId: e.c.bhf_id || '00' }; if (withKey) o.cmcKey = e.c.cmc_key || ''; return o; };
async function call(db, e, path, body, action, ref = '') {
  const base = IC.baseUrl('etims', e.mode, e.c);
  if (!base) throw new C.AcctError('eTIMS base URL is not configured');
  if (!e.c.tin) throw new C.AcctError('Set the taxpayer PIN (tin) first');
  const r = await IC.httpJson(db, 'etims', { url: `${base}/${path}`, body, action, ref, timeoutMs: 30000 });
  const d = r.data || {};
  return { http: r, ok: r.ok && d.resultCd === '000', code: d.resultCd, msg: d.resultMsg || (r.ok ? '' : `HTTP ${r.status}`), data: d.data || {} };
}
const fail = (res, what) => { const e = new Error(`${what}: ${res.code ? `[${res.code}] ` : ''}${res.msg}`); e.permanent = !!res.code && /^9/.test(res.code); e.etimsCode = res.code; return e; };

// ---------- items ----------
async function itemPayload(db, e, it, user) {
  const ty = it.etims_type || (it.kind === 'raw' ? '1' : '2');
  const pkg = it.etims_pkg_unit || 'BG', qty = it.etims_qty_unit || 'KG';
  const itemCd = it.etims_item_cd || `KE${ty}${pkg}${qty}${String(it.id).padStart(7, '0')}`;     // KRA convention: KE + type + pkg unit + qty unit + 7-digit sequence (VERIFY)
  const cls = it.etims_cls_cd || e.c.default_cls_cd;
  if (!cls) throw new C.AcctError('Set a default item classification code (or one per item) before syncing items');
  const t = taxOf(it.vat_code, null);
  return { itemCd, body: { ...auth(e), itemCd, itemClsCd: cls, itemTyCd: ty, itemNm: it.name, itemStdNm: null, orgnNatCd: 'KE', pkgUnitCd: pkg, qtyUnitCd: qty, taxTyCd: t.cd,
    btchNo: null, bcd: null, dftPrc: n2(it.std_price), grpPrcL1: null, grpPrcL2: null, grpPrcL3: null, grpPrcL4: null, grpPrcL5: null, addInfo: null, sftyQty: null,
    isrcAplcbYn: 'N', useYn: 'Y', regrId: user, regrNm: user, modrId: user, modrNm: user } };
}
async function registerItem(db, e, it, user) {
  const { itemCd, body } = await itemPayload(db, e, it, user);
  const res = await call(db, e, 'saveItem', body, 'saveItem', it.code);
  if (!res.ok) throw fail(res, `Item ${it.code}`);
  await db.run('UPDATE items SET etims_item_cd=?, etims_cls_cd=COALESCE(etims_cls_cd,?), etims_type=?, etims_registered=1 WHERE id=?', [itemCd, body.itemClsCd, body.itemTyCd, it.id]);
  return itemCd;
}
async function ensureItem(db, e, itemId, user) {
  let it = await db.get('SELECT * FROM items WHERE id=?', [itemId]);
  if (!it.etims_registered) { await registerItem(db, e, it, user); it = await db.get('SELECT * FROM items WHERE id=?', [itemId]); }
  return it;
}

// ---------- documents ----------
async function docRow(db, type, id) { return db.get('SELECT * FROM etims_documents WHERE doc_type=? AND doc_id=?', [type, id]); }
async function ensureDoc(db, type, id) {
  let d = await docRow(db, type, id);
  if (!d) {
    const inv = await C.nextNo(db, type === 'purchase' ? 'ETIMS_PUR' : 'ETIMS_INV', null);   // sequential per taxpayer, reused on retry
    await db.run('INSERT INTO etims_documents(doc_type,doc_id,inv_no,status,attempts,created_at,updated_at) VALUES(?,?,?,?,0,?,?)', [type, id, inv, 'pending', C.now(), C.now()]);
    d = await docRow(db, type, id);
  }
  return d;
}
function qrFor(e, auth_, d) {
  // KRA receipt verification link: host/path/query are VERIFY items; components are stored too (rcpt_sign, sdc fields)
  const host = e.mode === 'production' ? 'https://etims.kra.go.ke' : e.mode === 'sandbox' ? 'https://etims-sbx.kra.go.ke' : `${IC.selfUrl()}/sim/etims`;
  return `${host}/common/link/etims/receipt/indexEtimsReceiptData?Data=${auth_.tin}${auth_.bhfId}${d.rcptSign || ''}`;
}

/** sale (or refund of a sale) -> OSCU saveTrnsSalesOsdc payload */
async function salePayload(db, e, sale, doc, item, refundOf = null) {
  const cu = await db.get('SELECT * FROM customers WHERE id=?', [sale.customer_id]);
  const t = taxOf(sale.vat_code, sale.vat_rate);
  const net = n2(sale.net), vat = n2(sale.vat), tot = n2(sale.total);
  const qty = Math.round(sale.qty * 1000) / 1000, prc = n2(sale.unit_price);
  const when = refundOf ? C.now() : (sale.approved_at || sale.created_at || C.now());
  const buckets = {};
  for (const k of ['A', 'B', 'C', 'D', 'E']) {
    const on = k === t.cd;
    buckets[`taxblAmt${k}`] = on ? net : 0; buckets[`taxRt${k}`] = on ? t.rate : 0; buckets[`taxAmt${k}`] = on ? vat : 0;
  }
  const company = await C.setting(db, 'company');
  const a = auth(e);
  return {
    ...a, trdInvcNo: sale.no, invcNo: doc.inv_no, orgInvcNo: refundOf ? refundOf.inv_no : 0,
    custTin: cu.kra_pin || null, custNm: cu.name, rcptTyCd: refundOf ? 'R' : 'S', pmtTyCd: '02', salesSttsCd: refundOf ? '05' : '02',
    cfmDt: dt14(when), salesDt: d8(sale.date), stockRlsDt: dt14(when), cnclReqDt: null, cnclDt: null,
    rfdDt: refundOf ? dt14(when) : null, rfdRsnCd: refundOf ? (e.c.refund_reason_cd || '06') : null,
    totItemCnt: 1, ...buckets, totTaxblAmt: net, totTaxAmt: vat, totAmt: tot, prchrAcptcYn: 'N', remark: null,
    regrId: sale.created_by, regrNm: sale.created_by, modrId: sale.created_by, modrNm: sale.created_by,
    receipt: { custTin: cu.kra_pin || null, custMblNo: null, rcptPbctDt: dt14(when), trdeNm: e.c.trade_name || company, adrs: e.c.address || null, topMsg: company, btmMsg: 'Thank you for your business', prchrAcptcYn: 'N' },
    itemList: [{ itemSeq: 1, itemCd: item.etims_item_cd, itemClsCd: item.etims_cls_cd, itemNm: item.name, bcd: null, pkgUnitCd: item.etims_pkg_unit || 'BG', pkg: 0, qtyUnitCd: item.etims_qty_unit || 'KG', qty, prc,
      splyAmt: r2(qty * prc), dcRt: 0, dcAmt: 0, isrccCd: null, isrccNm: null, isrcRt: null, isrcAmt: null, taxTyCd: t.cd, taxblAmt: net, taxAmt: vat, totAmt: tot }],
  };
}
function purchasePayload(e, bill, doc, item, sup) {
  const t = taxOf(bill.vat_code, bill.vat_rate);
  const net = n2(bill.net), vat = n2(bill.vat), tot = n2(bill.total), qty = Math.round(bill.qty * 1000) / 1000, prc = n2(bill.unit_price);
  const buckets = {};
  for (const k of ['A', 'B', 'C', 'D', 'E']) { const on = k === t.cd; buckets[`taxblAmt${k}`] = on ? net : 0; buckets[`taxRt${k}`] = on ? t.rate : 0; buckets[`taxAmt${k}`] = on ? vat : 0; }
  return { ...auth(e), invcNo: doc.inv_no, orgInvcNo: 0, spplrTin: sup.kra_pin || null, spplrBhfId: '00', spplrNm: sup.name, spplrInvcNo: bill.supplier_ref || bill.no,
    regTyCd: 'M', pchsTyCd: 'N', rcptTyCd: 'P', pmtTyCd: '02', pchsSttsCd: '02', pchsDt: d8(bill.date), cfmDt: dt14(bill.approved_at), totItemCnt: 1, ...buckets,
    totTaxblAmt: net, totTaxAmt: vat, totAmt: tot, remark: null, regrId: bill.created_by, regrNm: bill.created_by, modrId: bill.created_by, modrNm: bill.created_by,
    itemList: [{ itemSeq: 1, itemCd: item.etims_item_cd, itemClsCd: item.etims_cls_cd, itemNm: item.name, bcd: null, pkgUnitCd: item.etims_pkg_unit || 'KG', pkg: 0, qtyUnitCd: item.etims_qty_unit || 'KG', qty, prc,
      splyAmt: r2(qty * prc), dcRt: 0, dcAmt: 0, taxTyCd: t.cd, taxblAmt: net, taxAmt: vat, totAmt: tot, itemExprDt: null }] };
}
async function record(db, doc, { request, response, status, res, e }) {
  const d = (res && res.data) || {};
  await db.run('UPDATE etims_documents SET status=?, result_cd=?, result_msg=?, rcpt_no=?, sdc_id=?, mrc_no=?, intrl_data=?, rcpt_sign=?, sdc_datetime=?, qr_text=?, request=?, response=?, attempts=attempts+1, updated_at=? WHERE id=?',
    [status, res ? res.code : null, res ? String(res.msg || '').slice(0, 500) : null, d.curRcptNo != null ? String(d.curRcptNo) : null, d.sdcId || e.c.sdc_id || null, d.mrcNo || e.c.mrc_no || null, d.intrlData || null, d.rcptSign || null, d.sdcDateTime || null,
      status === 'accepted' ? qrFor(e, auth(e, false), d) : null, JSON.stringify(IC.redact(request)), JSON.stringify(response || null), C.now(), doc.id]);
}

/** submit one document (sale | refund | purchase); idempotent: accepted documents are skipped */
async function submit(db, type, id, user = 'integration') {
  const cfg = await IC.getConfig(db, 'etims'); const e = effective(cfg);
  if (!cfg.enabled) throw Object.assign(new Error('eTIMS integration is not enabled'), { permanent: true });
  if (type === 'purchase') {
    const bill = await db.get("SELECT * FROM bills WHERE id=? AND status='posted' AND kind='grain'", [id]);
    if (!bill) throw Object.assign(new Error('Bill is not a posted grain purchase'), { permanent: true });
    const doc = await ensureDoc(db, 'purchase', id);
    if (doc.status === 'accepted') return { skipped: true };
    const item = await ensureItem(db, e, bill.item_id, user);
    const sup = await db.get('SELECT * FROM suppliers WHERE id=?', [bill.supplier_id]);
    const body = purchasePayload(e, bill, doc, item, sup);
    const res = await call(db, e, 'insertTrnsPurchase', body, 'purchase', bill.no);
    if (!res.ok) { await record(db, doc, { request: body, response: res.http.data, status: res.code && /^9/.test(res.code) ? 'rejected' : 'error', res, e }); throw fail(res, `Purchase ${bill.no}`); }
    await record(db, doc, { request: body, response: res.http.data, status: 'accepted', res, e });
    return { rcpt: doc.inv_no };
  }
  const refund = type === 'refund';
  const sale = await db.get('SELECT * FROM sales WHERE id=?', [id]);
  if (!sale) throw Object.assign(new Error('Invoice not found'), { permanent: true });
  if (!refund && sale.status !== 'posted') throw Object.assign(new Error(`Invoice ${sale.no} is not posted`), { permanent: true });
  const orig = refund ? await docRow(db, 'sale', id) : null;
  if (refund && (!orig || orig.status !== 'accepted')) return { skipped: true, why: 'original was never accepted by KRA, nothing to refund' };
  const doc = await ensureDoc(db, type, id);
  if (doc.status === 'accepted') return { skipped: true };
  const item = await ensureItem(db, e, sale.item_id, user);
  const body = await salePayload(db, e, sale, doc, item, orig);
  const res = await call(db, e, 'saveTrnsSalesOsdc', body, refund ? 'refund' : 'sale', sale.no);
  if (!res.ok) { await record(db, doc, { request: body, response: res.http.data, status: res.code && /^9/.test(res.code) ? 'rejected' : 'error', res, e }); throw fail(res, `Invoice ${sale.no}`); }
  await record(db, doc, { request: body, response: res.http.data, status: 'accepted', res, e });
  await C.audit(db, user, `etims.${type}.accepted`, 'sale', id, { inv_no: doc.inv_no, rcpt: res.data.curRcptNo });
  return { inv_no: doc.inv_no, rcpt_no: res.data.curRcptNo };
}

const handlers = {
  submit_sale: (db, job, p) => submit(db, 'sale', p.id),
  submit_refund: (db, job, p) => submit(db, 'refund', p.id),
  submit_purchase: (db, job, p) => submit(db, 'purchase', p.id),
};

async function onDocEvent(db, ev, cfg) {
  if (ev.kind === 'sale' && ev.event === 'approved' && ev.status === 'posted' && cfg.config.auto_submit) {
    await ensureDoc(db, 'sale', ev.id);
    await IC.enqueue(db, { provider: 'etims', action: 'submit_sale', entity: 'sale', entityId: ev.id, dedupeKey: `etims:sale:${ev.id}`, payload: { id: ev.id }, createdBy: ev.user, maxAttempts: 8 });
  } else if (ev.kind === 'sale' && ev.event === 'reversed' && ev.status === 'void') {
    const d = await docRow(db, 'sale', ev.id);
    if (d && d.status === 'accepted') await IC.enqueue(db, { provider: 'etims', action: 'submit_refund', entity: 'sale', entityId: ev.id, dedupeKey: `etims:refund:${ev.id}`, payload: { id: ev.id }, createdBy: ev.user, maxAttempts: 8 });
    else if (d && ['pending', 'error'].includes(d.status)) await db.run("UPDATE integration_outbox SET status='dead', last_error='Invoice voided before KRA submission' WHERE dedupe_key=? AND status IN ('pending','failed')", [`etims:sale:${ev.id}`]);
  } else if (ev.kind === 'bill' && ev.event === 'approved' && ev.status === 'posted' && cfg.config.submit_purchases) {
    const b = await db.get('SELECT kind FROM bills WHERE id=?', [ev.id]);
    if (b && b.kind === 'grain') { await ensureDoc(db, 'purchase', ev.id); await IC.enqueue(db, { provider: 'etims', action: 'submit_purchase', entity: 'bill', entityId: ev.id, dedupeKey: `etims:purchase:${ev.id}`, payload: { id: ev.id }, createdBy: ev.user }); }
  }
}

// ---------- API ----------
function mountApi(r, H) {
  const { h, str, int } = H;
  const effectiveNow = async db => effective(await IC.getConfig(db, 'etims'));
  const need = async db => { const e = await effectiveNow(db); if (!e.enabled) throw new C.AcctError('eTIMS integration is not enabled'); return e; };

  r.post('/init', h(async (req) => {
    const e = await need(req.db);
    if (!e.c.device_serial) throw new C.AcctError('Set the device serial number first');
    const res = await call(req.db, e, 'selectInitOsdcInfo', { tin: e.c.tin, bhfId: e.c.bhf_id || '00', dvcSrlNo: e.c.device_serial }, 'init');
    if (!res.ok) throw new C.AcctError(`Initialisation failed ${res.msg} : [${res.code || res.http.status}] ${res.msg}`);
    const info = res.data.info || {};
    if (!info.cmcKey) throw new C.AcctError('KRA did not return a communication key');
    await IC.saveConfig(req.db, 'etims', { config: { cmc_key: info.cmcKey, sdc_id: info.sdicId || info.sdcId || info.dvcId || '', mrc_no: info.mrcNo || '' } }, req.user.username);
    await C.audit(req.db, req.user.username, 'etims.init', 'integration', 'etims', { sdc: info.sdicId || info.dvcId });
    return { ok: true, sdc_id: info.sdicId || info.dvcId || '', mrc_no: info.mrcNo || '', message: 'Device initialised; communication key stored' };
  }, ['admin']));

  r.post('/sync-items', h(async (req) => {
    const e = await need(req.db);
    const raws = e.c.submit_purchases ? '' : "AND kind!='raw'";
    const items = await req.db.all(`SELECT * FROM items WHERE active=1 AND etims_registered=0 ${raws} ORDER BY id`);
    const done = [], failed = [];
    for (const it of items) { try { done.push(await registerItem(req.db, e, it, req.user.username)); } catch (x) { failed.push({ item: it.code, error: x.message }); } }
    return { registered: done.length, failed };
  }, OPS));

  r.get('/items-map', h(async (req) => ({ rows: await req.db.all('SELECT id,code,name,kind,vat_code,etims_item_cd,etims_cls_cd,etims_type,etims_pkg_unit,etims_qty_unit,etims_registered FROM items WHERE active=1 ORDER BY id') }), VIEW));
  r.put('/items-map/:id', h(async (req) => {
    const b = req.body || {};
    await req.db.run('UPDATE items SET etims_cls_cd=?, etims_type=?, etims_pkg_unit=?, etims_qty_unit=?, etims_registered=IF(etims_cls_cd<=>? AND etims_pkg_unit<=>? AND etims_qty_unit<=>?, etims_registered, 0) WHERE id=?',
      [str(b.etims_cls_cd) || null, str(b.etims_type) || null, str(b.etims_pkg_unit) || 'BG', str(b.etims_qty_unit) || 'KG', str(b.etims_cls_cd) || null, str(b.etims_pkg_unit) || 'BG', str(b.etims_qty_unit) || 'KG', int(req.params.id)]);
    return { ok: true };
  }, OPS));

  r.post('/submit', h(async (req) => {
    await need(req.db);
    const type = str(req.body.doc_type || 'sale'); const id = int(req.body.doc_id);
    if (!['sale', 'bill', 'purchase'].includes(type)) throw new C.AcctError('doc_type must be sale or bill');
    const t = type === 'bill' ? 'purchase' : type;
    await ensureDoc(req.db, t, id);
    await IC.enqueue(req.db, { provider: 'etims', action: t === 'sale' ? 'submit_sale' : 'submit_purchase', entity: type, entityId: id, dedupeKey: `etims:${t}:${id}`, payload: { id }, createdBy: req.user.username, maxAttempts: 8 });
    // a manual submit re-opens a failed attempt
    await req.db.run("UPDATE integration_outbox SET status='pending', next_try_at=? WHERE dedupe_key=? AND status IN ('failed','dead')", [C.now(), `etims:${t}:${id}`]);
    IC.kick(req.db, 'etims');
    return { queued: true };
  }, OPS));
  r.get('/pending', h(async (req) => ({ rows: await req.db.all("SELECT s.id, s.no, s.date, s.total, c.name AS customer FROM sales s JOIN customers c ON c.id=s.customer_id LEFT JOIN etims_documents d ON d.doc_type='sale' AND d.doc_id=s.id WHERE s.status='posted' AND (d.id IS NULL OR d.status<>'accepted') ORDER BY s.id DESC LIMIT 500") }), VIEW));
  r.post('/submit-pending', h(async (req) => {
    await need(req.db);
    const rows = await req.db.all("SELECT s.id FROM sales s LEFT JOIN etims_documents d ON d.doc_type='sale' AND d.doc_id=s.id WHERE s.status='posted' AND (d.id IS NULL OR d.status<>'accepted') ORDER BY s.id LIMIT 500");
    for (const x of rows) { await ensureDoc(req.db, 'sale', x.id); await IC.enqueue(req.db, { provider: 'etims', action: 'submit_sale', entity: 'sale', entityId: x.id, dedupeKey: `etims:sale:${x.id}`, payload: { id: x.id }, createdBy: req.user.username, maxAttempts: 8 }); }
    IC.kick(req.db, 'etims');
    return { queued: rows.length };
  }, OPS));

  r.get('/documents', h(async (req) => {
    const w = [], a = [];
    if (req.query.status) { w.push('d.status=?'); a.push(str(req.query.status)); }
    if (req.query.doc_type) { w.push('d.doc_type=?'); a.push(str(req.query.doc_type)); }
    return { rows: await req.db.all(`SELECT d.id,d.doc_type,d.doc_id,d.inv_no,d.status,d.result_cd,d.result_msg,d.rcpt_no,d.sdc_datetime,d.attempts,d.updated_at, COALESCE(s.no,b.no) AS doc_no FROM etims_documents d LEFT JOIN sales s ON d.doc_type IN ('sale','refund') AND s.id=d.doc_id LEFT JOIN bills b ON d.doc_type='purchase' AND b.id=d.doc_id ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY d.id DESC LIMIT 300`, a) };
  }, VIEW));
  r.get('/documents/:id', h(async (req) => { const d = await req.db.get('SELECT * FROM etims_documents WHERE id=?', [int(req.params.id)]); if (!d) throw new HttpError(404, 'Not found'); return d; }, VIEW));
  r.post('/documents/:id/retry', h(async (req) => {
    const d = await req.db.get('SELECT * FROM etims_documents WHERE id=?', [int(req.params.id)]);
    if (!d) throw new HttpError(404, 'Not found');
    if (d.status === 'accepted') throw new C.AcctError('Already accepted by KRA');
    const t = d.doc_type === 'purchase' ? 'purchase' : d.doc_type === 'refund' ? 'refund' : 'sale';
    await IC.enqueue(req.db, { provider: 'etims', action: `submit_${t}`, entity: d.doc_type, entityId: d.doc_id, dedupeKey: `etims:${d.doc_type}:${d.doc_id}`, payload: { id: d.doc_id }, createdBy: req.user.username, maxAttempts: 8 });
    await req.db.run("UPDATE integration_outbox SET status='pending', next_try_at=? WHERE dedupe_key=? AND status IN ('failed','dead')", [C.now(), `etims:${d.doc_type}:${d.doc_id}`]);
    IC.kick(req.db, 'etims');
    return { queued: true };
  }, OPS));
  r.get('/status', h(async (req) => {
    const t = str(req.query.doc_type || 'sale'); const id = int(req.query.doc_id);
    const d = await req.db.get('SELECT id,doc_type,doc_id,inv_no,status,result_cd,result_msg,rcpt_no,sdc_id,mrc_no,sdc_datetime,qr_text,attempts,updated_at FROM etims_documents WHERE doc_type=? AND doc_id=?', [t, id]);
    return d || { status: 'not_submitted' };
  }, VIEW));
}

async function test(db, cfg) {
  const e = effective(cfg);
  if (!e.c.device_serial) return { ok: false, message: 'Set the device serial number' };
  const res = await call(db, e, 'selectInitOsdcInfo', { tin: e.c.tin, bhfId: e.c.bhf_id || '00', dvcSrlNo: e.c.device_serial }, 'test');
  return { ok: res.ok, message: res.ok ? `KRA reachable; device recognised (${cfg.mode})` : `[${res.code || res.http.status}] ${res.msg}` };
}

// ---------- built-in simulator of KRA OSCU ----------
function mountSim(r) {
  const S = { keys: new Map(), items: new Set(), invoices: new Map(), counters: new Map() };
  r.use((req, res, next) => (S.failNext > 0 && req.path === '/saveTrnsSalesOsdc' ? (S.failNext--, res.status(503).json({ error: 'Service unavailable' })) : next()));
  const ok = data => ({ resultCd: '000', resultMsg: 'It is succeeded', resultDt: dt14(C.now()), data });
  const bad = (cd, msg) => ({ resultCd: cd, resultMsg: msg, resultDt: dt14(C.now()), data: null });
  const rnd = n => crypto.randomBytes(n).toString('base64').replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, n * 2);
  r.post('/selectInitOsdcInfo', (req, res) => {
    const b = req.body || {};
    if (!b.tin || !b.bhfId || !b.dvcSrlNo) return res.json(bad('910', 'Request parameter error'));
    const key = 'simcmc' + crypto.randomBytes(8).toString('hex');
    S.keys.set(b.tin + b.bhfId, key);
    res.json(ok({ info: { tin: b.tin, taxprNm: 'SIM TAXPAYER LTD', bsnsActv: 'Manufacturing', bhfId: b.bhfId, bhfNm: 'Head Office', bhfOpenDt: '20200101', prvncNm: 'Nairobi', dstrtNm: 'Nairobi', sctrNm: 'CBD', locDesc: 'Nairobi', hqYn: 'Y', mgrNm: 'Manager', mgrTelNo: '0700000000', mgrEmail: 'sim@example.com', dvcId: 'SIM-' + b.dvcSrlNo, sdicId: 'SIM-SDC-001', mrcNo: 'SIMMRC001', lastPchsInvcNo: 0, lastSaleRcptNo: 0, lastInvcNo: 0, lastSaleInvcNo: 0, lastTrainInvcNo: 0, lastProfrmInvcNo: 0, lastCopyInvcNo: 0, cmcKey: key } }));
  });
  const guard = (req, res, next) => {
    const b = req.body || {};
    if (!b.tin || !b.bhfId) return res.json(bad('910', 'Request parameter error: tin/bhfId'));
    if (!b.cmcKey || S.keys.get(b.tin + b.bhfId) !== b.cmcKey) return res.json(bad('901', 'It is not valid device'));
    next();
  };
  r.post('/saveItem', guard, (req, res) => {
    const b = req.body; const miss = ['itemCd', 'itemClsCd', 'itemTyCd', 'itemNm', 'orgnNatCd', 'pkgUnitCd', 'qtyUnitCd', 'taxTyCd', 'dftPrc', 'isrcAplcbYn', 'useYn'].filter(k => b[k] === undefined || b[k] === null || b[k] === '');
    if (miss.length) return res.json(bad('910', `Request parameter error: ${miss[0]}`));
    if (!['A', 'B', 'C', 'D', 'E'].includes(b.taxTyCd)) return res.json(bad('910', 'Invalid taxTyCd'));
    S.items.add(b.tin + b.itemCd); res.json(ok(null));
  });
  const checkTax = (b, items) => {
    const tol = 0.021; let tb = 0, ta = 0;
    for (const it of items) {
      const rate = { A: 0, B: 16, C: 0, D: 0, E: 8 }[it.taxTyCd];
      if (Math.abs(it.qty * it.prc - it.splyAmt) > 0.011 * Math.max(1, it.qty)) return 'splyAmt must equal qty x prc';
      if (Math.abs(it.taxblAmt * rate / 100 - it.taxAmt) > tol) return `taxAmt does not match ${rate}% of taxblAmt`;
      if (Math.abs(it.taxblAmt + it.taxAmt - it.totAmt) > tol) return 'item totAmt must equal taxblAmt + taxAmt';
      tb += it.taxblAmt; ta += it.taxAmt;
    }
    if (Math.abs(tb - b.totTaxblAmt) > tol || Math.abs(ta - b.totTaxAmt) > tol) return 'header totals do not match items';
    if (Math.abs(b.totTaxblAmt + b.totTaxAmt - b.totAmt) > tol) return 'totAmt must equal totTaxblAmt + totTaxAmt';
    const sumBuckets = ['A', 'B', 'C', 'D', 'E'].reduce((s, k) => s + (b[`taxblAmt${k}`] || 0) + (b[`taxAmt${k}`] || 0), 0);
    if (Math.abs(sumBuckets - b.totAmt) > tol) return 'tax buckets do not add up to totAmt';
    return null;
  };
  r.post('/saveTrnsSalesOsdc', guard, (req, res) => {
    const b = req.body;
    const miss = ['invcNo', 'trdInvcNo', 'custNm', 'rcptTyCd', 'pmtTyCd', 'salesSttsCd', 'cfmDt', 'salesDt', 'totItemCnt', 'totAmt', 'receipt', 'itemList'].filter(k => b[k] === undefined || b[k] === null || b[k] === '');
    if (miss.length) return res.json(bad('910', `Request parameter error: ${miss[0]}`));
    if (!Array.isArray(b.itemList) || !b.itemList.length || b.itemList.length !== b.totItemCnt) return res.json(bad('910', 'totItemCnt must equal itemList length'));
    for (const it of b.itemList) if (!S.items.has(b.tin + it.itemCd)) return res.json(bad('911', `Item ${it.itemCd} is not registered`));
    const msg = checkTax(b, b.itemList); if (msg) return res.json(bad('910', `Tax calculation error: ${msg}`));
    const k = b.tin + b.bhfId + ':' + b.invcNo + b.rcptTyCd;
    if (S.invoices.has(k)) return res.json(bad('994', 'Duplicate invoice number'));
    if (b.rcptTyCd === 'R' && !S.invoices.has(b.tin + b.bhfId + ':' + b.orgInvcNo + 'S')) return res.json(bad('912', 'Original invoice not found'));
    const n = (S.counters.get(b.tin) || 0) + 1; S.counters.set(b.tin, n);
    const out = { curRcptNo: n, totRcptNo: n, intrlData: rnd(12), rcptSign: rnd(8), sdcDateTime: dt14(C.now()), sdcId: 'SIM-SDC-001', mrcNo: 'SIMMRC001' };
    S.invoices.set(k, out); res.json(ok(out));
  });
  r.post('/insertTrnsPurchase', guard, (req, res) => {
    const b = req.body;
    for (const it of (b.itemList || [])) if (!S.items.has(b.tin + it.itemCd)) return res.json(bad('911', `Item ${it.itemCd} is not registered`));
    const msg = checkTax(b, b.itemList || []); if (msg) return res.json(bad('910', `Tax calculation error: ${msg}`));
    const k = b.tin + b.bhfId + ':P' + b.invcNo; if (S.invoices.has(k)) return res.json(bad('994', 'Duplicate invoice number'));
    S.invoices.set(k, {}); res.json(ok(null));
  });
  // test helper: make the next N sale submissions fail with a gateway error to exercise retries
  r.post('/_fail', (req, res) => { S.failNext = Number((req.body || {}).n || 1); res.json({ ok: true }); });
}

module.exports = {
  id: 'etims', title: 'KRA eTIMS (OSCU)', description: 'Send invoices (and credit notes) to KRA eTIMS in real time, with queued retries when KRA is unreachable. Requires KRA onboarding and certification.',
  configFields, defaults: { bhf_id: '00', refund_reason_cd: '06', auto_submit: true }, baseUrls: { sandbox: 'https://etims-api-sbx.kra.go.ke/etims-api', production: 'https://etims-api.kra.go.ke/etims-api' },
  handlers, onDocEvent, test, mountApi, mountSim, submit, salePayload,
};
