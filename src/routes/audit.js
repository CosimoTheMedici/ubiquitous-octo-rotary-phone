// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
const core = require('../core');
const { h, any, A, str, int, rowsOf, HttpError } = require('../lib');

const ROLES = ['auditor', 'manager', 'accountant', 'admin'];
const RUNNERS = ['auditor', 'manager', 'accountant'];

module.exports = function (api) {
  api.post('/audit/run', h(async (req) => {
    const r = await A().runAudit(req.db, req.user.username);
    return { run: r.id || r.run, results: r.results, findings_new: r.findings_new };
  }, RUNNERS));

  api.get('/audit', h(async (req) => {
    const db = req.db, Am = A();
    const open = {};
    for (const r of await db.all("SELECT test_code, COUNT(*) AS n FROM audit_findings WHERE status IN ('open','responded') GROUP BY test_code")) open[r.test_code] = r.n;
    const tests = Am.TESTS.map(t => ({ code: t.code, name: t.name, area: t.area, description: t.desc, severity: t.sev, open: open[t.code] || 0 }));
    const sevs = {};
    for (const r of await db.all("SELECT severity, COUNT(*) AS n FROM audit_findings WHERE status IN ('open','responded') GROUP BY severity")) sevs[r.severity] = r.n;
    const lastRow = await db.get('SELECT * FROM audit_runs ORDER BY id DESC LIMIT 1');
    const raw = await db.val("SELECT value FROM settings WHERE skey='last_audit_results'");
    return {
      tests, last_run: lastRow || null, counts: { high: sevs.High || 0, medium: sevs.Medium || 0, low: sevs.Low || 0 },
      results: raw ? JSON.parse(raw) : [], runs: rowsOf(await db.all('SELECT * FROM audit_runs ORDER BY id DESC LIMIT 8')),
      canRun: RUNNERS.includes(req.user.role),
    };
  }, ROLES));

  api.get('/audit/findings', h(async (req) => {
    const st = str(req.query.status) || 'active';
    let q = 'SELECT * FROM audit_findings'; const a = [];
    if (st === 'active') q += " WHERE status IN ('open','responded')";
    else if (st !== 'all') { q += ' WHERE status=?'; a.push(st); }
    q += " ORDER BY CASE severity WHEN 'High' THEN 0 WHEN 'Medium' THEN 1 ELSE 2 END, test_code, id";
    return { status: st, rows: rowsOf(await req.db.all(q, a)) };
  }, ROLES));

  api.get('/audit/findings/:id', h(async (req) => {
    const f = await req.db.get('SELECT * FROM audit_findings WHERE id=?', [req.params.id]);
    if (!f) throw new HttpError(404, 'Finding not found');
    return f;
  }, ROLES));

  api.post('/audit/findings/:id/respond', h(async (req) => {
    const b = req.body || {};
    await A().respondFinding(req.db, req.user, int(req.params.id), str(b.response || b.text));
    return await req.db.get('SELECT * FROM audit_findings WHERE id=?', [req.params.id]);
  }, ROLES));

  api.post('/audit/findings/:id/close', h(async (req) => {
    const b = req.body || {};
    await A().closeFinding(req.db, req.user, int(req.params.id), str(b.conclusion || b.response || b.text));
    return await req.db.get('SELECT * FROM audit_findings WHERE id=?', [req.params.id]);
  }, ROLES));

  api.get('/audit/overrides', h(async (req) => ({ rows: rowsOf(await req.db.all('SELECT * FROM overrides ORDER BY id DESC LIMIT 500')) }), ['auditor', 'admin', 'owner', 'manager']));

  api.get('/audit/log', h(async (req) => {
    const db = req.db;
    let q = 'SELECT id, ts, usr AS user, action, entity, entity_id, detail, prev_hash, hash FROM audit_log WHERE 1=1'; const a = [];
    if (req.query.user) { q += ' AND usr LIKE ?'; a.push(str(req.query.user) + '%'); }
    if (req.query.action) { q += ' AND action LIKE ?'; a.push(str(req.query.action) + '%'); }
    const limit = Math.min(Math.max(int(req.query.limit) || 300, 1), 1000), offset = Math.max(int(req.query.offset) || 0, 0);
    const rows = await db.all(`${q} ORDER BY id DESC LIMIT ${limit} OFFSET ${offset}`, a);
    const total = await db.val('SELECT COUNT(*) FROM audit_log');
    const head = await db.val('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1');
    const j = await db.get('SELECT hash, no FROM journals ORDER BY id DESC LIMIT 1');
    return { rows: rowsOf(rows), total, head: head || '', journal_head: j ? j.hash : '', journal_no: j ? j.no : null };
  }, ROLES));

  api.get('/audit/verify', h(async (req) => A().verifyChains(req.db), ROLES));
};
