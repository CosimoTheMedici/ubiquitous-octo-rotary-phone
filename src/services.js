// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
/** Refours System of Production business logic: documents, maker-checker approval, posting to the ledger.
 *  Every function is async and takes `db` (core.js Db) first, mirroring services.py (camelCase names). */
const C = require('./core');
const { AcctError, SoDError, tx, audit, now, today, fmt, fmtq, mul, pctOf, toCents, roundHalfUp,
  setting, moneySetting, nextNo, postJournal, reverseJournal, stock, stockMove, issueValue, acct, ensurePeriod } = C;

const TABLES = { bill: 'bills', sale: 'sales', payment: 'payments', run: 'production_runs', payroll: 'payroll_runs',
  depn: 'depn_runs', asset: 'assets', mj: 'manual_journals' };
const ASSET_CLASSES = { plant: ['1500', '1510', '5500', 'Plant and machinery'],
  vehicles: ['1520', '1530', '6300', 'Motor vehicles'], office: ['1540', '1550', '6310', 'Office equipment'] };
const BANKS = ['1000', '1010', '1020']; // cash, bank, M-Pesa clearing

const U = user => user.username;
const sum = (a, f = x => x) => a.reduce((s, x) => s + Number(f(x)), 0);
/** a*b truncated toward zero, immune to binary-float noise (mirrors int(Decimal(a)*b)) */
const decMul = (a, b) => Math.trunc(Math.round(a * b * 1e6) / 1e6);
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

async function vatRate(db, code) { return code === 'S' ? parseFloat(await setting(db, 'vat_standard')) : 0.0; }

async function newDoc(db, table, kind, prefix, user, fields) {
  const no = await nextNo(db, prefix, prefix);
  fields = { ...fields, no, status: 'pending', created_by: U(user), created_at: now() };
  const keys = Object.keys(fields);
  const r = await db.run(`INSERT INTO ${table}(${keys.map(k => '`' + k + '`').join(',')}) VALUES(${keys.map(() => '?').join(',')})`, keys.map(k => fields[k]));
  await audit(db, U(user), `${kind}.create`, table, r.insertId, { no });
  return r.insertId;
}
function due(date, days) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + Number(days))).toISOString().slice(0, 10);
}

// ---------------- maker-checker ----------------
const APPROVER_ROLES = ['accountant', 'manager', 'owner'];
/**
 * Control violations stop everybody except a super user, who may proceed by giving a reason (10+ characters).
 * Every override is written to the `overrides` table and the audit chain, and shows up in internal audit test A-06.
 */
async function needOverride(db, user, ctx, violations, action, entity, entityId) {
  if (!violations.length) return;
  if (!C.isSuper(user)) throw new SoDError(violations[0][1]);
  const reason = String((ctx && ctx.override_reason) || '').trim();
  if (reason.length < 10) {
    const e = new SoDError(`${violations.map(v => v[1]).join('; ')}. You have super rights: resend with an override reason (at least 10 characters) to proceed.`);
    e.overridable = true;
    throw e;
  }
  for (const [rule, msg] of violations) {
    await db.run('INSERT INTO overrides(ts,usr,action,entity,entity_id,rule,reason) VALUES(?,?,?,?,?,?,?)', [now(), U(user), action, entity, String(entityId), rule, reason]);
    await audit(db, U(user), 'control.override', entity, entityId, { rule, message: msg, reason });
  }
}
async function checkApprover(db, doc, user, amount = 0, ctx = {}, entity = '') {
  const v = [];
  if (!APPROVER_ROLES.includes(user.role)) v.push(['role', 'Only an accountant or manager can approve and post']);
  if (doc.created_by === U(user)) v.push(['sod', 'Segregation of duties: you cannot approve a transaction you created']);
  if (amount > await moneySetting(db, 'approval_limit') && !['manager', 'owner'].includes(user.role))
    v.push(['limit', `Amount ${fmt(amount)} exceeds your approval limit; a manager must approve`]);
  await needOverride(db, user, ctx, v, 'approve', entity, doc.id);
}
async function getDoc(db, kind, id) {
  if (!TABLES[kind]) throw new AcctError('Unknown document type');
  const d = await db.get(`SELECT * FROM ${TABLES[kind]} WHERE id=?`, [id]);
  if (!d) throw new AcctError('Document not found');
  return d;
}
async function approve(db, kind, id, user, ctx = {}) {
  return tx(db, async () => {
    const d = await getDoc(db, kind, id);
    if (d.status !== 'pending') throw new AcctError(`Document is ${d.status}, not pending`);
    await checkApprover(db, d, user, await docAmount(db, kind, d), ctx, TABLES[kind]);
    const jid = await POSTERS[kind](db, d, user);
    await db.run(`UPDATE ${TABLES[kind]} SET status='posted', approved_by=?, approved_at=?, journal_id=? WHERE id=?`, [U(user), now(), jid, id]);
    await audit(db, U(user), `${kind}.approve`, TABLES[kind], id, { journal: jid });
  });
}
async function reject(db, kind, id, user, reason, ctx = {}) {
  return tx(db, async () => {
    const d = await getDoc(db, kind, id);
    if (d.status !== 'pending') throw new AcctError('Only pending documents can be rejected');
    if (!APPROVER_ROLES.includes(user.role)) await needOverride(db, user, ctx, [['role', 'Only an accountant or manager can reject']], 'reject', TABLES[kind], id);
    if (!String(reason || '').trim()) throw new AcctError('A reason is required');
    await db.run(`UPDATE ${TABLES[kind]} SET status='rejected', note=? WHERE id=?`, [reason, id]);
    await audit(db, U(user), `${kind}.reject`, TABLES[kind], id, { reason });
  });
}
async function docAmount(db, kind, d) {
  if (kind === 'bill' || kind === 'sale') return d.total;
  if (kind === 'payment') return d.amount;
  if (kind === 'asset') return d.cost;
  if (kind === 'payroll') return Number(await db.val('SELECT COALESCE(SUM(gross),0) FROM payroll_lines WHERE run_id=?', [d.id]));
  if (kind === 'mj') return sum(JSON.parse(d.lines_json), l => parseInt(l[1], 10));
  return 0;
}
/** Reverse a posted document (new reversing journal + reversing stock moves); original stays visible. */
async function voidDoc(db, kind, id, user, reason, ctx = {}) {
  return tx(db, async () => {
    const d = await getDoc(db, kind, id);
    if (!APPROVER_ROLES.includes(user.role)) await needOverride(db, user, ctx, [['role', 'Only an accountant or manager can void']], 'void', TABLES[kind], id);
    if (d.status !== 'posted') throw new AcctError('Only posted documents can be voided');
    if (!String(reason || '').trim()) throw new AcctError('A reason is required');
    if (kind === 'bill' && await db.get("SELECT 1 AS x FROM payments WHERE kind='supplier' AND doc_id=? AND status='posted'", [id]))
      throw new AcctError('Void or reverse the payments against this bill first');
    if (kind === 'sale' && await db.get("SELECT 1 AS x FROM payments WHERE kind='receipt' AND doc_id=? AND status='posted'", [id]))
      throw new AcctError('Void the receipts against this invoice first');
    if (kind === 'asset' && await db.get("SELECT 1 AS x FROM depn_lines l JOIN depn_runs r ON r.id=l.run_id WHERE l.asset_id=? AND r.status='posted'", [id]))
      throw new AcctError('Asset has posted depreciation; void those runs first');
    if (kind === 'depn' && await db.get("SELECT 1 AS x FROM depn_runs WHERE status='posted' AND period>?", [d.period]))
      throw new AcctError('Void later depreciation runs first');
    const rj = await reverseJournal(db, d.journal_id, U(user), null, `VOID ${d.no !== undefined ? d.no : d.code}: ${reason}`);
    const moves = await db.all('SELECT * FROM stock_moves WHERE ref_type=? AND ref_id=?', [kind, id]);
    for (const m of moves) await stockMove(db, today(), m.item_id, -m.qty, -m.value, 'void:' + kind, id, rj, m.lot);
    for (const iid of new Set(moves.map(m => m.item_id))) {
      if ((await stock(db, iid))[0] < -1e-6) throw new AcctError('Voiding would make stock negative (goods already sold/consumed)');
    }
    await db.run(`UPDATE ${TABLES[kind]} SET status='void' WHERE id=?`, [id]);
    await audit(db, U(user), `${kind}.void`, TABLES[kind], id, { reason, reversal_journal: rj });
  });
}

// ---------------- purchases ----------------
async function createBill(db, user, supplierId, date, kind, itemId, qty, unitPrice, expenseAccountId, description, supplierRef, vatCode, netAmount = 0) {
  return tx(db, async () => {
    const sup = await db.get('SELECT * FROM suppliers WHERE id=?', [supplierId]);
    if (!sup) throw new AcctError('Choose a supplier');
    if (supplierRef && await db.get("SELECT 1 AS x FROM bills WHERE supplier_id=? AND supplier_ref=? AND status!='rejected'", [supplierId, supplierRef]))
      throw new AcctError(`Duplicate: supplier invoice '${supplierRef}' is already recorded for this supplier`);
    let net;
    if (kind === 'grain') {
      if (!itemId || qty <= 0 || unitPrice <= 0) throw new AcctError('Grain bills need an item, a quantity and a price');
      net = mul(qty, unitPrice);
    } else {
      if (netAmount <= 0 || !expenseAccountId) throw new AcctError('Expense bills need an account and a net amount');
      net = netAmount; qty = 0; unitPrice = 0; itemId = null;
    }
    const rate = await vatRate(db, vatCode);
    const vat = pctOf(net, rate);
    return newDoc(db, 'bills', 'bill', 'BILL', user, {
      supplier_id: supplierId, date, due_date: due(date, sup.terms_days), kind, item_id: itemId, qty, unit_price: unitPrice,
      expense_account_id: expenseAccountId || null, description, supplier_ref: supplierRef, net, vat_code: vatCode, vat_rate: rate, vat, total: net + vat });
  });
}
async function postBill(db, b, user) {
  const ls = [];
  if (b.kind === 'grain') {
    const it = await db.get('SELECT i.*, a.code AS inv_code FROM items i JOIN accounts a ON a.id=i.inv_account WHERE i.id=?', [b.item_id]);
    ls.push([it.inv_code, b.net, 0, b.description || it.name]);
  } else {
    const ea = await db.get('SELECT code FROM accounts WHERE id=?', [b.expense_account_id]);
    ls.push([ea.code, b.net, 0, b.description]);
  }
  if (b.vat) ls.push(['1150', b.vat, 0, 'Input VAT']);
  ls.push(['2000', 0, b.total, `${b.no} ${b.supplier_ref || ''}`]);
  const jid = await postJournal(db, b.date, `Purchase ${b.no}`, ls, 'bill', b.id, b.created_by, U(user));
  if (b.kind === 'grain') await stockMove(db, b.date, b.item_id, b.qty, b.net, 'bill', b.id, jid, b.no);
  return jid;
}

// ---------------- sales ----------------
async function createSale(db, user, customerId, date, itemId, qty, unitPrice) {
  return tx(db, async () => {
    const cu = await db.get('SELECT * FROM customers WHERE id=?', [customerId]);
    const it = await db.get("SELECT * FROM items WHERE id=? AND kind!='raw'", [itemId]);
    if (!cu || !it) throw new AcctError('Choose a customer and a finished product');
    if (qty <= 0 || unitPrice <= 0) throw new AcctError('Quantity and price must be positive');
    const net = mul(qty, unitPrice);
    const rate = await vatRate(db, it.vat_code);
    const vat = pctOf(net, rate);
    return newDoc(db, 'sales', 'sale', 'INV', user, {
      customer_id: customerId, date, due_date: due(date, cu.credit_days), item_id: itemId, qty, unit_price: unitPrice,
      net, vat_code: it.vat_code, vat_rate: rate, vat, total: net + vat });
  });
}
async function postSale(db, s, user) {
  const it = await db.get('SELECT * FROM items WHERE id=?', [s.item_id]);
  const code = async aid => db.val('SELECT code FROM accounts WHERE id=?', [aid]);
  const cogs = await issueValue(db, s.item_id, s.qty);
  const ls = [['1100', s.total, 0, `${s.no}`], [await code(it.sales_account), 0, s.net, it.name]];
  if (s.vat) ls.push(['2100', 0, s.vat, 'Output VAT']);
  ls.push([await code(it.cogs_account), cogs, 0, 'Cost of sales'], [await code(it.inv_account), 0, cogs, 'Stock issued']);
  const jid = await postJournal(db, s.date, `Sale ${s.no}`, ls, 'sale', s.id, s.created_by, U(user));
  await stockMove(db, s.date, s.item_id, -s.qty, -cogs, 'sale', s.id, jid, s.no);
  await db.run('UPDATE sales SET cogs=? WHERE id=?', [cogs, s.id]);
  return jid;
}

// ---------------- payments ----------------
async function outstanding(db, kind, id) {
  let t, p;
  if (kind === 'sale') {
    t = await db.val('SELECT total FROM sales WHERE id=?', [id]);
    p = await db.val("SELECT COALESCE(SUM(amount),0) FROM payments WHERE kind='receipt' AND doc_id=? AND status='posted'", [id]);
  } else {
    t = await db.val('SELECT total FROM bills WHERE id=?', [id]);
    p = await db.val("SELECT COALESCE(SUM(amount),0) FROM payments WHERE kind='supplier' AND doc_id=? AND status='posted'", [id]);
  }
  return Number(t) - Number(p);
}
async function createPayment(db, user, kind, date, partyId, docId, accountId, bankCode, amount, ref) {
  return tx(db, async () => {
    if (amount <= 0) throw new AcctError('Amount must be positive');
    if (!BANKS.includes(bankCode)) throw new AcctError('Choose cash or bank');
    const bank = await acct(db, bankCode);
    const f = { kind, date, amount, bank_account_id: bank.id, ref };
    if (kind === 'receipt') {
      if (!docId) throw new AcctError('Select the invoice being paid');
      Object.assign(f, { customer_id: partyId, doc_id: docId });
    } else if (kind === 'supplier') {
      if (!docId) throw new AcctError('Select the bill being paid');
      Object.assign(f, { supplier_id: partyId, doc_id: docId });
    } else {
      if (!accountId) throw new AcctError('Choose the account being paid/settled');
      Object.assign(f, { account_id: accountId });
    }
    return newDoc(db, 'payments', 'payment', 'PAY', user, f);
  });
}
async function postPayment(db, p, user) {
  const bank = await db.val('SELECT code FROM accounts WHERE id=?', [p.bank_account_id]);
  let ls;
  if (p.kind === 'receipt') {
    const s = await getDoc(db, 'sale', p.doc_id);
    if (s.status !== 'posted' || s.customer_id !== p.customer_id) throw new AcctError('Invoice is not a posted invoice for this customer');
    if (p.amount > await outstanding(db, 'sale', s.id)) throw new AcctError('Receipt exceeds the invoice balance');
    ls = [[bank, p.amount, 0, p.ref], ['1100', 0, p.amount, s.no]];
  } else if (p.kind === 'supplier') {
    const b = await getDoc(db, 'bill', p.doc_id);
    if (b.status !== 'posted' || b.supplier_id !== p.supplier_id) throw new AcctError('Bill is not a posted bill for this supplier');
    if (p.amount > await outstanding(db, 'bill', b.id)) throw new AcctError('Payment exceeds the bill balance');
    ls = [['2000', p.amount, 0, b.no], [bank, 0, p.amount, p.ref]];
  } else {
    const a = await db.get('SELECT * FROM accounts WHERE id=?', [p.account_id]);
    if (a.control) throw new AcctError("Sub-ledger control accounts cannot be paid through 'other payment'");
    ls = [[a.code, p.amount, 0, p.ref], [bank, 0, p.amount, p.ref]];
  }
  return postJournal(db, p.date, `${p.kind === 'receipt' ? 'Receipt' : 'Payment'} ${p.no}`, ls, 'payment', p.id, p.created_by, U(user));
}

// ---------------- milling ----------------
/** outputs: [[item_id, qty_kg]]; rawItemId: the grain milled (wheat or maize). */
async function createRun(db, user, date, shift, inputKg, labourHours, powerKwh, otherOverhead, outputs, note = '', rawItemId = null) {
  return tx(db, async () => {
    outputs = outputs.filter(([, q]) => q && q > 0);
    if (inputKg <= 0 || !outputs.length) throw new AcctError('Enter grain input and at least one output');
    if (sum(outputs, o => o[1]) > inputKg + 1e-6) throw new AcctError('Outputs exceed grain input: mass cannot be created');
    const raws = await db.all("SELECT * FROM items WHERE kind='raw' AND active=1");
    if (rawItemId == null) {
      if (raws.length !== 1) throw new AcctError('Choose the grain milled in this run');
      rawItemId = raws[0].id;
    }
    const raw = await db.get("SELECT * FROM items WHERE id=? AND kind='raw' AND active=1", [rawItemId]);
    if (!raw) throw new AcctError('Invalid grain item');
    for (const [i] of outputs) {
      const it = await db.get('SELECT name, grain, kind FROM items WHERE id=?', [i]);
      if (!it || it.kind === 'raw') throw new AcctError('Invalid output item');
      if ((it.grain || 'wheat') !== (raw.grain || 'wheat')) throw new AcctError(`${it.name} is a ${it.grain} product but this run mills ${raw.name}`);
    }
    if (new Set(outputs.map(o => o[0])).size !== outputs.length) throw new AcctError('Duplicate output item');
    const rates = {};
    for (const k of ['labour_rate_hr', 'power_rate_kwh', 'overhead_per_tonne', 'normal_loss_pct']) rates[k] = await setting(db, k);
    const rid = await newDoc(db, 'production_runs', 'run', 'RUN', user, {
      date, shift, input_kg: inputKg, labour_hours: labourHours, power_kwh: powerKwh, other_overhead: otherOverhead,
      note, rates_json: JSON.stringify(rates), raw_item_id: rawItemId });
    for (const [i, q] of outputs) await db.run('INSERT INTO production_outputs(run_id,item_id,qty) VALUES(?,?,?)', [rid, i, q]);
    return rid;
  });
}
/** Largest-remainder allocation of an integer total over integer weights (exact, BigInt). */
function allocate(total, weights) {
  let sw = sum(weights);
  if (sw === 0) { weights = weights.map(() => 1); sw = weights.length; }
  const T = BigInt(Math.trunc(total)), SW = BigInt(Math.trunc(sw));
  const prod = weights.map(w => T * BigInt(Math.trunc(w)));
  const base = prod.map(p => p / SW);
  const frac = prod.map((p, k) => p - base[k] * SW);
  let rem = Number(T - base.reduce((a, b) => a + b, 0n));
  const order = frac.map((f, k) => k).sort((a, b) => (frac[b] > frac[a] ? 1 : frac[b] < frac[a] ? -1 : 0));
  const out = base.map(Number);
  for (const k of order.slice(0, rem)) out[k] += 1;
  return out;
}
/** Cost build-up of a run (used at posting and by the audit recompute). outs: [{qty}] */
async function costRun(db, run, outs, wheatId, rates = null) {
  const r = rates || JSON.parse(run.rates_json);
  const wheatCost = rates === null ? await issueValue(db, wheatId, run.input_kg) : null;
  const conv = decMul(run.labour_hours, toCents(r.labour_rate_hr)) + decMul(run.power_kwh, toCents(r.power_rate_kwh))
    + decMul(run.input_kg / 1000, toCents(r.overhead_per_tonne)) + Number(run.other_overhead);
  const outKg = sum(outs, o => o.qty);
  const loss = Math.round((run.input_kg - outKg) * 1000) / 1000;
  const normal = run.input_kg * parseFloat(r.normal_loss_pct) / 100;
  const abnKg = Math.round(Math.max(0.0, loss - normal) * 1000) / 1000;
  return { wheat_cost: wheatCost, conv, loss, abn_kg: abnKg };
}
async function postRun(db, run, user) {
  const wheat = await db.get("SELECT i.*, a.code AS inv_code FROM items i JOIN accounts a ON a.id=i.inv_account WHERE i.kind='raw' AND i.active=1 AND (? IS NULL OR i.id=?) ORDER BY i.id LIMIT 1",
    [run.raw_item_id, run.raw_item_id]);
  const outs = await db.all('SELECT o.*, i.std_price, i.name, a.code AS inv_code FROM production_outputs o JOIN items i ON i.id=o.item_id JOIN accounts a ON a.id=i.inv_account WHERE run_id=? ORDER BY o.id', [run.id]);
  const c = await costRun(db, run, outs, wheat.id);
  const abnCost = roundHalfUp(c.wheat_cost * c.abn_kg / run.input_kg);
  const toAlloc = c.wheat_cost + c.conv - abnCost;
  const basis = outs.map(o => mul(o.qty, o.std_price));
  const alloc = allocate(toAlloc, basis);
  const ls = outs.map((o, k) => [o.inv_code, alloc[k], 0, `${o.name} ${fmtq(o.qty)} kg`]);
  if (abnCost) ls.push(['5600', abnCost, 0, `Abnormal loss ${fmtq(c.abn_kg)} kg`]);
  ls.push([wheat.inv_code, 0, c.wheat_cost, `${wheat.name} issued ${fmtq(run.input_kg)} kg`]);
  ls.push(['5990', 0, c.conv, 'Conversion cost absorbed']);
  const jid = await postJournal(db, run.date, `Milling run ${run.no}`, ls, 'run', run.id, run.created_by, U(user));
  await stockMove(db, run.date, wheat.id, -run.input_kg, -c.wheat_cost, 'run', run.id, jid, run.no);
  for (const [k, o] of outs.entries()) {
    await stockMove(db, run.date, o.item_id, o.qty, alloc[k], 'run', run.id, jid, run.no);
    await db.run('UPDATE production_outputs SET alloc_basis=?, alloc_cost=? WHERE id=?', [basis[k], alloc[k], o.id]);
  }
  await db.run('UPDATE production_runs SET wheat_cost=?, conv_cost=?, abnormal_cost=?, cost_to_allocate=?, loss_kg=?, abnormal_kg=? WHERE id=?',
    [c.wheat_cost, c.conv, abnCost, toAlloc, c.loss, c.abn_kg, run.id]);
  return jid;
}

// ---------------- payroll (Kenya; all rates in settings) ----------------
/** s: settings dict (strings); gross in cents -> dict of cents. */
function calcPayroll(s, gross) {
  const q = roundHalfUp;
  const uel = toCents(s.nssf_uel);
  const nssf = q(Math.min(gross, uel) * parseFloat(s.nssf_rate) / 100);
  const shif = Math.max(toCents(s.shif_min), q(gross * parseFloat(s.shif_rate) / 100));
  const housing = q(gross * parseFloat(s.housing_rate) / 100);
  const taxable = gross - nssf - shif - housing;
  let tax = 0, lower = 0, rem = Math.max(taxable, 0);
  for (const [upper, rate] of JSON.parse(s.paye_bands)) {
    const top = upper !== null ? upper * 100 : null;
    const span = top !== null ? top - lower : rem;
    const part = Math.min(rem, span);
    tax += part * rate / 100;
    rem -= part;
    if (rem <= 0) break;
    lower = top;
  }
  const charged = q(tax), relief = Math.min(charged, toCents(s.personal_relief));
  const paye = charged - relief;
  return { nssf_ee: nssf, nssf_er: nssf, shif, housing_ee: housing, housing_er: housing, taxable, tax_charged: charged, relief, paye, net: gross - nssf - shif - housing - paye };
}
async function settingsDict(db) {
  const o = {};
  for (const r of await db.all('SELECT skey, value FROM settings')) o[r.skey] = r.value;
  return Object.assign({}, C.DEFAULT_SETTINGS, o);
}
async function createPayroll(db, user, period) {
  return tx(db, async () => {
    if (await db.get("SELECT 1 AS x FROM payroll_runs WHERE period=? AND status IN ('pending','posted')", [period])) throw new AcctError(`A payroll run for ${period} already exists`);
    const emps = await db.all('SELECT * FROM employees WHERE active=1 ORDER BY id');
    if (!emps.length) throw new AcctError('No active employees');
    const rid = await newDoc(db, 'payroll_runs', 'payroll', 'PR', user, { period });
    const s = await settingsDict(db);
    for (const e of emps) {
      const g = Number(e.basic) + Number(e.allowances);
      const c = calcPayroll(s, g);
      await db.run('INSERT INTO payroll_lines(run_id,employee_id,dept,gross,nssf_ee,nssf_er,shif,housing_ee,housing_er,taxable,paye,net,basic,allowances,tax_charged,relief) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [rid, e.id, e.dept, g, c.nssf_ee, c.nssf_er, c.shif, c.housing_ee, c.housing_er, c.taxable, c.paye, c.net, Number(e.basic), Number(e.allowances), c.tax_charged, c.relief]);
    }
    return rid;
  });
}
async function postPayroll(db, r, user) {
  const [y, m] = r.period.split('-').map(Number);
  const date = `${r.period}-${String(daysInMonth(y, m)).padStart(2, '0')}`;
  const L = await db.all('SELECT * FROM payroll_lines WHERE run_id=?', [r.id]);
  const S = (f, d = null) => sum(L.filter(l => d === null || l.dept === d), l => l[f]);
  const er = d => S('gross', d) + S('nssf_er', d) + S('housing_er', d);
  const ls = [['5100', er('production'), 0, 'Production payroll incl. employer costs'], ['6000', er('admin'), 0, 'Admin payroll incl. employer costs'],
    ['2340', 0, S('net'), 'Net salaries'], ['2300', 0, S('paye'), 'PAYE'], ['2310', 0, S('nssf_ee') + S('nssf_er'), 'NSSF'],
    ['2320', 0, S('shif'), 'SHIF'], ['2330', 0, S('housing_ee') + S('housing_er'), 'Housing levy']];
  return postJournal(db, date, `Payroll ${r.no} ${r.period}`, ls, 'payroll', r.id, r.created_by, U(user));
}

// ---------------- fixed assets ----------------
async function createAsset(db, user, name, cls, acqDate, cost, residual, lifeMonths, creditCode) {
  return tx(db, async () => {
    if (!ASSET_CLASSES[cls] || cost <= 0 || lifeMonths <= 0 || residual < 0 || residual >= cost) throw new AcctError('Check asset class, cost, residual value and life');
    if (!['1000', '1010', '2210'].includes(creditCode)) throw new AcctError('Credit account must be cash, bank or capital creditors');
    const code = await nextNo(db, 'AST', 'FA', 4);
    const r = await db.run('INSERT INTO assets(code,name,cls,acq_date,cost,residual,life_months,status,created_by,created_at,credit_account_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      [code, name, cls, acqDate, cost, residual, lifeMonths, 'pending', U(user), now(), (await acct(db, creditCode)).id]);
    await audit(db, U(user), 'asset.create', 'assets', r.insertId, { code });
    return r.insertId;
  });
}
async function postAsset(db, a, user) {
  const cr = await db.val('SELECT code FROM accounts WHERE id=?', [a.credit_account_id]);
  return postJournal(db, a.acq_date, `Acquire ${a.code} ${a.name}`,
    [[ASSET_CLASSES[a.cls][0], a.cost, 0, a.name], [cr, 0, a.cost, a.code]], 'asset', a.id, a.created_by, U(user));
}
async function assetAccum(db, assetId) {
  return Number(await db.val("SELECT COALESCE(SUM(l.amount),0) FROM depn_lines l JOIN depn_runs r ON r.id=l.run_id WHERE l.asset_id=? AND r.status IN ('posted')", [assetId]));
}
function monthlyDepn(a, accum) {
  const base = a.cost - a.residual;
  const m = roundHalfUp(base / a.life_months);
  return Math.max(0, Math.min(m, base - accum));
}
async function createDepn(db, user, period) {
  return tx(db, async () => {
    if (await db.get("SELECT 1 AS x FROM depn_runs WHERE period=? AND status IN ('pending','posted')", [period])) throw new AcctError(`Depreciation for ${period} already exists`);
    if (await db.get("SELECT 1 AS x FROM depn_runs WHERE period<? AND status='pending'", [period])) throw new AcctError('Post or reject earlier depreciation runs first');
    const rid = await newDoc(db, 'depn_runs', 'depn', 'DEP', user, { period });
    let n = 0;
    for (const a of await db.all("SELECT * FROM assets WHERE status='posted' AND SUBSTRING(acq_date,1,7)<=? ORDER BY id", [period])) {
      const amt = monthlyDepn(a, await assetAccum(db, a.id));
      if (amt) { await db.run('INSERT INTO depn_lines(run_id,asset_id,amount) VALUES(?,?,?)', [rid, a.id, amt]); n++; }
    }
    if (!n) throw new AcctError('No assets to depreciate this period');
    return rid;
  });
}
async function postDepn(db, r, user) {
  const [y, m] = r.period.split('-').map(Number);
  const date = `${r.period}-${String(daysInMonth(y, m)).padStart(2, '0')}`;
  const by = {};
  for (const l of await db.all('SELECT l.amount, a.cls FROM depn_lines l JOIN assets a ON a.id=l.asset_id WHERE run_id=? ORDER BY l.id', [r.id])) by[l.cls] = (by[l.cls] || 0) + Number(l.amount);
  const ls = [];
  for (const [cls, amt] of Object.entries(by)) {
    const [, accd, exp, nm] = ASSET_CLASSES[cls];
    ls.push([exp, amt, 0, `Depreciation ${nm}`], [accd, 0, amt, `Accumulated depreciation ${nm}`]);
  }
  return postJournal(db, date, `Depreciation ${r.period}`, ls, 'depn', r.id, r.created_by, U(user));
}

// ---------------- manual journals ----------------
/** lines: [[account_code, debit_cents, credit_cents, memo]] */
async function createMj(db, user, date, memo, lines) {
  return tx(db, async () => {
    lines = lines.filter(l => l[1] || l[2]);
    if (sum(lines, l => l[1]) !== sum(lines, l => l[2]) || lines.length < 2) throw new AcctError('Journal must balance and have at least two lines');
    for (const [c] of lines) {
      const a = await acct(db, c);
      if (a.control) throw new AcctError(`Account ${c} ${a.name} is a sub-ledger control account: post via the sub-ledger, not a manual journal`);
    }
    if (!String(memo || '').trim()) throw new AcctError('A narrative is required');
    return newDoc(db, 'manual_journals', 'mj', 'MJ', user, { date, memo, lines_json: JSON.stringify(lines) });
  });
}
async function postMj(db, m, user) {
  return postJournal(db, m.date, `${m.no}: ${m.memo}`, JSON.parse(m.lines_json), 'mj', m.id, m.created_by, U(user));
}

const POSTERS = { bill: postBill, sale: postSale, payment: postPayment, run: postRun, payroll: postPayroll, depn: postDepn, asset: postAsset, mj: postMj };

// ---------------- periods ----------------
async function closePeriod(db, user, period, ctx = {}) {
  return tx(db, async () => {
    if (!APPROVER_ROLES.includes(user.role)) await needOverride(db, user, ctx, [['role', 'Only an accountant or manager can close a period']], 'period.close', 'periods', period);
    await ensurePeriod(db, period);
    let pend = Number(await db.val("SELECT COUNT(*) FROM (SELECT date AS d, status FROM bills UNION ALL SELECT date, status FROM sales UNION ALL SELECT date, status FROM payments "
      + "UNION ALL SELECT date, status FROM production_runs UNION ALL SELECT date, status FROM manual_journals) t WHERE status='pending' AND SUBSTRING(d,1,7)<=?", [period]));
    pend += Number(await db.val("SELECT COUNT(*) FROM (SELECT period AS p, status FROM payroll_runs UNION ALL SELECT period, status FROM depn_runs) t WHERE status='pending' AND p<=?", [period]));
    if (pend) throw new AcctError(`${pend} pending document(s) dated up to ${period} must be posted or rejected before closing`);
    await db.run("UPDATE periods SET status='closed', closed_at=?, closed_by=? WHERE period=?", [now(), U(user), period]);
    await audit(db, U(user), 'period.close', 'periods', period);
  });
}
async function reopenPeriod(db, user, period, reason, ctx = {}) {
  return tx(db, async () => {
    if (!['manager', 'owner'].includes(user.role)) await needOverride(db, user, ctx, [['role', 'Only a manager can reopen a closed period']], 'period.reopen', 'periods', period);
    if (!String(reason || '').trim()) throw new AcctError('A reason is required to reopen a period');
    await db.run("UPDATE periods SET status='open' WHERE period=?", [period]);
    await audit(db, U(user), 'period.reopen', 'periods', period, { reason });
  });
}

module.exports = {
  needOverride, TABLES, ASSET_CLASSES, BANKS, POSTERS, decMul, vatRate, newDoc, checkApprover, getDoc, approve, reject, docAmount,
  voidDoc, void: voidDoc, reverse: voidDoc,
  createBill, postBill, createSale, postSale, outstanding, createPayment, postPayment,
  createRun, allocate, costRun, postRun, calcPayroll, settingsDict, createPayroll, postPayroll,
  createAsset, postAsset, assetAccum, monthlyDepn, createDepn, postDepn, createMj, postMj, closePeriod, reopenPeriod,
};
