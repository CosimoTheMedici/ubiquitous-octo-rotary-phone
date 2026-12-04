// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
const core = require('../core');
const { any, S, R, pick } = require('../lib');
const { TABLES } = require('./docs');

module.exports = function (api) {
  api.get('/dashboard', any(async (req) => {
    const db = req.db, Rm = R(), Sm = S(), t = core.today();
    const sofpData = pick(Rm, 'sofpData', 'sofp_data'), pnlData = pick(Rm, 'pnlData', 'pnl_data');
    const sp = await sofpData(db, t), ytd = await pnlData(db, `${t.slice(0, 4)}-01-01`, t);
    const periods = (await db.all('SELECT DISTINCT period FROM journals ORDER BY period')).map(r => r.period).slice(-6);
    const months = [];
    for (const p of periods) { const pd = await pnlData(db, Rm.som(p), Rm.eom(p)); months.push([p.slice(2), pd.revenue, pd.net]); }
    const pending = [];
    for (const [kind, tbl] of Object.entries(TABLES)) {
      for (const r of await db.all(`SELECT * FROM ${tbl} WHERE status='pending' ORDER BY id DESC LIMIT 50`)) {
        pending.push({ kind, id: r.id, no: r.no || r.code, by: r.created_by, at: r.created_at, amount: await Sm.docAmount(db, kind, r), mine: r.created_by === req.user.username });
      }
    }
    const sev = {};
    for (const r of await db.all("SELECT severity, COUNT(*) AS n FROM audit_findings WHERE status IN ('open','responded') GROUP BY severity")) sev[r.severity] = r.n;
    const last = await db.get('SELECT * FROM audit_runs ORDER BY id DESC LIMIT 1');
    return {
      asof: t, cash: sp.cash, receivables: sp.bal['1100'] ? sp.bal['1100'].net : sp.rec, payables: sp.bal['2000'] ? -sp.bal['2000'].net : sp.pay, inventory: sp.inv,
      revenue_ytd: ytd.revenue, gross_margin_pct: ytd.revenue ? (ytd.gross / ytd.revenue) * 100 : 0, net_profit_ytd: ytd.net, balance_check: sp.check, months,
      audit: { last_run: last ? last.ts : null, high: sev.High || 0, medium: sev.Medium || 0, low: sev.Low || 0 }, pending,
    };
  }));
};
