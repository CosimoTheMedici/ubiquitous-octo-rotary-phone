// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
/**
 * M-Pesa (Safaricom Daraja) integration.
 *  Collections: STK push (customer pays on their phone) and C2B paybill/till confirmations -> PENDING receipts for a human checker.
 *  Payouts: B2C supplier/other payments through the outbox.  Simulator mode needs no credentials.
 * Daraja field names follow Safaricom's published API; the STK/B2C payload shapes are not in the official page we could fetch
 * programmatically, so verify them against the Daraja portal in sandbox before going live.
 */
const crypto = require('crypto');
const C = require('../../core');
const IC = require('../core');
const D = require('./daraja');
const { HttpError } = require('../../lib');

const SALES_ROLES = ['admin', 'clerk', 'accountant', 'manager'];
const OPS = ['admin', 'manager'];
const VIEW = ['admin', 'accountant', 'manager', 'auditor', 'clerk'];

const configFields = [
  { key: 'consumer_key', label: 'Consumer key', type: 'password', secret: true, required: true, help: 'From your Daraja app (developer.safaricom.co.ke)' },
  { key: 'consumer_secret', label: 'Consumer secret', type: 'password', secret: true, required: true },
  { key: 'shortcode', label: 'Paybill / till number', type: 'text', required: true, help: 'Sandbox STK test shortcode is 174379' },
  { key: 'till_or_paybill', label: 'Shortcode type', type: 'select', options: [['paybill', 'Paybill (CustomerPayBillOnline)'], ['till', 'Till (CustomerBuyGoodsOnline)']] },
  { key: 'passkey', label: 'Lipa na M-Pesa passkey', type: 'password', secret: true, help: 'Used to build the STK password' },
  { key: 'initiator_name', label: 'Initiator name (B2C / balance)', type: 'text' },
  { key: 'initiator_password', label: 'Initiator password', type: 'password', secret: true },
  { key: 'cert_pem', label: 'Safaricom public certificate (PEM)', type: 'textarea', help: 'Used to encrypt the initiator password into the SecurityCredential' },
  { key: 'gl_account', label: 'GL account for M-Pesa receipts', type: 'text', help: 'Chart-of-accounts code, default 1020 (M-Pesa clearing)' },
  { key: 'public_url', label: 'Public HTTPS URL of this server', type: 'text', help: 'Safaricom calls back here; must be HTTPS in production' },
  { key: 'strict_account_ref', label: 'Reject paybill payments with an unknown account number', type: 'checkbox' },
];

const sims = new Map(); // simulator state: registered C2B URLs per shortcode

// ---------- helpers ----------
const kes = c => Math.round(c / 100); // Daraja amounts are whole shillings
async function sysUser(db) { return IC.systemUser(db, 'integration'); }
async function glCode(cfg) { return cfg.config.gl_account || '1020'; }

/** create PENDING receipts (maker = integration user) for `amount` cents, oldest invoices first; returns { ids, remaining } */
async function receiptsFor(db, cfg, { customerId, saleId, amount, date, ref, maker }) {
  const mk = maker || await sysUser(db);
  const bank = await glCode(cfg);
  const ids = []; let left = amount;
  const invoices = [];
  if (saleId) { const s = await db.get("SELECT * FROM sales WHERE id=? AND status='posted'", [saleId]); if (s) invoices.push(s); }
  if (customerId) {
    for (const s of await db.all("SELECT * FROM sales WHERE customer_id=? AND status='posted' ORDER BY date, id", [customerId])) if (!invoices.some(i => i.id === s.id)) invoices.push(s);
  }
  const S = require('../../services');
  for (const s of invoices) {
    if (left <= 0) break;
    // also subtract receipts already waiting for approval so we never over-allocate
    const pend = Number(await db.val("SELECT COALESCE(SUM(amount),0) FROM payments WHERE kind='receipt' AND doc_id=? AND status='pending'", [s.id]));
    const out = (await S.outstanding(db, 'sale', s.id)) - pend;
    if (out <= 0) continue;
    const take = Math.min(left, out);
    ids.push(await S.createPayment(db, mk, 'receipt', date, s.customer_id, s.id, null, bank, take, ref));
    left -= take;
  }
  return { ids, remaining: left };
}

async function customerFromRef(db, billRef) {
  const ref = String(billRef || '').trim();
  if (!ref) return {};
  const sale = await db.get("SELECT id, customer_id FROM sales WHERE UPPER(no)=UPPER(?)", [ref]);
  if (sale) return { saleId: sale.id, customerId: sale.customer_id };
  const cust = await db.get('SELECT id FROM customers WHERE UPPER(code)=UPPER(?)', [ref]);
  return cust ? { customerId: cust.id } : {};
}

// ---------- hooks (public, called by Safaricom) ----------
function mountHooks(r, { hookRoute }) {
  const OK = { ResultCode: 0, ResultDesc: 'Accepted' };

  r.post('/c2b-validation', hookRoute(async (db, cfg, req) => {
    const b = req.body || {};
    await IC.writeLog(db, 'mpesa', 'in', 'c2b-validation', 200, true, 0, b, '', b.TransID || '');
    if (cfg.config.strict_account_ref) {
      const m = await customerFromRef(db, b.BillRefNumber);
      if (!m.customerId) return { ResultCode: 'C2B00012', ResultDesc: 'Rejected' };
    }
    return { ResultCode: '0', ResultDesc: 'Accepted' };
  }, { okBody: { ResultCode: '0', ResultDesc: 'Accepted' } }));

  r.post('/c2b-confirmation', hookRoute(async (db, cfg, req) => {
    const b = req.body || {};
    if (!b.TransID) return OK;
    const inb = await IC.recordInbox(db, { provider: 'mpesa', eventId: `C2B:${b.TransID}`, kind: 'c2b', raw: b });
    if (inb.duplicate) return OK;
    await C.tx(db, async () => {
      const amount = C.toCents(b.TransAmount);
      const m = await customerFromRef(db, b.BillRefNumber);
      if (!m.customerId) { await IC.markInbox(db, inb.id, 'unmatched', `No invoice/customer matches account number "${b.BillRefNumber || ''}"`); return; }
      const { ids, remaining } = await receiptsFor(db, cfg, { customerId: m.customerId, saleId: m.saleId, amount, date: D.dateOf(b.TransTime), ref: b.TransID });
      if (!ids.length) { await IC.markInbox(db, inb.id, 'unmatched', 'Customer has no open invoice to allocate to', 'customer', m.customerId); return; }
      await IC.markInbox(db, inb.id, remaining > 0 ? 'partial' : 'processed', remaining > 0 ? `KES ${C.fmt(remaining)} left unallocated` : `Receipts ${ids.join(',')} created, awaiting approval`, 'payment', ids[0]);
      await C.audit(db, 'integration', 'mpesa.c2b', 'payment', ids[0], { trans_id: b.TransID, amount, receipts: ids });
    });
    return OK;
  }));

  r.post('/stk-callback', hookRoute(async (db, cfg, req) => {
    const cb = req.body && req.body.Body && req.body.Body.stkCallback;
    if (!cb || !cb.CheckoutRequestID) return OK;
    const row = await db.get('SELECT * FROM mpesa_stk WHERE checkout_id=?', [cb.CheckoutRequestID]);
    const inb = await IC.recordInbox(db, { provider: 'mpesa', eventId: `STK:${cb.CheckoutRequestID}`, kind: 'stk', raw: req.body });
    if (inb.duplicate) return OK;
    if (!row) { await IC.markInbox(db, inb.id, 'ignored', 'Unknown CheckoutRequestID'); return OK; } // drop callbacks we did not initiate
    await C.tx(db, async () => {
      const code = String(cb.ResultCode);
      if (code !== '0') {
        const st = code === '1032' ? 'cancelled' : code === '1037' ? 'timeout' : 'failed';
        await db.run('UPDATE mpesa_stk SET status=?, result_code=?, result_desc=? WHERE id=?', [st, code, String(cb.ResultDesc || '').slice(0, 500), row.id]);
        await IC.markInbox(db, inb.id, 'processed', `STK ${st}: ${cb.ResultDesc || ''}`, 'mpesa_stk', row.id);
        return;
      }
      const meta = Object.fromEntries(((cb.CallbackMetadata && cb.CallbackMetadata.Item) || []).map(i => [i.Name, i.Value]));
      const amount = C.toCents(meta.Amount != null ? meta.Amount : row.amount / 100);
      const receipt = String(meta.MpesaReceiptNumber || '');
      let payId = null, note = 'Receipt created, awaiting approval';
      const dup = receipt && await db.get('SELECT id FROM payments WHERE ref=?', [receipt]);
      if (dup) { payId = dup.id; note = 'Receipt already exists'; }
      else {
        const { ids, remaining } = await receiptsFor(db, cfg, { customerId: row.customer_id, saleId: row.sale_id, amount, date: D.dateOf(meta.TransactionDate), ref: receipt || cb.CheckoutRequestID });
        payId = ids[0] || null;
        if (!ids.length) note = 'Paid, but no open invoice to allocate to: allocate manually';
        else if (remaining > 0) note = `KES ${C.fmt(remaining)} left unallocated`;
      }
      await db.run("UPDATE mpesa_stk SET status='success', result_code='0', result_desc=?, receipt=?, paid_at=?, payment_id=? WHERE id=?",
        [String(cb.ResultDesc || '').slice(0, 500), receipt, C.now(), payId, row.id]);
      await IC.markInbox(db, inb.id, payId ? 'processed' : 'unmatched', note, 'mpesa_stk', row.id);
      await C.audit(db, 'integration', 'mpesa.stk', 'mpesa_stk', row.id, { receipt, amount, payment_id: payId });
    });
    return OK;
  }));

  const b2cResult = hookRoute(async (db, cfg, req) => {
    const res = req.body && req.body.Result;
    if (!res) return OK;
    const orig = res.OriginatorConversationID;
    const inb = await IC.recordInbox(db, { provider: 'mpesa', eventId: `B2C:${orig}:${res.ResultCode}`, kind: 'b2c', raw: req.body });
    if (inb.duplicate) return OK;
    const row = await db.get('SELECT * FROM mpesa_b2c WHERE originator_id=?', [orig]);
    if (!row) { await IC.markInbox(db, inb.id, 'ignored', 'Unknown OriginatorConversationID'); return OK; }
    await C.tx(db, async () => {
      const ok = String(res.ResultCode) === '0';
      const params = Object.fromEntries((((res.ResultParameters || {}).ResultParameter) || []).map(p => [p.Key, p.Value]));
      await db.run('UPDATE mpesa_b2c SET status=?, conversation_id=?, transaction_id=?, result_code=?, result_desc=? WHERE id=?',
        [ok ? 'success' : 'failed', res.ConversationID || row.conversation_id, res.TransactionID || params.TransactionReceipt || null, String(res.ResultCode), String(res.ResultDesc || '').slice(0, 500), row.id]);
      if (ok && row.payment_id) {
        const tid = res.TransactionID || params.TransactionReceipt;
        if (tid) await db.run("UPDATE payments SET ref=CONCAT(COALESCE(ref,''), ' M-Pesa ', ?) WHERE id=?", [tid, row.payment_id]);
      }
      await IC.markInbox(db, inb.id, 'processed', `${ok ? 'Paid' : 'Failed'}: ${res.ResultDesc || ''}`, 'mpesa_b2c', row.id);
    });
    return OK;
  });
  r.post('/b2c-result', b2cResult);
  r.post('/b2c-timeout', hookRoute(async (db, cfg, req) => {
    const orig = req.body && req.body.Result && req.body.Result.OriginatorConversationID;
    await IC.recordInbox(db, { provider: 'mpesa', eventId: `B2CT:${orig || crypto.randomUUID()}`, kind: 'b2c-timeout', raw: req.body });
    if (orig) await db.run("UPDATE mpesa_b2c SET status='timeout' WHERE originator_id=? AND status IN ('pending','submitted')", [orig]);
    return OK;
  }));
  r.post('/balance-result', hookRoute(async (db, cfg, req) => {
    await IC.recordInbox(db, { provider: 'mpesa', eventId: `BAL:${crypto.randomUUID()}`, kind: 'balance', raw: req.body });
    return OK;
  }));
}

// ---------- outbox handler: B2C ----------
async function sendB2C(db, job, payload) {
  const cfg = D.effective(await IC.getConfig(db, 'mpesa'));
  const row = await db.get('SELECT * FROM mpesa_b2c WHERE id=?', [payload.b2c_id]);
  if (!row) { const e = new Error('B2C row missing'); e.permanent = true; throw e; }
  if (['success', 'submitted'].includes(row.status)) return { skipped: true };
  const raw = await IC.getConfig(db, 'mpesa');
  const body = {
    OriginatorConversationID: row.originator_id, InitiatorName: cfg.c.initiator_name, SecurityCredential: D.securityCredential(cfg),
    CommandID: row.command, Amount: kes(row.amount), PartyA: cfg.c.shortcode, PartyB: row.phone, Remarks: `Refours payment ${payload.payment_no || ''}`.trim().slice(0, 100),
    QueueTimeOutURL: IC.hookUrl(raw.config, 'mpesa', 'b2c-timeout'), ResultURL: IC.hookUrl(raw.config, 'mpesa', 'b2c-result'), Occasion: String(payload.payment_no || '').slice(0, 100),
  };
  const r = await D.call(db, cfg, '/mpesa/b2c/v1/paymentrequest', body, 'b2c', row.originator_id);
  if (D.apiFailed(r)) {
    const e = new Error(`B2C rejected: ${D.apiMessage(r)}`);
    if (r.status >= 400 && r.status < 500 && r.status !== 429 && r.status !== 401) e.permanent = true; // bad request will not fix itself
    if (e.permanent) await db.run("UPDATE mpesa_b2c SET status='failed', result_desc=? WHERE id=?", [e.message.slice(0, 500), row.id]);
    throw e;
  }
  await db.run("UPDATE mpesa_b2c SET status='submitted', conversation_id=? WHERE id=?", [r.data.ConversationID || null, row.id]);
  return { conversation_id: r.data.ConversationID };
}

// ---------- API ----------
function mountApi(r, H) {
  const { h, str, int, num } = H;
  const load = async db => D.effective(await IC.getConfig(db, 'mpesa'));
  const need = async db => { const e = await load(db); if (!e.enabled) throw new C.AcctError('M-Pesa integration is not enabled'); return e; };

  r.post('/stk', h(async (req) => {
    const e = await need(req.db);
    const sale = await req.db.get("SELECT * FROM sales WHERE id=? AND status='posted'", [int(req.body.sale_id)]);
    if (!sale) throw new C.AcctError('Select a posted invoice');
    const phone = D.normalisePhone(req.body.phone);
    const outstanding = await require('../../services').outstanding(req.db, 'sale', sale.id);
    const amount = req.body.amount ? C.toCents(req.body.amount) : outstanding;
    if (amount <= 0 || amount > outstanding) throw new C.AcctError(`Amount must be between 0.01 and the invoice balance (${C.fmt(outstanding)})`);
    if (amount % 100 !== 0) throw new C.AcctError('M-Pesa amounts must be whole shillings');
    const raw = await IC.getConfig(req.db, 'mpesa');
    const ts = D.timestamp();
    const body = {
      BusinessShortCode: e.c.shortcode, Password: D.password(e.c.shortcode, e.c.passkey || '', ts), Timestamp: ts,
      TransactionType: e.c.till_or_paybill === 'till' ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
      Amount: kes(amount), PartyA: phone, PartyB: e.c.shortcode, PhoneNumber: phone, CallBackURL: IC.hookUrl(raw.config, 'mpesa', 'stk-callback'),
      AccountReference: sale.no.slice(0, 12), TransactionDesc: `Payment ${sale.no}`.slice(0, 13),
    };
    const resp = await D.call(req.db, e, '/mpesa/stkpush/v1/processrequest', body, 'stk', sale.no);
    if (D.apiFailed(resp)) throw new C.AcctError(`M-Pesa refused the request: ${D.apiMessage(resp)}`);
    const x = await req.db.run('INSERT INTO mpesa_stk(checkout_id,merchant_request_id,sale_id,customer_id,phone,amount,status,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      [resp.data.CheckoutRequestID, resp.data.MerchantRequestID, sale.id, sale.customer_id, phone, amount, 'pending', req.user.username, C.now()]);
    await C.audit(req.db, req.user.username, 'mpesa.stk.request', 'sale', sale.id, { phone: phone.slice(0, 6) + '****' + phone.slice(-2), amount });
    return { id: x.insertId, checkout_id: resp.data.CheckoutRequestID, status: 'pending', message: resp.data.CustomerMessage || 'Prompt sent to the customer\'s phone' };
  }, SALES_ROLES));

  r.get('/stk', h(async (req) => {
    const w = [], a = [];
    if (req.query.sale_id) { w.push('s.sale_id=?'); a.push(int(req.query.sale_id)); }
    if (req.query.status) { w.push('s.status=?'); a.push(str(req.query.status)); }
    return { rows: await req.db.all(`SELECT s.*, i.no AS sale_no FROM mpesa_stk s LEFT JOIN sales i ON i.id=s.sale_id ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY s.id DESC LIMIT 200`, a) };
  }, VIEW));

  r.post('/stk/:id/query', h(async (req) => {
    const e = await need(req.db);
    const row = await req.db.get('SELECT * FROM mpesa_stk WHERE id=?', [int(req.params.id)]);
    if (!row) throw new HttpError(404, 'Not found');
    if (row.status !== 'pending') return row;
    const ts = D.timestamp();
    const resp = await D.call(req.db, e, '/mpesa/stkpushquery/v1/query', { BusinessShortCode: e.c.shortcode, Password: D.password(e.c.shortcode, e.c.passkey || '', ts), Timestamp: ts, CheckoutRequestID: row.checkout_id }, 'stk-query', row.checkout_id);
    const d = resp.data || {};
    if (d.ResultCode !== undefined) {
      const code = String(d.ResultCode);
      // a successful query carries no receipt number: wait for the callback / C2B confirmation to create the receipt
      const st = code === '0' ? 'pending' : code === '1032' ? 'cancelled' : code === '1037' ? 'timeout' : 'failed';
      await req.db.run('UPDATE mpesa_stk SET status=?, result_code=?, result_desc=? WHERE id=?', [st, code, String(d.ResultDesc || '').slice(0, 500), row.id]);
    }
    return req.db.get('SELECT * FROM mpesa_stk WHERE id=?', [row.id]);
  }, SALES_ROLES));

  r.get('/c2b', h(async (req) => {
    const w = ["provider='mpesa'", "kind='c2b'"], a = [];
    if (req.query.status) { w.push('status=?'); a.push(str(req.query.status)); }
    const rows = (await req.db.all(`SELECT * FROM integration_inbox WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT 200`, a)).map(x => {
      let b = {}; try { b = JSON.parse(x.raw); } catch (_) { /* */ }
      return { id: x.id, status: x.status, note: x.note, created_at: x.created_at, trans_id: b.TransID, amount: C.toCents(b.TransAmount || 0), msisdn: b.MSISDN, name: [b.FirstName, b.MiddleName, b.LastName].filter(Boolean).join(' '), bill_ref: b.BillRefNumber, trans_time: b.TransTime };
    });
    return { rows };
  }, VIEW));
  r.post('/c2b/:id/allocate', h(async (req) => {
    const e = await need(req.db);
    const x = await req.db.get("SELECT * FROM integration_inbox WHERE id=? AND provider='mpesa' AND kind='c2b'", [int(req.params.id)]);
    if (!x) throw new HttpError(404, 'Not found');
    if (!['unmatched', 'partial'].includes(x.status)) throw new C.AcctError('This payment is already handled');
    const b = JSON.parse(x.raw);
    const customerId = int(req.body.customer_id), saleId = int(req.body.sale_id);
    if (!customerId && !saleId) throw new C.AcctError('Choose a customer or invoice');
    const sale = saleId ? await req.db.get('SELECT customer_id FROM sales WHERE id=?', [saleId]) : null;
    const already = x.status === 'partial' ? Number(await req.db.val("SELECT COALESCE(SUM(amount),0) FROM payments WHERE ref=? AND kind='receipt'", [b.TransID])) : 0;
    const { ids, remaining } = await receiptsFor(req.db, e.raw || (await IC.getConfig(req.db, 'mpesa')), { customerId: customerId || sale.customer_id, saleId, amount: C.toCents(b.TransAmount) - already, date: D.dateOf(b.TransTime), ref: b.TransID });
    if (!ids.length) throw new C.AcctError('No open invoice to allocate to');
    await IC.markInbox(req.db, x.id, remaining > 0 ? 'partial' : 'processed', `Allocated by ${req.user.username}${remaining > 0 ? `; KES ${C.fmt(remaining)} left` : ''}`, 'payment', ids[0]);
    await C.audit(req.db, req.user.username, 'mpesa.allocate', 'payment', ids[0], { trans_id: b.TransID, receipts: ids });
    return { ok: true, receipts: ids, remaining };
  }, ['admin', 'accountant', 'manager']));
  r.post('/c2b/:id/ignore', h(async (req) => {
    const x = await req.db.run("UPDATE integration_inbox SET status='ignored', note=?, processed_at=? WHERE id=? AND provider='mpesa' AND status IN ('unmatched','partial')", [`Ignored by ${req.user.username}: ${str(req.body.reason)}`, C.now(), int(req.params.id)]);
    if (!x.affectedRows) throw new C.AcctError('Nothing to ignore');
    return { ok: true };
  }, ['admin', 'accountant', 'manager']));

  r.post('/register-urls', h(async (req) => {
    const e = await need(req.db);
    const raw = await IC.getConfig(req.db, 'mpesa');
    const resp = await D.call(req.db, e, '/mpesa/c2b/v2/registerurl', { ShortCode: e.c.shortcode, ResponseType: 'Completed',
      ConfirmationURL: IC.hookUrl(raw.config, 'mpesa', 'c2b-confirmation'), ValidationURL: IC.hookUrl(raw.config, 'mpesa', 'c2b-validation') }, 'register-urls');
    if (D.apiFailed(resp)) throw new C.AcctError(`Registration failed: ${D.apiMessage(resp)}`);
    await C.audit(req.db, req.user.username, 'mpesa.register_urls', 'integration', 'mpesa', {});
    return { ok: true, message: resp.data.ResponseDescription || 'URLs registered' };
  }, ['admin']));

  r.post('/b2c', h(async (req) => {
    const e = await need(req.db);
    const p = await req.db.get('SELECT * FROM payments WHERE id=?', [int(req.body.payment_id)]);
    if (!p) throw new HttpError(404, 'Payment not found');
    if (p.kind === 'receipt') throw new C.AcctError('Only supplier or other payments can be sent');
    if (p.status !== 'posted') throw new C.AcctError('Approve and post the payment before sending it');
    const phone = D.normalisePhone(req.body.phone);
    if (p.amount % 100 !== 0) throw new C.AcctError('M-Pesa payouts must be whole shillings');
    if (await req.db.get("SELECT id FROM mpesa_b2c WHERE payment_id=? AND status IN ('pending','submitted','success')", [p.id])) throw new C.AcctError('This payment has already been sent via M-Pesa');
    const orig = `RF-${p.no}-${crypto.randomBytes(3).toString('hex')}`.slice(0, 40);
    const x = await req.db.run('INSERT INTO mpesa_b2c(originator_id,payment_id,phone,amount,command,status,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)', [orig, p.id, phone, p.amount, 'BusinessPayment', 'pending', req.user.username, C.now()]);
    await IC.enqueue(req.db, { provider: 'mpesa', action: 'b2c', entity: 'payment', entityId: p.id, dedupeKey: `mpesa:b2c:${x.insertId}`, payload: { b2c_id: x.insertId, payment_no: p.no }, createdBy: req.user.username });
    await C.audit(req.db, req.user.username, 'mpesa.b2c.request', 'payment', p.id, { amount: p.amount });
    IC.kick(req.db, 'mpesa');
    return { id: x.insertId, originator_id: orig, status: 'pending' };
  }, OPS));
  r.get('/b2c', h(async (req) => ({ rows: await req.db.all('SELECT b.*, p.no AS payment_no FROM mpesa_b2c b LEFT JOIN payments p ON p.id=b.payment_id ORDER BY b.id DESC LIMIT 200') }), VIEW));

  r.post('/balance', h(async (req) => {
    const e = await need(req.db); const raw = await IC.getConfig(req.db, 'mpesa');
    const resp = await D.call(req.db, e, '/mpesa/accountbalance/v1/query', { Initiator: e.c.initiator_name, SecurityCredential: D.securityCredential(e), CommandID: 'AccountBalance', PartyA: e.c.shortcode, IdentifierType: '4', Remarks: 'Balance query',
      QueueTimeOutURL: IC.hookUrl(raw.config, 'mpesa', 'b2c-timeout'), ResultURL: IC.hookUrl(raw.config, 'mpesa', 'balance-result') }, 'balance');
    if (D.apiFailed(resp)) throw new C.AcctError(`Balance query failed: ${D.apiMessage(resp)}`);
    return { ok: true, message: 'Request accepted; the result arrives in the Inbox' };
  }, ['admin']));
}

async function test(db, cfg) {
  const e = D.effective(cfg);
  const t = await D.getToken(db, e, true);
  return { ok: !!t, message: `Authenticated with Daraja (${cfg.mode})` };
}

// ---------- built-in simulator of Daraja ----------
function mountSim(r, { IC: ic }) {
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});
  const rcpt = () => 'SIM' + crypto.randomBytes(5).toString('hex').toUpperCase();
  r.get('/oauth/v1/generate', (req, res) => {
    if (!/^Basic /.test(req.get('Authorization') || '')) return res.status(400).json({ errorMessage: 'Bad Request: Invalid Authentication passed' });
    res.json({ access_token: 'sim-' + crypto.randomBytes(8).toString('hex'), expires_in: '3599' });
  });
  const authed = (req, res, next) => (/^Bearer sim-/.test(req.get('Authorization') || '') ? next() : res.status(401).json({ errorCode: '404.001.03', errorMessage: 'Invalid Access Token' }));
  r.post('/mpesa/stkpush/v1/processrequest', authed, (req, res) => {
    const b = req.body || {};
    const miss = ['BusinessShortCode', 'Password', 'Timestamp', 'TransactionType', 'Amount', 'PartyA', 'PartyB', 'PhoneNumber', 'CallBackURL', 'AccountReference', 'TransactionDesc'].filter(k => b[k] === undefined || b[k] === '');
    if (miss.length) return res.status(400).json({ requestId: '', errorCode: '400.002.02', errorMessage: `Bad Request - Invalid ${miss[0]}` });
    const checkout = 'ws_CO_' + crypto.randomBytes(8).toString('hex'), merchant = crypto.randomUUID();
    res.json({ MerchantRequestID: merchant, CheckoutRequestID: checkout, ResponseCode: '0', ResponseDescription: 'Success. Request accepted for processing', CustomerMessage: 'Success. Request accepted for processing' });
    setTimeout(() => {
      const cancel = String(b.PhoneNumber).endsWith('0000');
      const cb = cancel
        ? { MerchantRequestID: merchant, CheckoutRequestID: checkout, ResultCode: 1032, ResultDesc: 'Request cancelled by user' }
        : { MerchantRequestID: merchant, CheckoutRequestID: checkout, ResultCode: 0, ResultDesc: 'The service request is processed successfully.',
            CallbackMetadata: { Item: [{ Name: 'Amount', Value: Number(b.Amount) }, { Name: 'MpesaReceiptNumber', Value: rcpt() }, { Name: 'TransactionDate', Value: Number(b.Timestamp) }, { Name: 'PhoneNumber', Value: Number(b.PhoneNumber) }] } };
      post(b.CallBackURL, { Body: { stkCallback: cb } });
    }, Number(process.env.SIM_DELAY_MS || 400));
  });
  r.post('/mpesa/stkpushquery/v1/query', authed, (req, res) => res.json({ ResponseCode: '0', ResponseDescription: 'The service request has been accepted successfully', MerchantRequestID: 'sim', CheckoutRequestID: req.body.CheckoutRequestID, ResultCode: '0', ResultDesc: 'The service request is processed successfully.' }));
  const reg = (req, res) => {
    const b = req.body || {};
    if (!b.ShortCode || !b.ConfirmationURL || !b.ValidationURL) return res.status(400).json({ errorCode: '400.002.02', errorMessage: 'Bad Request - Invalid ConfirmationURL' });
    sims.set(String(b.ShortCode), { confirm: b.ConfirmationURL, validate: b.ValidationURL });
    res.json({ OriginatorCoversationID: crypto.randomUUID(), ResponseCode: '0', ResponseDescription: 'Success' });
  };
  r.post('/mpesa/c2b/v1/registerurl', authed, reg);
  r.post('/mpesa/c2b/v2/registerurl', authed, reg);
  r.post('/mpesa/c2b/v1/simulate', authed, async (req, res) => {
    const b = req.body || {}; const u = sims.get(String(b.ShortCode));
    if (!u) return res.status(400).json({ errorMessage: 'URLs not registered for this shortcode' });
    res.json({ OriginatorCoversationID: crypto.randomUUID(), ResponseCode: '0', ResponseDescription: 'Accept the service request successfully.' });
    const now = require('../../core').now().replace(/\D/g, '');
    const evt = { TransactionType: 'Pay Bill', TransID: rcpt(), TransTime: now, TransAmount: String(b.Amount), BusinessShortCode: String(b.ShortCode), BillRefNumber: b.BillRefNumber || '', InvoiceNumber: '', OrgAccountBalance: '0.00', ThirdPartyTransID: '', MSISDN: String(b.Msisdn || '254708374149'), FirstName: 'John', MiddleName: '', LastName: 'Doe' };
    await post(u.validate, evt); post(u.confirm, evt);
  });
  r.post('/mpesa/b2c/v1/paymentrequest', authed, (req, res) => {
    const b = req.body || {};
    const miss = ['OriginatorConversationID', 'InitiatorName', 'SecurityCredential', 'CommandID', 'Amount', 'PartyA', 'PartyB', 'ResultURL', 'QueueTimeOutURL'].filter(k => b[k] === undefined || b[k] === '');
    if (miss.length) return res.status(400).json({ requestId: '', errorCode: '400.002.02', errorMessage: `Bad Request - Invalid ${miss[0]}` });
    const conv = 'AG_' + crypto.randomBytes(6).toString('hex');
    res.json({ ConversationID: conv, OriginatorConversationID: b.OriginatorConversationID, ResponseCode: '0', ResponseDescription: 'Accept the service request successfully.' });
    setTimeout(() => {
      const fail = Number(b.Amount) % 100 === 13; // amounts ending in 13 simulate a failed payout
      post(b.ResultURL, { Result: { ResultType: 0, ResultCode: fail ? 2001 : 0, ResultDesc: fail ? 'The initiator information is invalid.' : 'The service request is processed successfully.', OriginatorConversationID: b.OriginatorConversationID, ConversationID: conv, TransactionID: rcpt(),
        ResultParameters: { ResultParameter: [{ Key: 'TransactionAmount', Value: Number(b.Amount) }, { Key: 'TransactionReceipt', Value: rcpt() }] } } });
    }, Number(process.env.SIM_DELAY_MS || 400));
  });
  r.post('/mpesa/accountbalance/v1/query', authed, (req, res) => {
    res.json({ OriginatorConversationID: crypto.randomUUID(), ConversationID: 'AG_sim', ResponseCode: '0', ResponseDescription: 'Accept the service request successfully.' });
    setTimeout(() => post(req.body.ResultURL, { Result: { ResultType: 0, ResultCode: 0, ResultDesc: 'The service request is processed successfully.', OriginatorConversationID: 'sim', ConversationID: 'AG_sim', TransactionID: rcpt(), ResultParameters: { ResultParameter: [{ Key: 'AccountBalance', Value: 'Working Account|KES|700000.00|700000.00|0.00|0.00' }] } } }), 300);
  });
}

module.exports = {
  id: 'mpesa', title: 'M-Pesa (Safaricom Daraja)', description: 'Collect customer payments (STK push, paybill/till) into pending receipts, and pay suppliers via B2C.',
  configFields, defaults: { gl_account: '1020', till_or_paybill: 'paybill' },
  baseUrls: { sandbox: 'https://sandbox.safaricom.co.ke', production: 'https://api.safaricom.co.ke' },
  handlers: { b2c: sendB2C }, test, mountApi, mountHooks, mountSim, receiptsFor,
};
