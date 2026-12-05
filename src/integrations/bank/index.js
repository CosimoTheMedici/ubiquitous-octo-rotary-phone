// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
/**
 * Bank integration: statement import (CSV, MT940), matching to the ledger, reconciliation, supplier payment file, and a
 * generic webhook for bank credit/debit alerts.
 *
 * Direct bank APIs (Equity Jenga, KCB Buni, Co-op Open API, Stanbic...) differ per bank and need a signed agreement and
 * credentials. They plug in as a fetchStatement(db, cfg, from, to) -> lines[] adapter that feeds the same importer
 * (importLines below); none is bundled. The working paths today are file import (CSV/MT940) and the webhook.
 */
const crypto = require('crypto');
const C = require('../../core');
const IC = require('../core');
const P = require('./parse');
const { HttpError } = require('../../lib');

const OPS = ['admin', 'accountant', 'manager'];
const VIEW = ['admin', 'accountant', 'manager', 'auditor'];
const configFields = []; // no credentials needed: file import and the alert webhook (URL shown on the integration card)
const addDays = (d, n) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10) + n)).toISOString().slice(0, 10);
const day = d => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86400000;

async function account(db, id) {
  const a = await db.get('SELECT b.*, g.code AS gl_code, g.name AS gl_name FROM bank_accounts b JOIN accounts g ON g.id=b.gl_account_id WHERE b.id=?', [id]);
  if (!a) throw new HttpError(404, 'Bank account not found');
  return a;
}
const lineHash = (acc, l, occ) => crypto.createHash('sha256').update([acc, l.date, l.amount, (l.ref || '').toUpperCase(), (l.description || '').replace(/\s+/g, ' ').toUpperCase(), l.balance ?? '', occ].join('|')).digest('hex');

/** insert lines idempotently: identical lines inside one file get an occurrence index so overlapping statements dedupe correctly */
async function importLines(db, acc, lines, meta) {
  const seen = new Map(); let added = 0, dup = 0;
  const imp = await db.run('INSERT INTO bank_imports(bank_account_id,filename,format,total_lines,new_lines,dup_lines,opening_balance,closing_balance,stmt_from,stmt_to,imported_by,created_at) VALUES(?,?,?,?,0,0,?,?,?,?,?,?)',
    [acc.id, (meta.filename || '').slice(0, 255), meta.format, lines.length, meta.opening ?? null, meta.closing ?? null, lines.length ? lines.reduce((m, l) => (l.date < m ? l.date : m), '9999') : null, lines.length ? lines.reduce((m, l) => (l.date > m ? l.date : m), '0000') : null, meta.user, C.now()]);
  for (const l of lines) {
    const key = [l.date, l.amount, l.ref, l.description, l.balance].join('|'); const occ = seen.get(key) || 0; seen.set(key, occ + 1);
    const r = await db.run('INSERT IGNORE INTO bank_statement_lines(bank_account_id,import_id,txn_date,value_date,ref,description,amount,balance,line_hash,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      [acc.id, imp.insertId, l.date, l.value_date || l.date, (l.ref || '').slice(0, 128), l.description || '', l.amount, l.balance ?? null, lineHash(acc.id, l, occ), 'unmatched', C.now()]);
    if (r.affectedRows) added++; else dup++;
  }
  await db.run('UPDATE bank_imports SET new_lines=?, dup_lines=? WHERE id=?', [added, dup, imp.insertId]);
  return { import_id: imp.insertId, total: lines.length, added, duplicates: dup };
}

/** ledger payments on this bank's GL account that are not yet linked to a statement line */
async function freePayments(db, acc, from, to) {
  return db.all(`SELECT p.*, COALESCE(c.name, s.name) AS party FROM payments p LEFT JOIN customers c ON c.id=p.customer_id LEFT JOIN suppliers s ON s.id=p.supplier_id
    WHERE p.status='posted' AND p.bank_account_id=? AND p.date BETWEEN ? AND ?
      AND NOT EXISTS (SELECT 1 FROM bank_statement_lines l WHERE l.match_type='payment' AND l.match_id=p.id AND l.status='matched')`, [acc.gl_account_id, from, to]);
}
const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
/** score a payment against a statement line: exact amount is required; reference/number hits and date proximity rank candidates */
function score(l, p) {
  const sign = p.kind === 'receipt' ? 1 : -1;
  if (sign * p.amount !== l.amount) return -1;
  const gap = Math.abs(day(l.txn_date) - day(p.date)); if (gap > 5) return -1;
  const hay = norm(l.ref + ' ' + l.description);
  let s = 10 - gap;
  for (const k of [p.ref, p.no]) { const n = norm(k); if (n.length >= 4 && hay.includes(n)) s += 50; }
  return s;
}
async function autoMatch(db, acc, user) {
  const lines = await db.all("SELECT * FROM bank_statement_lines WHERE bank_account_id=? AND status='unmatched' ORDER BY txn_date, id", [acc.id]);
  let matched = 0;
  if (!lines.length) return { matched, remaining: 0 };
  const from = lines.reduce((m, l) => (l.txn_date < m ? l.txn_date : m), '9999-12-31'), to = lines.reduce((m, l) => (l.txn_date > m ? l.txn_date : m), '0000-01-01');
  const pool = await freePayments(db, acc, addDays(from, -7), addDays(to, 7));
  const taken = new Set();
  for (const l of lines) {
    const cands = pool.filter(p => !taken.has(p.id)).map(p => [score(l, p), p]).filter(x => x[0] >= 0).sort((a, b) => b[0] - a[0]);
    if (!cands.length) continue;
    // accept when there is a clear winner: a reference hit, or a single candidate
    if (cands.length > 1 && cands[0][0] === cands[1][0] && cands[0][0] < 50) continue;
    const p = cands[0][1]; taken.add(p.id);
    await db.run("UPDATE bank_statement_lines SET status='matched', match_type='payment', match_id=?, note=? WHERE id=? AND status='unmatched'", [p.id, `Auto-matched to ${p.no}${user ? ' by ' + user : ''}`, l.id]);
    matched++;
  }
  return { matched, remaining: lines.length - matched };
}

function csvEscape(v) { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }

function mountApi(r, H) {
  const { h, str, int } = H;
  const S = () => require('../../services');

  r.get('/accounts', h(async (req) => ({ rows: await req.db.all(`SELECT b.*, g.code AS gl_code, g.name AS gl_name,
      (SELECT COUNT(*) FROM bank_statement_lines l WHERE l.bank_account_id=b.id AND l.status='unmatched') AS unmatched FROM bank_accounts b JOIN accounts g ON g.id=b.gl_account_id ORDER BY b.id`),
    gl_options: await req.db.all("SELECT id, code, name FROM accounts WHERE type='asset' AND cf='cash' AND active=1 ORDER BY code") }), VIEW));
  const saveAcc = async (req, id) => {
    const b = req.body || {};
    if (!str(b.name) || !b.gl_account_id) throw new C.AcctError('Name and ledger account are required');
    if (!await req.db.get("SELECT id FROM accounts WHERE id=? AND type='asset'", [int(b.gl_account_id)])) throw new C.AcctError('Choose an asset ledger account');
    const vals = [str(b.name), str(b.bank), str(b.account_no), str(b.currency) || 'KES', int(b.gl_account_id), b.active === false ? 0 : 1];
    if (id) { await req.db.run('UPDATE bank_accounts SET name=?, bank=?, account_no=?, currency=?, gl_account_id=?, active=? WHERE id=?', [...vals, id]); return id; }
    return (await req.db.run('INSERT INTO bank_accounts(name,bank,account_no,currency,gl_account_id,active) VALUES(?,?,?,?,?,?)', vals)).insertId;
  };
  r.post('/accounts', h(async (req) => ({ id: await saveAcc(req, null) }), OPS));
  r.put('/accounts/:id', h(async (req) => ({ id: await saveAcc(req, int(req.params.id)) }), OPS));

  r.post('/import', h(async (req) => {
    const b = req.body || {}; const acc = await account(req.db, int(b.bank_account_id));
    const fmt = str(b.format || acc.format || 'csv').toLowerCase();
    if (!b.content || String(b.content).length > 5e6) throw new C.AcctError('Statement content is missing or too large (5 MB limit)');
    const parsed = fmt === 'mt940' ? P.parseMt940(b.content) : P.parseCsv(b.content, b.mapping || {});
    if (parsed.account && acc.account_no && !String(parsed.account).includes(acc.account_no.replace(/\D/g, '').slice(-6))) throw new C.AcctError(`The statement is for account ${parsed.account}, not ${acc.account_no}`);
    const closing = parsed.closing ? parsed.closing.cents : (parsed.lines.length && parsed.lines[parsed.lines.length - 1].balance != null ? parsed.lines[parsed.lines.length - 1].balance : null);
    const first = parsed.lines[0];
    const opening = parsed.opening ? parsed.opening.cents : (first && first.balance != null ? first.balance - first.amount : null);
    const res = await importLines(req.db, acc, parsed.lines, { filename: b.filename, format: fmt, opening, closing, user: req.user.username });
    const am = b.auto_match === false ? null : await autoMatch(req.db, acc, req.user.username);
    await C.audit(req.db, req.user.username, 'bank.import', 'bank_account', acc.id, { ...res, file: b.filename });
    return { ...res, warnings: parsed.warnings, opening, closing, auto_match: am };
  }, OPS));

  r.get('/lines', h(async (req) => {
    const w = ['l.bank_account_id=?'], a = [int(req.query.bank_account_id)];
    if (req.query.status) { w.push('l.status=?'); a.push(str(req.query.status)); }
    if (req.query.from) { w.push('l.txn_date>=?'); a.push(str(req.query.from)); }
    if (req.query.to) { w.push('l.txn_date<=?'); a.push(str(req.query.to)); }
    return { rows: await req.db.all(`SELECT l.*, p.no AS payment_no, p.status AS payment_status FROM bank_statement_lines l LEFT JOIN payments p ON l.match_type='payment' AND p.id=l.match_id WHERE ${w.join(' AND ')} ORDER BY l.txn_date DESC, l.id DESC LIMIT 1000`, a) };
  }, VIEW));
  r.get('/lines/:id/candidates', h(async (req) => {
    const l = await req.db.get('SELECT * FROM bank_statement_lines WHERE id=?', [int(req.params.id)]);
    if (!l) throw new HttpError(404, 'Not found');
    const acc = await account(req.db, l.bank_account_id);
    const pool = await freePayments(req.db, acc, '2000-01-01', '2999-12-31');
    return { rows: pool.map(p => ({ ...p, _score: score(l, p) })).filter(p => Math.sign(p.kind === 'receipt' ? 1 : -1) * p.amount === l.amount || Math.abs(day(l.txn_date) - day(p.date)) <= 10).sort((a, b) => b._score - a._score).slice(0, 25) };
  }, OPS));

  r.post('/auto-match', h(async (req) => {
    const acc = await account(req.db, int(req.body.bank_account_id));
    const res = await autoMatch(req.db, acc, req.user.username);
    await C.audit(req.db, req.user.username, 'bank.automatch', 'bank_account', acc.id, res);
    return res;
  }, OPS));
  r.post('/lines/:id/match', h(async (req) => {
    const l = await req.db.get('SELECT * FROM bank_statement_lines WHERE id=?', [int(req.params.id)]);
    if (!l || l.status !== 'unmatched') throw new C.AcctError('Line is not waiting to be matched');
    const acc = await account(req.db, l.bank_account_id); const type = str(req.body.type), id = int(req.body.id);
    if (type === 'payment') {
      const p = await req.db.get("SELECT * FROM payments WHERE id=? AND status='posted' AND bank_account_id=?", [id, acc.gl_account_id]);
      if (!p) throw new C.AcctError('Payment not found on this bank\'s ledger account');
      if ((p.kind === 'receipt' ? 1 : -1) * p.amount !== l.amount) throw new C.AcctError('Amount differs from the statement line');
      if (await req.db.get("SELECT id FROM bank_statement_lines WHERE match_type='payment' AND match_id=? AND status='matched'", [id])) throw new C.AcctError('Payment is already matched to another line');
    } else if (type === 'journal') {
      const net = Number(await req.db.val('SELECT COALESCE(SUM(debit-credit),0) FROM journal_lines WHERE journal_id=? AND account_id=?', [id, acc.gl_account_id]));
      if (net !== l.amount) throw new C.AcctError('The journal\'s effect on this bank account differs from the statement line');
    } else throw new C.AcctError('type must be payment or journal');
    await req.db.run("UPDATE bank_statement_lines SET status='matched', match_type=?, match_id=?, note=? WHERE id=?", [type, id, `Matched by ${req.user.username}`, l.id]);
    await C.audit(req.db, req.user.username, 'bank.match', 'bank_line', l.id, { type, id });
    return { ok: true };
  }, OPS));
  r.post('/lines/:id/unmatch', h(async (req) => {
    const x = await req.db.run("UPDATE bank_statement_lines SET status='unmatched', match_type=NULL, match_id=NULL, note=? WHERE id=? AND status IN ('matched','ignored')", [`Unmatched by ${req.user.username}`, int(req.params.id)]);
    if (!x.affectedRows) throw new C.AcctError('Nothing to unmatch');
    await C.audit(req.db, req.user.username, 'bank.unmatch', 'bank_line', req.params.id, {});
    return { ok: true };
  }, OPS));
  r.post('/lines/:id/ignore', h(async (req) => {
    if (!str(req.body.reason)) throw new C.AcctError('Give a reason for ignoring a statement line');
    const x = await req.db.run("UPDATE bank_statement_lines SET status='ignored', note=? WHERE id=? AND status='unmatched'", [`Ignored by ${req.user.username}: ${str(req.body.reason)}`, int(req.params.id)]);
    if (!x.affectedRows) throw new C.AcctError('Line is not unmatched');
    await C.audit(req.db, req.user.username, 'bank.ignore', 'bank_line', req.params.id, { reason: str(req.body.reason) });
    return { ok: true };
  }, OPS));

  // create a PENDING document from an unmatched statement line (maker = this user; a different checker must approve)
  r.post('/lines/:id/create-receipt', h(async (req) => {
    const l = await req.db.get("SELECT * FROM bank_statement_lines WHERE id=? AND status='unmatched'", [int(req.params.id)]);
    if (!l || l.amount <= 0) throw new C.AcctError('Choose an unmatched credit line');
    const acc = await account(req.db, l.bank_account_id);
    const mp = require('../mpesa');
    const { ids, remaining } = await mp.receiptsFor(req.db, { config: { gl_account: acc.gl_code } }, { customerId: int(req.body.customer_id), saleId: int(req.body.sale_id), amount: l.amount, date: l.txn_date, ref: (l.ref || `BANK-${l.id}`).slice(0, 64), maker: req.user });
    if (!ids.length) throw new C.AcctError('The customer has no open invoice to allocate to');
    await req.db.run("UPDATE bank_statement_lines SET status='matched', match_type='payment', match_id=?, note=? WHERE id=?", [ids[0], `Receipt(s) ${ids.join(',')} created by ${req.user.username}, awaiting approval${remaining ? `; KES ${C.fmt(remaining)} unallocated` : ''}`, l.id]);
    return { receipts: ids, remaining };
  }, ['admin', 'clerk', 'accountant', 'manager']));
  r.post('/lines/:id/create-payment', h(async (req) => {
    const l = await req.db.get("SELECT * FROM bank_statement_lines WHERE id=? AND status='unmatched'", [int(req.params.id)]);
    if (!l || l.amount >= 0) throw new C.AcctError('Choose an unmatched debit line');
    const acc = await account(req.db, l.bank_account_id);
    const SV = S(); const amt = -l.amount; const ref = (l.ref || `BANK-${l.id}`).slice(0, 64);
    const id = req.body.bill_id
      ? await SV.createPayment(req.db, req.user, 'supplier', l.txn_date, int(req.body.supplier_id), int(req.body.bill_id), null, acc.gl_code, amt, ref)
      : await SV.createPayment(req.db, req.user, 'other', l.txn_date, null, null, int(req.body.account_id), acc.gl_code, amt, ref);
    await req.db.run("UPDATE bank_statement_lines SET status='matched', match_type='payment', match_id=?, note=? WHERE id=?", [id, `Payment created by ${req.user.username}, awaiting approval`, l.id]);
    return { payment_id: id };
  }, ['admin', 'clerk', 'accountant', 'manager']));

  r.get('/reconciliation', h(async (req) => {
    const acc = await account(req.db, int(req.query.bank_account_id));
    const asof = str(req.query.asof) || C.today();
    const gl = Number(await req.db.val('SELECT COALESCE(SUM(l.debit-l.credit),0) FROM journal_lines l JOIN journals j ON j.id=l.journal_id WHERE l.account_id=? AND j.date<=?', [acc.gl_account_id, asof]));
    const lastLine = await req.db.get('SELECT balance, txn_date FROM bank_statement_lines WHERE bank_account_id=? AND txn_date<=? AND balance IS NOT NULL ORDER BY txn_date DESC, id DESC LIMIT 1', [acc.id, asof]);
    const lastImp = await req.db.get('SELECT closing_balance, stmt_to FROM bank_imports WHERE bank_account_id=? AND closing_balance IS NOT NULL AND stmt_to<=? ORDER BY stmt_to DESC, id DESC LIMIT 1', [acc.id, asof]);
    const stmtBal = lastLine ? Number(lastLine.balance) : lastImp ? Number(lastImp.closing_balance) : null;
    const first = await req.db.val('SELECT MIN(txn_date) FROM bank_statement_lines WHERE bank_account_id=?', [acc.id]);
    const unStmt = await req.db.all("SELECT id, txn_date, ref, description, amount FROM bank_statement_lines WHERE bank_account_id=? AND status='unmatched' AND txn_date<=? ORDER BY txn_date", [acc.id, asof]);
    const ledger = first ? await freePayments(req.db, acc, first, asof) : [];
    const jr = first ? await req.db.all(`SELECT j.id, j.no, j.date, j.memo, SUM(l.debit-l.credit) AS amount FROM journal_lines l JOIN journals j ON j.id=l.journal_id
      WHERE l.account_id=? AND j.date BETWEEN ? AND ? AND (j.source_type<>'payment' OR j.source_type IS NULL)
        AND NOT EXISTS (SELECT 1 FROM bank_statement_lines s WHERE s.match_type='journal' AND s.match_id=j.id AND s.status='matched')
      GROUP BY j.id, j.no, j.date, j.memo` + ' HAVING amount<>0', [acc.gl_account_id, first, asof]) : [];
    const ledgerItems = [
      ...ledger.map(p => ({ kind: p.kind === 'receipt' ? 'Receipt not on statement' : 'Payment not on statement', no: p.no, date: p.date, party: p.party, amount: (p.kind === 'receipt' ? 1 : -1) * p.amount })),
      ...jr.map(j => ({ kind: 'Journal not on statement', no: `J${j.no}`, date: j.date, party: j.memo, amount: Number(j.amount) })),
    ];
    const L = ledgerItems.reduce((s, x) => s + x.amount, 0), U = unStmt.reduce((s, x) => s + x.amount, 0);
    const difference = stmtBal === null ? null : gl - stmtBal - (L - U);
    return { account: { id: acc.id, name: acc.name, bank: acc.bank, account_no: acc.account_no, gl_code: acc.gl_code }, asof, from: first, gl_balance: gl, statement_balance: stmtBal, statement_balance_date: lastLine ? lastLine.txn_date : lastImp ? lastImp.stmt_to : null,
      ledger_unmatched: ledgerItems, ledger_unmatched_net: L, statement_unmatched: unStmt, statement_unmatched_net: U, difference,
      note: 'Difference = GL balance - statement balance - (items in the ledger but not on the statement) + (items on the statement but not in the ledger). Zero means every balance difference is explained; a non-zero value usually means the opening balances differ.' };
  }, VIEW));

  r.get('/payment-file', h(async (req, res) => {
    const acc = await account(req.db, int(req.query.bank_account_id));
    const from = str(req.query.from) || '1900-01-01', to = str(req.query.to) || C.today();
    const rows = await req.db.all("SELECT p.no, p.date, p.amount, p.ref, s.code, s.name FROM payments p JOIN suppliers s ON s.id=p.supplier_id WHERE p.kind='supplier' AND p.status='posted' AND p.bank_account_id=? AND p.date BETWEEN ? AND ? ORDER BY p.date, p.id", [acc.gl_account_id, from, to]);
    const total = rows.reduce((s, x) => s + Number(x.amount), 0);
    const out = ['Payment no,Date,Supplier code,Beneficiary,Amount (KES),Reference', ...rows.map(x => [x.no, x.date, x.code, x.name, (x.amount / 100).toFixed(2), x.ref].map(csvEscape).join(',')), `TOTAL,,,${rows.length} payments,${(total / 100).toFixed(2)},`].join('\r\n') + '\r\n';
    await C.audit(req.db, req.user.username, 'bank.payment_file', 'bank_account', acc.id, { count: rows.length, total });
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="payments-${acc.id}-${to}.csv"` }).send(out);
  }, OPS));
}

function mountHooks(r, { hookRoute }) {
  r.post('/credit-notification', hookRoute(async (db, cfg, req) => {
    const b = req.body || {};
    const acc = b.account_no ? await db.get('SELECT * FROM bank_accounts WHERE account_no=? AND active=1', [String(b.account_no)]) : null;
    const id = b.id || b.transaction_id || b.reference;
    if (!acc || !id || !b.amount) return { ok: false, error: 'unknown account, id or amount' };
    const inb = await IC.recordInbox(db, { provider: 'bank', eventId: `BANK:${acc.id}:${id}`, kind: 'alert', raw: b });
    if (inb.duplicate) return { ok: true, duplicate: true };
    const isDebit = String(b.type || 'credit').toLowerCase().startsWith('d');
    const amt = (isDebit ? -1 : 1) * Math.abs(C.toCents(b.amount));
    await importLines(db, acc, [{ date: P.parseDate(b.date) || C.today(), ref: String(b.reference || id), description: String(b.description || ''), amount: amt, balance: b.balance != null ? C.toCents(b.balance) : null }], { filename: 'webhook', format: 'webhook', user: 'webhook' });
    await IC.markInbox(db, inb.id, 'processed', 'Statement line added');
    await autoMatch(db, await account(db, acc.id), null);
    return { ok: true };
  }, { okBody: { ok: true } }));
}

function mountSim(r) {
  r.get('/statement', (req, res) => res.json({ lines: [] }));
}

module.exports = {
  id: 'bank', title: 'Banks (statements and reconciliation)', description: 'Import bank statements (CSV or MT940), match them to the ledger, reconcile, and export supplier payment files. Bank alerts can arrive by webhook.',
  configFields, defaults: {}, baseUrls: {}, handlers: {}, mountApi, mountHooks, mountSim, importLines, autoMatch,
};
