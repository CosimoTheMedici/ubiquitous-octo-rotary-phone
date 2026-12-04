// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
/**
 * Cost accounting reports, management accounts and IFRS-style financial statements.
 * Every report returns {title, subtitle, blocks:[{heading, cols:[[key,label,kind]], rows:[{...}], note}]}
 * kinds: m money(cents) q kg  p percent  t text  d date  n0|n1|n2 numbers  auto (per-row kind)
 * Row flags: _b bold/total, _i indented.  All report functions are async and take (db, ...).
 */
const core = require('./core');
const { AcctError, fmt, stock, mul, setting, acct, toCents } = core;

const M = 'm', Q = 'q', P = 'p', T = 't';
const ASSET_CLASSES = {
  plant: ['1500', '1510', '5500', 'Plant and machinery'],
  vehicles: ['1520', '1530', '6300', 'Motor vehicles'],
  office: ['1540', '1550', '6310', 'Office equipment'],
};

// ---------- date helpers (UTC, ISO strings) ----------
const pd = s => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const iso = ms => new Date(ms).toISOString().slice(0, 10);
const DAY = 86400000;
const eom = period => { const [y, m] = period.split('-').map(Number); return `${period}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`; };
const som = period => `${period}-01`;
const prevDay = d => iso(pd(d) - DAY);
const daysBetween = (a, b) => Math.round((pd(a) - pd(b)) / DAY); // a - b
function shiftPeriod(f, t) {
  const n = daysBetween(t, f) + 1;
  return [iso(pd(f) - n * DAY), iso(pd(f) - DAY)];
}
const block = (heading, cols, rows, note = '') => ({ heading, cols, rows, note });
const pct = (a, b) => (b ? (a / b) * 100 : null);
const title = s => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
const sum = (arr, f = x => x) => arr.reduce((s, x) => s + f(x), 0);
const n1 = x => Number(x).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const trunc6 = x => Math.trunc(Number(x.toFixed(6)));

// ---------- core data access ----------
/** {account_code: {...account, dr, cr, net}} for journals dated within [f,t] */
async function balances(db, f = null, t = null) {
  const rows = await db.all(`SELECT a.*, COALESCE(SUM(l.debit),0) AS dr, COALESCE(SUM(l.credit),0) AS cr FROM accounts a
    LEFT JOIN (SELECT jl.account_id, jl.debit, jl.credit FROM journal_lines jl JOIN journals j ON j.id=jl.journal_id
               WHERE (? IS NULL OR j.date>=?) AND (? IS NULL OR j.date<=?)) l ON l.account_id=a.id
    GROUP BY a.id ORDER BY a.code`, [f, f, t, t]);
  const out = {};
  for (const r of rows) out[r.code] = { ...r, dr: Number(r.dr), cr: Number(r.cr), net: Number(r.dr) - Number(r.cr) };
  return out;
}
const grpSum = (bal, grp, sign = 1) => sign * sum(Object.values(bal).filter(a => a.grp === grp), a => a.net);

async function pnlData(db, f, t) {
  const b = await balances(db, f, t);
  const g = (grp, s) => grpSum(b, grp, s);
  const d = { revenue: g('Revenue', -1), cos: g('Cost of sales', 1), prodoh: g('Production overheads', 1), other_inc: g('Other income', -1),
    dist: g('Distribution costs', 1), admin: g('Administrative expenses', 1), fin: g('Finance costs', 1), tax: g('Income tax', 1) };
  d.cos_total = d.cos + d.prodoh;
  d.gross = d.revenue - d.cos_total;
  d.operating = d.gross + d.other_inc - d.dist - d.admin;
  d.pbt = d.operating - d.fin;
  d.net = d.pbt - d.tax;
  d.bal = b;
  return d;
}
async function cumulativeProfit(db, upto, since = null) {
  const v = await db.val(`SELECT COALESCE(SUM(l.credit-l.debit),0) FROM journal_lines l JOIN journals j ON j.id=l.journal_id JOIN accounts a ON a.id=l.account_id
    WHERE a.type IN ('income','expense') AND j.date<=? AND (? IS NULL OR j.date>=?)`, [upto, since, since]);
  return Number(v);
}

// ---------- financial statements ----------
async function trialBalance(db, asof) {
  const b = await balances(db, null, asof);
  const rows = []; let td = 0, tc = 0;
  for (const a of Object.values(b)) {
    if (a.dr || a.cr) {
      const [dr, cr] = a.net >= 0 ? [a.net, 0] : [0, -a.net];
      rows.push({ code: a.code, name: a.name, type: title(a.type), dr, cr });
      td += dr; tc += cr;
    }
  }
  rows.push({ name: 'Total', dr: td, cr: tc, _b: 1 });
  const note = td === tc ? 'Trial balance is in balance.' : `OUT OF BALANCE by ${fmt(td - tc)}`;
  return { title: 'Trial Balance', subtitle: `As at ${asof}`, blocks: [block('', [['code', 'Code', T], ['name', 'Account', T], ['type', 'Type', T], ['dr', 'Debit', M], ['cr', 'Credit', M]], rows, note)] };
}

async function incomeStatement(db, f, t) {
  const cur = await pnlData(db, f, t), pri = await pnlData(db, ...shiftPeriod(f, t));
  const lines = [['Revenue', 'revenue', 0, 1], ['Cost of sales (incl. net production overheads)', 'cos_total', 0, -1], ['Gross profit', 'gross', 1, 1],
    ['Other income', 'other_inc', 0, 1], ['Distribution costs', 'dist', 0, -1], ['Administrative expenses', 'admin', 0, -1],
    ['Operating profit', 'operating', 1, 1], ['Finance costs', 'fin', 0, -1], ['Profit before tax', 'pbt', 1, 1],
    ['Income tax expense', 'tax', 0, -1], ['Profit for the period', 'net', 1, 1]];
  const rows = lines.map(([label, k, bold, s]) => ({ label, cur: s * cur[k], pri: s * pri[k], _b: bold }));
  const margin = [{ label: 'Gross margin %', cur: pct(cur.gross, cur.revenue), pri: pct(pri.gross, pri.revenue) },
    { label: 'Net margin %', cur: pct(cur.net, cur.revenue), pri: pct(pri.net, pri.revenue) }];
  const det = [];
  for (const grp of ['Revenue', 'Cost of sales', 'Production overheads', 'Other income', 'Distribution costs', 'Administrative expenses', 'Finance costs', 'Income tax']) {
    for (const a of Object.values(cur.bal)) {
      if (a.grp === grp && (a.dr || a.cr)) det.push({ grp, code: a.code, name: a.name, amt: a.type === 'income' ? -a.net : a.net });
    }
  }
  return { title: 'Statement of Profit or Loss', subtitle: `For the period ${f} to ${t} (IAS 1, by function)`, blocks: [
    block('', [['label', '', T], ['cur', `${f} to ${t}`, M], ['pri', 'Prior period', M]], rows),
    block('Margins', [['label', '', T], ['cur', 'Current', P], ['pri', 'Prior', P]], margin),
    block('Account detail', [['grp', 'Line', T], ['code', 'Code', T], ['name', 'Account', T], ['amt', 'Amount', M]], det)] };
}

async function sofpData(db, asof) {
  const b = await balances(db, null, asof);
  const yrStart = `${asof.slice(0, 4)}-01-01`;
  const g = (grp, s = 1) => grpSum(b, grp, s);
  const profitCum = await cumulativeProfit(db, asof);
  const profitCy = await cumulativeProfit(db, asof, yrStart);
  const d = { ppe: g('Property, plant and equipment'), inv: g('Inventories'), rec: g('Trade and other receivables'), cash: g('Cash and cash equivalents'),
    sc: g('Share capital', -1), re_book: g('Retained earnings', -1), profit_cum: profitCum, profit_cy: profitCy,
    loan: g('Borrowings', -1), pay: g('Trade and other payables', -1), stat: g('Statutory deductions', -1), tax: g('Current tax', -1), bal: b };
  d.re_open = d.re_book + profitCum - profitCy;
  d.re = d.re_book + profitCum;
  d.nca = d.ppe;
  d.ca = d.inv + d.rec + d.cash;
  d.assets = d.nca + d.ca;
  d.equity = d.sc + d.re;
  d.ncl = d.loan;
  d.cl = d.pay + d.stat + d.tax;
  d.liab = d.ncl + d.cl;
  d.check = d.assets - d.equity - d.liab;
  return d;
}

async function financialPosition(db, asof) {
  const c = await sofpData(db, asof);
  const p = await sofpData(db, prevDay(som(asof.slice(0, 7))));
  const R = (label, k, b = 0, i = 0) => ({ label, cur: c[k], pri: p[k], _b: b, _i: i });
  const rows = [{ label: 'ASSETS', _b: 1 }, { label: 'Non-current assets', _b: 1 }, R('Property, plant and equipment (net)', 'ppe', 0, 1), R('Total non-current assets', 'nca', 1),
    { label: 'Current assets', _b: 1 }, R('Inventories', 'inv', 0, 1), R('Trade and other receivables', 'rec', 0, 1), R('Cash and cash equivalents', 'cash', 0, 1),
    R('Total current assets', 'ca', 1), R('TOTAL ASSETS', 'assets', 1),
    { label: 'EQUITY AND LIABILITIES', _b: 1 }, { label: 'Equity', _b: 1 }, R('Share capital', 'sc', 0, 1),
    { label: 'Retained earnings (incl. profit for the period)', cur: c.re, pri: p.re, _i: 1 }, R('Total equity', 'equity', 1),
    { label: 'Non-current liabilities', _b: 1 }, R('Borrowings', 'loan', 0, 1), R('Total non-current liabilities', 'ncl', 1),
    { label: 'Current liabilities', _b: 1 }, R('Trade and other payables (incl. VAT)', 'pay', 0, 1), R('Statutory deductions payable', 'stat', 0, 1),
    R('Current tax payable', 'tax', 0, 1), R('Total current liabilities', 'cl', 1),
    { label: 'TOTAL EQUITY AND LIABILITIES', cur: c.equity + c.liab, pri: p.equity + p.liab, _b: 1 }];
  const note = c.check === 0 ? 'Statement balances (assets = equity + liabilities).' : `DOES NOT BALANCE by ${fmt(c.check)}`;
  return { title: 'Statement of Financial Position', subtitle: `As at ${asof}  (comparative: prior month end)`, blocks: [
    block('', [['label', '', T], ['cur', asof, M], ['pri', 'Prior month end', M]], rows, note)] };
}

async function cashflowData(db, f, t) {
  const b = await balances(db, f, t);
  const vals = Object.values(b);
  const mv = cf => sum(vals.filter(a => a.cf === cf), a => a.net);
  const plNet = -sum(vals.filter(a => ['pl', 'dep', 'taxexp'].includes(a.cf)), a => a.net);
  const taxexp = mv('taxexp');
  const pbt = plNet + taxexp;
  const dep = mv('dep');
  const wc = {};
  for (const a of vals) if (a.cf === 'wc' && a.net) wc[a.grp] = (wc[a.grp] || 0) - a.net;
  const taxpaid = -taxexp - mv('tax');
  const op = pbt + dep + sum(Object.values(wc)) + taxpaid;
  const inv = -mv('investing');
  const fin = -mv('financing');
  const open = sum(Object.values(await balances(db, null, prevDay(f))).filter(a => a.cf === 'cash'), a => a.net);
  const close = sum(Object.values(await balances(db, null, t)).filter(a => a.cf === 'cash'), a => a.net);
  const d = { pbt, dep, wc, taxpaid, op, inv, fin, net: op + inv + fin, open, close };
  d.diff = d.open + d.net - d.close;
  return d;
}

async function cashFlow(db, f, t) {
  const d = await cashflowData(db, f, t);
  const rows = [{ label: 'Cash flows from operating activities', _b: 1 }, { label: 'Profit before tax', amt: d.pbt, _i: 1 },
    { label: 'Adjustments: depreciation', amt: d.dep, _i: 1 }];
  for (const [k, v] of Object.entries(d.wc)) rows.push({ label: `Change in ${k.toLowerCase()}`, amt: v, _i: 1 });
  rows.push({ label: 'Income tax paid', amt: d.taxpaid, _i: 1 }, { label: 'Net cash from operating activities', amt: d.op, _b: 1 },
    { label: 'Investing: purchase of property, plant and equipment', amt: d.inv, _i: 1 }, { label: 'Net cash from investing activities', amt: d.inv, _b: 1 },
    { label: 'Financing: loans, share capital and distributions', amt: d.fin, _i: 1 }, { label: 'Net cash from financing activities', amt: d.fin, _b: 1 },
    { label: 'Net increase/(decrease) in cash', amt: d.net, _b: 1 }, { label: 'Cash at start of period', amt: d.open },
    { label: 'Cash at end of period', amt: d.open + d.net, _b: 1 });
  const note = d.diff === 0 ? 'Reconciles to cash and bank balances in the ledger.' : `Does not reconcile to ledger cash: difference ${fmt(d.diff)}`;
  return { title: 'Statement of Cash Flows', subtitle: `For the period ${f} to ${t} (indirect method)`, blocks: [block('', [['label', '', T], ['amt', 'KES', M]], rows, note)] };
}

async function changesInEquity(db, f, t) {
  const o = await sofpData(db, prevDay(f)), c = await sofpData(db, t);
  const profit = await cumulativeProfit(db, t, f);
  const scMv = c.sc - o.sc;
  const other = c.re_book - o.re_book; // direct postings to retained earnings (dividends etc.)
  const rows = [{ label: 'Balance at start of period', sc: o.sc, re: o.re, tot: o.equity, _b: 1 }, { label: 'Profit for the period', sc: 0, re: profit, tot: profit },
    { label: 'Share capital issued', sc: scMv, re: 0, tot: scMv }, { label: 'Dividends and other direct movements', sc: 0, re: other, tot: other },
    { label: 'Balance at end of period', sc: c.sc, re: c.re, tot: c.equity, _b: 1 }];
  return { title: 'Statement of Changes in Equity', subtitle: `For the period ${f} to ${t}`, blocks: [block('', [['label', '', T], ['sc', 'Share capital', M], ['re', 'Retained earnings', M], ['tot', 'Total', M]], rows)] };
}

async function notes(db, asof) {
  const a = [], i = [];
  for (const [cls, [, , , nm]] of Object.entries(ASSET_CLASSES)) {
    const cost = Number(await db.val("SELECT COALESCE(SUM(cost),0) FROM assets WHERE cls=? AND status='posted' AND acq_date<=?", [cls, asof]));
    const dep = Number(await db.val(`SELECT COALESCE(SUM(l.amount),0) FROM depn_lines l JOIN depn_runs r ON r.id=l.run_id JOIN assets s ON s.id=l.asset_id
      WHERE s.cls=? AND r.status='posted' AND r.period<=?`, [cls, asof.slice(0, 7)]));
    a.push({ cls: nm, cost, dep, nbv: cost - dep });
  }
  a.push({ cls: 'Total', cost: sum(a, x => x.cost), dep: sum(a, x => x.dep), nbv: sum(a, x => x.nbv), _b: 1 });
  let tv = 0;
  for (const it of await db.all('SELECT * FROM items WHERE active=1')) {
    const [q, v] = await stock(db, it.id, asof);
    i.push({ item: it.name, kind: title(it.kind), qty: q, val: v });
    tv += v;
  }
  i.push({ item: 'Total inventories (weighted average cost)', val: tv, _b: 1 });
  const ar = await ageing(db, 'sale', asof);
  return { title: 'Notes to the Financial Statements (extracts)', subtitle: `As at ${asof}`, blocks: [
    block('Note: Property, plant and equipment', [['cls', 'Class', T], ['cost', 'Cost', M], ['dep', 'Accum. depreciation', M], ['nbv', 'Net book value', M]], a,
      'Straight-line depreciation over useful life to residual value.'),
    block('Note: Inventories', [['item', 'Item', T], ['kind', 'Kind', T], ['qty', 'Quantity (kg)', Q], ['val', 'Carrying amount', M]], i,
      'Valued at lower of weighted average cost and net realisable value (IAS 2). Joint costs of the main product and by-products (flour, bran, pollard; maize meal, bran, germ) are allocated on relative sales value; abnormal losses are expensed.'),
    block('Note: Trade receivables ageing', ageingCols(), ar.rows, 'Expected credit loss (IFRS 9) provision is not computed by the system: management to assess.')] };
}

// ---------- VAT ----------
async function vatReturn(db, f, t) {
  const q = tbl => db.all(`SELECT vat_code, COALESCE(SUM(net),0) AS net, COALESCE(SUM(vat),0) AS vat FROM ${tbl} WHERE status='posted' AND date BETWEEN ? AND ? GROUP BY vat_code`, [f, t]);
  const sales = await q('sales'), bills = await q('bills');
  const L = { S: 'Standard rated', Z: 'Zero rated', E: 'Exempt' };
  const map = rs => rs.map(r => ({ code: L[r.vat_code] || r.vat_code, net: Number(r.net), vat: Number(r.vat) }));
  const out = sum(sales, r => Number(r.vat)), inp = sum(bills, r => Number(r.vat));
  const s = [{ label: 'Output VAT', amt: out }, { label: 'Input VAT', amt: inp }, { label: 'Net VAT payable / (refundable)', amt: out - inp, _b: 1 }];
  return { title: 'VAT Return Workings', subtitle: `${f} to ${t}  (VAT codes per item; confirm treatment with KRA/tax adviser)`, blocks: [
    block('Sales (outputs)', [['code', 'VAT category', T], ['net', 'Net sales', M], ['vat', 'Output VAT', M]], map(sales)),
    block('Purchases (inputs)', [['code', 'VAT category', T], ['net', 'Net purchases', M], ['vat', 'Input VAT', M]], map(bills)),
    block('Summary', [['label', '', T], ['amt', 'KES', M]], s)] };
}

// ---------- general ledger ----------
async function generalLedger(db, code, f, t) {
  const a = await acct(db, code);
  const ob = (await balances(db, null, prevDay(f)))[code].net;
  const rows = [{ date: f, ref: '', memo: 'Opening balance', dr: 0, cr: 0, bal: ob, _b: 1 }];
  let run = ob;
  for (const r of await db.all(`SELECT j.date, j.no, j.memo, j.source_type, l.debit, l.credit FROM journal_lines l JOIN journals j ON j.id=l.journal_id
    WHERE l.account_id=? AND j.date BETWEEN ? AND ? ORDER BY j.date, j.no, l.id`, [a.id, f, t])) {
    run += Number(r.debit) - Number(r.credit);
    rows.push({ date: r.date, ref: `J${r.no}`, memo: r.memo, dr: Number(r.debit), cr: Number(r.credit), bal: run });
  }
  return { title: `General Ledger: ${a.code} ${a.name}`, subtitle: `${f} to ${t}`, blocks: [
    block('', [['date', 'Date', T], ['ref', 'Journal', T], ['memo', 'Narrative', T], ['dr', 'Debit', M], ['cr', 'Credit', M], ['bal', 'Balance', M]], rows)] };
}

async function journalRegister(db, f, t) {
  const rows = [];
  for (const j of await db.all('SELECT * FROM journals WHERE date BETWEEN ? AND ? ORDER BY no', [f, t])) {
    const d = Number(await db.val('SELECT COALESCE(SUM(debit),0) FROM journal_lines WHERE journal_id=?', [j.id]));
    rows.push({ no: j.no, date: j.date, memo: j.memo, src: j.source_type, maker: j.created_by, checker: j.approved_by, amt: d, posted: j.posted_at });
  }
  return { title: 'Journal Register', subtitle: `${f} to ${t}`, blocks: [block('', [['no', 'J#', T], ['date', 'Date', T], ['memo', 'Narrative', T], ['src', 'Source', T], ['maker', 'Prepared by', T], ['checker', 'Approved by', T], ['amt', 'Amount', M], ['posted', 'Posted at', T]], rows)] };
}

// ---------- sub-ledgers ----------
/** open (unpaid) sales invoices (kind 'sale') or supplier bills (anything else) as at a date */
async function openItems(db, kind, asof) {
  const out = [];
  if (kind === 'sale') {
    for (const s of await db.all("SELECT s.*, c.name AS party FROM sales s JOIN customers c ON c.id=s.customer_id WHERE s.status='posted' AND s.date<=?", [asof])) {
      const paid = Number(await db.val("SELECT COALESCE(SUM(amount),0) FROM payments WHERE kind='receipt' AND doc_id=? AND status='posted' AND date<=?", [s.id, asof]));
      if (s.total - paid > 0) out.push({ party: s.party, pid: s.customer_id, no: s.no, date: s.date, due: s.due_date, bal: s.total - paid });
    }
  } else {
    for (const b of await db.all("SELECT b.*, p.name AS party FROM bills b JOIN suppliers p ON p.id=b.supplier_id WHERE b.status='posted' AND b.date<=?", [asof])) {
      const paid = Number(await db.val("SELECT COALESCE(SUM(amount),0) FROM payments WHERE kind='supplier' AND doc_id=? AND status='posted' AND date<=?", [b.id, asof]));
      if (b.total - paid > 0) out.push({ party: b.party, pid: b.supplier_id, no: b.no, date: b.date, due: b.due_date, bal: b.total - paid });
    }
  }
  return out;
}
const BUCKETS = [['cur', 'Not yet due'], ['b30', '1-30 days'], ['b60', '31-60 days'], ['b90', '61-90 days'], ['b90p', 'Over 90 days']];
const ageingCols = () => [['party', 'Party', T], ...BUCKETS.map(([k, l]) => [k, l, M]), ['total', 'Total', M]];

async function ageing(db, kind, asof) {
  const items = await openItems(db, kind, asof);
  const by = {};
  for (const it of items) {
    const od = daysBetween(asof, it.due);
    const k = od <= 0 ? 'cur' : od <= 30 ? 'b30' : od <= 60 ? 'b60' : od <= 90 ? 'b90' : 'b90p';
    const r = by[it.party] || (by[it.party] = { party: it.party, cur: 0, b30: 0, b60: 0, b90: 0, b90p: 0, total: 0 });
    r[k] += it.bal; r.total += it.bal;
  }
  const rows = Object.values(by).sort((a, b) => b.total - a.total);
  const tot = { party: 'Total', _b: 1, total: sum(rows, r => r.total) };
  for (const [k] of BUCKETS) tot[k] = sum(rows, r => r[k]);
  rows.push(tot);
  return { rows, total: tot.total, items };
}
async function ageingReport(db, kind, asof) {
  const ag = await ageing(db, kind, asof);
  const nm = kind === 'sale' ? 'Receivables' : 'Payables';
  const det = [...ag.items].sort((x, y) => (x.party < y.party ? -1 : x.party > y.party ? 1 : x.date < y.date ? -1 : x.date > y.date ? 1 : 0))
    .map(i => ({ party: i.party, no: i.no, date: i.date, due: i.due, bal: i.bal }));
  return { title: `${nm} Ageing`, subtitle: `As at ${asof} (days past due date)`, blocks: [
    block('Summary', ageingCols(), ag.rows),
    block('Open items', [['party', 'Party', T], ['no', 'Document', T], ['date', 'Date', T], ['due', 'Due', T], ['bal', 'Balance', M]], det)] };
}

// ---------- cost accounting ----------
async function runCostsheet(db, rid) {
  const r = await db.get('SELECT * FROM production_runs WHERE id=?', [rid]);
  if (!r) throw new AcctError('Run not found');
  const rates = JSON.parse(r.rates_json || '{}');
  const outs = await db.all('SELECT o.*, i.name, i.std_yield, i.std_price FROM production_outputs o JOIN items i ON i.id=o.item_id WHERE run_id=?', [rid]);
  const posted = r.status === 'posted';
  const lab = trunc6(r.labour_hours * toCents(rates.labour_rate_hr || 0));
  const pw = trunc6(r.power_kwh * toCents(rates.power_rate_kwh || 0));
  const oh = trunc6((r.input_kg / 1000) * toCents(rates.overhead_per_tonne || 0));
  const rows = [
    { label: `Grain consumed ${n1(r.input_kg)} kg (weighted average cost)`, amt: r.wheat_cost, _i: 1 },
    { label: `Direct labour ${r.labour_hours} h @ ${rates.labour_rate_hr}`, amt: lab, _i: 1 },
    { label: `Power ${Math.round(r.power_kwh).toLocaleString('en-US')} kWh @ ${rates.power_rate_kwh}`, amt: pw, _i: 1 },
    { label: `Production overhead @ ${rates.overhead_per_tonne} per tonne`, amt: oh, _i: 1 },
    { label: 'Other overhead', amt: r.other_overhead, _i: 1 },
    { label: 'Total production cost', amt: (r.wheat_cost || 0) + (r.conv_cost || 0), _b: 1 },
    { label: `Less abnormal loss expensed (${n1(r.abnormal_kg || 0)} kg above ${rates.normal_loss_pct}% normal)`, amt: -(r.abnormal_cost || 0), _i: 1 },
    { label: 'Cost allocated to products (relative sales value)', amt: r.cost_to_allocate, _b: 1 }];
  const orows = outs.map(o => {
    const y = (o.qty / r.input_kg) * 100;
    return { item: o.name, qty: o.qty, y, sy: o.std_yield, v: y - o.std_yield, basis: o.alloc_basis, cost: o.alloc_cost,
      ckg: o.alloc_cost && o.qty ? o.alloc_cost / o.qty / 100 : null, std: o.std_price / 100 };
  });
  return { title: `Production Cost Sheet ${r.no}`, subtitle: `${r.date} ${r.shift || ''} | status: ${r.status} | loss ${n1(r.loss_kg || 0)} kg`, blocks: [
    block('Cost build-up', [['label', '', T], ['amt', 'KES', M]], rows, posted ? '' : 'Run not yet posted: costs will be computed at approval.'),
    block('Outputs and allocation', [['item', 'Product', T], ['qty', 'Output kg', Q], ['y', 'Yield %', P], ['sy', 'Std yield %', P], ['v', 'Variance pp', P], ['basis', 'Sales-value basis', M], ['cost', 'Allocated cost', M],
      ['ckg', 'Cost per kg', 'n2'], ['std', 'Std price/kg', 'n2']], orows)] };
}

async function costSummary(db, f, t) {
  const rows = [];
  const tot = { inp: 0, wc: 0, cv: 0, fl: 0, ab: 0 };
  for (const r of await db.all("SELECT * FROM production_runs WHERE status='posted' AND date BETWEEN ? AND ? ORDER BY date, no", [f, t])) {
    const fl = await db.get("SELECT o.qty, o.alloc_cost FROM production_outputs o JOIN items i ON i.id=o.item_id WHERE o.run_id=? AND i.kind='finished'", [r.id]);
    const gname = (await db.val('SELECT name FROM items WHERE id=?', [r.raw_item_id])) || '-';
    rows.push({ no: r.no, date: r.date, grain: gname, inp: r.input_kg / 1000, wc: r.wheat_cost, cv: r.conv_cost, tc: r.wheat_cost + r.conv_cost,
      ext: fl ? pct(fl.qty, r.input_kg) : null, loss: pct(r.loss_kg, r.input_kg), ckg: fl ? fl.alloc_cost / fl.qty / 100 : null,
      cvt: r.conv_cost / 100 / (r.input_kg / 1000), ab: r.abnormal_cost });
    tot.inp += r.input_kg; tot.wc += r.wheat_cost; tot.cv += r.conv_cost; tot.ab += r.abnormal_cost; tot.fl += fl ? fl.qty : 0;
  }
  if (rows.length) {
    const flc = Number(await db.val("SELECT COALESCE(SUM(o.alloc_cost),0) FROM production_outputs o JOIN production_runs r ON r.id=o.run_id JOIN items i ON i.id=o.item_id WHERE r.status='posted' AND r.date BETWEEN ? AND ? AND i.kind='finished'", [f, t]));
    rows.push({ no: 'Total / average', inp: tot.inp / 1000, wc: tot.wc, cv: tot.cv, tc: tot.wc + tot.cv, ext: pct(tot.fl, tot.inp),
      loss: null, ckg: tot.fl ? flc / tot.fl / 100 : null, cvt: tot.cv / 100 / (tot.inp / 1000), ab: tot.ab, _b: 1 });
  }
  const cols = [['no', 'Run', T], ['date', 'Date', T], ['grain', 'Grain', T], ['inp', 'Grain milled (t)', 'n1'], ['wc', 'Grain cost', M], ['cv', 'Conversion cost', M], ['tc', 'Total cost', M],
    ['ext', 'Main-product extraction %', P], ['loss', 'Loss %', P], ['ckg', 'Main-product cost / kg', 'n2'], ['cvt', 'Conversion / tonne', 'n2'], ['ab', 'Abnormal loss', M]];
  return { title: 'Production Cost Summary', subtitle: `${f} to ${t}`, blocks: [block('', cols, rows, 'Main product = flour or maize meal. Its cost per kg is after allocating joint costs to the by-products (bran, pollard, germ) by relative sales value.')] };
}

async function yieldAnalysis(db, f, t) {
  const tol = Number(await setting(db, 'yield_tol_pp'));
  const normal = Number(await setting(db, 'normal_loss_pct'));
  const runs = await db.all("SELECT * FROM production_runs WHERE status='posted' AND date BETWEEN ? AND ? ORDER BY date, no", [f, t]);
  const used = new Set();
  for (const r of runs) for (const o of await db.all('SELECT item_id FROM production_outputs WHERE run_id=?', [r.id])) used.add(o.item_id);
  const items = (await db.all("SELECT * FROM items WHERE kind!='raw' AND active=1 ORDER BY id")).filter(i => used.has(i.id));
  const rows = [];
  for (const r of runs) {
    const d = { no: r.no, date: r.date, inp: r.input_kg / 1000 };
    for (const it of items) {
      const o = await db.get('SELECT qty FROM production_outputs WHERE run_id=? AND item_id=?', [r.id, it.id]);
      d[it.code] = o ? (o.qty / r.input_kg) * 100 : 0.0;
    }
    d.loss = (r.loss_kg / r.input_kg) * 100;
    const main = await db.get("SELECT o.qty, i.std_yield FROM production_outputs o JOIN items i ON i.id=o.item_id WHERE o.run_id=? AND i.kind='finished'", [r.id]);
    d.var = main ? (main.qty / r.input_kg) * 100 - main.std_yield : 0.0;
    d.flag = Math.abs(d.var) > tol || d.loss > normal + 0.5 ? 'Review' : '';
    rows.push(d);
  }
  const cols = [['no', 'Run', T], ['date', 'Date', T], ['inp', 'Grain (t)', 'n1'], ...items.map(i => [i.code, `${i.name.split('(')[0].trim()} %`, P]), ['loss', 'Loss %', P], ['var', 'Main-product var. pp', P], ['flag', 'Flag', T]];
  return { title: 'Milling Yield Analysis', subtitle: `${f} to ${t}. Standard main-product yield per item master; tolerance +/-${tol} pp; normal loss ${await setting(db, 'normal_loss_pct')}%`, blocks: [block('', cols, rows)] };
}

async function overheadAbsorption(db, f, t) {
  const b = await balances(db, f, t);
  const rows = []; let act = 0;
  for (const c of ['5100', '5200', '5300', '5400', '5500']) {
    rows.push({ label: `${c} ${b[c].name}`, amt: b[c].net, _i: 1 });
    act += b[c].net;
  }
  const ab = -b['5990'].net;
  rows.push({ label: 'Total actual production overheads', amt: act, _b: 1 }, { label: 'Overheads absorbed into stock (milling runs)', amt: ab },
    { label: 'Under-absorbed / (over-absorbed) expensed to profit or loss', amt: act - ab, _b: 1 });
  return { title: 'Overhead Absorption Analysis', subtitle: `${f} to ${t}`, blocks: [block('', [['label', '', T], ['amt', 'KES', M]], rows,
    'Under-absorption arises when actual conversion costs exceed the standard rates charged to production; it is expensed in the period.')] };
}

async function inventoryValuation(db, asof) {
  const rows = []; let tc = 0;
  for (const it of await db.all('SELECT * FROM items WHERE active=1 ORDER BY id')) {
    const [q, v] = await stock(db, it.id, asof);
    const nrv = mul(q, it.std_price);
    const flag = it.kind !== 'raw' && nrv < v ? 'NRV below cost: write down' : '';
    rows.push({ item: it.name, qty: q, val: v, wac: q ? v / q / 100 : 0, std: it.std_price / 100, nrv: it.kind !== 'raw' ? nrv : null, flag });
    tc += v;
  }
  rows.push({ item: 'Total', val: tc, _b: 1 });
  return { title: 'Inventory Valuation', subtitle: `As at ${asof} (weighted average cost; NRV test uses standard selling prices)`, blocks: [
    block('', [['item', 'Item', T], ['qty', 'Qty (kg)', Q], ['val', 'Cost', M], ['wac', 'Avg cost/kg', 'n2'], ['std', 'Std price/kg', 'n2'], ['nrv', 'NRV (est.)', M], ['flag', 'IAS 2 flag', T]], rows)] };
}

async function stockCard(db, itemId, f, t) {
  const it = await db.get('SELECT * FROM items WHERE id=?', [itemId]);
  if (!it) throw new AcctError('Item not found');
  const [oq, ov] = await stock(db, itemId, prevDay(f));
  const rows = [{ date: f, ref: 'Opening', lot: '', qty: null, val: null, bq: oq, bv: ov, _b: 1 }];
  let bq = oq, bv = ov;
  for (const m of await db.all('SELECT * FROM stock_moves WHERE item_id=? AND date BETWEEN ? AND ? ORDER BY date, id', [itemId, f, t])) {
    bq += m.qty; bv += Number(m.value);
    rows.push({ date: m.date, ref: m.ref_type, lot: m.lot, qty: m.qty, val: Number(m.value), bq: Math.round(bq * 1000) / 1000, bv });
  }
  return { title: `Stock Card: ${it.name}`, subtitle: `${f} to ${t}`, blocks: [block('', [['date', 'Date', T], ['ref', 'Source', T], ['lot', 'Lot / doc', T], ['qty', 'Qty kg', Q], ['val', 'Value', M], ['bq', 'Balance kg', Q], ['bv', 'Balance value', M]], rows)] };
}

async function profitability(db, f, t) {
  const rows = [];
  for (const it of await db.all("SELECT * FROM items WHERE kind!='raw' AND active=1 ORDER BY id")) {
    const r = await db.get("SELECT COALESCE(SUM(qty),0) AS q, COALESCE(SUM(net),0) AS rev, COALESCE(SUM(cogs),0) AS cogs FROM sales WHERE item_id=? AND status='posted' AND date BETWEEN ? AND ?", [it.id, f, t]);
    const q = Number(r.q), rev = Number(r.rev), cogs = Number(r.cogs);
    rows.push({ item: it.name, qty: q, rev, cogs, gm: rev - cogs, gmp: pct(rev - cogs, rev), price: q ? rev / q / 100 : null, cost: q ? cogs / q / 100 : null });
  }
  const t_ = { item: 'Total', qty: sum(rows, r => r.qty), rev: sum(rows, r => r.rev), cogs: sum(rows, r => r.cogs), _b: 1 };
  t_.gm = t_.rev - t_.cogs; t_.gmp = pct(t_.gm, t_.rev);
  rows.push(t_);
  const cust = (await db.all("SELECT c.id, c.name, SUM(s.net) AS rev, SUM(s.net-s.cogs) AS gm, SUM(s.qty) AS q FROM sales s JOIN customers c ON c.id=s.customer_id WHERE s.status='posted' AND s.date BETWEEN ? AND ? GROUP BY c.id, c.name ORDER BY rev DESC", [f, t]))
    .map(c => ({ name: c.name, q: Number(c.q), rev: Number(c.rev), gm: Number(c.gm), gmp: pct(Number(c.gm), Number(c.rev)) }));
  return { title: 'Product and Customer Profitability', subtitle: `${f} to ${t} (revenue net of VAT; cost at weighted average)`, blocks: [
    block('By product', [['item', 'Product', T], ['qty', 'Sold kg', Q], ['rev', 'Revenue', M], ['cogs', 'Cost of sales', M], ['gm', 'Gross margin', M], ['gmp', 'GM %', P], ['price', 'Avg price/kg', 'n2'], ['cost', 'Avg cost/kg', 'n2']], rows),
    block('By customer', [['name', 'Customer', T], ['q', 'Kg', Q], ['rev', 'Revenue', M], ['gm', 'Gross margin', M], ['gmp', 'GM %', P]], cust)] };
}

async function wheatPurchases(db, f, t) {
  const rows = [];
  for (const r of await db.all("SELECT s.id AS sid, s.name, i.id AS iid, i.name AS iname, SUM(b.qty) AS q, SUM(b.net) AS net, MIN(b.unit_price) AS lo, MAX(b.unit_price) AS hi, COUNT(*) AS n FROM bills b JOIN suppliers s ON s.id=b.supplier_id JOIN items i ON i.id=b.item_id WHERE b.kind='grain' AND b.status='posted' AND b.date BETWEEN ? AND ? GROUP BY s.id, s.name, i.id, i.name ORDER BY s.name, i.name", [f, t])) {
    const q = Number(r.q), net = Number(r.net);
    rows.push({ name: r.name, iname: r.iname, n: Number(r.n), q, net, avg: q ? net / q / 100 : null, lo: Number(r.lo) / 100, hi: Number(r.hi) / 100 });
  }
  return { title: 'Grain Purchases by Supplier', subtitle: `${f} to ${t}`, blocks: [block('', [['name', 'Supplier', T], ['iname', 'Grain', T], ['n', 'Deliveries', 'n0'], ['q', 'Kg', Q], ['net', 'Net cost', M], ['avg', 'Avg price/kg', 'n2'], ['lo', 'Lowest', 'n2'], ['hi', 'Highest', 'n2']], rows)] };
}

// ---------- management accounts ----------
/** Budget total per account group for months overlapping [f,t] (whole months). */
async function budgetFor(db, f, t) {
  const out = {};
  for (const r of await db.all('SELECT a.grp, SUM(b.amount) AS amt FROM budgets b JOIN accounts a ON a.id=b.account_id WHERE b.period BETWEEN ? AND ? GROUP BY a.grp', [f.slice(0, 7), t.slice(0, 7)])) out[r.grp] = Number(r.amt);
  return out;
}

async function mgmtPack(db, period) {
  const f = som(period), t = eom(period);
  const ytdF = `${period.slice(0, 4)}-01-01`;
  const m = await pnlData(db, f, t), y = await pnlData(db, ytdF, t);
  const bm = await budgetFor(db, f, t), by = await budgetFor(db, ytdF, t);
  const bud = bd => {
    const rev = bd['Revenue'] || 0;
    const cos = (bd['Cost of sales'] || 0) + (bd['Production overheads'] || 0);
    const dist = bd['Distribution costs'] || 0, adm = bd['Administrative expenses'] || 0;
    return { revenue: rev, cos_total: cos, gross: rev - cos, dist, admin: adm, operating: rev - cos - dist - adm };
  };
  const b1 = bud(bm), b2 = bud(by);
  const lines = [['Revenue', 'revenue', 1, 0], ['Cost of sales and net production overheads', 'cos_total', -1, 0], ['Gross profit', 'gross', 1, 1],
    ['Distribution costs', 'dist', -1, 0], ['Administrative expenses', 'admin', -1, 0], ['Operating profit', 'operating', 1, 1]];
  const rows = lines.map(([label, k, s, bold]) => {
    const a1 = s * m[k], a2 = s * y[k], c1 = s * b1[k], c2 = s * b2[k];
    return { label, a: a1, b: c1, v: a1 - c1, ya: a2, yb: c2, yv: a2 - c2, _b: bold };
  });
  rows.push({ label: 'Profit for the period (statutory basis)', a: m.net, b: null, v: null, ya: y.net, yb: null, yv: null, _b: 1 });
  const pcols = [['label', '', T], ['a', 'Month actual', M], ['b', 'Month budget', M], ['v', 'Variance', M], ['ya', 'YTD actual', M], ['yb', 'YTD budget', M], ['yv', 'YTD variance', M]];

  const ar = await ageing(db, 'sale', t), ap = await ageing(db, 'bill', t);
  const sp = await sofpData(db, t);
  const cf = await cashflowData(db, f, t);
  const runs = await db.get("SELECT COUNT(*) AS n, COALESCE(SUM(input_kg),0) AS inp, COALESCE(SUM(loss_kg),0) AS loss, COALESCE(SUM(abnormal_cost),0) AS ab, COALESCE(SUM(conv_cost),0) AS cv FROM production_runs WHERE status='posted' AND date BETWEEN ? AND ?", [f, t]);
  const fl = await db.get("SELECT COALESCE(SUM(o.qty),0) AS q, COALESCE(SUM(o.alloc_cost),0) AS c FROM production_outputs o JOIN production_runs r ON r.id=o.run_id JOIN items i ON i.id=o.item_id WHERE i.kind='finished' AND r.status='posted' AND r.date BETWEEN ? AND ?", [f, t]);
  for (const k of ['n', 'inp', 'loss', 'ab', 'cv']) runs[k] = Number(runs[k]);
  fl.q = Number(fl.q); fl.c = Number(fl.c);
  const days = daysBetween(t, f) + 1;
  const cogsM = m.cos_total;
  const purch = Number(await db.val("SELECT COALESCE(SUM(total),0) FROM bills WHERE status='posted' AND date BETWEEN ? AND ?", [f, t]));
  const k = [
    { k: 'Revenue (month)', v: m.revenue, kind: M }, { k: 'Gross margin %', v: pct(m.gross, m.revenue), kind: P },
    { k: 'Operating profit margin %', v: pct(m.operating, m.revenue), kind: P }, { k: 'Net profit (month)', v: m.net, kind: M },
    { k: 'Cash and bank at month end', v: sp.cash, kind: M }, { k: 'Net cash movement in month', v: cf.net, kind: M },
    { k: 'Grain milled (tonnes)', v: runs.inp / 1000, kind: 'n1' }, { k: 'Main-product (flour / meal) extraction %', v: pct(fl.q, runs.inp), kind: P },
    { k: 'Process loss %', v: pct(runs.loss, runs.inp), kind: P }, { k: 'Main-product cost per kg (after joint-cost allocation)', v: fl.q ? fl.c / fl.q / 100 : null, kind: 'n2' },
    { k: 'Conversion cost per tonne milled', v: runs.inp ? runs.cv / 100 / (runs.inp / 1000) : null, kind: 'n2' },
    { k: 'Debtor days (receivables / month revenue x days)', v: m.revenue ? (ar.total / m.revenue) * days : null, kind: 'n1' },
    { k: 'Creditor days (payables / month purchases x days)', v: purch ? (ap.total / purch) * days : null, kind: 'n1' },
    { k: 'Inventory days (inventory / month cost of sales x days)', v: cogsM ? (sp.inv / cogsM) * days : null, kind: 'n1' },
    { k: 'Current ratio', v: sp.cl ? sp.ca / sp.cl : null, kind: 'n2' }];
  return { title: 'Management Accounts Pack', subtitle: `Month of ${period} (budget figures from budget table)`, blocks: [
    block('Key performance indicators', [['k', 'Indicator', T], ['v', 'Value', 'auto']], k),
    block('Performance against budget', pcols, rows, 'Variance = actual minus budget for the amounts as presented (positive is favourable for revenue/profit lines, adverse for costs when positive).'),
    block('Receivables ageing', ageingCols(), ar.rows), block('Payables ageing', ageingCols(), ap.rows),
    block('Cash flow summary', [['label', '', T], ['amt', 'KES', M]], [{ label: 'Operating', amt: cf.op }, { label: 'Investing', amt: cf.inv }, { label: 'Financing', amt: cf.fin }, { label: 'Net movement', amt: cf.net, _b: 1 }]),
    block('Production activity', [['label', '', T], ['v', 'Value', 'auto']], [{ label: 'Milling runs', v: runs.n, kind: 'n0' }, { label: 'Abnormal loss expensed', v: runs.ab, kind: M }])] };
}

async function budgetVariance(db, f, t) {
  const b = await balances(db, f, t);
  const rows = [];
  for (const r of await db.all('SELECT a.id, a.code, a.name, a.type, SUM(bd.amount) AS amt FROM budgets bd JOIN accounts a ON a.id=bd.account_id WHERE bd.period BETWEEN ? AND ? GROUP BY a.id, a.code, a.name, a.type ORDER BY a.code', [f.slice(0, 7), t.slice(0, 7)])) {
    const amt = Number(r.amt);
    const act = r.type === 'income' ? -b[r.code].net : b[r.code].net;
    rows.push({ code: r.code, name: r.name, act, bud: amt, var: act - amt, varp: pct(act - amt, amt) });
  }
  return { title: 'Budget Variance by Account', subtitle: `${f} to ${t}`, blocks: [block('', [['code', 'Code', T], ['name', 'Account', T], ['act', 'Actual', M], ['bud', 'Budget', M], ['var', 'Variance', M], ['varp', 'Var %', P]], rows)] };
}

async function payrollSummary(db, period) {
  const rows = [];
  for (const l of await db.all(`SELECT e.no AS eno, e.name, e.dept AS edept, l.* FROM payroll_lines l JOIN payroll_runs r ON r.id=l.run_id JOIN employees e ON e.id=l.employee_id
    WHERE r.period=? AND r.status='posted' ORDER BY e.no`, [period])) {
    rows.push({ no: l.eno, name: l.name, dept: l.edept, gross: l.gross, nssf: l.nssf_ee, shif: l.shif, hl: l.housing_ee, paye: l.paye, net: l.net, er: Number(l.nssf_er) + Number(l.housing_er) });
  }
  if (rows.length) {
    const tot = { name: 'Total', _b: 1 };
    for (const k of ['gross', 'nssf', 'shif', 'hl', 'paye', 'net', 'er']) tot[k] = sum(rows, r => Number(r[k]));
    rows.push(tot);
  }
  return { title: 'Payroll Summary', subtitle: `Period ${period}`, blocks: [block('', [['no', 'No', T], ['name', 'Employee', T], ['dept', 'Dept', T], ['gross', 'Gross', M], ['nssf', 'NSSF (ee)', M], ['shif', 'SHIF', M], ['hl', 'Housing levy (ee)', M], ['paye', 'PAYE', M], ['net', 'Net pay', M], ['er', 'Employer NSSF+levy', M]], rows)] };
}

async function fixedAssetRegister(db, asof) {
  const rows = [];
  for (const a of await db.all("SELECT * FROM assets WHERE status='posted' AND acq_date<=? ORDER BY code", [asof])) {
    const dep = Number(await db.val("SELECT COALESCE(SUM(l.amount),0) FROM depn_lines l JOIN depn_runs r ON r.id=l.run_id WHERE l.asset_id=? AND r.status='posted' AND r.period<=?", [a.id, asof.slice(0, 7)]));
    rows.push({ code: a.code, name: a.name, cls: (ASSET_CLASSES[a.cls] || [])[3] || a.cls, date: a.acq_date, cost: a.cost, life: a.life_months, dep, nbv: a.cost - dep });
  }
  if (rows.length) rows.push({ name: 'Total', _b: 1, cost: sum(rows, r => r.cost), dep: sum(rows, r => r.dep), nbv: sum(rows, r => r.nbv) });
  return { title: 'Fixed Asset Register', subtitle: `As at ${asof}`, blocks: [block('', [['code', 'Code', T], ['name', 'Asset', T], ['cls', 'Class', T], ['date', 'Acquired', T], ['life', 'Life (months)', 'n0'], ['cost', 'Cost', M], ['dep', 'Accum. depn', M], ['nbv', 'NBV', M]], rows)] };
}

// ---------- registry ----------
// key: [title, group, fn(db, params), paramSpec]. paramSpec: f,t (from/to), asof, period, run(id), item, account
const REPORTS = {
  pnl: ['Statement of Profit or Loss', 'Financial statements', (db, p) => incomeStatement(db, p.f, p.t), 'ft'],
  sofp: ['Statement of Financial Position', 'Financial statements', (db, p) => financialPosition(db, p.asof), 'asof'],
  cashflow: ['Statement of Cash Flows', 'Financial statements', (db, p) => cashFlow(db, p.f, p.t), 'ft'],
  soce: ['Statement of Changes in Equity', 'Financial statements', (db, p) => changesInEquity(db, p.f, p.t), 'ft'],
  notes: ['Notes (PPE, inventories, receivables)', 'Financial statements', (db, p) => notes(db, p.asof), 'asof'],
  tb: ['Trial Balance', 'Financial statements', (db, p) => trialBalance(db, p.asof), 'asof'],
  vat: ['VAT Return Workings', 'Financial statements', (db, p) => vatReturn(db, p.f, p.t), 'ft'],
  gl: ['General Ledger (by account)', 'Ledgers and registers', (db, p) => generalLedger(db, p.account, p.f, p.t), 'ft,account'],
  journals: ['Journal Register', 'Ledgers and registers', (db, p) => journalRegister(db, p.f, p.t), 'ft'],
  far: ['Fixed Asset Register', 'Ledgers and registers', (db, p) => fixedAssetRegister(db, p.asof), 'asof'],
  payroll: ['Payroll Summary', 'Ledgers and registers', (db, p) => payrollSummary(db, p.period), 'period'],
  ar: ['Receivables Ageing', 'Ledgers and registers', (db, p) => ageingReport(db, 'sale', p.asof), 'asof'],
  ap: ['Payables Ageing', 'Ledgers and registers', (db, p) => ageingReport(db, 'bill', p.asof), 'asof'],
  costsummary: ['Production Cost Summary', 'Cost accounting', (db, p) => costSummary(db, p.f, p.t), 'ft'],
  costsheet: ['Production Cost Sheet (single run)', 'Cost accounting', (db, p) => runCostsheet(db, Number(p.id)), 'run'],
  yield: ['Milling Yield Analysis', 'Cost accounting', (db, p) => yieldAnalysis(db, p.f, p.t), 'ft'],
  absorb: ['Overhead Absorption Analysis', 'Cost accounting', (db, p) => overheadAbsorption(db, p.f, p.t), 'ft'],
  invval: ['Inventory Valuation', 'Cost accounting', (db, p) => inventoryValuation(db, p.asof), 'asof'],
  stockcard: ['Stock Card', 'Cost accounting', (db, p) => stockCard(db, Number(p.item), p.f, p.t), 'ft,item'],
  profit: ['Product and Customer Profitability', 'Cost accounting', (db, p) => profitability(db, p.f, p.t), 'ft'],
  wheat: ['Grain Purchases by Supplier', 'Cost accounting', (db, p) => wheatPurchases(db, p.f, p.t), 'ft'],
  mgmt: ['Management Accounts Pack', 'Management accounts', (db, p) => mgmtPack(db, p.period), 'period'],
  budget: ['Budget Variance by Account', 'Management accounts', (db, p) => budgetVariance(db, p.f, p.t), 'ft'],
};

/** Report as CSV text (one section per block). */
function reportToCsv(rep) {
  const esc = v => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const lines = [esc(rep.title), esc(rep.subtitle)];
  for (const b of rep.blocks) {
    if (b.heading) lines.push('', esc(b.heading));
    lines.push(b.cols.map(c => esc(c[1])).join(','));
    for (const r of b.rows) {
      lines.push(b.cols.map(([k, , kind]) => {
        const v = r[k];
        if (v == null) return '';
        const kk = kind === 'auto' ? (r.kind || 'n2') : kind;
        return esc(kk === 'm' ? (v / 100).toFixed(2) : typeof v === 'number' ? (Number.isInteger(v) ? v : v.toFixed(3)) : v);
      }).join(','));
    }
    if (b.note) lines.push(esc(b.note));
  }
  return lines.join('\n') + '\n';
}

module.exports = {
  M, Q, P, T, ASSET_CLASSES, eom, som, prevDay, shiftPeriod, daysBetween, block, pct,
  balances, pnlData, cumulativeProfit, trialBalance, incomeStatement, sofpData, financialPosition, cashflowData, cashFlow,
  changesInEquity, notes, vatReturn, generalLedger, journalRegister, openItems, ageing, ageingCols, ageingReport,
  runCostsheet, costSummary, yieldAnalysis, overheadAbsorption, inventoryValuation, stockCard, profitability, wheatPurchases,
  budgetFor, mgmtPack, budgetVariance, payrollSummary, fixedAssetRegister, REPORTS, reportToCsv,
};
