// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
/**
 * HR portal and employee self-service.
 *  /api/self/*  any signed-in user whose login is linked to an employee record (own payslips, P9, leave)
 *  /api/hr/*    HR officer (and super users); finance roles may read payslips/payroll
 * Payslips and P9 are produced only from POSTED payroll runs, so they always agree with the ledger.
 */
const bcrypt = require('bcryptjs');
const core = require('../core');
const { h, self, str, int, num, rowsOf, HttpError, isSuper, ROLE_LABEL } = require('../lib');

const HR = ['hr'];
const VIEW_PAY = ['hr', 'manager', 'accountant', 'auditor'];
const FIN_DECIDERS = ['manager', 'accountant', 'owner'];
const money = v => core.toCents(String(v === undefined || v === null || v === '' ? '0' : v));
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
const needDate = (v, label) => { const s = str(v); if (!isDate(s)) throw new core.AcctError(`${label} must be YYYY-MM-DD`); return s; };
const optDate = (v, label) => (str(v) ? needDate(v, label) : null);

// ------------------------------------------------------------------ payslip / P9 builders
async function company(db) {
  return { name: await core.setting(db, 'company'), pin: await core.setting(db, 'company_pin'), address: await core.setting(db, 'company_address') };
}
const lineBasics = l => {
  const gross = Number(l.gross);
  const basic = l.basic === null || l.basic === undefined ? gross : Number(l.basic);
  return { basic, allowances: l.allowances === null || l.allowances === undefined ? gross - basic : Number(l.allowances) };
};
async function payslip(db, employeeId, runId) {
  const row = await db.get(`SELECT l.*, r.no AS run_no, r.period, r.status AS run_status, r.approved_at FROM payroll_lines l JOIN payroll_runs r ON r.id=l.run_id
                            WHERE l.employee_id=? AND l.run_id=?`, [employeeId, runId]);
  if (!row || row.run_status !== 'posted') throw new HttpError(404, 'Payslip not found (it is available once the payroll run is approved)');
  const e = await db.get('SELECT * FROM employees WHERE id=?', [employeeId]);
  const year = row.period.slice(0, 4);
  const ytd = await db.get(`SELECT SUM(l.gross) gross, SUM(l.taxable) taxable, SUM(l.paye) paye, SUM(l.nssf_ee) nssf, SUM(l.shif) shif, SUM(l.housing_ee) housing, SUM(l.net) net
    FROM payroll_lines l JOIN payroll_runs r ON r.id=l.run_id WHERE l.employee_id=? AND r.status='posted' AND r.period LIKE ? AND r.period<=?`, [employeeId, `${year}-%`, row.period]);
  const { basic, allowances } = lineBasics(row);
  const tax_charged = row.tax_charged === null || row.tax_charged === undefined ? Number(row.paye) : Number(row.tax_charged);
  const deductions = Number(row.nssf_ee) + Number(row.shif) + Number(row.housing_ee) + Number(row.paye);
  return {
    company: await company(db),
    run: { id: row.run_id, no: row.run_no, period: row.period, approved_at: row.approved_at },
    employee: { id: e.id, no: e.no, name: e.name, kra_pin: e.kra_pin, national_id: e.national_id, nssf_no: e.nssf_no, shif_no: e.shif_no, job_title: e.job_title,
      dept: e.dept, bank_name: e.bank_name, bank_account: e.bank_account, hire_date: e.hire_date },
    earnings: { basic, allowances, gross: Number(row.gross) },
    deductions: { nssf: Number(row.nssf_ee), shif: Number(row.shif), housing: Number(row.housing_ee), paye: Number(row.paye), total: deductions },
    tax: { taxable: Number(row.taxable), charged: tax_charged, relief: row.relief === null || row.relief === undefined ? tax_charged - Number(row.paye) : Number(row.relief), paye: Number(row.paye) },
    employer: { nssf: Number(row.nssf_er), housing: Number(row.housing_er) },
    net: Number(row.net),
    ytd: Object.fromEntries(Object.entries(ytd).map(([k, v]) => [k, Number(v || 0)])),
  };
}
async function payslipList(db, employeeId) {
  return rowsOf(await db.all(`SELECT r.id AS run_id, r.no AS run_no, r.period, l.gross, l.paye, l.net FROM payroll_lines l JOIN payroll_runs r ON r.id=l.run_id
                              WHERE l.employee_id=? AND r.status='posted' ORDER BY r.period DESC`, [employeeId]));
}
async function p9(db, employeeId, year) {
  if (!/^\d{4}$/.test(String(year))) throw new core.AcctError('Year must be 4 digits');
  const e = await db.get('SELECT * FROM employees WHERE id=?', [employeeId]);
  if (!e) throw new HttpError(404, 'Employee not found');
  const lines = await db.all(`SELECT l.*, r.period FROM payroll_lines l JOIN payroll_runs r ON r.id=l.run_id WHERE l.employee_id=? AND r.status='posted' AND r.period LIKE ? ORDER BY r.period`, [employeeId, `${year}-%`]);
  const byMonth = new Map(lines.map(l => [l.period.slice(5, 7), l]));
  const months = [];
  const tot = { basic: 0, benefits: 0, quarters: 0, gross: 0, nssf: 0, e2: 0, e3: 0, e: 0, owner_interest: 0, g: 0, shif: 0, housing: 0, chargeable: 0, tax_charged: 0, relief: 0, insurance_relief: 0, paye: 0 };
  for (let m = 1; m <= 12; m++) {
    const key = String(m).padStart(2, '0'), l = byMonth.get(key);
    if (!l) { months.push({ month: `${year}-${key}`, empty: true }); continue; }
    const { basic } = lineBasics(l);
    const gross = Number(l.gross), nssf = Number(l.nssf_ee);
    const e2 = Math.round(basic * 0.3), e3 = 2000000;          // 30% of basic; KES 20,000 per month
    const eLow = Math.min(nssf, e2, e3);
    const tc = l.tax_charged === null || l.tax_charged === undefined ? Number(l.paye) : Number(l.tax_charged);
    const relief = l.relief === null || l.relief === undefined ? tc - Number(l.paye) : Number(l.relief);
    const row = { month: `${year}-${key}`, basic, benefits: 0, quarters: 0, gross, nssf, e2, e3, e: eLow, owner_interest: 0, g: eLow, shif: Number(l.shif), housing: Number(l.housing_ee),
      chargeable: Number(l.taxable), tax_charged: tc, relief, insurance_relief: 0, paye: Number(l.paye) };
    months.push(row);
    for (const k of Object.keys(tot)) tot[k] += row[k];
  }
  const years = (await db.all("SELECT DISTINCT SUBSTRING(r.period,1,4) AS y FROM payroll_runs r JOIN payroll_lines l ON l.run_id=r.id WHERE l.employee_id=? AND r.status='posted' ORDER BY y DESC", [employeeId])).map(r => r.y);
  return { company: await company(db), year: String(year), years,
    employee: { id: e.id, no: e.no, name: e.name, kra_pin: e.kra_pin, national_id: e.national_id }, months, totals: tot,
    note: 'Prepared from posted payroll runs. Columns follow the KRA P9A layout with SHIF and Affordable Housing Levy shown separately because payroll deducts them before tax. Confirm against the current KRA P9 form before filing.' };
}
/** record that someone other than the employee opened a payslip/P9 (confidential data) */
async function logView(db, user, action, employeeId, detail) {
  if (user.employee_id && Number(user.employee_id) === Number(employeeId)) return;
  await core.tx(db, () => core.audit(db, user.username, action, 'employees', employeeId, detail));
}
const needEmp = req => { if (!req.user.employee_id) throw new HttpError(404, 'Your login is not linked to an employee record. Ask HR to link it.'); return Number(req.user.employee_id); };

// ------------------------------------------------------------------ leave helpers
function workdays(start, end) {
  const a = Date.parse(start + 'T00:00:00Z'), b = Date.parse(end + 'T00:00:00Z');
  if (b < a) throw new core.AcctError('End date is before the start date');
  if ((b - a) / 86400000 > 120) throw new core.AcctError('A single leave request cannot exceed 120 days');
  let n = 0;
  for (let t = a; t <= b; t += 86400000) { const d = new Date(t).getUTCDay(); if (d !== 0 && d !== 6) n++; }
  return n;
}
async function balances(db, employeeId, year) {
  const types = await db.all('SELECT * FROM leave_types WHERE active=1 ORDER BY id');
  const out = [];
  for (const t of types) {
    const r = await db.get(`SELECT COALESCE(SUM(CASE WHEN status='approved' THEN days END),0) AS taken, COALESCE(SUM(CASE WHEN status='pending' THEN days END),0) AS pending
                            FROM leave_requests WHERE employee_id=? AND type_id=? AND start_date LIKE ?`, [employeeId, t.id, `${year}-%`]);
    const ent = Number(t.days_per_year), taken = Number(r.taken), pending = Number(r.pending);
    out.push({ type_id: t.id, code: t.code, name: t.name, entitlement: ent, taken, pending, balance: ent ? ent - taken - pending : null });
  }
  return out;
}
async function createLeave(db, user, employeeId, b) {
  const type = await db.get('SELECT * FROM leave_types WHERE id=? AND active=1', [int(b.type_id)]);
  if (!type) throw new core.AcctError('Choose a leave type');
  const start = needDate(b.start_date, 'Start date'), end = needDate(b.end_date, 'End date');
  const days = workdays(start, end);
  if (!days) throw new core.AcctError('The period contains no working days (Saturdays and Sundays are not counted)');
  if (await db.get("SELECT 1 AS x FROM leave_requests WHERE employee_id=? AND status IN ('pending','approved') AND start_date<=? AND end_date>=?", [employeeId, end, start]))
    throw new core.AcctError('These dates overlap another leave request');
  if (Number(type.days_per_year)) {
    const bal = (await balances(db, employeeId, start.slice(0, 4))).find(x => x.type_id === type.id);
    if (days > bal.balance) throw new core.AcctError(`Only ${bal.balance} ${type.name} day(s) left for ${start.slice(0, 4)}; you asked for ${days}`);
  }
  const r = await db.run('INSERT INTO leave_requests(employee_id,type_id,start_date,end_date,days,reason,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)',
    [employeeId, type.id, start, end, days, str(b.reason).slice(0, 255), user.username, core.now()]);
  await core.audit(db, user.username, 'leave.request', 'leave_requests', r.insertId, { employee_id: employeeId, type: type.code, start, end, days });
  return { id: r.insertId, days };
}
const leaveSelect = `SELECT q.*, t.code AS type_code, t.name AS type_name, e.no AS employee_no, e.name AS employee_name FROM leave_requests q
  JOIN leave_types t ON t.id=q.type_id JOIN employees e ON e.id=q.employee_id`;

// ------------------------------------------------------------------ employee fields
const TEXT_FIELDS = ['name', 'kra_pin', 'email', 'phone', 'national_id', 'job_title', 'nssf_no', 'shif_no', 'bank_name', 'bank_account', 'kin_name', 'kin_phone'];
async function nextEmpNo(db) {
  const n = Number(await db.val("SELECT COALESCE(MAX(CAST(SUBSTRING(no,2) AS UNSIGNED)),0) FROM employees WHERE no REGEXP '^E[0-9]+$'"));
  return `E${String(n + 1).padStart(3, '0')}`;
}
function employeeValues(b, partial) {
  const v = {};
  for (const k of TEXT_FIELDS) if (b[k] !== undefined) v[k] = str(b[k]) || null;
  if (b.dept !== undefined) { if (!['production', 'admin'].includes(str(b.dept))) throw new core.AcctError('Department must be production or admin'); v.dept = str(b.dept); }
  for (const [k, l] of [['hire_date', 'Hire date'], ['dob', 'Date of birth'], ['contract_end', 'Contract end']]) if (b[k] !== undefined) v[k] = optDate(b[k], l);
  if (b.contract_type !== undefined) { if (!['permanent', 'contract', 'casual', 'intern'].includes(str(b.contract_type))) throw new core.AcctError('Invalid contract type'); v.contract_type = str(b.contract_type); }
  if (!partial && !v.name) throw new core.AcctError('Name is required');
  if (v.name === null) throw new core.AcctError('Name cannot be empty');
  return v;
}

module.exports = function (api) {
  // ================================================================== SELF-SERVICE
  api.get('/self/profile', self(async (req) => {
    const id = needEmp(req);
    const e = await req.db.get('SELECT * FROM employees WHERE id=?', [id]);
    return { employee: { id: e.id, no: e.no, name: e.name, kra_pin: e.kra_pin, national_id: e.national_id, email: e.email, phone: e.phone, job_title: e.job_title, dept: e.dept,
      hire_date: e.hire_date, contract_type: e.contract_type, nssf_no: e.nssf_no, shif_no: e.shif_no, bank_name: e.bank_name, bank_account: e.bank_account, kin_name: e.kin_name, kin_phone: e.kin_phone },
      company: await company(req.db) };
  }));
  api.put('/self/profile', self(async (req) => {   // staff may keep their own contact details current
    const id = needEmp(req), b = req.body || {}, set = [], args = [];
    for (const k of ['phone', 'email', 'kin_name', 'kin_phone', 'bank_name', 'bank_account']) if (b[k] !== undefined) { set.push(`${k}=?`); args.push(str(b[k]) || null); }
    if (set.length) { await req.db.run(`UPDATE employees SET ${set.join(', ')} WHERE id=?`, [...args, id]); await core.audit(req.db, req.user.username, 'employee.self_update', 'employees', id, { fields: Object.keys(b) }); }
    return { ok: true };
  }));
  api.get('/self/payslips', self(async (req) => ({ rows: await payslipList(req.db, needEmp(req)) })));
  api.get('/self/payslips/:run', self(async (req) => payslip(req.db, needEmp(req), int(req.params.run))));
  api.get('/self/p9', self(async (req) => {
    const id = needEmp(req);
    return p9(req.db, id, str(req.query.year) || core.today().slice(0, 4));
  }));
  api.get('/self/leave', self(async (req) => {
    const id = needEmp(req), year = str(req.query.year) || core.today().slice(0, 4);
    return { year, balances: await balances(req.db, id, year), types: rowsOf(await req.db.all('SELECT id, code, name, days_per_year FROM leave_types WHERE active=1 ORDER BY id')),
      requests: rowsOf(await req.db.all(`${leaveSelect} WHERE q.employee_id=? ORDER BY q.start_date DESC`, [id])) };
  }));
  api.post('/self/leave', self(async (req) => createLeave(req.db, req.user, needEmp(req), req.body || {})));
  api.post('/self/leave/:id/cancel', self(async (req) => {
    const id = needEmp(req), q = await req.db.get('SELECT * FROM leave_requests WHERE id=? AND employee_id=?', [int(req.params.id), id]);
    if (!q) throw new HttpError(404, 'Request not found');
    if (q.status !== 'pending') throw new core.AcctError('Only pending requests can be cancelled; ask HR about approved leave');
    await req.db.run("UPDATE leave_requests SET status='cancelled', decided_by=?, decided_at=? WHERE id=?", [req.user.username, core.now(), q.id]);
    await core.audit(req.db, req.user.username, 'leave.cancel', 'leave_requests', q.id);
    return { ok: true };
  }));

  // ================================================================== HR PORTAL
  api.get('/hr/dashboard', h(async (req) => {
    const db = req.db, today = core.today(), plus60 = new Date(Date.parse(today) + 60 * 86400000).toISOString().slice(0, 10);
    const dept = rowsOf(await db.all('SELECT dept, COUNT(*) n FROM employees WHERE active=1 GROUP BY dept'));
    const last = await db.get("SELECT r.id, r.no, r.period, SUM(l.gross) gross, SUM(l.net) net, SUM(l.paye) paye, COUNT(*) n FROM payroll_runs r JOIN payroll_lines l ON l.run_id=r.id WHERE r.status='posted' GROUP BY r.id ORDER BY r.period DESC LIMIT 1");
    return {
      headcount: Number(await db.val('SELECT COUNT(*) FROM employees WHERE active=1')), terminated: Number(await db.val('SELECT COUNT(*) FROM employees WHERE active=0')), by_dept: dept,
      hires_this_year: Number(await db.val('SELECT COUNT(*) FROM employees WHERE hire_date LIKE ?', [`${today.slice(0, 4)}-%`])),
      pending_leave: Number(await db.val("SELECT COUNT(*) FROM leave_requests WHERE status='pending'")),
      pending_pay_changes: Number(await db.val("SELECT COUNT(*) FROM pay_changes WHERE status='pending'")),
      on_leave_today: rowsOf(await db.all(`${leaveSelect} WHERE q.status='approved' AND q.start_date<=? AND q.end_date>=?`, [today, today])),
      contracts_expiring: rowsOf(await db.all("SELECT id, no, name, contract_type, contract_end FROM employees WHERE active=1 AND contract_end IS NOT NULL AND contract_end<=? ORDER BY contract_end", [plus60])),
      birthdays: rowsOf(await db.all("SELECT id, no, name, dob FROM employees WHERE active=1 AND dob IS NOT NULL AND SUBSTRING(dob,6,2)=? ORDER BY SUBSTRING(dob,9,2)", [today.slice(5, 7)])),
      without_login: Number(await db.val('SELECT COUNT(*) FROM employees e WHERE e.active=1 AND NOT EXISTS (SELECT 1 FROM users u WHERE u.employee_id=e.id)')),
      missing_details: Number(await db.val("SELECT COUNT(*) FROM employees WHERE active=1 AND (kra_pin IS NULL OR kra_pin='' OR national_id IS NULL OR nssf_no IS NULL OR shif_no IS NULL OR bank_account IS NULL)")),
      last_payroll: last ? { ...last, gross: Number(last.gross), net: Number(last.net), paye: Number(last.paye) } : null,
    };
  }, HR));

  api.get('/hr/employees', h(async (req) => {
    const st = str(req.query.status) || 'active', q = str(req.query.q);
    const where = [], args = [];
    if (st === 'active') where.push('e.active=1'); else if (st === 'terminated') where.push('e.active=0');
    if (q) { where.push('(e.name LIKE ? OR e.no LIKE ? OR e.job_title LIKE ?)'); args.push(`%${q}%`, `%${q}%`, `%${q}%`); }
    return { rows: rowsOf(await req.db.all(`SELECT e.id, e.no, e.name, e.job_title, e.dept, e.contract_type, e.contract_end, e.hire_date, e.basic, e.allowances, e.active, e.phone, u.username AS login
      FROM employees e LEFT JOIN users u ON u.employee_id=e.id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY e.no`, args)) };
  }, HR));
  api.get('/hr/employees/:id', h(async (req) => {
    const id = int(req.params.id), db = req.db;
    const e = await db.get('SELECT * FROM employees WHERE id=?', [id]);
    if (!e) throw new HttpError(404, 'Employee not found');
    const login = await db.get('SELECT id, username, role, active, locked, last_login FROM users WHERE employee_id=?', [id]);
    await logView(db, req.user, 'employee.view', id, {});
    return { employee: e, login: login || null, payslips: await payslipList(db, id), balances: await balances(db, id, core.today().slice(0, 4)),
      pay_changes: rowsOf(await db.all('SELECT * FROM pay_changes WHERE employee_id=? ORDER BY id DESC', [id])), leave: rowsOf(await db.all(`${leaveSelect} WHERE q.employee_id=? ORDER BY q.start_date DESC LIMIT 20`, [id])) };
  }, HR));
  api.post('/hr/employees', h(async (req) => {
    const db = req.db, b = req.body || {}, v = employeeValues(b, false);
    if (!v.dept) throw new core.AcctError('Department is required');
    const no = await nextEmpNo(db);
    const basic = money(b.basic), allowances = money(b.allowances);
    if (basic <= 0) throw new core.AcctError('Basic pay must be greater than zero');
    const cols = ['no', 'basic', 'allowances', 'active', ...Object.keys(v)];
    const r = await db.run(`INSERT INTO employees(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`, [no, basic, allowances, 1, ...Object.values(v)]);
    await core.audit(db, req.user.username, 'employee.create', 'employees', r.insertId, { no, name: v.name });
    return { id: r.insertId, no };
  }, HR));
  api.put('/hr/employees/:id', h(async (req) => {
    const db = req.db, id = int(req.params.id), b = req.body || {};
    const e = await db.get('SELECT * FROM employees WHERE id=?', [id]);
    if (!e) throw new HttpError(404, 'Employee not found');
    const v = employeeValues(b, true), keys = Object.keys(v);
    if (!keys.length) return { changed: 0 };
    await db.run(`UPDATE employees SET ${keys.map(k => `${k}=?`).join(', ')} WHERE id=?`, [...Object.values(v), id]);
    const ch = {}; for (const k of keys) if ((e[k] ?? null) !== v[k]) ch[k] = [e[k] ?? null, v[k]];
    await core.audit(db, req.user.username, 'employee.update', 'employees', id, ch);
    return { changed: Object.keys(ch).length };
  }, HR));
  api.post('/hr/employees/:id/terminate', h(async (req) => {
    const db = req.db, id = int(req.params.id), b = req.body || {};
    const e = await db.get('SELECT * FROM employees WHERE id=?', [id]);
    if (!e || !e.active) throw new core.AcctError('Employee not found or already left');
    const date = needDate(b.term_date, 'Leaving date'), reason = str(b.reason);
    if (!reason) throw new core.AcctError('A reason is required');
    await db.run('UPDATE employees SET active=0, term_date=?, term_reason=? WHERE id=?', [date, reason, id]);
    await db.run('UPDATE users SET active=0 WHERE employee_id=?', [id]);
    await core.audit(db, req.user.username, 'employee.terminate', 'employees', id, { date, reason });
    return { ok: true };
  }, HR));
  api.post('/hr/employees/:id/login', h(async (req) => {   // give a staff member a self-service login
    const db = req.db, id = int(req.params.id), b = req.body || {};
    const e = await db.get('SELECT * FROM employees WHERE id=? AND active=1', [id]);
    if (!e) throw new core.AcctError('Employee not found or has left');
    if (await db.get('SELECT 1 AS x FROM users WHERE employee_id=?', [id])) throw new core.AcctError('This employee already has a login');
    const username = str(b.username) || e.no.toLowerCase(), pw = String(b.password || '');
    if (!/^[a-z0-9._-]{3,32}$/i.test(username)) throw new core.AcctError('Username: 3-32 letters, digits, dot, dash or underscore');
    if (pw.length < 8) throw new core.AcctError('Password must be at least 8 characters');
    const r = await db.run('INSERT INTO users(username,full_name,pw_hash,role,employee_id,must_change_pw,created_at,created_by) VALUES(?,?,?,?,?,?,?,?)',
      [username, e.name, await bcrypt.hash(pw, 10), 'employee', id, 1, core.now(), req.user.username]);
    await core.audit(db, req.user.username, 'user.create', 'users', r.insertId, { username, role: 'employee', employee_id: id });
    return { id: r.insertId, username };
  }, HR));
  api.post('/hr/employees/:id/reset-password', h(async (req) => {
    const db = req.db, id = int(req.params.id), pw = String((req.body || {}).password || '');
    const u = await db.get('SELECT * FROM users WHERE employee_id=?', [id]);
    if (!u) throw new HttpError(404, 'This employee has no login');
    if (u.role !== 'employee' && !isSuper(req.user)) throw new core.SoDError('HR can reset passwords only for self-service (employee) logins');
    if (pw.length < 8) throw new core.AcctError('Password must be at least 8 characters');
    await db.run('UPDATE users SET pw_hash=?, must_change_pw=1, failed=0, locked=0 WHERE id=?', [await bcrypt.hash(pw, 10), u.id]);
    await core.audit(db, req.user.username, 'user.update', 'users', u.id, { username: u.username, password_reset: true });
    return { ok: true };
  }, HR));

  // ---- pay changes: HR proposes, finance approves (maker-checker)
  api.get('/hr/pay-changes', h(async (req) => ({ rows: rowsOf(await req.db.all(
    'SELECT p.*, e.no AS employee_no, e.name AS employee_name FROM pay_changes p JOIN employees e ON e.id=p.employee_id ORDER BY p.id DESC LIMIT 200')),
    canDecide: FIN_DECIDERS.includes(req.user.role) || isSuper(req.user) }), [...HR, 'manager', 'accountant', 'auditor']));
  api.post('/hr/pay-changes', h(async (req) => {
    const db = req.db, b = req.body || {}, e = await db.get('SELECT * FROM employees WHERE id=? AND active=1', [int(b.employee_id)]);
    if (!e) throw new core.AcctError('Choose an active employee');
    const nb = money(b.new_basic), na = money(b.new_allowances);
    if (nb <= 0) throw new core.AcctError('Basic pay must be greater than zero');
    if (nb === Number(e.basic) && na === Number(e.allowances)) throw new core.AcctError('The new pay equals the current pay');
    if (!str(b.reason)) throw new core.AcctError('A reason is required');
    if (await db.get("SELECT 1 AS x FROM pay_changes WHERE employee_id=? AND status='pending'", [e.id])) throw new core.AcctError('A pay change for this employee is already awaiting approval');
    const r = await db.run('INSERT INTO pay_changes(employee_id,old_basic,old_allowances,new_basic,new_allowances,effective,reason,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      [e.id, e.basic, e.allowances, nb, na, needDate(b.effective, 'Effective date'), str(b.reason), req.user.username, core.now()]);
    await core.audit(db, req.user.username, 'paychange.create', 'pay_changes', r.insertId, { employee: e.no, from: [Number(e.basic), Number(e.allowances)], to: [nb, na] });
    return { id: r.insertId };
  }, HR));
  const payDecision = approve => h(async (req) => {
    const db = req.db, id = int(req.params.id), b = req.body || {};
    const p = await db.get('SELECT * FROM pay_changes WHERE id=?', [id]);
    if (!p || p.status !== 'pending') throw new core.AcctError('Pay change not found or already decided');
    const viol = [];
    if (!FIN_DECIDERS.includes(req.user.role)) viol.push(['role', 'Only a finance manager or accountant can decide a pay change']);
    if (p.created_by === req.user.username) viol.push(['sod', 'Segregation of duties: you cannot decide a pay change you proposed']);
    if (viol.length) await require('../services').needOverride(db, req.user, { override_reason: str(b.override_reason) }, viol, approve ? 'paychange.approve' : 'paychange.reject', 'pay_changes', id);
    if (!approve && !str(b.reason)) throw new core.AcctError('A reason is required to reject');
    await db.run('UPDATE pay_changes SET status=?, decided_by=?, decided_at=?, note=? WHERE id=?', [approve ? 'approved' : 'rejected', req.user.username, core.now(), str(b.reason) || null, id]);
    if (approve) await db.run('UPDATE employees SET basic=?, allowances=? WHERE id=?', [p.new_basic, p.new_allowances, p.employee_id]);
    await core.audit(db, req.user.username, approve ? 'paychange.approve' : 'paychange.reject', 'pay_changes', id, { employee_id: p.employee_id });
    return { ok: true };
  }, [...HR, 'manager', 'accountant']);
  api.post('/hr/pay-changes/:id/approve', payDecision(true));
  api.post('/hr/pay-changes/:id/reject', payDecision(false));

  // ---- leave
  api.get('/hr/leave/types', h(async (req) => ({ rows: rowsOf(await req.db.all('SELECT * FROM leave_types ORDER BY id')) }), HR));
  api.post('/hr/leave/types', h(async (req) => {
    const b = req.body || {}, code = str(b.code).toUpperCase();
    if (!/^[A-Z0-9]{2,12}$/.test(code) || !str(b.name)) throw new core.AcctError('Code (2-12 letters/digits) and name are required');
    const r = await req.db.run('INSERT INTO leave_types(code,name,days_per_year,paid) VALUES(?,?,?,?)', [code, str(b.name), int(b.days_per_year) || 0, b.paid === false ? 0 : 1]);
    await core.audit(req.db, req.user.username, 'leave.type_create', 'leave_types', r.insertId, { code });
    return { id: r.insertId };
  }, HR));
  api.put('/hr/leave/types/:id', h(async (req) => {
    const b = req.body || {}, id = int(req.params.id);
    await req.db.run('UPDATE leave_types SET name=COALESCE(?,name), days_per_year=COALESCE(?,days_per_year), active=COALESCE(?,active) WHERE id=?',
      [str(b.name) || null, b.days_per_year === undefined ? null : int(b.days_per_year), b.active === undefined ? null : (b.active ? 1 : 0), id]);
    await core.audit(req.db, req.user.username, 'leave.type_update', 'leave_types', id, b);
    return { ok: true };
  }, HR));
  api.get('/hr/leave/requests', h(async (req) => {
    const st = str(req.query.status);
    return { rows: rowsOf(await req.db.all(`${leaveSelect} ${st ? 'WHERE q.status=?' : ''} ORDER BY (q.status='pending') DESC, q.start_date DESC LIMIT 300`, st ? [st] : [])) };
  }, HR));
  api.post('/hr/leave/requests', h(async (req) => createLeave(req.db, req.user, int((req.body || {}).employee_id), req.body || {}), HR));   // on behalf of staff
  const leaveDecision = approve => h(async (req) => {
    const db = req.db, q = await db.get('SELECT * FROM leave_requests WHERE id=?', [int(req.params.id)]), b = req.body || {};
    if (!q || q.status !== 'pending') throw new core.AcctError('Request not found or already decided');
    if (Number(req.user.employee_id) === Number(q.employee_id))
      await require('../services').needOverride(db, req.user, { override_reason: str(b.override_reason) }, [['sod', 'Segregation of duties: you cannot decide your own leave request']], approve ? 'leave.approve' : 'leave.reject', 'leave_requests', q.id);
    if (!approve && !str(b.note)) throw new core.AcctError('A reason is required to reject leave');
    await db.run('UPDATE leave_requests SET status=?, decided_by=?, decided_at=?, decision_note=? WHERE id=?', [approve ? 'approved' : 'rejected', req.user.username, core.now(), str(b.note) || null, q.id]);
    await core.audit(db, req.user.username, approve ? 'leave.approve' : 'leave.reject', 'leave_requests', q.id, { employee_id: q.employee_id, days: q.days });
    return { ok: true };
  }, HR);
  api.post('/hr/leave/requests/:id/approve', leaveDecision(true));
  api.post('/hr/leave/requests/:id/reject', leaveDecision(false));
  api.get('/hr/leave/balances', h(async (req) => {
    const year = str(req.query.year) || core.today().slice(0, 4), emps = await req.db.all('SELECT id, no, name FROM employees WHERE active=1 ORDER BY no');
    const types = await req.db.all('SELECT id, code, name, days_per_year FROM leave_types WHERE active=1 ORDER BY id');
    const rows = [];
    for (const e of emps) rows.push({ ...e, balances: await balances(req.db, e.id, year) });
    return { year, types: rowsOf(types), rows };
  }, HR));

  // ---- payroll preparation (HR is the maker; an accountant or manager approves it in Transactions > Payroll runs)
  api.get('/hr/payroll', h(async (req) => ({ rows: rowsOf(await req.db.all(`SELECT r.id, r.no, r.period, r.status, r.created_by, r.approved_by, COUNT(l.id) AS staff, COALESCE(SUM(l.gross),0) gross, COALESCE(SUM(l.paye),0) paye,
    COALESCE(SUM(l.net),0) net FROM payroll_runs r LEFT JOIN payroll_lines l ON l.run_id=r.id GROUP BY r.id ORDER BY r.period DESC, r.id DESC`)) }), VIEW_PAY));
  api.post('/hr/payroll', h(async (req) => {
    const period = str((req.body || {}).period);
    if (!/^\d{4}-\d{2}$/.test(period)) throw new core.AcctError('Period must be YYYY-MM');
    const id = await require('../services').createPayroll(req.db, req.user, period);
    return { id };
  }, HR));
  api.get('/hr/payroll/:run', h(async (req) => {
    const run = await req.db.get('SELECT * FROM payroll_runs WHERE id=?', [int(req.params.run)]);
    if (!run) throw new HttpError(404, 'Payroll run not found');
    return { run, rows: rowsOf(await req.db.all('SELECT l.*, e.no AS employee_no, e.name AS employee_name FROM payroll_lines l JOIN employees e ON e.id=l.employee_id WHERE l.run_id=? ORDER BY e.no', [run.id])) };
  }, VIEW_PAY));

  // ---- payslips and P9 for any employee (HR and finance; every view of someone else's is logged)
  api.get('/hr/employees/:id/payslips/:run', h(async (req) => {
    const id = int(req.params.id), p = await payslip(req.db, id, int(req.params.run));
    await logView(req.db, req.user, 'payslip.view', id, { period: p.run.period });
    return p;
  }, VIEW_PAY));
  api.get('/hr/employees/:id/p9', h(async (req) => {
    const id = int(req.params.id), r = await p9(req.db, id, str(req.query.year) || core.today().slice(0, 4));
    await logView(req.db, req.user, 'p9.view', id, { year: r.year });
    return r;
  }, VIEW_PAY));
  api.get('/hr/payslips', h(async (req) => {
    const period = str(req.query.period);
    const runs = rowsOf(await req.db.all("SELECT id, no, period FROM payroll_runs WHERE status='posted' ORDER BY period DESC"));
    const pick = runs.find(r => r.period === period) || runs[0];
    if (!pick) return { runs, run: null, rows: [] };
    return { runs, run: pick, rows: rowsOf(await req.db.all(`SELECT e.id AS employee_id, e.no, e.name, l.gross, l.paye, l.net FROM payroll_lines l JOIN employees e ON e.id=l.employee_id WHERE l.run_id=? ORDER BY e.no`, [pick.id])) };
  }, VIEW_PAY));
  api.get('/hr/p9', h(async (req) => {
    const year = str(req.query.year) || core.today().slice(0, 4);
    return { year, rows: rowsOf(await req.db.all(`SELECT e.id AS employee_id, e.no, e.name, e.kra_pin, COUNT(*) AS months, SUM(l.gross) gross, SUM(l.paye) paye, SUM(l.net) net
      FROM payroll_lines l JOIN payroll_runs r ON r.id=l.run_id JOIN employees e ON e.id=l.employee_id WHERE r.status='posted' AND r.period LIKE ? GROUP BY e.id ORDER BY e.no`, [`${year}-%`])) };
  }, VIEW_PAY));

  // ---- statutory returns (CSV for iTax / NSSF / SHA / housing levy preparation)
  const csv = (res, name, head, rows) => {
    const esc = v => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"` });
    res.send([head, ...rows].map(r => r.map(esc).join(',')).join('\n') + '\n');
  };
  const kes = c => (Number(c) / 100).toFixed(2);
  api.get('/hr/reports/statutory', h(async (req, res) => {
    const period = str(req.query.period);
    if (!/^\d{4}-\d{2}$/.test(period)) throw new core.AcctError('Period must be YYYY-MM');
    const rows = await req.db.all(`SELECT e.no, e.name, e.kra_pin, e.national_id, e.nssf_no, e.shif_no, l.gross, l.taxable, l.paye, l.nssf_ee, l.nssf_er, l.shif, l.housing_ee, l.housing_er
      FROM payroll_lines l JOIN payroll_runs r ON r.id=l.run_id JOIN employees e ON e.id=l.employee_id WHERE r.status='posted' AND r.period=? ORDER BY e.no`, [period]);
    if (str(req.query.format) === 'csv') {
      return csv(res, `statutory_${period}.csv`, ['Emp no', 'Name', 'KRA PIN', 'National ID', 'NSSF no', 'SHIF no', 'Gross', 'Taxable pay', 'PAYE', 'NSSF employee', 'NSSF employer', 'SHIF', 'Housing levy employee', 'Housing levy employer'],
        rows.map(r => [r.no, r.name, r.kra_pin, r.national_id, r.nssf_no, r.shif_no, kes(r.gross), kes(r.taxable), kes(r.paye), kes(r.nssf_ee), kes(r.nssf_er), kes(r.shif), kes(r.housing_ee), kes(r.housing_er)]));
    }
    const t = k => rows.reduce((s, r) => s + Number(r[k]), 0);
    return { period, rows: rowsOf(rows), totals: { gross: t('gross'), paye: t('paye'), nssf: t('nssf_ee') + t('nssf_er'), shif: t('shif'), housing: t('housing_ee') + t('housing_er') } };
  }, VIEW_PAY));
  api.get('/hr/reports/p10', h(async (req, res) => {   // annual employer summary (P10 working)
    const year = str(req.query.year) || core.today().slice(0, 4);
    const rows = await req.db.all(`SELECT e.no, e.name, e.kra_pin, SUM(l.gross) gross, SUM(l.nssf_ee) nssf, SUM(l.shif) shif, SUM(l.housing_ee) housing, SUM(l.taxable) taxable, SUM(l.paye) paye
      FROM payroll_lines l JOIN payroll_runs r ON r.id=l.run_id JOIN employees e ON e.id=l.employee_id WHERE r.status='posted' AND r.period LIKE ? GROUP BY e.id ORDER BY e.no`, [`${year}-%`]);
    if (str(req.query.format) === 'csv')
      return csv(res, `p10_${year}.csv`, ['Emp no', 'Name', 'KRA PIN', 'Gross pay', 'NSSF', 'SHIF', 'Housing levy', 'Chargeable pay', 'PAYE'], rows.map(r => [r.no, r.name, r.kra_pin, kes(r.gross), kes(r.nssf), kes(r.shif), kes(r.housing), kes(r.taxable), kes(r.paye)]));
    return { year, rows: rowsOf(rows) };
  }, VIEW_PAY));
  api.get('/hr/reports/staff', h(async (req, res) => {
    const rows = await req.db.all('SELECT no, name, job_title, dept, contract_type, hire_date, contract_end, kra_pin, national_id, nssf_no, shif_no, phone, email, active FROM employees ORDER BY no');
    return csv(res, 'staff_list.csv', ['No', 'Name', 'Job title', 'Dept', 'Contract', 'Hired', 'Contract end', 'KRA PIN', 'National ID', 'NSSF', 'SHIF', 'Phone', 'Email', 'Active'],
      rows.map(r => [r.no, r.name, r.job_title, r.dept, r.contract_type, r.hire_date, r.contract_end, r.kra_pin, r.national_id, r.nssf_no, r.shif_no, r.phone, r.email, r.active ? 'yes' : 'no']));
  }, HR));
};
