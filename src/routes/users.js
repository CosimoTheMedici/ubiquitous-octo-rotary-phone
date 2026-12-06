// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
// User and role administration (administrator or owner). Every change is written to the audit chain.
const bcrypt = require('bcryptjs');
const core = require('../core');
const { h, str, int, rowsOf, ROLE_LABEL, HttpError, isSuper } = require('../lib');

const ADMINS = ['admin', 'owner'];
const ROLE_HELP = {
  owner: 'Proprietor / super user: every right, and may override control rules (with a recorded reason).',
  admin: 'Manages users, settings and integrations. No transaction approval.',
  clerk: 'Maker: records bills, sales, payments, runs. Cannot approve.',
  accountant: 'Checker: approves and posts, within the approval limit.',
  manager: 'Finance manager: approves above the limit, reopens periods.',
  auditor: 'Read-only internal audit access and the self-audit tests.',
  hr: 'HR portal: staff records, leave, pay changes (maker), payroll preparation, payslips and P9.',
  employee: 'Self-service only: own payslips, P9 and leave.',
};
const USERNAME = /^[a-z0-9._-]{3,32}$/i;

async function activeAdmins(db, exceptId) {
  return Number(await db.val("SELECT COUNT(*) FROM users WHERE active=1 AND locked=0 AND (role IN ('admin','owner') OR super=1) AND id<>?", [exceptId || 0]));
}
const view = u => ({ id: u.id, username: u.username, full_name: u.full_name, role: u.role, active: !!u.active, locked: !!u.locked, super: isSuper(u),
  employee_id: u.employee_id, employee_no: u.employee_no || null, employee_name: u.employee_name || null, last_login: u.last_login, created_at: u.created_at, must_change_pw: !!u.must_change_pw });
const SELECT = 'SELECT u.*, e.no AS employee_no, e.name AS employee_name FROM users u LEFT JOIN employees e ON e.id=u.employee_id';

async function checkLink(db, employeeId, exceptUser) {
  if (employeeId === null || employeeId === undefined) return null;
  const e = await db.get('SELECT id FROM employees WHERE id=?', [employeeId]);
  if (!e) throw new core.AcctError('Employee record not found');
  const clash = await db.get('SELECT username FROM users WHERE employee_id=? AND id<>?', [employeeId, exceptUser || 0]);
  if (clash) throw new core.AcctError(`That employee is already linked to the login "${clash.username}"`);
  return employeeId;
}
const pw8 = pw => { if (String(pw || '').length < 8) throw new core.AcctError('Password must be at least 8 characters'); return String(pw); };

module.exports = function (api) {
  api.get('/users', h(async (req) => ({
    rows: (await req.db.all(`${SELECT} ORDER BY u.username`)).map(view),
    roles: Object.entries(ROLE_LABEL).map(([k, label]) => ({ role: k, label, help: ROLE_HELP[k] })),
    employees: rowsOf(await req.db.all("SELECT id, no, name FROM employees WHERE active=1 ORDER BY no")),
  }), ADMINS));

  api.post('/users', h(async (req) => {
    const db = req.db, b = req.body || {};
    const username = str(b.username), role = str(b.role);
    if (!USERNAME.test(username)) throw new core.AcctError('Username: 3-32 letters, digits, dot, dash or underscore');
    if (!ROLE_LABEL[role]) throw new core.AcctError('Choose a valid role');
    const employee_id = b.employee_id ? await checkLink(db, int(b.employee_id)) : null;
    if (role === 'employee' && !employee_id) throw new core.AcctError('An employee login must be linked to an employee record');
    const sup = b.super ? 1 : 0;
    const r = await db.run('INSERT INTO users(username,full_name,pw_hash,role,super,employee_id,must_change_pw,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?)',
      [username, str(b.full_name) || username, await bcrypt.hash(pw8(b.password), 10), role, sup, employee_id, 1, core.now(), req.user.username]);
    await core.audit(db, req.user.username, 'user.create', 'users', r.insertId, { username, role, super: !!sup, employee_id });
    return { id: r.insertId };
  }, ADMINS));

  api.put('/users/:id', h(async (req) => {
    const db = req.db, b = req.body || {}, id = int(req.params.id);
    const u = await db.get('SELECT * FROM users WHERE id=?', [id]);
    if (!u) throw new HttpError(404, 'User not found');
    const self = u.id === req.user.id, ch = {}, set = [], args = [];
    const put = (col, val, label) => { set.push(`${col}=?`); args.push(val); ch[label || col] = [u[col], val]; };
    if (b.role !== undefined && str(b.role) !== u.role) {
      if (self) throw new core.AcctError('You cannot change your own role');
      if (!ROLE_LABEL[str(b.role)]) throw new core.AcctError('Choose a valid role');
      put('role', str(b.role));
    }
    if (b.super !== undefined && (b.super ? 1 : 0) !== Number(u.super)) {
      if (self) throw new core.AcctError('You cannot change your own super rights');
      put('super', b.super ? 1 : 0);
    }
    if (b.active !== undefined && (b.active ? 1 : 0) !== Number(u.active)) {
      if (self) throw new core.AcctError('You cannot deactivate your own login');
      put('active', b.active ? 1 : 0);
    }
    if (b.full_name !== undefined && str(b.full_name) && str(b.full_name) !== u.full_name) put('full_name', str(b.full_name));
    if (b.employee_id !== undefined && (b.employee_id ? int(b.employee_id) : null) !== u.employee_id) {
      put('employee_id', b.employee_id ? await checkLink(db, int(b.employee_id), u.id) : null);
    }
    if (b.unlock) { set.push('locked=0', 'failed=0'); ch.unlocked = true; }
    if (b.password) { set.push('pw_hash=?', 'must_change_pw=1', 'failed=0'); args.push(await bcrypt.hash(pw8(b.password), 10)); ch.password_reset = true; }
    if (!set.length) return { changed: 0 };
    // never leave the system without an active administrator / owner
    const after = { role: ch.role ? ch.role[1] : u.role, super: ch.super ? ch.super[1] : u.super, active: ch.active ? ch.active[1] : u.active };
    const stillAdmin = Number(after.active) === 1 && (['admin', 'owner'].includes(after.role) || Number(after.super) === 1);
    if (!stillAdmin && await activeAdmins(db, u.id) < 1) throw new core.AcctError('At least one active administrator or owner must remain');
    if (after.role === 'employee' && !(ch.employee_id ? ch.employee_id[1] : u.employee_id)) throw new core.AcctError('An employee login must be linked to an employee record');
    await db.run(`UPDATE users SET ${set.join(', ')} WHERE id=?`, [...args, id]);
    await core.audit(db, req.user.username, 'user.update', 'users', id, { username: u.username, ...ch });
    return { changed: set.length };
  }, ADMINS));

  api.delete('/users/:id', h(async (req) => {
    const db = req.db, id = int(req.params.id);
    const u = await db.get('SELECT * FROM users WHERE id=?', [id]);
    if (!u) throw new HttpError(404, 'User not found');
    if (u.id === req.user.id) throw new core.AcctError('You cannot delete your own login');
    if (Number(u.active) === 1 && (['admin', 'owner'].includes(u.role) || Number(u.super) === 1) && await activeAdmins(db, u.id) < 1)
      throw new core.AcctError('At least one active administrator or owner must remain');
    const used = Number(await db.val("SELECT COUNT(*) FROM audit_log WHERE usr=? AND action NOT LIKE 'login.%' AND action<>'logout'", [u.username]));
    if (used) throw new HttpError(409, `${u.username} has ${used} recorded actions in the audit trail, so the login cannot be deleted. Deactivate it instead; the history stays attributable.`);
    await db.run('DELETE FROM users WHERE id=?', [id]);
    await core.audit(db, req.user.username, 'user.delete', 'users', id, { username: u.username, role: u.role });
    return { ok: true };
  }, ADMINS));
};
