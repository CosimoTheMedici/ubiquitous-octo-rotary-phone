// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
const core = require('../core');
const { h, any, R, str, rowsOf, HttpError } = require('../lib');

const AUDIT_ROLES = ['auditor', 'manager', 'accountant', 'admin'];
const PARAM_NAMES = { f: ['f', 't'], t: [], asof: ['asof'], period: ['period'], run: ['id'], account: ['account'], item: ['item'] };
const paramList = spec => { const out = []; for (const s of String(spec || '').split(',')) { if (s === 'ft') out.push('f', 't'); else if (s === 'run') out.push('id'); else if (s) out.push(s); } return out; };
function defaults() {
  const td = core.today();
  const first = new Date(Date.UTC(+td.slice(0, 4), +td.slice(5, 7) - 1, 1) - 86400000).toISOString().slice(0, 7);
  return { f: `${td.slice(0, 4)}-01-01`, t: td, asof: td, period: first };
}
const catalogue = () => Object.entries(R().REPORTS).map(([key, [title, group, , spec]]) => ({ key, title, group, params: paramList(spec) }));

module.exports = function (api) {
  api.get('/reports', any(async () => catalogue()));

  api.get('/reports/options', any(async (req) => {
    const o = async (sql) => (await req.db.all(sql)).map(r => { const v = Object.values(r); return [String(v[0]), String(v[1])]; });
    return {
      id: await o("SELECT id, CONCAT(no,' ',date) FROM production_runs WHERE status='posted' ORDER BY id DESC LIMIT 60"),
      item: await o('SELECT id, name FROM items ORDER BY id'), account: await o("SELECT code, CONCAT(code,' ',name) FROM accounts ORDER BY code"),
      defaults: defaults(),
    };
  }));

  api.get('/reports/:key', any(async (req, res) => {
    const db = req.db, Rm = R();
    const entry = Rm.REPORTS[req.params.key];
    if (!entry) throw new HttpError(404, 'Unknown report');
    const [title, , fn, spec] = entry;
    const p = { ...defaults() };
    for (const [k, v] of Object.entries(req.query)) if (v !== '' && v !== undefined) p[k] = String(v);
    const pr = String(spec);
    if (pr.includes('run') && p.id === undefined) p.id = (await db.val("SELECT id FROM production_runs WHERE status='posted' ORDER BY id DESC LIMIT 1")) || 0;
    if (pr.includes('item') && p.item === undefined) p.item = await db.val("SELECT id FROM items WHERE kind='finished' ORDER BY id LIMIT 1");
    if (pr.includes('account') && p.account === undefined) p.account = '1010';
    for (const k of ['f', 't', 'asof']) if (!/^\d{4}-\d{2}-\d{2}$/.test(p[k])) throw new core.AcctError(`${k} must be YYYY-MM-DD`);
    if (!/^\d{4}-\d{2}$/.test(p.period)) throw new core.AcctError('period must be YYYY-MM');
    const rep = await fn(db, p);
    if (str(req.query.csv)) {
      await core.audit(db, req.user.username, 'report.export', 'report', req.params.key, { f: p.f, t: p.t, asof: p.asof, period: p.period });
      res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename=${req.params.key}.csv` });
      return res.send(Rm.reportToCsv(rep));
    }
    return { key: req.params.key, params: pr ? paramList(pr) : [], used: p, ...rep };
  }));
};
module.exports.catalogue = catalogue;
