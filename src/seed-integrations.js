// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
/**
 * Practice data for the Integrations area (M-Pesa, KRA eTIMS, bank reconciliation, webhooks, API keys).
 * Run AFTER `npm run seed` with the server running in simulator mode:
 *   BASE=http://127.0.0.1:4000 node src/seed-integrations.js
 * Everything here is fictitious and goes through the same API the screens use.
 */
require('dotenv').config({ quiet: true });
const core = require('./core');
const IC = require('./integrations/core');
const seed = require('./seed');
const BASE = "https://ubiquitous-octo-rotary-phone.onrender.com" || 'http://127.0.0.1:4000';
const sleep = ms => new Promise(r => setTimeout(r, ms));

class Client {
  constructor() { this.cookie = ''; this.csrf = ''; }
  async req(method, url, body, headers = {}) {
    const h = { 'Content-Type': 'application/json', ...headers };
    if (this.cookie) h.Cookie = this.cookie;
    if (this.csrf && method !== 'GET') h['X-CSRF-Token'] = this.csrf;
    const r = await fetch(BASE + url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
    if (sc.length) this.cookie = sc.map(c => c.split(';')[0]).join('; ');
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (_) { /* */ }
    return { status: r.status, json, text };
  }
  get(u) { return this.req('GET', u); }
  post(u, b) { return this.req('POST', u, b || {}); }
  put(u, b) { return this.req('PUT', u, b || {}); }
  async login(u) { const r = await this.post('/api/login', { username: u, password: seed.PW }); if (r.status !== 200) throw new Error(`login ${u}: ${r.text}`); this.csrf = r.json.csrf; return this; }
}
const ok = (r, what) => { if (r.status !== 200) throw new Error(`${what}: ${r.status} ${r.text}`); return r.json; };
const say = m => console.log('  ' + m);
const q = (sql, a) => core.withDb(db => db.all(sql, a));

async function main() {
  const [admin, clerk, acct, mgr] = await Promise.all(['admin', 'clerk1', 'acct1', 'mgr1'].map(u => new Client().login(u)));
  console.log('Integrations demo data ->', BASE);

  // ---- 1. switch the four providers on (simulator mode: nothing leaves this machine)
  ok(await admin.put('/api/integrations/mpesa', { mode: 'simulator', enabled: true, config: { shortcode: '174379', gl_account: '1020' } }), 'mpesa cfg');
  ok(await admin.put('/api/integrations/etims', { mode: 'simulator', enabled: true, config: { auto_submit: false } }), 'etims cfg');
  ok(await admin.put('/api/integrations/bank', { mode: 'production', enabled: true, config: {} }), 'bank cfg');
  ok(await admin.put('/api/integrations/webhooks', { mode: 'production', enabled: true, config: {} }), 'webhooks cfg');
  say('providers configured (M-Pesa and eTIMS in simulator mode)');

  // ---- 2. KRA eTIMS: init, register items, report most posted invoices, leave a few pending for practice
  ok(await admin.post('/api/integrations/etims/init'), 'etims init');
  ok(await acct.post('/api/integrations/etims/sync-items'), 'sync items');
  const posted = await q("SELECT id, no FROM sales WHERE status='posted' ORDER BY date, id");
  const keep = posted.slice(-6).map(s => s.id);            // newest six stay unreported = practice "NOT REPORTED" queue
  let sent = 0;
  for (const s of posted) {
    if (keep.includes(s.id)) continue;
    const r = await acct.post('/api/integrations/etims/submit', { doc_type: 'sale', doc_id: s.id });
    if (r.status === 200) sent++;
  }
  say(`eTIMS: ${sent} invoices queued for KRA, ${keep.length} left pending for practice`);
  //ok(await admin.put('/api/integrations/etims', { config: { auto_submit: true } }), 'etims auto');
  ok(await admin.put('/api/integrations/etims', { 
  mode: 'simulator', 
  enabled: true, 
  config: { 
    auto_submit: false,
    tin: 'P000000000A', 
    device_serial: 'SIM-DEVICE-001', 
    bhf_id: '00' 
  } 
}), 'etims cfg');
  // a failing KRA gateway: three 503s show retry/backoff in the outbox before the invoice finally goes through
  await fetch(`${BASE}/sim/etims/_fail`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ n: 3 }) });
  await acct.post('/api/integrations/etims/submit', { doc_type: 'sale', doc_id: keep[0] });

  // ---- 3. M-Pesa: STK pushes, paybill (C2B) payments, supplier payouts (B2C)
  ok(await admin.post('/api/integrations/mpesa/register-urls'), 'register urls');
  const open = await q(`SELECT s.id, s.no, s.customer_id, s.total - COALESCE((SELECT SUM(amount) FROM payments p WHERE p.kind='receipt' AND p.doc_id=s.id AND p.status IN ('posted','pending')),0) AS open_amt
                        FROM sales s WHERE s.status='posted' HAVING open_amt > 100000 ORDER BY s.date DESC, s.id DESC LIMIT 12`);
  const phones = ['0712345678', '0722111222', '0733456789', '254700000000', '0745001002'];   // ...0000 = customer cancels
  const stkIds = [];
  for (let i = 0; i < 5 && i < open.length; i++) {
    const amt = Math.floor(open[i].open_amt / 100 / (i % 2 ? 3 : 2));
    const r = await clerk.post('/api/integrations/mpesa/stk', { sale_id: open[i].id, phone: phones[i], amount: amt });
    if (r.status === 200) stkIds.push(r.json.id);
  }
  await sleep(2500);
  // checker approves the first two receipts; the rest stay PENDING for practice
  const pend = await q("SELECT id FROM payments WHERE status='pending' AND created_by='integration' AND kind='receipt' ORDER BY id");
  for (const p of pend.slice(0, 2)) await acct.post(`/api/docs/payment/${p.id}/approve`);
  say(`M-Pesa STK: ${stkIds.length} requests (1 cancelled by customer); ${pend.length} pending receipts, 2 approved`);
  console.log("here2")

  const sim = (ref, amt, msisdn = '254711000111', name = 'JANE') => fetch(`${BASE}/sim/mpesa/mpesa/c2b/v1/simulate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sim-x' },
    body: JSON.stringify({ ShortCode: '174379', CommandID: 'CustomerPayBillOnline', Amount: amt, Msisdn: msisdn, BillRefNumber: ref, FirstName: name }) });
  const c2b = open.slice(5, 8);
  for (let i = 0; i < c2b.length; i++) await sim(c2b[i].no, Math.min(Math.floor(c2b[i].open_amt / 100), 25000 * (i + 1)), `25471100${i}00${i}`);
  await sim('PAID BY MAMA M', 12500, '254711888999', 'MAMA');     // unknown reference -> unallocated
  await sim('NO-SUCH-INVOICE', 4800, '254799123123', 'PETER');    // unknown reference -> stays unallocated
  await sleep(2500);
  const un = await acct.get('/api/integrations/mpesa/c2b?status=unmatched');
  if (un.json && un.json.rows && un.json.rows[0] && open[8]) {
    await acct.post(`/api/integrations/mpesa/c2b/${un.json.rows[0].id}/allocate`, { customer_id: open[8].customer_id, sale_id: open[8].id });
  }
  say('M-Pesa paybill: 3 auto-matched by invoice number, 1 allocated manually, 1 left unallocated');
  console.log("here3")

  const pays = await q("SELECT id FROM payments WHERE kind='supplier' AND status='posted' AND MOD(amount,100)=0 ORDER BY id DESC LIMIT 3");
  for (const p of pays.slice(0, 2)) await mgr.post('/api/integrations/mpesa/b2c', { payment_id: p.id, phone: '0722000111' });
  await sleep(2500);
  say(`M-Pesa B2C: ${Math.min(2, pays.length)} supplier payouts sent`);

  // ---- 4. bank: statement for Aug-Oct built from the ledger, with realistic differences
  const ba = (await acct.get('/api/integrations/bank/accounts')).json.rows[0];
  const lines = await q(`SELECT j.date, j.memo, j.no, l.debit, l.credit FROM journal_lines l JOIN journals j ON j.id=l.journal_id
                         JOIN accounts a ON a.id=l.account_id WHERE a.code='1010' AND j.date <= '2026-10-31' ORDER BY j.date, j.id`);
  const rows = [];
  lines.forEach((l, i) => {
    if (i % 11 === 7) return;                                   // cheque not yet presented / deposit in transit
    const dep = Number(l.debit), wd = Number(l.credit);
    const d = new Date(l.date + 'T00:00:00Z'); if (i % 6 === 0) d.setUTCDate(d.getUTCDate() + 1);
    const amt = n => (n / 100).toFixed(2);
    rows.push([d.toISOString().slice(0, 10), (l.memo || 'Transaction').replace(/,/g, ' ').slice(0, 40), l.no, wd ? amt(wd) : '', dep ? amt(dep) : '', '']);
  });
  for (const [d, desc, ref, fee] of [['2026-08-31', 'MONTHLY LEDGER FEE', 'FEE-AUG', '1500.00'], ['2026-09-30', 'MONTHLY LEDGER FEE', 'FEE-SEP', '1500.00'],
    ['2026-10-31', 'MONTHLY LEDGER FEE', 'FEE-OCT', '1500.00'], ['2026-10-31', 'LOAN INTEREST', 'INT-OCT', '168750.00']]) rows.push([d, desc, ref, fee, '', '']);
  rows.push(['2026-10-21', 'DIRECT CREDIT UNKNOWN SENDER', 'DC-7781', '', '25000.00', '']);
  rows.sort((a, b) => a[0].localeCompare(b[0]));
  const csv = 'Date,Description,Reference,Debit,Credit,Balance\n' + rows.map(r => r.join(',')).join('\n');
  const imp = ok(await acct.post('/api/integrations/bank/import', { bank_account_id: ba.id, format: 'csv', filename: 'statement_aug_oct_2026.csv', content: csv }), 'bank import');
  say(`bank: imported ${imp.added} lines, auto-matched ${imp.auto_match && imp.auto_match.matched}`);
  const un2 = (await acct.get(`/api/integrations/bank/lines?bank_account_id=${ba.id}&status=unmatched`)).json.rows;
  const chg = un2.find(l => /FEE-AUG/.test(l.ref || ''));
  const bankExp = await q("SELECT id FROM accounts WHERE code='6900' OR name LIKE '%Bank charges%' LIMIT 1");
  if (chg && bankExp[0]) {
    const r = await clerk.post(`/api/integrations/bank/lines/${chg.id}/create-payment`, { account_id: bankExp[0].id });
    if (r.status === 200) await acct.post(`/api/docs/payment/${r.json.payment_id}/approve`);
  }
  const dc = un2.find(l => /DC-7781/.test(l.ref || ''));
  if (dc) await acct.post(`/api/integrations/bank/lines/${dc.id}/ignore`, { reason: 'Training example: sender to be identified' });
  say('bank: one fee booked from a statement line, one line ignored, others left to match');

  // ---- 5. outbound webhooks to the built-in practice receiver + a read-only API key
  const sub = await admin.post('/api/integrations/webhooks/subscriptions', { name: 'Practice receiver (BI dashboard)', url: `${BASE}/sim/sink`, events: ['*'] });
  if (sub.status === 200 && sub.json.id) await admin.post(`/api/integrations/webhooks/subscriptions/${sub.json.id}/test`);
  const key = await admin.post('/api/integrations/webhooks/api-keys', { name: 'Practice BI key' });
  say('webhooks: practice receiver subscribed; API key created' + (key.json && key.json.key ? ` (key shown once: ${key.json.key})` : ''));
  // ensure a few more events flow: approve nothing new, just let the worker drain
  await IC.processOutbox({}).catch(() => {});
  await sleep(1500);
  const n = await q('SELECT (SELECT COUNT(*) FROM etims_documents) e, (SELECT COUNT(*) FROM mpesa_stk) s, (SELECT COUNT(*) FROM mpesa_b2c) b, (SELECT COUNT(*) FROM bank_statement_lines) l, (SELECT COUNT(*) FROM integration_log) g');
  console.log('Done:', JSON.stringify(n[0]));
}
main().then(() => core.closePool()).catch(e => { console.error('FAILED', e.message); process.exit(1); });
