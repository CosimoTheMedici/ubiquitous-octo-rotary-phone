// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
/**
 * Self-audit engine: continuous control testing for internal audit (19 tests).
 * Each test is independent, read-only and returns exceptions as [ref, message, severity?].
 * Findings persist (audit_findings) with a workflow: open -> responded -> closed (auditor sign-off);
 * a finding whose condition disappears is marked 'cleared'. Every run records ledger and log
 * head hashes ("seals") so later runs can prove earlier history was not rewritten.
 */
const core = require('./core');
const { AcctError, SoDError, fmt, stock, mul, pctOf, setting, moneySetting, tx, now, today, journalHash, logHash, audit, toCents } = core;
const S = require('./services');
const R = require('./reports');

const TESTS = [];
function test(code, name, area, desc, sev, fn) { TESTS.push({ code, name, area, desc, sev, fn }); }

const num = Number;
const pd = s => { const [y, m, d] = s.slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, d); };
const DAY = 86400000;
const daysBetween = (a, b) => Math.round((pd(a) - pd(b)) / DAY);
const tsMs = s => { const [d, t = '00:00:00'] = s.split(' '); const [y, m, dd] = d.split('-').map(Number); const [hh, mi, ss] = t.split(':').map(Number); return Date.UTC(y, m - 1, dd, hh, mi, ss || 0); };
const sumOf = (a, f) => a.reduce((s, x) => s + f(x), 0);
const sortedKeys = o => Object.keys(o);

async function* docs(db) {
  for (const [kind, tbl] of Object.entries(S.TABLES)) {
    for (const r of await db.all(`SELECT * FROM ${tbl}`)) yield [kind, tbl, r];
  }
}

// ===================== chain verification (shared by A02 and the API) =====================
async function verifyChains(db) {
  const issues = [];
  let prev = 'GENESIS';
  const jh = [];
  const journals = await db.all('SELECT * FROM journals ORDER BY id');
  const jl = await db.all('SELECT l.journal_id, a.code, l.debit, l.credit FROM journal_lines l JOIN accounts a ON a.id=l.account_id ORDER BY l.journal_id, l.line_no');
  const byJ = new Map();
  for (const l of jl) { if (!byJ.has(l.journal_id)) byJ.set(l.journal_id, []); byJ.get(l.journal_id).push([l.code, num(l.debit), num(l.credit)]); }
  for (const j of journals) {
    let h = journalHash(prev, j.no, j.date, j.memo, j.source_type, j.source_id, j.created_by, j.approved_by, j.reverses, byJ.get(j.id) || []);
    if (j.prev_hash !== prev || j.hash !== h) {
      issues.push([`journal ${j.no}`, 'Journal content or chain link does not match its hash: record altered after posting', 'High']);
      h = j.hash;
    }
    jh.push(h); prev = h;
  }
  prev = 'GENESIS';
  const lh = [];
  for (const r of await db.all('SELECT * FROM audit_log ORDER BY id')) {
    let h = logHash(prev, r.ts, r.usr, r.action, r.entity, r.entity_id, r.detail);
    if (r.prev_hash !== prev || r.hash !== h) {
      issues.push([`audit_log ${r.id}`, 'Audit log entry altered or removed (chain broken)', 'High']);
      h = r.hash;
    }
    lh.push(h); prev = h;
  }
  const n = lh.length;
  for (const ar of await db.all('SELECT * FROM audit_runs ORDER BY id')) {
    if (ar.journal_count && (jh.length < ar.journal_count || jh[ar.journal_count - 1] !== ar.journal_head)) {
      issues.push([`seal run ${ar.id}`, `Ledger history sealed at audit run ${ar.id} (${ar.journal_count} journals) no longer matches: history rewritten or truncated`, 'High']);
    }
    if (ar.log_count && (n < ar.log_count || lh[ar.log_count - 1] !== ar.log_head)) {
      issues.push([`seal run ${ar.id} log`, `Audit log sealed at run ${ar.id} no longer matches: history rewritten or truncated`, 'High']);
    }
  }
  return { ok: issues.length === 0, journals: jh.length, log_entries: n, journal_head: jh[jh.length - 1] || null, log_head: lh[lh.length - 1] || null, issues };
}

// ===================== Integrity of the books =====================
test('A01', 'Ledger balances', 'Integrity', 'Total debits = total credits overall and in every journal; financial statements balance; cash flow reconciles.', 'High', async db => {
  const out = [];
  const r = await db.get('SELECT COALESCE(SUM(debit),0) AS d, COALESCE(SUM(credit),0) AS c FROM journal_lines');
  if (num(r.d) !== num(r.c)) out.push(['ledger', `Total debits ${fmt(num(r.d))} differ from credits ${fmt(num(r.c))}`]);
  for (const j of await db.all('SELECT journal_id, SUM(debit) AS d, SUM(credit) AS c FROM journal_lines GROUP BY journal_id HAVING SUM(debit)<>SUM(credit)')) {
    out.push([`journal ${j.journal_id}`, `Journal out of balance by ${fmt(num(j.d) - num(j.c))}`]);
  }
  const t = today();
  const sp = await R.sofpData(db, t);
  if (sp.check) out.push(['sofp', `Statement of financial position does not balance by ${fmt(sp.check)}`]);
  const f = await db.val('SELECT MIN(date) FROM journals');
  if (f) {
    const cf = await R.cashflowData(db, f, t);
    if (cf.diff) out.push(['cashflow', `Cash flow statement does not reconcile to ledger cash (diff ${fmt(cf.diff)})`]);
  }
  return out;
});

test('A02', 'Tamper-evidence: hash chains and seals', 'Integrity', 'Re-computes the SHA-256 chain of every journal and audit-log entry and checks the heads recorded by previous audits.', 'High', async db => (await verifyChains(db)).issues);

test('A03', 'Sequence completeness', 'Integrity', 'Journal numbers and document numbers have no gaps (missing records).', 'High', async db => {
  const out = [];
  const nos = (await db.all('SELECT no FROM journals ORDER BY no')).map(r => num(r.no));
  const have = new Set(nos);
  const miss = [];
  for (let i = 1; i <= (nos.length ? nos[nos.length - 1] : 0); i++) if (!have.has(i)) miss.push(i);
  if (miss.length) out.push(['journals', `Missing journal numbers: [${miss.slice(0, 10).join(', ')}]`]);
  for (const [tbl, pre] of [['bills', 'BILL'], ['sales', 'INV'], ['payments', 'PAY'], ['production_runs', 'RUN'], ['payroll_runs', 'PR'], ['depn_runs', 'DEP'], ['manual_journals', 'MJ']]) {
    const c = await db.val('SELECT value FROM counters WHERE name=?', [pre]);
    const n = num(await db.val(`SELECT COUNT(*) FROM ${tbl}`));
    if (c != null && num(c) !== n) out.push([tbl, `Document counter says ${c} issued but ${n} exist: records deleted`]);
  }
  return out;
});

test('A04', 'Document-to-ledger agreement', 'Integrity', 'Every posted document has a journal, the journal amounts agree to the document, and no journal exists without a valid source.', 'High', async db => {
  const out = [];
  const jl = async (jid, code) => db.get('SELECT COALESCE(SUM(l.debit),0) AS d, COALESCE(SUM(l.credit),0) AS c FROM journal_lines l JOIN accounts a ON a.id=l.account_id WHERE l.journal_id=? AND a.code=?', [jid, code]);
  for await (const [kind, tbl, d] of docs(db)) {
    if (['posted', 'void'].includes(d.status) && !d.journal_id) { out.push([`${tbl} ${d.id}`, `${kind} marked ${d.status} with no journal`, 'High']); continue; }
    if (!['posted', 'void'].includes(d.status) && d.journal_id) out.push([`${tbl} ${d.id}`, 'Unposted document linked to a journal', 'High']);
    if (['posted', 'void'].includes(d.status)) {
      if (!(await db.get('SELECT 1 AS x FROM audit_log WHERE action=? AND entity_id=? LIMIT 1', [`${kind}.approve`, String(d.id)]))) {
        out.push([`${tbl} ${d.id}`, `No '${kind}.approve' entry in the audit log`, 'High']);
      }
    }
    if (d.status !== 'posted') continue;
    const ref = `${tbl} ${d.id}`;
    if (kind === 'bill' && num((await jl(d.journal_id, '2000')).c) !== d.total) out.push([ref, `${d.no}: payables credit differs from bill total`, 'High']);
    if (kind === 'sale' && num((await jl(d.journal_id, '1100')).d) !== d.total) out.push([ref, `${d.no}: receivable debit differs from invoice total`, 'High']);
    if (kind === 'payment') {
      const code = await db.val('SELECT code FROM accounts WHERE id=?', [d.bank_account_id]);
      const x = await jl(d.journal_id, code);
      if (num(d.kind === 'receipt' ? x.d : x.c) !== d.amount) out.push([ref, `${d.no}: cash/bank line differs from payment amount`, 'High']);
    }
  }
  for (const j of await db.all("SELECT * FROM journals WHERE source_type IN ('bill','sale','payment','run','payroll','depn','asset','mj')")) {
    const d = await db.get(`SELECT status, journal_id FROM ${S.TABLES[j.source_type]} WHERE id=?`, [j.source_id]);
    if (!d) out.push([`journal ${j.no}`, 'Journal has no source document', 'High']);
    else if (d.journal_id !== j.id && !j.reverses) out.push([`journal ${j.no}`, 'Source document does not point back to this journal', 'High']);
  }
  return out;
});

// ===================== Controls over authorisation =====================
test('B01', 'Segregation of duties (maker-checker)', 'Authorisation', 'Preparer and approver of every transaction are different people; approvers hold an approving role; large items approved by a manager.', 'High', async db => {
  const out = [];
  const lim = await moneySetting(db, 'approval_limit');
  const role = {};
  for (const u of await db.all('SELECT username, role FROM users')) role[u.username] = u.role;
  for (const j of await db.all('SELECT j.*, (SELECT SUM(debit) FROM journal_lines WHERE journal_id=j.id) AS amt FROM journals j WHERE reverses IS NULL')) {
    let amt = num(j.amt);
    if (S.TABLES[j.source_type]) {
      const src = await db.get(`SELECT * FROM ${S.TABLES[j.source_type]} WHERE id=?`, [j.source_id]);
      if (src) amt = num(await S.docAmount(db, j.source_type, src));
    }
    if (j.created_by === j.approved_by) out.push([`journal ${j.no}`, `Prepared and approved by the same user (${j.created_by})`, 'High']);
    if (!['accountant', 'manager'].includes(role[j.approved_by])) out.push([`journal ${j.no}`, `Approved by ${j.approved_by} whose role is '${role[j.approved_by]}'`, 'High']);
    else if (amt > lim && role[j.approved_by] !== 'manager') out.push([`journal ${j.no}`, `${fmt(amt)} exceeds approval limit ${fmt(lim)} but not approved by a manager`, 'High']);
  }
  return out;
});

test('B02', 'Unusual journals', 'Authorisation', 'Journals that were back-dated, posted at night, or (manual journals) round-sum, large, touching cash/bank, at weekends or with a vague narrative. One finding per journal listing every red flag.', 'Medium', async db => {
  const out = [];
  const big = await moneySetting(db, 'large_journal');
  const bd = await setting(db, 'backdate_days', 'int');
  for (const j of await db.all('SELECT j.*, (SELECT SUM(debit) FROM journal_lines WHERE journal_id=j.id) AS amt FROM journals j ORDER BY j.no')) {
    const manual = j.source_type === 'mj';
    const amt = num(j.amt);
    const hour = Number(j.posted_at.slice(11, 13));
    const dow = new Date(pd(j.posted_at)).getUTCDay(); // 0 Sun, 6 Sat
    const why = [];
    if (hour < 6 || hour >= 21 || (manual && (dow === 0 || dow === 6))) why.push(`posted outside business hours (${j.posted_at})`);
    const lag = daysBetween(j.posted_at, j.date);
    if (lag > bd && !['payroll', 'depn', 'asset'].includes(j.source_type)) why.push(`back-dated ${lag} days (dated ${j.date})`);
    if (manual) {
      if (amt >= 10000000 && amt % 10000000 === 0) why.push(`round sum ${fmt(amt)}`);
      if (amt >= big) why.push('large amount');
      const tail = j.memo.includes(':') ? j.memo.split(':').slice(1).join(':') : j.memo;
      if (tail.replace(/[^A-Za-z]/g, '').length < 20) why.push('thin narrative');
      if (await db.get("SELECT 1 AS x FROM journal_lines l JOIN accounts a ON a.id=l.account_id WHERE l.journal_id=? AND a.cf='cash' LIMIT 1", [j.id])) why.push('touches cash/bank');
    }
    if (why.length) out.push([`journal ${j.no}`, `J${j.no} '${j.memo}' by ${j.created_by}/${j.approved_by}: ${why.join('; ')}`, why.length >= 4 ? 'High' : 'Medium']);
  }
  return out;
});

test('B03', 'Period-end discipline', 'Authorisation', 'No postings after a period was closed; periods re-opened; periods left open too long.', 'High', async db => {
  const out = [];
  for (const p of await db.all("SELECT * FROM periods WHERE closed_at IS NOT NULL AND status='closed'")) {
    const n = num(await db.val('SELECT COUNT(*) FROM journals WHERE period=? AND posted_at>?', [p.period, p.closed_at]));
    if (n) out.push([`period ${p.period}`, `${n} journal(s) posted into period ${p.period} after it was closed`, 'High']);
  }
  for (const r of await db.all("SELECT * FROM audit_log WHERE action='period.reopen'")) {
    let reason = null; try { reason = JSON.parse(r.detail).reason; } catch (_) { /* ignore */ }
    out.push([`period ${r.entity_id} reopen ${r.id}`, `Period ${r.entity_id} reopened by ${r.usr} on ${r.ts}: ${reason}`, 'Medium']);
  }
  const cur = today().slice(0, 7);
  for (const p of await db.all("SELECT * FROM periods WHERE status='open' AND period<?", [cur])) {
    const age = daysBetween(today(), R.eom(p.period));
    if (age > 20) out.push([`period ${p.period} open`, `Period ${p.period} still open ${age} days after month end`, 'Low']);
  }
  return out;
});

test('B04', 'User access', 'Authorisation', 'Admin/auditor users post nothing; repeated failed logins; locked accounts; users who both prepare and approve.', 'Medium', async db => {
  const out = [];
  for (const u of await db.all('SELECT * FROM users')) {
    if (['admin', 'auditor'].includes(u.role) && await db.get('SELECT 1 AS x FROM journals WHERE approved_by=? OR created_by=? LIMIT 1', [u.username, u.username])) {
      out.push([`user ${u.username}`, `${u.role} user ${u.username} has prepared/approved journals`, 'High']);
    }
    if (u.locked) out.push([`user ${u.username} locked`, `Account ${u.username} is locked after failed logins`, 'Low']);
  }
  for (const r of await db.all("SELECT entity_id, COUNT(*) AS n FROM audit_log WHERE action='login.failed' GROUP BY entity_id")) {
    if (num(r.n) >= 3) out.push([`login ${r.entity_id}`, `${r.n} failed login attempts for '${r.entity_id}'`, 'Medium']);
  }
  for (const r of await db.all("SELECT * FROM audit_log WHERE action='control.blocked'")) {
    let why = null; try { why = JSON.parse(r.detail).why; } catch (_) { /* ignore */ }
    out.push([`blocked ${r.id}`, `Control blocked ${r.usr} on ${r.ts}: ${why}`, 'Low']);
  }
  return out;
});

// ===================== Sub-ledger reconciliations =====================
test('C01', 'Control account reconciliations', 'Reconciliation', 'GL control accounts (receivables, payables, inventories, fixed assets, VAT) agree to their sub-ledgers and registers.', 'High', async db => {
  const out = [];
  const t = today();
  const b = await R.balances(db, null, t);
  const chk = (label, gl, sub) => { if (gl !== sub) out.push([label, `GL ${fmt(gl)} vs sub-ledger ${fmt(sub)}: difference ${fmt(gl - sub)}`]); };
  chk('Trade receivables', b['1100'].net, sumOf(await R.openItems(db, 'sale', t), i => i.bal));
  chk('Trade payables', -b['2000'].net, sumOf(await R.openItems(db, 'bill', t), i => i.bal));
  for (const it of await db.all('SELECT i.id, i.name, a.code AS acode FROM items i JOIN accounts a ON a.id=i.inv_account')) {
    chk(`Inventory ${it.name}`, b[it.acode].net, (await stock(db, it.id))[1]);
  }
  for (const [cls, [cc, ac, , nm]] of Object.entries(S.ASSET_CLASSES)) {
    const cost = num(await db.val("SELECT COALESCE(SUM(cost),0) FROM assets WHERE cls=? AND status='posted'", [cls]));
    const dep = num(await db.val("SELECT COALESCE(SUM(l.amount),0) FROM depn_lines l JOIN depn_runs r ON r.id=l.run_id JOIN assets a ON a.id=l.asset_id WHERE a.cls=? AND r.status='posted'", [cls]));
    chk(`Fixed assets cost: ${nm}`, b[cc].net, cost);
    chk(`Accumulated depreciation: ${nm}`, -b[ac].net, dep);
  }
  chk('Output VAT vs sales invoices', -b['2100'].net, num(await db.val("SELECT COALESCE(SUM(vat),0) FROM sales WHERE status='posted'")));
  chk('Input VAT vs purchase bills', b['1150'].net, num(await db.val("SELECT COALESCE(SUM(vat),0) FROM bills WHERE status='posted'")));
  return out;
});

test('C02', 'Payroll recomputation', 'Reconciliation', 'Re-calculates NSSF, SHIF, Housing Levy and PAYE for every payslip; payroll liabilities agree to payroll register; ghost-employee indicators.', 'High', async db => {
  const out = [];
  const s = await S.settingsDict(db);
  for (const l of await db.all('SELECT l.*, e.name, e.active, r.period FROM payroll_lines l JOIN payroll_runs r ON r.id=l.run_id JOIN employees e ON e.id=l.employee_id WHERE r.status=\'posted\'')) {
    const c = S.calcPayroll(s, num(l.gross));
    for (const k of ['nssf_ee', 'shif', 'housing_ee', 'paye', 'net']) {
      if (Math.abs(c[k] - num(l[k])) > 100) out.push([`payroll ${l.period} ${l.name} ${k}`, `${l.name} ${l.period}: ${k} recorded ${fmt(num(l[k]))} vs recomputed ${fmt(c[k])}`, 'High']);
    }
    if (!l.active) out.push([`payroll ${l.period} ${l.name} inactive`, `Inactive employee ${l.name} paid in ${l.period}`, 'High']);
  }
  const pins = {};
  for (const e of await db.all('SELECT * FROM employees')) (pins[e.kra_pin] = pins[e.kra_pin] || []).push(e.name);
  for (const [p, n] of Object.entries(pins)) if (n.length > 1) out.push([`pin ${p}`, `KRA PIN ${p} shared by ${n.join(', ')}: possible ghost employee`, 'High']);
  const b = await R.balances(db, null, today());
  for (const [code, field] of [['2340', 'net'], ['2300', 'paye']]) {
    const tot = num(await db.val(`SELECT COALESCE(SUM(l.${field}),0) FROM payroll_lines l JOIN payroll_runs r ON r.id=l.run_id WHERE r.status='posted'`));
    const paid = num(await db.val("SELECT COALESCE(SUM(amount),0) FROM payments p WHERE kind='other' AND status='posted' AND account_id=(SELECT id FROM accounts WHERE code=?)", [code]));
    if (tot - paid !== -b[code].net) out.push([`liability ${code}`, `Account ${code}: payroll register less payments = ${fmt(tot - paid)} but GL = ${fmt(-b[code].net)}`, 'High']);
  }
  return out;
});

function periodsBetween(a, b) {
  let y = Number(a.slice(0, 4)), m = Number(a.slice(5, 7));
  const out = [];
  while (`${y}-${String(m).padStart(2, '0')}` <= b) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    if (++m > 12) { y++; m = 1; }
  }
  return out;
}

test('C03', 'Depreciation recomputation', 'Reconciliation', 'Depreciation recomputed per asset from cost, residual and life; no missing months.', 'Medium', async db => {
  const out = [];
  const runs = (await db.all("SELECT period FROM depn_runs WHERE status='posted' ORDER BY period")).map(r => r.period);
  if (!runs.length) return out;
  const last = runs[runs.length - 1];
  for (const a of await db.all("SELECT * FROM assets WHERE status='posted'")) {
    const start = a.acq_date.slice(0, 7);
    if (start > last) continue;
    const months = (Number(last.slice(0, 4)) - Number(start.slice(0, 4))) * 12 + Number(last.slice(5, 7)) - Number(start.slice(5, 7)) + 1;
    const base = a.cost - a.residual;
    const expect = Math.min(base, Math.round(base / a.life_months) * months);
    const got = await S.assetAccum(db, a.id);
    if (Math.abs(expect - got) > months * 2) out.push([`asset ${a.code}`, `${a.code} ${a.name}: accumulated depreciation ${fmt(got)} vs expected ${fmt(expect)} through ${last}`]);
    const miss = periodsBetween(start, last).filter(p => !runs.includes(p));
    if (miss.length) out.push([`asset ${a.code} missing`, `${a.code}: no depreciation run for ${miss.slice(0, 4).join(', ')}`]);
  }
  return out;
});

test('C04', 'VAT and arithmetic recomputation', 'Reconciliation', 'Net x rate = VAT, net + VAT = total, quantity x price = net on every invoice and bill.', 'Medium', async db => {
  const out = [];
  for (const tbl of ['bills', 'sales']) {
    for (const d of await db.all(`SELECT * FROM ${tbl} WHERE status='posted'`)) {
      if (d.vat !== pctOf(d.net, d.vat_rate) || d.total !== d.net + d.vat) out.push([`${tbl} ${d.no}`, `${d.no}: VAT/total arithmetic does not recompute`, 'High']);
      if (d.qty && d.unit_price && d.net !== mul(d.qty, d.unit_price)) out.push([`${tbl} ${d.no} qty`, `${d.no}: qty x price does not equal net`, 'High']);
    }
  }
  return out;
});

// ===================== Milling / cost accounting =====================
const trunc6 = x => Math.trunc(Number(x.toFixed(6)));
test('D01', 'Milling mass balance and cost integrity', 'Cost accounting', 'Output + loss = input; allocated cost equals cost pool; conversion cost recomputed from rates; stock never negative.', 'High', async db => {
  const out = [];
  for (const r of await db.all("SELECT * FROM production_runs WHERE status='posted'")) {
    const outs = await db.all('SELECT * FROM production_outputs WHERE run_id=?', [r.id]);
    const mass = sumOf(outs, o => o.qty) + r.loss_kg;
    if (Math.abs(mass - r.input_kg) > 0.01) out.push([`run ${r.no} mass`, `${r.no}: outputs + loss ${mass.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} kg vs input ${r.input_kg.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} kg`, 'High']);
    if (sumOf(outs, o => num(o.alloc_cost)) !== num(r.cost_to_allocate)) out.push([`run ${r.no} alloc`, `${r.no}: allocated product cost does not equal the cost pool`, 'High']);
    if (num(r.wheat_cost) + num(r.conv_cost) - num(r.abnormal_cost) !== num(r.cost_to_allocate)) out.push([`run ${r.no} pool`, `${r.no}: cost pool arithmetic does not agree`, 'High']);
    const rates = JSON.parse(r.rates_json || '{}');
    const conv = trunc6(r.labour_hours * toCents(rates.labour_rate_hr)) + trunc6(r.power_kwh * toCents(rates.power_rate_kwh)) +
      trunc6((r.input_kg / 1000) * toCents(rates.overhead_per_tonne)) + num(r.other_overhead);
    if (Math.abs(conv - num(r.conv_cost)) > 5) out.push([`run ${r.no} conv`, `${r.no}: conversion cost ${fmt(num(r.conv_cost))} vs recomputed ${fmt(conv)}`, 'High']);
  }
  for (const it of await db.all('SELECT * FROM items')) {
    if ((await stock(db, it.id))[0] < -0.001) out.push([`stock ${it.code}`, `Negative stock of ${it.name}`, 'High']);
  }
  return out;
});

test('D02', 'Abnormal loss and yield exceptions', 'Cost accounting', 'Runs whose process loss exceeds the normal allowance or whose main-product (flour / maize meal) yield deviates from standard beyond tolerance.', 'Medium', async db => {
  const out = [];
  const tol = Number(await setting(db, 'yield_tol_pp'));
  for (const r of await db.all("SELECT * FROM production_runs WHERE status='posted'")) {
    if (r.abnormal_kg && r.abnormal_kg > 0) {
      out.push([`run ${r.no} loss`, `${r.no} (${r.date}): loss ${(r.loss_kg / r.input_kg * 100).toFixed(1)}% exceeds normal by ${Math.round(r.abnormal_kg).toLocaleString('en-US')} kg; ${fmt(num(r.abnormal_cost))} expensed`, num(r.abnormal_cost) > 2000000 ? 'High' : 'Medium']);
    }
    const fl = await db.get("SELECT o.qty, i.std_yield, i.name FROM production_outputs o JOIN items i ON i.id=o.item_id WHERE o.run_id=? AND i.kind='finished'", [r.id]);
    if (fl && fl.std_yield) {
      const y = fl.qty / r.input_kg * 100;
      if (Math.abs(y - fl.std_yield) > tol) out.push([`run ${r.no} yield`, `${r.no} (${r.date}): ${fl.name} extraction ${y.toFixed(1)}% vs standard ${fl.std_yield.toFixed(0)}% (tolerance +/-${tol} pp)`, 'Medium']);
    }
  }
  return out;
});

test('D03', 'Inventory valuation (IAS 2)', 'Cost accounting', 'Finished goods and by-products carried above net realisable value (using standard prices).', 'Medium', async db => {
  const out = [];
  for (const it of await db.all("SELECT * FROM items WHERE kind!='raw'")) {
    const [q, v] = await stock(db, it.id);
    const nrv = mul(q, it.std_price);
    if (q > 0 && nrv < v) out.push([`nrv ${it.code}`, `${it.name}: cost ${fmt(v)} exceeds NRV ${fmt(nrv)}; write-down of ${fmt(v - nrv)} may be required`]);
  }
  return out;
});

// ===================== Commercial risk and fraud indicators =====================
test('E01', 'Duplicate payments and invoices', 'Fraud indicators', 'Supplier invoices with near-identical reference, or same supplier/amount within 7 days.', 'High', async db => {
  const out = [];
  const bills = await db.all("SELECT * FROM bills WHERE status IN ('pending','posted') ORDER BY id");
  const norm = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/[a-z]+$/, '');
  for (let i = 0; i < bills.length; i++) {
    for (let k = i + 1; k < bills.length; k++) {
      const a = bills[i], b = bills[k];
      if (a.supplier_id !== b.supplier_id) continue;
      const sameRef = a.supplier_ref && norm(a.supplier_ref) === norm(b.supplier_ref);
      const sameAmt = a.total === b.total && Math.abs(daysBetween(a.date, b.date)) <= 7;
      if (sameRef || sameAmt) out.push([`dup ${a.no}/${b.no}`, `Possible duplicate: ${a.no} (${a.supplier_ref}) and ${b.no} (${b.supplier_ref}), ${fmt(a.total)} / ${fmt(b.total)}`, 'High']);
    }
  }
  return out;
});

test('E02', 'Price reasonableness', 'Fraud indicators', 'Selling prices vs standard price and grain purchase prices vs the running average per grain, beyond the tolerance.', 'Medium', async db => {
  const out = [];
  const tol = Number(await setting(db, 'price_tol_pct'));
  for (const s of await db.all("SELECT s.*, i.std_price, i.name AS iname, c.name AS cname FROM sales s JOIN items i ON i.id=s.item_id JOIN customers c ON c.id=s.customer_id WHERE s.status='posted'")) {
    const dev = (s.unit_price - s.std_price) / s.std_price * 100;
    if (Math.abs(dev) > tol) out.push([`price ${s.no}`, `${s.no} to ${s.cname}: ${s.iname} at ${(s.unit_price / 100).toFixed(2)}/kg is ${dev >= 0 ? '+' : '-'}${Math.abs(dev).toFixed(0)}% vs standard ${(s.std_price / 100).toFixed(2)}`]);
  }
  const prev = {};
  for (const b of await db.all("SELECT b.*, i.name AS iname FROM bills b JOIN items i ON i.id=b.item_id WHERE b.kind='grain' AND b.status='posted' ORDER BY b.date, b.id")) {
    const p = prev[b.item_id] || (prev[b.item_id] = []);
    if (p.length >= 3) {
      const avg = sumOf(p, x => x) / p.length;
      const dev = (b.unit_price - avg) / avg * 100;
      if (Math.abs(dev) > tol) out.push([`price ${b.no}`, `${b.no}: ${b.iname} at ${(b.unit_price / 100).toFixed(2)}/kg is ${dev >= 0 ? '+' : '-'}${Math.abs(dev).toFixed(0)}% vs average of prior purchases`]);
    }
    p.push(b.unit_price);
  }
  return out;
});

test('E03', 'Credit risk and overdue debts', 'Fraud indicators', 'Customers beyond credit limit; invoices more than 90 days overdue.', 'Medium', async db => {
  const out = [];
  const t = today();
  const by = {};
  for (const i of await R.openItems(db, 'sale', t)) {
    by[i.pid] = (by[i.pid] || 0) + i.bal;
    const od = daysBetween(t, i.due);
    if (od > 90) out.push([`overdue ${i.no}`, `${i.no} (${i.party}) ${fmt(i.bal)} is ${od} days overdue`, 'High']);
  }
  for (const c of await db.all('SELECT * FROM customers')) {
    if ((by[c.id] || 0) > num(c.credit_limit) && num(c.credit_limit) > 0) out.push([`limit ${c.code}`, `${c.name}: balance ${fmt(by[c.id])} exceeds credit limit ${fmt(num(c.credit_limit))}`, 'High']);
  }
  return out;
});

test('E04', 'Stale and reversed documents', 'Fraud indicators', 'Documents pending approval for too long; voids and rejections by user.', 'Low', async db => {
  const out = [];
  const lim = await setting(db, 'stale_days', 'int');
  const t = tsMs(now());
  for await (const [kind, tbl, d] of docs(db)) {
    if (d.status === 'pending' && d.created_at && Math.floor((t - tsMs(d.created_at)) / DAY) > lim) {
      out.push([`stale ${tbl} ${d.id}`, `${kind} ${d.no != null ? d.no : d.code} has been awaiting approval for over ${lim} days`, 'Low']);
    }
  }
  for (const r of await db.all("SELECT * FROM audit_log WHERE action LIKE '%.void'")) {
    let reason = null; try { reason = JSON.parse(r.detail).reason; } catch (_) { /* ignore */ }
    out.push([`void ${r.id}`, `${r.usr} voided ${r.entity} #${r.entity_id} on ${r.ts}: ${reason}`, 'Medium']);
  }
  return out;
});

test('B05', 'Super-user overrides', 'Authorisation', 'Every time an owner or super user overrode a segregation-of-duties, role or limit control, with the reason given. Each is reported for review.', 'Medium', async db => {
  const out = [];
  for (const r of await db.all('SELECT * FROM overrides ORDER BY id'))
    out.push([`override ${r.id}`, `${r.usr} overrode the ${r.rule} control on ${r.action} (${r.entity} #${r.entity_id}) at ${r.ts}. Reason: ${r.reason}`, 'Medium']);
  return out;
});
test('B06', 'Super rights and staff-record access', 'Authorisation', 'Lists active users holding super (override) rights, active logins of employees who have left, and users with no employee link who can open payslips.', 'Medium', async db => {
  const out = [];
  for (const u of await db.all('SELECT username, role FROM users WHERE active=1 AND super=1'))
    out.push([`super ${u.username}`, `${u.username} (${u.role}) holds super rights and can override controls. Confirm this is still intended.`, 'Low']);
  for (const u of await db.all('SELECT u.username FROM users u JOIN employees e ON e.id=u.employee_id WHERE u.active=1 AND e.active=0'))
    out.push([`leaver ${u.username}`, `${u.username} is still active although the employee has left`, 'High']);
  for (const r of await db.all("SELECT usr, COUNT(*) n FROM audit_log WHERE action IN ('payslip.view','p9.view') GROUP BY usr HAVING COUNT(*) > 50"))
    out.push([`payslip views ${r.usr}`, `${r.usr} opened ${r.n} payslips/P9s belonging to other staff`, 'Medium']);
  return out;
});

// ===================== Engine =====================
const CATALOGUE = TESTS.map(t => ({ code: t.code, name: t.name, area: t.area, description: t.desc, severity: t.sev }));

async function runAudit(db, user) {
  const results = [];
  let created = 0, rid;
  await tx(db, async () => {
    rid = (await db.run('INSERT INTO audit_runs(ts,usr,tests_run) VALUES(?,?,?)', [now(), user, TESTS.length])).insertId;
    const seen = new Set();
    for (const t of TESTS) {
      let ex;
      try { ex = await t.fn(db); } catch (e) { ex = [['test-error', `Test could not run: ${e.message}`, 'High']]; }
      for (const e of ex) {
        const ref = e[0], msg = e[1], sev = e[2] || t.sev;
        const key = `${t.code}|${ref}`.slice(0, 190);
        seen.add(key);
        const old = await db.get('SELECT * FROM audit_findings WHERE fkey=?', [key]);
        if (old) {
          const st = ['responded', 'closed'].includes(old.status) ? old.status : 'open';
          await db.run('UPDATE audit_findings SET last_run=?, message=?, severity=?, status=? WHERE fkey=?', [rid, msg, sev, st, key]);
        } else {
          await db.run('INSERT INTO audit_findings(fkey,test_code,test_name,severity,ref,message,status,first_run,last_run) VALUES(?,?,?,?,?,?,?,?,?)',
            [key, t.code, t.name, sev, String(ref).slice(0, 128), msg, 'open', rid, rid]);
          created++;
        }
      }
      results.push({ code: t.code, name: t.name, area: t.area, desc: t.desc, n: ex.length });
    }
    for (const f of await db.all("SELECT fkey FROM audit_findings WHERE status IN ('open','responded')")) {
      if (!seen.has(f.fkey)) await db.run("UPDATE audit_findings SET status='cleared', last_run=? WHERE fkey=?", [rid, f.fkey]);
    }
    const jh = await db.val('SELECT hash FROM journals ORDER BY id DESC LIMIT 1');
    const lh = await db.val('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1');
    const op = num(await db.val("SELECT COUNT(*) FROM audit_findings WHERE status IN ('open','responded')"));
    await db.run('UPDATE audit_runs SET findings_new=?, findings_open=?, journal_head=?, journal_count=?, log_head=?, log_count=? WHERE id=?',
      [created, op, jh || '', num(await db.val('SELECT COUNT(*) FROM journals')), lh || '', num(await db.val('SELECT COUNT(*) FROM audit_log')), rid]);
    await db.run('REPLACE INTO settings(skey,value) VALUES(?,?)', ['last_audit_results', JSON.stringify(results)]);
    await audit(db, user, 'audit.run', 'audit_runs', rid, { new: created, open: op });
  });
  return { id: rid, run: rid, results, findings_new: created };
}

/** user = {username, role}. close=false: management response; close=true: auditor conclusion. */
async function respond(db, user, fid, text, close = false) {
  return tx(db, async () => {
    const f = await db.get('SELECT * FROM audit_findings WHERE id=?', [fid]);
    if (!f) throw new AcctError('Finding not found');
    text = text || '';
    if (close) {
      if (user.role !== 'auditor') throw new SoDError('Only the internal auditor can close a finding');
      if (!text.trim()) throw new AcctError('Conclusion text required to close');
      await db.run("UPDATE audit_findings SET status='closed', closed_by=?, closed_at=?, response=CONCAT(COALESCE(response,''), ?) WHERE id=?",
        [user.username, now(), `\n[Auditor conclusion ${now()}] ${text}`, fid]);
    } else {
      if (!['accountant', 'manager', 'clerk'].includes(user.role)) throw new SoDError('Management responses come from finance staff');
      if (!text.trim()) throw new AcctError('Response required');
      await db.run("UPDATE audit_findings SET status='responded', response=CONCAT(COALESCE(response,''), ?), response_by=?, response_at=? WHERE id=?",
        [`\n[${user.username} ${now()}] ${text}`, user.username, now(), fid]);
    }
    await audit(db, user.username, close ? 'finding.close' : 'finding.respond', 'audit_findings', fid, { text });
  });
}
const respondFinding = (db, user, fid, text) => respond(db, user, fid, text, false);
const closeFinding = (db, user, fid, text) => respond(db, user, fid, text, true);

module.exports = { TESTS, CATALOGUE, runAudit, respond, respondFinding, closeFinding, verifyChains };
