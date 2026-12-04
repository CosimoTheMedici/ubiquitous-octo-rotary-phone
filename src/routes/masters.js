// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
const bcrypt = require('bcryptjs');
const core = require('../core');
const { audit, tx } = core;
const { h, any, ROLE_LABEL, money, num, int, str, rowsOf, HttpError } = require('../lib');

const T = (...a) => a;
// name -> { table, orderBy, columns, who (read), editors (write), codeCol, prefix, create:[fields], update:[fields] }
const MASTERS = {
  accounts: { table: 'accounts', order: 'code', read: null, write: ['accountant', 'manager', 'admin'],
    columns: [T('code', 'Code', 't'), T('name', 'Name', 't'), T('type', 'Type', 't'), T('grp', 'Statement line', 't'), T('control', 'Control', 't'), T('active', 'Active', 'n0')],
    create: [['code', 't', true], ['name', 't', true], ['type', 't', true], ['grp', 't', true], ['cf', 't'], ['control', 't']], update: [['name', 't'], ['grp', 't'], ['active', 'i']] },
  customers: { table: 'customers', order: 'code', read: null, write: ['accountant', 'manager'], prefix: 'C', codeCol: 'code',
    columns: [T('code', 'Code', 't'), T('name', 'Name', 't'), T('kra_pin', 'KRA PIN', 't'), T('credit_limit', 'Credit limit', 'm'), T('credit_days', 'Credit days', 'n0'), T('active', 'Active', 'n0')],
    create: [['name', 't', true], ['kra_pin', 't'], ['credit_limit', 'm'], ['credit_days', 'i']], update: [['name', 't'], ['kra_pin', 't'], ['credit_limit', 'm'], ['credit_days', 'i'], ['active', 'i']] },
  suppliers: { table: 'suppliers', order: 'code', read: null, write: ['accountant', 'manager'], prefix: 'S', codeCol: 'code',
    columns: [T('code', 'Code', 't'), T('name', 'Name', 't'), T('kra_pin', 'KRA PIN', 't'), T('terms_days', 'Terms (days)', 'n0'), T('active', 'Active', 'n0')],
    create: [['name', 't', true], ['kra_pin', 't'], ['terms_days', 'i']], update: [['name', 't'], ['kra_pin', 't'], ['terms_days', 'i'], ['active', 'i']] },
  employees: { table: 'employees', order: 'no', read: ['accountant', 'manager', 'auditor', 'admin'], write: ['accountant', 'manager'], prefix: 'E', codeCol: 'no',
    columns: [T('no', 'No', 't'), T('name', 'Name', 't'), T('kra_pin', 'KRA PIN', 't'), T('dept', 'Dept', 't'), T('basic', 'Basic', 'm'), T('allowances', 'Allowances', 'm'), T('active', 'Active', 'n0')],
    create: [['name', 't', true], ['kra_pin', 't'], ['dept', 't', true], ['basic', 'm'], ['allowances', 'm']], update: [['name', 't'], ['kra_pin', 't'], ['dept', 't'], ['basic', 'm'], ['allowances', 'm'], ['active', 'i']] },
  items: { table: 'items', order: 'id', read: null, write: ['manager', 'admin'],
    columns: [T('code', 'Code', 't'), T('name', 'Name', 't'), T('grain', 'Grain', 't'), T('kind', 'Kind', 't'), T('vat_code', 'VAT', 't'), T('std_price', 'Std price /kg', 'm'), T('std_yield', 'Std yield %', 'p')],
    create: [['code', 't', true], ['name', 't', true], ['kind', 't', true], ['grain', 't'], ['vat_code', 't'], ['std_price', 'm'], ['std_yield', 'n'], ['inv_account', 'acct'], ['sales_account', 'acct'], ['cogs_account', 'acct']],
    update: [['std_price', 'm'], ['std_yield', 'n'], ['vat_code', 't']] },
  users: { table: 'users', order: 'id', read: ['admin'], write: ['admin'],
    columns: [T('username', 'Username', 't'), T('full_name', 'Name', 't'), T('role', 'Role', 't'), T('active', 'Active', 'n0'), T('locked', 'Locked', 'n0'), T('failed', 'Failed logins', 'n0')],
    select: 'id, username, full_name, role, active, locked, failed' },
};
const cast = (kind, v) => (kind === 'm' ? money(v) : kind === 'i' ? (int(v) ?? 0) : kind === 'n' ? num(v) : str(v));

module.exports = function (api) {
  const spec = n => { if (!MASTERS[n]) throw new HttpError(404, 'Unknown master list'); return MASTERS[n]; };
  const canRead = (m, u) => !m.read || m.read.includes(u.role);

  api.get('/masters/:name', any(async (req) => {
    const m = spec(req.params.name);
    if (!canRead(m, req.user)) throw new HttpError(403, 'Your role is not permitted to view this list');
    const rows = rowsOf(await req.db.all(`SELECT ${m.select || '*'} FROM ${m.table} ORDER BY ${m.order}`));
    return { name: req.params.name, columns: m.columns, rows, canEdit: m.write.includes(req.user.role) };
  }));

  api.post('/masters/:name', any(async (req, res) => {
    const name = req.params.name, m = spec(name), db = req.db, b = req.body || {};
    if (!m.write.includes(req.user.role)) throw new HttpError(403, 'Your role is not permitted to change this list');
    let id, ref;
    if (name === 'users') {
      const un = str(b.username), role = str(b.role), pw = String(b.password || '');
      if (!un || !ROLE_LABEL[role] || pw.length < 8) throw new core.AcctError('Username, role and an 8+ character password are required.');
      if (await db.get('SELECT 1 AS x FROM users WHERE username=?', [un])) throw new core.AcctError('Username exists.');
      const r = await db.run('INSERT INTO users(username,full_name,pw_hash,role) VALUES(?,?,?,?)', [un, str(b.full_name), await bcrypt.hash(pw, 10), role]);
      await audit(db, req.user.username, 'user.create', 'users', un, { role });
      id = r.insertId; ref = un;
    } else {
      const vals = {};
      for (const [col, kind, req_] of m.create) {
        let v = b[col];
        if (kind === 'acct') v = v ? (await core.acct(db, String(v))).id : null; // accept account code or leave empty
        else v = cast(kind, v);
        if (req_ && (v === '' || v === null)) throw new core.AcctError(`${col} is required`);
        vals[col] = v;
      }
      if (name === 'employees' && !['production', 'admin'].includes(vals.dept)) throw new core.AcctError('Department must be production or admin');
      if (name === 'items' && (!['raw', 'finished', 'byproduct'].includes(vals.kind) || !['wheat', 'maize'].includes(vals.grain || 'wheat'))) throw new core.AcctError('Item kind must be raw/finished/byproduct and grain wheat/maize');
      if (name === 'accounts' && !['asset', 'liability', 'equity', 'income', 'expense'].includes(vals.type)) throw new core.AcctError('Invalid account type');
      if (m.prefix) { ref = await core.nextNo(db, 'M' + m.prefix, m.prefix, 3); vals[m.codeCol] = ref; } else ref = vals.code;
      if (name === 'items' && !vals.grain) vals.grain = 'wheat';
      const cols = Object.keys(vals);
      const r = await db.run(`INSERT INTO ${m.table}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`, cols.map(c => vals[c]));
      id = r.insertId;
      await audit(db, req.user.username, `${name}.create`, m.table, id, vals);
    }
    res.status(201);
    return { id, code: ref };
  }));

  api.put('/masters/:name/:id', any(async (req) => {
    const name = req.params.name, m = spec(name), db = req.db, b = req.body || {};
    if (!m.write.includes(req.user.role)) throw new HttpError(403, 'Your role is not permitted to change this list');
    const row = await db.get(`SELECT * FROM ${m.table} WHERE id=?`, [req.params.id]);
    if (!row) throw new HttpError(404, 'Record not found');
    if (name === 'users') {
      const act = str(b.act);
      if (act === 'unlock') await db.run('UPDATE users SET locked=0, failed=0 WHERE id=?', [row.id]);
      else if (act === 'toggle') {
        if (row.id === req.user.id) throw new core.AcctError('You cannot deactivate yourself.');
        await db.run('UPDATE users SET active=1-active WHERE id=?', [row.id]);
      } else if (act === 'password') {
        if (String(b.password || '').length < 8) throw new core.AcctError('Password must be 8+ characters');
        await db.run('UPDATE users SET pw_hash=?, locked=0, failed=0 WHERE id=?', [await bcrypt.hash(String(b.password), 10), row.id]);
      } else if (act === 'role') {
        if (!ROLE_LABEL[str(b.role)]) throw new core.AcctError('Invalid role');
        await db.run('UPDATE users SET role=? WHERE id=?', [str(b.role), row.id]);
      } else throw new core.AcctError('Unknown user action (unlock|toggle|password|role)');
      await audit(db, req.user.username, `user.${act}`, 'users', row.username);
      return { ok: true };
    }
    const after = {}, before = {};
    for (const [col, kind] of m.update) {
      if (b[col] === undefined) continue;
      const v = cast(kind, b[col]);
      if (name === 'items' && col === 'vat_code' && !['S', 'Z', 'E'].includes(v)) throw new core.AcctError('VAT code must be S, Z or E');
      before[col] = row[col]; after[col] = v;
    }
    const cols = Object.keys(after);
    if (!cols.length) throw new core.AcctError('Nothing to update');
    await db.run(`UPDATE ${m.table} SET ${cols.map(c => `${c}=?`).join(',')} WHERE id=?`, [...cols.map(c => after[c]), row.id]);
    await audit(db, req.user.username, `${name === 'items' ? 'item' : name}.update`, m.table, row.id, { before, after });
    return { ok: true };
  }));
};
module.exports.MASTERS = MASTERS;
