// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
const core = require('../core');
const { fmt, toCents, today } = core;
const { h, any, S, MAKERS, CHECKERS, pick, money, num, int, str, needDate, rowsOf, HttpError } = require('../lib');

const TABLES = { bill: 'bills', sale: 'sales', payment: 'payments', run: 'production_runs', payroll: 'payroll_runs', depn: 'depn_runs', asset: 'assets', mj: 'manual_journals' };
const AUD = [['created_by', 'Prepared', 't'], ['approved_by', 'Approved', 't']];
const KINDS = {
  bill: ['Purchase bills', [['no', 'No', 't'], ['date', 'Date', 'd'], ['sname', 'Supplier', 't'], ['kind', 'Type', 't'], ['supplier_ref', 'Supplier ref', 't'], ['total', 'Total', 'm'], ['status', 'Status', 't'], ...AUD],
    'SELECT b.*, s.name AS sname FROM bills b JOIN suppliers s ON s.id=b.supplier_id'],
  sale: ['Sales invoices', [['no', 'No', 't'], ['date', 'Date', 'd'], ['cname', 'Customer', 't'], ['iname', 'Product', 't'], ['qty', 'Kg', 'q'], ['total', 'Total', 'm'], ['status', 'Status', 't'], ...AUD],
    'SELECT s.*, c.name AS cname, i.name AS iname FROM sales s JOIN customers c ON c.id=s.customer_id JOIN items i ON i.id=s.item_id'],
  payment: ['Receipts and payments', [['no', 'No', 't'], ['date', 'Date', 'd'], ['kind', 'Type', 't'], ['ref', 'Reference', 't'], ['amount', 'Amount', 'm'], ['status', 'Status', 't'], ...AUD], 'SELECT * FROM payments'],
  run: ['Milling runs', [['no', 'No', 't'], ['date', 'Date', 'd'], ['shift', 'Shift', 't'], ['gname', 'Grain', 't'], ['input_kg', 'Grain kg', 'q'], ['loss_kg', 'Loss kg', 'q'], ['cost_to_allocate', 'Cost allocated', 'm'], ['status', 'Status', 't'], ...AUD],
    'SELECT r.*, i.name AS gname FROM production_runs r LEFT JOIN items i ON i.id=r.raw_item_id'],
  payroll: ['Payroll runs', [['no', 'No', 't'], ['period', 'Period', 't'], ['status', 'Status', 't'], ...AUD], 'SELECT * FROM payroll_runs'],
  depn: ['Depreciation runs', [['no', 'No', 't'], ['period', 'Period', 't'], ['status', 'Status', 't'], ...AUD], 'SELECT * FROM depn_runs'],
  asset: ['Fixed assets', [['code', 'Code', 't'], ['name', 'Asset', 't'], ['cls', 'Class', 't'], ['acq_date', 'Acquired', 'd'], ['cost', 'Cost', 'm'], ['life_months', 'Life (m)', 'n0'], ['status', 'Status', 't'], ...AUD], 'SELECT * FROM assets'],
  mj: ['Manual journals', [['no', 'No', 't'], ['date', 'Date', 'd'], ['memo', 'Narrative', 't'], ['status', 'Status', 't'], ...AUD], 'SELECT * FROM manual_journals'],
};
const kindMeta = () => Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [k, { title: v[0], columns: v[1] }]));
const assetClasses = () => { try { return S().ASSET_CLASSES || {}; } catch (_) { return {}; } };
const FALLBACK_CLASSES = { plant: [null, null, null, 'Plant and machinery'], vehicles: [null, null, null, 'Motor vehicles'], office: [null, null, null, 'Office equipment'] };
const classLabel = k => ((assetClasses()[k] || FALLBACK_CLASSES[k] || [])[3]) || k;

const opts = async (db, sql, a = []) => (await db.all(sql, a)).map(r => { const v = Object.values(r); return [String(v[0]), String(v[1])]; });
const nm = async (db, t, id) => (id ? (await db.val(`SELECT name FROM ${t} WHERE id=?`, [id])) || '-' : '-');
const docNo = d => d.no || d.code;

// ---------- detail ----------
async function docDetail(db, kind, d) {
  const SV = S();
  const P = []; let X = null;
  if (kind === 'bill') {
    P.push(['Supplier', await nm(db, 'suppliers', d.supplier_id)], ['Date', d.date], ['Due', d.due_date], ['Type', d.kind], ['Item', d.item_id ? await nm(db, 'items', d.item_id) : '-'],
      ['Quantity kg', d.qty ? core.fmtq(d.qty) : '-'], ['Unit price', d.unit_price ? fmt(d.unit_price) : '-'], ['Expense account', d.expense_account_id ? await nm(db, 'accounts', d.expense_account_id) : '-'],
      ['Description', d.description], ['Supplier invoice ref', d.supplier_ref], ['Net', fmt(d.net)], [`VAT (${d.vat_code} ${Number(d.vat_rate).toFixed(0)}%)`, fmt(d.vat)], ['Total', fmt(d.total)]);
    if (d.status === 'posted') P.push(['Outstanding', fmt(await SV.outstanding(db, 'bill', d.id))]);
  } else if (kind === 'sale') {
    P.push(['Customer', await nm(db, 'customers', d.customer_id)], ['Date', d.date], ['Due', d.due_date], ['Product', await nm(db, 'items', d.item_id)], ['Quantity kg', core.fmtq(d.qty)], ['Unit price /kg', fmt(d.unit_price)],
      ['Net', fmt(d.net)], [`VAT (${d.vat_code} ${Number(d.vat_rate).toFixed(0)}%)`, fmt(d.vat)], ['Total', fmt(d.total)], ['Cost of sales (weighted avg)', d.status === 'posted' ? fmt(d.cogs) : '-']);
    if (d.status === 'posted') P.push(['Outstanding', fmt(await SV.outstanding(db, 'sale', d.id))]);
  } else if (kind === 'payment') {
    let ref = '';
    if (d.kind === 'receipt') ref = (await db.val('SELECT no FROM sales WHERE id=?', [d.doc_id])) || '-';
    else if (d.kind === 'supplier') ref = (await db.val('SELECT no FROM bills WHERE id=?', [d.doc_id])) || '-';
    P.push(['Type', d.kind], ['Date', d.date], ['Against', d.kind !== 'other' ? ref : await nm(db, 'accounts', d.account_id)], ['Cash/bank', await nm(db, 'accounts', d.bank_account_id)], ['Amount', fmt(d.amount)], ['Reference', d.ref]);
  } else if (kind === 'run') {
    P.push(['Date', d.date], ['Shift', d.shift], ['Grain', await nm(db, 'items', d.raw_item_id)], ['Grain input kg', core.fmtq(d.input_kg)], ['Labour hours', d.labour_hours], ['Power kWh', d.power_kwh], ['Other overhead', fmt(d.other_overhead)], ['Note', d.note]);
    const outs = rowsOf(await db.all('SELECT o.*, i.name FROM production_outputs o JOIN items i ON i.id=o.item_id WHERE run_id=?', [d.id]));
    X = { heading: 'Outputs', columns: [['name', 'Product', 't'], ['qty', 'Kg', 'q'], ['alloc_basis', 'Sales-value basis', 'm'], ['alloc_cost', 'Allocated cost', 'm']], rows: outs };
    if (d.status === 'posted') P.push(['Grain cost', fmt(d.wheat_cost)], ['Conversion cost', fmt(d.conv_cost)], ['Abnormal loss expensed', fmt(d.abnormal_cost)], ['Process loss kg', core.fmtq(d.loss_kg)]);
  } else if (kind === 'payroll') {
    P.push(['Period', d.period]);
    X = { heading: 'Payslips', columns: [['name', 'Employee', 't'], ['dept', 'Dept', 't'], ['gross', 'Gross', 'm'], ['nssf_ee', 'NSSF', 'm'], ['shif', 'SHIF', 'm'], ['housing_ee', 'Housing levy', 'm'], ['paye', 'PAYE', 'm'], ['net', 'Net', 'm']],
      rows: rowsOf(await db.all('SELECT l.*, e.name FROM payroll_lines l JOIN employees e ON e.id=l.employee_id WHERE run_id=?', [d.id])) };
  } else if (kind === 'depn') {
    P.push(['Period', d.period]);
    X = { heading: 'Depreciation by asset', columns: [['code', 'Asset', 't'], ['name', 'Name', 't'], ['amount', 'Charge', 'm']],
      rows: rowsOf(await db.all('SELECT a.code, a.name, l.amount FROM depn_lines l JOIN assets a ON a.id=l.asset_id WHERE run_id=?', [d.id])) };
  } else if (kind === 'asset') {
    P.push(['Name', d.name], ['Class', classLabel(d.cls)], ['Acquired', d.acq_date], ['Cost', fmt(d.cost)], ['Residual', fmt(d.residual)], ['Life (months)', d.life_months],
      ['Paid from', await nm(db, 'accounts', d.credit_account_id)], ['Accumulated depreciation', fmt(await SV.assetAccum(db, d.id))]);
  } else if (kind === 'mj') {
    P.push(['Date', d.date], ['Narrative', d.memo]);
    const rows = [];
    for (const l of JSON.parse(d.lines_json)) rows.push({ account: `${l[0]} ${(await core.acct(db, l[0])).name}`, debit: l[1], credit: l[2], memo: l[3] });
    X = { heading: 'Lines', columns: [['account', 'Account', 't'], ['debit', 'Debit', 'm'], ['credit', 'Credit', 'm'], ['memo', 'Memo', 't']], rows };
  }
  return { P: P.map(([a, b]) => [a, b === undefined || b === null ? '' : String(b)]), X };
}

// ---------- forms ----------
async function buildForm(db, kind, pk) {
  const td = today();
  const accExp = await opts(db, "SELECT id, CONCAT(code,' ',name) FROM accounts WHERE type='expense' AND active=1 AND code NOT IN ('5990','5600') ORDER BY code");
  if (kind === 'bill') return [
    { name: 'supplier_id', label: 'Supplier', type: 'select', required: true, options: await opts(db, 'SELECT id, name FROM suppliers WHERE active=1 ORDER BY name') },
    { name: 'date', label: 'Bill date', type: 'date', required: true, default: td },
    { name: 'kind', label: 'Type', type: 'select', required: true, options: [['grain', 'Grain (to inventory)'], ['expense', 'Expense']] },
    { name: 'supplier_ref', label: 'Supplier invoice no.', type: 'text' },
    { name: 'item_id', label: 'Grain item (grain bills)', type: 'select', options: [['', '-'], ...await opts(db, "SELECT id, name FROM items WHERE kind='raw' AND active=1")] },
    { name: 'qty', label: 'Quantity kg (grain)', type: 'number' }, { name: 'unit_price', label: 'Price per kg KES (grain)', type: 'number' },
    { name: 'expense_account_id', label: 'Expense account (expense bills)', type: 'select', options: [['', '-'], ...accExp] },
    { name: 'net_amount', label: 'Net amount KES (expense bills)', type: 'number' }, { name: 'description', label: 'Description', type: 'text' },
    { name: 'vat_code', label: 'VAT', type: 'select', required: true, options: [['S', 'Standard 16%'], ['Z', 'Zero-rated'], ['E', 'Exempt']] }];
  if (kind === 'sale') return [
    { name: 'customer_id', label: 'Customer', type: 'select', required: true, options: await opts(db, 'SELECT id, name FROM customers WHERE active=1 ORDER BY name') },
    { name: 'date', label: 'Invoice date', type: 'date', required: true, default: td },
    { name: 'item_id', label: 'Product', type: 'select', required: true, options: await opts(db, "SELECT id, name FROM items WHERE kind!='raw' AND active=1") },
    { name: 'qty', label: 'Quantity kg', type: 'number', required: true }, { name: 'unit_price', label: 'Price per kg KES', type: 'number', required: true }];
  if (kind === 'run') {
    const outs = await db.all("SELECT id, name, grain FROM items WHERE kind!='raw' AND active=1 ORDER BY id");
    return [
      { name: 'date', label: 'Run date', type: 'date', required: true, default: td },
      { name: 'shift', label: 'Shift', type: 'select', options: [['Day', 'Day'], ['Night', 'Night']] },
      { name: 'raw_item_id', label: 'Grain milled', type: 'select', required: true, options: await opts(db, "SELECT id, name FROM items WHERE kind='raw' AND active=1 ORDER BY id") },
      { name: 'input_kg', label: 'Grain input (kg)', type: 'number', required: true }, { name: 'labour_hours', label: 'Labour hours', type: 'number' },
      { name: 'power_kwh', label: 'Power used (kWh)', type: 'number' }, { name: 'other_overhead', label: 'Other overhead KES', type: 'number' },
      ...outs.map(o => ({ name: `out_${o.id}`, label: `Output: ${o.name} (kg)`, type: 'number', grain: o.grain })),
      { name: 'note', label: 'Note (e.g. reason for abnormal loss)', type: 'text' }];
  }
  if (kind === 'payroll' || kind === 'depn') return [{ name: 'period', label: 'Period (YYYY-MM)', type: 'text', required: true, default: td.slice(0, 7) }];
  if (kind === 'asset') return [
    { name: 'name', label: 'Asset description', type: 'text', required: true },
    { name: 'cls', label: 'Class', type: 'select', required: true, options: Object.keys(assetClasses()).length ? Object.entries(assetClasses()).map(([k, v]) => [k, v[3]]) : Object.entries(FALLBACK_CLASSES).map(([k, v]) => [k, v[3]]) },
    { name: 'acq_date', label: 'Acquisition date', type: 'date', required: true, default: td }, { name: 'cost', label: 'Cost KES', type: 'number', required: true },
    { name: 'residual', label: 'Residual value KES', type: 'number' }, { name: 'life', label: 'Useful life (months)', type: 'number', required: true },
    { name: 'credit', label: 'Paid from / credited', type: 'select', required: true, options: [['1010', 'Bank'], ['1000', 'Cash'], ['2210', 'Capital creditors']] }];
  if (kind === 'mj') return [
    { name: 'date', label: 'Journal date', type: 'date', required: true, default: td }, { name: 'memo', label: 'Narrative', type: 'text', required: true },
    { name: 'lines', label: 'Journal lines (debits = credits; amounts in KES)', type: 'lines', required: true,
      options: [['', '-'], ...await opts(db, "SELECT code, CONCAT(code,' ',name) FROM accounts WHERE control='' AND active=1 ORDER BY code")] }];
  if (kind === 'payment') {
    const f = [];
    if (pk === 'receipt') {
      const docs = [];
      for (const r of await db.all("SELECT s.id, s.no, c.name AS cname FROM sales s JOIN customers c ON c.id=s.customer_id WHERE s.status='posted' ORDER BY s.date")) {
        const o = await S().outstanding(db, 'sale', r.id); if (o > 0) docs.push([String(r.id), `${r.no} ${r.cname}: balance ${fmt(o)}`]);
      }
      f.push({ name: 'doc_id', label: 'Invoice being paid', type: 'select', required: true, options: docs });
    } else if (pk === 'supplier') {
      const docs = [];
      for (const r of await db.all("SELECT b.id, b.no, b.supplier_ref, s.name AS sname FROM bills b JOIN suppliers s ON s.id=b.supplier_id WHERE b.status='posted' ORDER BY b.date")) {
        const o = await S().outstanding(db, 'bill', r.id); if (o > 0) docs.push([String(r.id), `${r.no} ${r.sname} ${r.supplier_ref || ''}: balance ${fmt(o)}`]);
      }
      f.push({ name: 'doc_id', label: 'Bill being paid', type: 'select', required: true, options: docs });
    } else {
      f.push({ name: 'account_id', label: 'Account settled / expensed', type: 'select', required: true,
        options: await opts(db, "SELECT id, CONCAT(code,' ',name) FROM accounts WHERE control='' AND type IN ('liability','expense') AND code NOT IN ('5990','5600') ORDER BY code") });
    }
    return [{ name: 'pk', label: 'Payment type', type: 'select', required: true, default: pk, options: [['receipt', 'Customer receipt'], ['supplier', 'Supplier payment'], ['other', 'Other payment (e.g. PAYE, NSSF, salaries)']] },
      ...f, { name: 'date', label: 'Date', type: 'date', required: true, default: td }, { name: 'amount', label: 'Amount KES', type: 'number', required: true },
      { name: 'bank', label: 'Cash / bank', type: 'select', required: true, options: [['1010', 'Bank'], ['1000', 'Cash'], ['1020', 'M-Pesa']] }, { name: 'ref', label: 'Reference (cheque/EFT/M-Pesa)', type: 'text' }];
  }
  throw new HttpError(404, 'Unknown document type');
}

// ---------- creation (one adapter per kind; amounts arrive in KES, converted to cents here) ----------
async function createDoc(db, user, kind, V) {
  const SV = S();
  switch (kind) {
    case 'bill':
      return SV.createBill(db, user, int(V.supplier_id), needDate(V.date), str(V.kind), int(V.item_id), num(V.qty), money(V.unit_price), int(V.expense_account_id),
        str(V.description), str(V.supplier_ref), str(V.vat_code), money(V.net_amount));
    case 'sale':
      return SV.createSale(db, user, int(V.customer_id), needDate(V.date), int(V.item_id), num(V.qty), money(V.unit_price));
    case 'payment': {
      const pk = str(V.pk) || 'receipt';
      let party = null; const docId = int(V.doc_id);
      if (pk === 'receipt' && docId) party = await db.val('SELECT customer_id FROM sales WHERE id=?', [docId]);
      else if (pk === 'supplier' && docId) party = await db.val('SELECT supplier_id FROM bills WHERE id=?', [docId]);
      return SV.createPayment(db, user, pk, needDate(V.date), party, docId, int(V.account_id), str(V.bank), money(V.amount), str(V.ref));
    }
    case 'run': {
      const items = await db.all("SELECT id FROM items WHERE kind!='raw' AND active=1");
      const outs = items.map(i => [Number(i.id), num(V[`out_${i.id}`])]);
      return SV.createRun(db, user, needDate(V.date, 'Run date'), str(V.shift), num(V.input_kg), num(V.labour_hours), num(V.power_kwh), money(V.other_overhead), outs, str(V.note), int(V.raw_item_id) || null);
    }
    case 'payroll': return SV.createPayroll(db, user, str(V.period));
    case 'depn': return SV.createDepn(db, user, str(V.period));
    case 'asset':
      return SV.createAsset(db, user, str(V.name), str(V.cls), needDate(V.acq_date, 'Acquisition date'), money(V.cost), money(V.residual), int(V.life) || 0, str(V.credit));
    case 'mj': {
      const lines = (Array.isArray(V.lines) ? V.lines : []).filter(l => l && str(l.account)).map(l => [str(l.account), money(l.debit), money(l.credit), str(l.memo)]);
      return SV.createMj(db, user, needDate(V.date, 'Journal date'), str(V.memo), lines);
    }
  }
  throw new HttpError(404, 'Unknown document type');
}

module.exports = function (api) {
  const checkKind = k => { if (!KINDS[k]) throw new HttpError(404, 'Unknown document type'); return k; };

  api.get('/docs/:kind', any(async (req) => {
    const kind = checkKind(req.params.kind);
    const [title, columns, sql] = KINDS[kind];
    const st = str(req.query.status);
    const rows = rowsOf(await req.db.all(`SELECT * FROM (${sql}) x ${st ? 'WHERE status=?' : ''} ORDER BY id DESC LIMIT 500`, st ? [st] : []));
    return { kind, title, columns, rows, canCreate: MAKERS.includes(req.user.role) };
  }));

  api.get('/docs/:kind/new-form', h(async (req) => {
    const kind = checkKind(req.params.kind);
    const pk = ['receipt', 'supplier', 'other'].includes(req.query.pk) ? req.query.pk : 'receipt';
    return { kind, title: `New: ${KINDS[kind][0]}`, fields: await buildForm(req.db, kind, pk), pk: kind === 'payment' ? pk : undefined };
  }, MAKERS));

  api.post('/docs/:kind', h(async (req, res) => {
    const kind = checkKind(req.params.kind);
    const id = await createDoc(req.db, req.user, kind, req.body || {});
    const d = await req.db.get(`SELECT * FROM ${TABLES[kind]} WHERE id=?`, [id]);
    res.status(201);
    return { id, no: docNo(d), status: d.status };
  }, MAKERS));

  api.get('/docs/:kind/:id', any(async (req) => {
    const kind = checkKind(req.params.kind), db = req.db;
    const d = await db.get(`SELECT * FROM ${TABLES[kind]} WHERE id=?`, [req.params.id]);
    if (!d) throw new HttpError(404, 'Document not found');
    const { P, X } = await docDetail(db, kind, d);
    let journal = null;
    if (d.journal_id) {
      const j = await db.get('SELECT * FROM journals WHERE id=?', [d.journal_id]);
      const rv = await db.get('SELECT no FROM journals WHERE reverses=?', [j.id]);
      journal = { id: j.id, no: j.no, posted_at: j.posted_at, reversed_by: rv ? rv.no : null,
        lines: rowsOf(await db.all("SELECT CONCAT(a.code,' ',a.name) AS account, l.debit, l.credit, l.memo FROM journal_lines l JOIN accounts a ON a.id=l.account_id WHERE journal_id=? ORDER BY line_no", [j.id])) };
    }
    const trail = (await db.all('SELECT ts, usr, action, detail FROM audit_log WHERE entity=? AND entity_id=? ORDER BY id', [TABLES[kind], String(req.params.id)]))
      .map(r => ({ ts: r.ts, user: r.usr, action: r.action, detail: r.detail }));
    const canAct = CHECKERS.includes(req.user.role) || require('../lib').isSuper(req.user);
    return {
      kind, kind_title: KINDS[kind][0], title: docNo(d), doc: d, fields: P, lines: X, journal, trail,
      actions: { approve: canAct && d.status === 'pending' && (d.created_by !== req.user.username || require('../lib').isSuper(req.user)), reject: canAct && d.status === 'pending', reverse: canAct && d.status === 'posted' },
    };
  }));

  const act = (name) => h(async (req) => {
    const kind = checkKind(req.params.kind), id = int(req.params.id), SV = S(), b = req.body || {};
    const ctx = { override_reason: str(b.override_reason) };
    if (name === 'approve') await SV.approve(req.db, kind, id, req.user, ctx);
    else if (name === 'reject') await SV.reject(req.db, kind, id, req.user, str(b.reason), ctx);
    else await SV.void(req.db, kind, id, req.user, str(b.memo || b.reason), ctx);
    const d = await req.db.get(`SELECT * FROM ${TABLES[kind]} WHERE id=?`, [id]);
    // let integrations react (eTIMS submission, webhooks...); runs inside the same transaction, never throws
    await require('../integrations/core').onDocEvent(req.db, { event: name === 'approve' ? 'approved' : name === 'reject' ? 'rejected' : 'reversed', kind, id, status: d.status, user: req.user.username });
    return { id, status: d.status };
  }, true);
  api.post('/docs/:kind/:id/approve', act('approve'));
  api.post('/docs/:kind/:id/reject', act('reject'));
  api.post('/docs/:kind/:id/reverse', act('reverse'));
};
module.exports.KINDS = KINDS; module.exports.TABLES = TABLES; module.exports.kindMeta = kindMeta;
