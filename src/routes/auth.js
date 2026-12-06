// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const core = require('../core');
const { h, any, str, safeEq, userView, HttpError } = require('../lib');

module.exports = function (api) {
  api.get('/me', h(async (req) => {
    if (!req.session.csrf) req.session.csrf = crypto.randomBytes(16).toString('hex');
    return { user: userView(req.user), csrf: req.session.csrf, company: await core.setting(req.db, 'company') };
  }, null));

  api.post('/login', h(async (req, res) => {
    const db = req.db;
    const username = str(req.body.username), password = String(req.body.password || '');
    const u = await db.get('SELECT * FROM users WHERE username=?', [username]);
    const name = username.slice(0, 40);
    if (u && u.active && !u.locked && await bcrypt.compare(password, u.pw_hash)) {
      await new Promise((ok, no) => req.session.regenerate(e => (e ? no(e) : ok())));
      req.session.uid = u.id;
      req.session.csrf = crypto.randomBytes(16).toString('hex');
      await db.run('UPDATE users SET failed=0, last_login=? WHERE id=?', [core.now(), u.id]);
      await core.audit(db, u.username, 'login.ok', 'users', u.id);
      return { user: userView(u), csrf: req.session.csrf, company: await core.setting(db, 'company') };
    }
    if (u) {
      const n = u.failed + 1;
      await db.run('UPDATE users SET failed=?, locked=? WHERE id=?', [n, n >= 5 ? 1 : 0, u.id]);
    }
    await core.audit(db, name, 'login.failed', 'users', name);
    res.status(401);
    return { error: 'Invalid credentials, or the account is locked/inactive.' };
  }, null));

  api.post('/me/password', h(async (req) => {
    const b = req.body || {}, db = req.db;
    const u = await db.get('SELECT * FROM users WHERE id=?', [req.user.id]);
    if (!await bcrypt.compare(String(b.current || ''), u.pw_hash)) throw new core.AcctError('Current password is wrong');
    if (String(b.password || '').length < 8) throw new core.AcctError('New password must be at least 8 characters');
    if (b.password === b.current) throw new core.AcctError('Choose a different password');
    await db.run('UPDATE users SET pw_hash=?, must_change_pw=0 WHERE id=?', [await bcrypt.hash(String(b.password), 10), u.id]);
    await core.audit(db, u.username, 'user.password_change', 'users', u.id);
    return { ok: true };
  }, 'self'));

  api.post('/logout', h(async (req) => {
    if (req.user) await core.audit(req.db, req.user.username, 'logout', 'users', req.user.id);
    await new Promise(ok => req.session.destroy(() => ok()));
    return { ok: true };
  }, null));
};
