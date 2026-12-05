// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
// periods + settings
const core = require('../core');
const { h, any, S, str, rowsOf, HttpError } = require('../lib');

module.exports = function (api) {
  api.get('/periods', any(async (req) => ({
    rows: rowsOf(await req.db.all('SELECT p.*, (SELECT COUNT(*) FROM journals j WHERE j.period=p.period) AS n FROM periods p ORDER BY period DESC')),
  })));
  const per = p => { if (!/^\d{4}-\d{2}$/.test(p)) throw new HttpError(400, 'Period must be YYYY-MM'); return p; };
  api.post('/periods/:period/close', any(async (req) => { await S().closePeriod(req.db, req.user, per(req.params.period), { override_reason: str((req.body || {}).override_reason) }); return { ok: true, period: req.params.period, status: 'closed' }; }));
  api.post('/periods/:period/reopen', any(async (req) => {
    await S().reopenPeriod(req.db, req.user, per(req.params.period), str((req.body || {}).reason), { override_reason: str((req.body || {}).override_reason) });
    return { ok: true, period: req.params.period, status: 'open' };
  }));

  const keys = () => Object.keys(core.DEFAULT_SETTINGS);
  api.get('/settings', h(async (req) => {
    const values = {};
    for (const k of keys()) values[k] = await core.setting(req.db, k);
    return { values, defaults: core.DEFAULT_SETTINGS };
  }, ['admin', 'manager']));
  api.put('/settings', h(async (req) => {
    const db = req.db, b = req.body || {}, ch = {};
    for (const k of keys()) {
      if (b[k] === undefined) continue;
      const v = String(b[k]).trim(), old = await core.setting(db, k);
      if (v === old) continue;
      if (k === 'paye_bands') { try { JSON.parse(v); } catch (_) { throw new core.AcctError('paye_bands must be valid JSON'); } }
      else if (!['company', 'currency', 'company_pin', 'company_address'].includes(k) && (v === '' || !Number.isFinite(Number(v)))) throw new core.AcctError(`${k} must be a number`);
      ch[k] = [old, v];
      await db.run('REPLACE INTO settings(skey,value) VALUES(?,?)', [k, v]);
    }
    if (Object.keys(ch).length) await core.audit(db, req.user.username, 'settings.change', 'settings', '', ch);
    return { changed: Object.keys(ch).length };
  }, ['admin', 'manager']));
};
