// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
require('dotenv').config({ quiet: true });
/** Demo database: chart of accounts, users, master data and ~3 months of realistic activity.
 *  CLI: node src/seed.js [--empty]   (DB_HOST/DB_USER/DB_PASSWORD/DB_NAME from env; drops and recreates all tables) */
const bcrypt = require('bcryptjs');
const C = require('./core');
const S = require('./services');
const { AcctError, CLOCK, toCents, stock } = C;

const COA = [ // code, name, type, grp, cf, control
  ["1000", "Cash on hand", "asset", "Cash and cash equivalents", "cash", ""],
  ["1010", "Bank - main current account", "asset", "Cash and cash equivalents", "cash", ""],
  ["1020", "M-Pesa collection account (clearing)", "asset", "Cash and cash equivalents", "cash", ""],
  ["1100", "Trade receivables", "asset", "Trade and other receivables", "wc", "AR"],
  ["1150", "VAT recoverable (input VAT)", "asset", "Trade and other receivables", "wc", ""],
  ["1300", "Prepayments", "asset", "Trade and other receivables", "wc", ""],
  ["1200", "Inventory - wheat (raw material)", "asset", "Inventories", "wc", "INV"],
  ["1210", "Inventory - wheat flour", "asset", "Inventories", "wc", "INV"],
  ["1220", "Inventory - bran", "asset", "Inventories", "wc", "INV"],
  ["1230", "Inventory - pollard", "asset", "Inventories", "wc", "INV"],
  ["1240", "Inventory - maize (raw material)", "asset", "Inventories", "wc", "INV"],
  ["1250", "Inventory - maize meal", "asset", "Inventories", "wc", "INV"],
  ["1260", "Inventory - maize bran", "asset", "Inventories", "wc", "INV"],
  ["1270", "Inventory - maize germ", "asset", "Inventories", "wc", "INV"],
  ["1500", "Plant and machinery - cost", "asset", "Property, plant and equipment", "investing", "FA"],
  ["1510", "Plant and machinery - accumulated depreciation", "asset", "Property, plant and equipment", "accdep", "FA"],
  ["1520", "Motor vehicles - cost", "asset", "Property, plant and equipment", "investing", "FA"],
  ["1530", "Motor vehicles - accumulated depreciation", "asset", "Property, plant and equipment", "accdep", "FA"],
  ["1540", "Office equipment - cost", "asset", "Property, plant and equipment", "investing", "FA"],
  ["1550", "Office equipment - accumulated depreciation", "asset", "Property, plant and equipment", "accdep", "FA"],
  ["2000", "Trade payables", "liability", "Trade and other payables", "wc", "AP"],
  ["2100", "VAT payable (output VAT)", "liability", "Trade and other payables", "wc", ""],
  ["2200", "Accrued expenses", "liability", "Trade and other payables", "wc", ""],
  ["2210", "Capital creditors", "liability", "Trade and other payables", "investing", ""],
  ["2340", "Net salaries payable", "liability", "Trade and other payables", "wc", ""],
  ["2300", "PAYE payable", "liability", "Statutory deductions", "wc", ""],
  ["2310", "NSSF payable", "liability", "Statutory deductions", "wc", ""],
  ["2320", "SHIF payable", "liability", "Statutory deductions", "wc", ""],
  ["2330", "Affordable Housing Levy payable", "liability", "Statutory deductions", "wc", ""],
  ["2400", "Corporation tax payable", "liability", "Current tax", "tax", ""],
  ["2500", "Bank loan", "liability", "Borrowings", "financing", ""],
  ["3000", "Share capital", "equity", "Share capital", "financing", ""],
  ["3100", "Retained earnings", "equity", "Retained earnings", "financing", ""],
  ["4000", "Sales - wheat flour", "income", "Revenue", "pl", ""],
  ["4010", "Sales - bran", "income", "Revenue", "pl", ""],
  ["4020", "Sales - pollard", "income", "Revenue", "pl", ""],
  ["4030", "Sales - maize meal", "income", "Revenue", "pl", ""],
  ["4040", "Sales - maize bran", "income", "Revenue", "pl", ""],
  ["4050", "Sales - maize germ", "income", "Revenue", "pl", ""],
  ["4900", "Other income", "income", "Other income", "pl", ""],
  ["5000", "Cost of sales - wheat flour", "expense", "Cost of sales", "pl", ""],
  ["5010", "Cost of sales - bran", "expense", "Cost of sales", "pl", ""],
  ["5020", "Cost of sales - pollard", "expense", "Cost of sales", "pl", ""],
  ["5030", "Cost of sales - maize meal", "expense", "Cost of sales", "pl", ""],
  ["5040", "Cost of sales - maize bran", "expense", "Cost of sales", "pl", ""],
  ["5050", "Cost of sales - maize germ", "expense", "Cost of sales", "pl", ""],
  ["5600", "Abnormal milling loss", "expense", "Cost of sales", "pl", ""],
  ["5100", "Direct labour (production payroll)", "expense", "Production overheads", "pl", ""],
  ["5200", "Power and fuel", "expense", "Production overheads", "pl", ""],
  ["5300", "Packaging materials", "expense", "Production overheads", "pl", ""],
  ["5400", "Repairs, maintenance and spares", "expense", "Production overheads", "pl", ""],
  ["5500", "Depreciation - plant and machinery", "expense", "Production overheads", "dep", ""],
  ["5990", "Conversion costs absorbed into stock", "expense", "Production overheads", "pl", ""],
  ["6000", "Administration salaries", "expense", "Administrative expenses", "pl", ""],
  ["6200", "Other administrative expenses", "expense", "Administrative expenses", "pl", ""],
  ["6300", "Depreciation - motor vehicles", "expense", "Administrative expenses", "dep", ""],
  ["6310", "Depreciation - office equipment", "expense", "Administrative expenses", "dep", ""],
  ["6100", "Distribution and selling expenses", "expense", "Distribution costs", "pl", ""],
  ["6900", "Interest and bank charges", "expense", "Finance costs", "pl", ""],
  ["7000", "Income tax expense", "expense", "Income tax", "taxexp", ""],
];

const PW = 'millfin123';

// small deterministic PRNG (mulberry32) with a few Python-random-like helpers
function rng(seed) {
  let a = seed | 0;
  const r = () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return {
    random: r,
    uniform: (lo, hi) => lo + (hi - lo) * r(),
    randint: (lo, hi) => lo + Math.floor(r() * (hi - lo + 1)),
    choice: arr => arr[Math.floor(r() * arr.length)],
    choices: (arr, w) => { const tot = w.reduce((s, x) => s + x, 0); let x = r() * tot; for (let i = 0; i < arr.length; i++) { x -= w[i]; if (x < 0) return arr[i]; } return arr[arr.length - 1]; },
  };
}
const round1 = x => Math.round(x * 10) / 10;
const round2 = x => Math.round(x * 100) / 100;
const pad = n => String(n).padStart(2, '0');
const D = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const daysBetween = (a, b) => Math.round((Date.UTC(...b.split('-').map((v, i) => (i === 1 ? v - 1 : +v))) - Date.UTC(...a.split('-').map((v, i) => (i === 1 ? v - 1 : +v)))) / 864e5);
const isWeekday = (y, m, d) => { const w = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); return w >= 1 && w <= 5; };
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** drop + create schema, chart of accounts, users and master data. */
async function build(db) {
  await C.dropAll(db);
  await C.initDb(db);
  for (const r of COA) await db.run('INSERT INTO accounts(code,name,type,grp,cf,control) VALUES(?,?,?,?,?,?)', r);
  await db.run("INSERT INTO bank_accounts(name,bank,account_no,currency,gl_account_id,format) SELECT 'Main current account','Demo Bank Kenya','0123456789','KES',id,'csv' FROM accounts WHERE code='1010'");
  const hash = bcrypt.hashSync(PW, 10);
  for (const [u, n, r] of [['admin', 'System Administrator', 'admin'], ['clerk1', 'Wanjiru Kamau (Accounts Clerk)', 'clerk'],
    ['clerk2', 'Otieno Odhiambo (Stores/Sales Clerk)', 'clerk'], ['acct1', 'Faith Mutua (Accountant)', 'accountant'],
    ['mgr1', 'Daniel Kiprop (Finance Manager)', 'manager'], ['auditor1', 'Grace Njeri (Internal Auditor)', 'auditor'],
    ['owner1', 'Michael Ngaru (Owner)', 'owner'], ['hr1', 'Mercy Atieno (HR Officer)', 'hr']])
    await db.run('INSERT INTO users(username,full_name,pw_hash,role,super,created_at,created_by) VALUES(?,?,?,?,?,?,?)', [u, n, hash, r, r === 'owner' ? 1 : 0, '2026-08-01 08:00:00', 'seed']);
  const A = async c => db.val('SELECT id FROM accounts WHERE code=?', [c]);
  for (const [code, name, kind, inv, sal, cogs, vat, price, y, grain] of [
    ['WHT', 'Wheat grain', 'raw', '1200', null, null, 'Z', 5500, 0, 'wheat'],
    ['FLR', 'Wheat flour (50kg bags)', 'finished', '1210', '4000', '5000', 'Z', 10000, 75, 'wheat'],
    ['BRN', 'Wheat bran', 'byproduct', '1220', '4010', '5010', 'Z', 2800, 14, 'wheat'],
    ['PLD', 'Wheat pollard', 'byproduct', '1230', '4020', '5020', 'Z', 3600, 9, 'wheat'],
    ['MZE', 'Maize grain', 'raw', '1240', null, null, 'Z', 4800, 0, 'maize'],
    ['MML', 'Maize meal (50kg bags)', 'finished', '1250', '4030', '5030', 'Z', 8200, 76, 'maize'],
    ['MBR', 'Maize bran', 'byproduct', '1260', '4040', '5040', 'Z', 2400, 14, 'maize'],
    ['MGM', 'Maize germ', 'byproduct', '1270', '4050', '5050', 'Z', 4200, 8, 'maize']])
    await db.run('INSERT INTO items(code,name,kind,inv_account,sales_account,cogs_account,vat_code,std_price,std_yield,grain) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [code, name, kind, await A(inv), sal ? await A(sal) : null, cogs ? await A(cogs) : null, vat, price, y, grain]);
  let i = 1;
  for (const [n, pin, lim, d] of [['Mama Mboga Wholesalers', 'P051200001A', 30_000_000, 30], ['Nairobi Bakers Co-op', 'P051200002B', 40_000_000, 30],
    ['Kisumu Feeds Ltd', 'P051200003C', 12_000_000, 14], ['Eldoret Supermarkets', 'P051200004D', 25_000_000, 45]])
    await db.run('INSERT INTO customers(code,name,kra_pin,credit_limit,credit_days) VALUES(?,?,?,?,?)', [`C${String(i++).padStart(3, '0')}`, n, pin, lim * 100, d]);
  i = 1;
  for (const [n, pin, d] of [['Grain Bulk Handlers Mombasa', 'P051300001E', 14], ['Rift Valley Wheat Growers', 'P051300002F', 30],
    ['KenPower Utilities', 'P051300003G', 30], ['Sacks and Packaging Ltd', 'P051300004H', 30]])
    await db.run('INSERT INTO suppliers(code,name,kra_pin,terms_days) VALUES(?,?,?,?)', [`S${String(i++).padStart(3, '0')}`, n, pin, d]);
  i = 1;
  for (const [n, d, b, al] of [['Peter Mwangi', 'production', 52000, 8000], ['Joseph Kariuki', 'production', 48000, 6000], ['Hassan Abdi', 'production', 45000, 5000],
    ['Lucy Wambui', 'admin', 95000, 15000], ['Samuel Ochieng', 'admin', 78000, 10000], ['Esther Chebet', 'production', 60000, 8000]])
    await db.run('INSERT INTO employees(no,name,kra_pin,dept,basic,allowances) VALUES(?,?,?,?,?,?)', [`E${String(i).padStart(3, '0')}`, n, `A00${i++}234567Z`, d, b * 100, al * 100]);
  const prof = [['Miller (Line 1)', '2019-03-04', 'permanent', null, '1988-11-14'], ['Packer', '2021-06-01', 'permanent', null, '1992-02-03'],
    ['Store hand', '2025-11-15', 'contract', '2026-12-31', '1995-12-09'], ['Finance & Admin Executive', '2018-01-15', 'permanent', null, '1985-05-21'],
    ['Sales Executive', '2022-09-12', 'permanent', null, '1990-12-30'], ['Production Supervisor', '2020-02-03', 'permanent', null, '1987-08-17']];
  for (let k = 0; k < 6; k++) {
    const no = `E${String(k + 1).padStart(3, '0')}`;
    await db.run('UPDATE employees SET job_title=?, hire_date=?, contract_type=?, contract_end=?, dob=?, national_id=?, nssf_no=?, shif_no=?, bank_name=?, bank_account=?, phone=?, email=?, kin_name=?, kin_phone=? WHERE no=?',
      [prof[k][0], prof[k][1], prof[k][2], prof[k][3], prof[k][4], `2${k}345${k}78`, `NSSF${100200 + k}`, `SHA${500300 + k}`, 'Demo Bank Kenya', `0100200${k}00`, `07110000${k}${k}`, `${no.toLowerCase()}@example.co.ke`, 'Next of kin', `07220000${k}${k}`, no]);
  }
}

async function runDemo(db) {
  const rnd = rng(42), rnd2 = rng(99); // rnd2: maize line, separate stream
  const U = {};
  for (const u of ['clerk1', 'clerk2', 'acct1', 'mgr1', 'auditor1']) U[u] = await db.get('SELECT * FROM users WHERE username=?', [u]);
  const clerk = U.clerk1, clerk2 = U.clerk2, acct = U.acct1, mgr = U.mgr1;
  const iid = c => db.val('SELECT id FROM items WHERE code=?', [c]);
  const sid = c => db.val('SELECT id FROM suppliers WHERE code=?', [c]);
  const cid = c => db.val('SELECT id FROM customers WHERE code=?', [c]);
  const aid = c => db.val('SELECT id FROM accounts WHERE code=?', [c]);
  const at = (date, hh = '10:00:00') => { CLOCK.t = `${date} ${hh}`; };
  const approverFor = async (kind, id) => {
    const d = await S.getDoc(db, kind, id);
    return (await S.docAmount(db, kind, d)) > await C.moneySetting(db, 'approval_limit') ? mgr : acct;
  };
  const ok = async (kind, id, date, hh = '15:30:00') => { at(date, hh); await S.approve(db, kind, id, await approverFor(kind, id)); };
  const tryOk = async (...a) => { try { await ok(...a); return true; } catch (e) { if (!(e instanceof AcctError)) throw e; return false; } };

  // --- opening position (1 Aug 2026) ---
  at('2026-08-01');
  const mj0 = await S.createMj(db, clerk, '2026-08-01', 'Opening capital, loan drawdown and cash introduced',
    [['1010', toCents(60_000_000), 0, 'Bank'], ['3000', 0, toCents(40_000_000), 'Share capital'], ['2500', 0, toCents(20_000_000), 'Term loan']]);
  await ok('mj', mj0, '2026-08-01');
  for (const [name, cls, cost, res, life] of [['Roller mill line 1 (100t/day)', 'plant', 30_000_000, 3_000_000, 120],
    ['Delivery truck KDD 123X', 'vehicles', 8_000_000, 800_000, 60], ['Office computers and ERP', 'office', 1_200_000, 0, 36]]) {
    const a = await S.createAsset(db, clerk, name, cls, '2026-08-01', toCents(cost), toCents(res), life, '1010');
    await ok('asset', a, '2026-08-01');
  }

  const months = [[2026, 8], [2026, 9], [2026, 10]];
  for (const [y, m] of months) {
    const last = lastDay(y, m);
    const wd = []; for (let d = 1; d <= last; d++) if (isWeekday(y, m, d)) wd.push(d);
    // wheat purchases
    for (const d of [wd[1], wd[6], wd[11], wd[16]]) {
      const date = D(y, m, d); at(date);
      const kg = rnd.choice([120_000, 140_000, 150_000]);
      const price = toCents(round2(rnd.uniform(53, 58)));
      const b = await S.createBill(db, clerk, await sid(rnd.random() < .5 ? 'S001' : 'S002'), date, 'grain', await iid('WHT'), kg, price, null,
        `Wheat ${kg.toLocaleString('en-US')} kg`, `GB-${y}${pad(m)}${pad(d)}`, 'Z');
      await ok('bill', b, date);
    }
    // utilities, packaging, repairs, distribution
    for (const [code, acc, lo, hi, vat] of [['S003', '5200', 600_000, 800_000, 'S'], ['S004', '5300', 250_000, 400_000, 'S'], ['S001', '6100', 150_000, 300_000, 'S'],
      ['S004', '5400', 60_000, 160_000, 'S'], ['S003', '6200', 80_000, 140_000, 'S']]) {
      const date = D(y, m, wd[rnd.randint(8, wd.length - 2)]); at(date);
      const b = await S.createBill(db, clerk, await sid(code), date, 'expense', null, 0, 0, await aid(acc), `Monthly ${acc}`,
        `${code}-${y}${pad(m)}-${rnd.randint(100, 999)}`, vat, toCents(rnd.randint(lo, hi)));
      await ok('bill', b, date);
    }
    // milling runs: ~10/month
    for (const d of (wd.length > 12 ? wd.slice(2) : wd)) {
      if (rnd.random() < 0.3) continue;
      const date = D(y, m, d); at(date, '08:00:00');
      const inp = rnd.choice([40_000, 45_000, 50_000]);
      const flour = inp * rnd.uniform(.750, .760), bran = inp * rnd.uniform(.139, .143), poll = inp * rnd.uniform(.087, .090);
      const r = await S.createRun(db, clerk2, date, 'Day', inp, round1(rnd.uniform(14, 16)), Math.round(inp * rnd.uniform(.021, .025)), toCents(rnd.randint(5000, 9000)),
        [[await iid('FLR'), round1(flour)], [await iid('BRN'), round1(bran)], [await iid('PLD'), round1(poll)]], '', await iid('WHT'));
      if (!(await tryOk('run', r, date))) await db.run("UPDATE production_runs SET status='rejected' WHERE id=?", [r]); // stock shortfall in demo -> skip
    }
    // payroll + depreciation at month end
    const pe = D(y, m, last); at(pe, '09:00:00');
    const pr = await S.createPayroll(db, clerk, `${y}-${pad(m)}`);
    await ok('payroll', pr, pe, '16:00:00');
    at(pe, '16:10:00');
    const sal = -Number(await db.val('SELECT COALESCE(SUM(debit-credit),0) FROM journal_lines WHERE account_id=?', [await aid('2340')]));
    const p = await S.createPayment(db, clerk, 'other', pe, null, null, await aid('2340'), '1010', sal, `Salaries ${y}-${pad(m)}`);
    await ok('payment', p, pe, '16:20:00');
    at(pe, '09:30:00');
    const dp = await S.createDepn(db, clerk, `${y}-${pad(m)}`);
    await ok('depn', dp, pe, '16:30:00');
    // sales through the month, limited by stock
    for (const d of wd.slice(3)) {
      for (let k = rnd.choice([2, 2, 3, 4]); k > 0; k--) {
        const date = D(y, m, d); at(date, '11:00:00');
        const cu = rnd.choice(['C001', 'C002', 'C003', 'C004']);
        const it = rnd.choices(['FLR', 'BRN', 'PLD'], [8, 2, 1]);
        let price = { FLR: 10000, BRN: 2800, PLD: 3600 }[it];
        price = Math.trunc(price * rnd.uniform(.97, 1.04));
        const have = (await stock(db, await iid(it)))[0];
        const kg = Math.round(Math.min(have * 0.9, { FLR: 30_000, BRN: 9_000, PLD: 6_000 }[it] * rnd.uniform(.3, 1)));
        if (kg < 500) continue;
        const s = await S.createSale(db, clerk2, await cid(cu), date, await iid(it), kg, price);
        await tryOk('sale', s, date, '14:00:00');
      }
    }
    // ---- maize line (own random stream so the wheat demo data is unaffected) ----
    for (const d of [wd[3], wd[10]]) {
      const date = D(y, m, d); at(date);
      const kg = rnd2.choice([100_000, 120_000]);
      const b = await S.createBill(db, clerk, await sid('S002'), date, 'grain', await iid('MZE'), kg, toCents(round2(rnd2.uniform(46, 52))), null,
        `Maize ${kg.toLocaleString('en-US')} kg`, `MZ-${y}${pad(m)}${pad(d)}`, 'Z');
      await ok('bill', b, date);
    }
    for (const d of [wd[4], wd[8], wd[12], wd[16]]) {
      const date = D(y, m, d); at(date, '08:30:00');
      const inp = 40_000;
      const r = await S.createRun(db, clerk2, date, 'Day', inp, round1(rnd2.uniform(12, 14)), Math.round(inp * rnd2.uniform(.019, .023)), toCents(rnd2.randint(4000, 7000)),
        [[await iid('MML'), round1(inp * rnd2.uniform(.760, .770))], [await iid('MBR'), round1(inp * rnd2.uniform(.135, .140))],
          [await iid('MGM'), round1(inp * rnd2.uniform(.078, .082))]], '', await iid('MZE'));
      if (!(await tryOk('run', r, date))) await db.run("UPDATE production_runs SET status='rejected' WHERE id=?", [r]);
    }
    for (const d of wd.filter((_, k) => k >= 5 && (k - 5) % 3 === 0)) {
      const date = D(y, m, d); at(date, '11:30:00');
      const it = rnd2.choices(['MML', 'MBR', 'MGM'], [8, 2, 1]);
      const have = (await stock(db, await iid(it)))[0];
      const kg = Math.round(Math.min(have * 0.8, { MML: 12_000, MBR: 4_000, MGM: 2_500 }[it] * rnd2.uniform(.4, 1)));
      if (kg < 500) continue;
      const price = Math.trunc({ MML: 8200, MBR: 2400, MGM: 4200 }[it] * rnd2.uniform(.97, 1.04));
      const s = await S.createSale(db, clerk2, await cid(rnd2.choice(['C001', 'C002', 'C004'])), date, await iid(it), kg, price);
      await tryOk('sale', s, date, '14:00:00');
    }
    // receipts and supplier payments (settle the older documents)
    for (const s of await db.all("SELECT * FROM sales WHERE status='posted' ORDER BY date, id")) {
      if (s.date < D(y, m, last) && await S.outstanding(db, 'sale', s.id) > 0 && s.date.slice(0, 7) <= `${y}-${pad(m)}` && rnd.random() < .7
        && daysBetween(s.date, D(y, m, last)) > 20) {
        const date = D(y, m, Math.min(last, 25)); at(date);
        const pm = await S.createPayment(db, clerk, 'receipt', date, s.customer_id, s.id, null, '1010', await S.outstanding(db, 'sale', s.id), `RCT-${s.no}`);
        await ok('payment', pm, date);
      }
    }
    for (const b of await db.all("SELECT * FROM bills WHERE status='posted' ORDER BY date, id")) {
      if (await S.outstanding(db, 'bill', b.id) > 0 && daysBetween(b.date, D(y, m, last)) > 25) {
        const date = D(y, m, Math.min(last, 26)); at(date);
        const bal = await S.outstanding(db, 'bill', b.id);
        if (bal < toCents(30_000_000)) {
          const pm = await S.createPayment(db, clerk, 'supplier', date, b.supplier_id, b.id, null, '1010', bal, `EFT-${b.no}`);
          await tryOk('payment', pm, date);
        }
      }
    }
    // statutory remittances for prior month
    if (m > 8) {
      const date = D(y, m, 9); at(date);
      for (const code of ['2300', '2310', '2320', '2330']) {
        const bal = -Number(await db.val('SELECT COALESCE(SUM(debit-credit),0) FROM journal_lines l JOIN journals j ON j.id=l.journal_id WHERE account_id=? AND j.date<?', [await aid(code), date]));
        if (bal > 0) {
          const pm = await S.createPayment(db, clerk, 'other', date, null, null, await aid(code), '1010', bal, `Remit ${code}`);
          await ok('payment', pm, date);
        }
      }
    }
    // close month (not the latest)
    if (!(y === 2026 && m === months[months.length - 1][1])) {
      at(D(y, m, last), '18:00:00');
      CLOCK.t = `${y}-${pad(m + 1)}-03 10:00:00`;
      await S.closePeriod(db, acct, `${y}-${pad(m)}`);
    }
  }

  // ---- a few realistic exceptions for the self-audit to find ----
  // 1. abnormal milling loss (8% loss); wheat topped up first so the run can post
  let d = '2026-10-26'; at(d, '09:00:00');
  let b = await S.createBill(db, clerk, await sid('S001'), d, 'grain', await iid('WHT'), 30_000, toCents(55), null, 'Wheat 30,000 kg', 'GB-20261026', 'Z');
  await ok('bill', b, d);
  d = '2026-10-27'; at(d, '08:00:00');
  const rr = await S.createRun(db, clerk2, d, 'Night', 25_000, 9, 600, toCents(4000),
    [[await iid('FLR'), 17_500], [await iid('BRN'), 3_600], [await iid('PLD'), 1_900]], 'Roller choke, product spilled', await iid('WHT'));
  await ok('run', rr, d);
  // 2. flour sold well below standard price
  d = '2026-10-28'; at(d, '11:00:00');
  let s = await S.createSale(db, clerk2, await cid('C003'), d, await iid('FLR'), 6_000, 7000);
  await ok('sale', s, d, '14:00:00');
  // 3. possible duplicate supplier invoice (same amount, same date, different ref format)
  d = '2026-10-29'; at(d);
  const b1 = await S.createBill(db, clerk, await sid('S003'), d, 'expense', null, 0, 0, await aid('5200'), 'Power - extra', 'KP-7781', 'S', toCents(184_000)); await ok('bill', b1, d);
  const b2 = await S.createBill(db, clerk, await sid('S003'), d, 'expense', null, 0, 0, await aid('5200'), 'Power - extra', 'KP 7781A', 'S', toCents(184_000)); await ok('bill', b2, d);
  // 4. round-sum manual journal to cash, entered Saturday late night, back-dated, no narrative of substance
  at('2026-11-07', '23:40:00');
  const mj = await S.createMj(db, clerk, '2026-10-12', 'Sundry adjustment', [['6200', toCents(500_000), 0, ''], ['1000', 0, toCents(500_000), '']]);
  at('2026-11-07', '23:55:00'); await S.approve(db, 'mj', mj, acct);
  // 5. a sale pushing a customer over its credit limit
  d = '2026-11-02'; at(d, '11:00:00');
  for (let k = 0; k < 3; k++) {
    s = await S.createSale(db, clerk2, await cid('C003'), d, await iid('FLR'), 15_000, 10200);
    if (!(await tryOk('sale', s, d, '14:00:00'))) break;
  }
  await seedHr(db, U);
  // illustrative budget: actual monthly P&L +/- noise
  CLOCK.t = null;
  const net = {};
  for (const r of await db.all("SELECT a.code, COALESCE(SUM(l.debit-l.credit),0) AS n FROM accounts a LEFT JOIN journal_lines l ON l.account_id=a.id LEFT JOIN journals j ON j.id=l.journal_id AND j.date BETWEEN '2026-08-01' AND '2026-10-31' WHERE a.type IN ('income','expense') GROUP BY a.code"))
    net[r.code] = Number(r.n);
  for (const p of ['2026-08', '2026-09', '2026-10', '2026-11', '2026-12']) {
    for (const a of await db.all("SELECT * FROM accounts WHERE type IN ('income','expense') AND code NOT IN ('5600','4900') ORDER BY id")) {
      const base = (net[a.code] || 0) / 3;
      const amt = (a.type === 'income' ? -base : base) * rnd.uniform(0.93, 1.1);
      if (amt) await db.run('REPLACE INTO budgets(account_id,period,amount) VALUES(?,?,?)', [a.id, p, Math.trunc(amt)]);
    }
  }
}

/** HR demo data: staff logins, leave, a pending pay change, and one logged super-user override. */
async function seedHr(db, U) {
  const hash = bcrypt.hashSync(PW, 10);
  const emps = await db.all('SELECT id, no, name FROM employees ORDER BY no');
  for (const e of emps)
    await db.run('INSERT INTO users(username,full_name,pw_hash,role,employee_id,created_at,created_by) VALUES(?,?,?,?,?,?,?)', [e.no.toLowerCase(), e.name, hash, 'employee', e.id, '2026-08-01 08:30:00', 'hr1']);
  for (const [c, n, d, paid] of [['ANNUAL', 'Annual leave', 21, 1], ['SICK', 'Sick leave', 14, 1], ['MATERNITY', 'Maternity leave', 90, 1], ['PATERNITY', 'Paternity leave', 14, 1],
    ['COMPASS', 'Compassionate leave', 5, 1], ['UNPAID', 'Unpaid leave', 0, 0]])
    await db.run('INSERT INTO leave_types(code,name,days_per_year,paid) VALUES(?,?,?,?)', [c, n, d, paid]);
  const T = async c => db.val('SELECT id FROM leave_types WHERE code=?', [c]);
  const E = async n => db.val('SELECT id FROM employees WHERE no=?', [n]);
  const L = [['E001', 'ANNUAL', '2026-09-14', '2026-09-18', 5, 'approved', 'Family visit'], ['E002', 'SICK', '2026-10-05', '2026-10-06', 2, 'approved', 'Clinic'],
    ['E004', 'ANNUAL', '2026-12-21', '2026-12-31', 7, 'pending', 'Year-end break'], ['E003', 'COMPASS', '2026-11-09', '2026-11-10', 2, 'pending', 'Family bereavement'],
    ['E005', 'ANNUAL', '2026-11-23', '2026-11-27', 5, 'rejected', 'Peak dispatch period']];
  for (const [n, t, a, b, d, st, why] of L)
    await db.run('INSERT INTO leave_requests(employee_id,type_id,start_date,end_date,days,reason,status,created_by,created_at,decided_by,decided_at,decision_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      [await E(n), await T(t), a, b, d, why, st, n.toLowerCase(), '2026-08-30 09:00:00', st === 'pending' ? null : 'hr1', st === 'pending' ? null : '2026-09-01 10:00:00', st === 'rejected' ? 'Cannot release staff in peak period' : null]);
  const e6 = await db.get("SELECT * FROM employees WHERE no='E006'");
  await db.run('INSERT INTO pay_changes(employee_id,old_basic,old_allowances,new_basic,new_allowances,effective,reason,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    [e6.id, e6.basic, e6.allowances, 6600000, e6.allowances, '2026-12-01', 'Annual review: supervisor grade', 'hr1', '2026-11-05 11:00:00']);
  // one documented override: the owner (a super user) approves a journal he prepared himself
  const owner = await db.get("SELECT * FROM users WHERE username='owner1'");
  CLOCK.t = '2026-11-06 17:00:00';
  const mj = await S.createMj(db, owner, '2026-10-31', 'Accrue November audit fee (owner correction)', [['6200', toCents(45_000), 0, 'Audit fee accrual'], ['2300', 0, toCents(45_000), 'Audit fee accrual']]);
  await C.tx(db, () => S.approve(db, 'mj', mj, owner, { override_reason: 'Owner correcting an omitted accrual before the auditors arrive; accountant on leave' }));
  CLOCK.t = null;
}

module.exports = { COA, PW, build, runDemo, rng };

if (require.main === module) {
  (async () => {
    await C.withDb(async db => {
      await build(db);
      if (!process.argv.includes('--empty')) await runDemo(db);
      const n = await db.val('SELECT COUNT(*) FROM journals');
      console.log(`Seeded ${process.env.DB_NAME || 'refours'} with ${n} journals. Demo logins: admin/clerk1/clerk2/acct1/mgr1/auditor1, password '${PW}'`);
    });
    await C.closePool();
  })().catch(e => { console.error(e); process.exit(1); });
}
