// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
/** /api/integrations: generic configuration, outbox/inbox/log screens, then each provider's own routes. */
const express = require('express');
const C = require('../core');
const IC = require('../integrations/core');
const L = require('../lib');
const { h, HttpError, str, int, money, num, any } = L;

const VIEW = ['admin', 'accountant', 'manager', 'auditor'];
const OPS = ['admin', 'manager'];

module.exports = function (api) {
  const r = express.Router();
  const H = { h, any, HttpError, str, int, money, num, L, C, IC, VIEW, OPS, MAKERS: L.MAKERS, CHECKERS: L.CHECKERS };

  // which integrations are switched on (any signed-in user; drives buttons on invoices and payments)
  r.get('/_/enabled', h(async (req) => {
    const out = {};
    for (const id of Object.keys(IC.providers())) { const c = await IC.getConfig(req.db, id); out[id] = { enabled: c.enabled, mode: c.mode, auto_submit: !!c.config.auto_submit }; }
    return out;
  }, true));

  r.get('/', h(async (req) => {
    const out = [];
    for (const [id, p] of Object.entries(IC.providers())) {
      const pc = await IC.publicConfig(req.db, id);
      if (req.user.role !== 'admin') delete pc.config.webhook_secret; // callback secret is admin-only
      const st = await req.db.all("SELECT status, COUNT(*) n FROM integration_outbox WHERE provider=? GROUP BY status", [id]);
      const stats = Object.fromEntries(st.map(s => [s.status, Number(s.n)]));
      const inb = await req.db.val("SELECT COUNT(*) FROM integration_inbox WHERE provider=? AND status IN ('received','unmatched','error')", [id]);
      const last = await req.db.get('SELECT ts, ok, action FROM integration_log WHERE provider=? ORDER BY id DESC LIMIT 1', [id]);
      out.push({ id, title: p.title, description: p.description, fields: p.configFields || [], modes: ['simulator', 'sandbox', 'production'], ...pc,
        canEdit: ['admin', 'owner'].includes(req.user.role), stats, attention: Number(inb), last_activity: last || null, hook_path: `/hooks/${id}/<webhook_secret>/` });
    }
    return out;
  }, VIEW));

  r.put('/:id', h(async (req) => {
    if (!IC.provider(req.params.id)) throw new HttpError(404, 'Unknown integration');
    await IC.saveConfig(req.db, req.params.id, { mode: req.body.mode, enabled: req.body.enabled, config: req.body.config }, req.user.username);
    return IC.publicConfig(req.db, req.params.id);
  }, ['admin']));

  r.post('/:id/test', h(async (req) => {
    const p = IC.provider(req.params.id); if (!p) throw new HttpError(404, 'Unknown integration');
    if (!p.test) return { ok: true, message: 'No connection test for this integration' };
    const cfg = await IC.getConfig(req.db, req.params.id);
    try { return await p.test(req.db, cfg); } catch (e) { return { ok: false, message: e.message }; }
  }, OPS));

  r.get('/_/outbox', h(async (req) => {
    const w = [], a = [];
    if (req.query.provider) { w.push('provider=?'); a.push(str(req.query.provider)); }
    if (req.query.status) { w.push('status=?'); a.push(str(req.query.status)); }
    const rows = await req.db.all(`SELECT id,provider,action,entity,entity_id,status,attempts,max_attempts,next_try_at,last_error,created_by,created_at,updated_at FROM integration_outbox ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC LIMIT 200`, a);
    return { rows };
  }, VIEW));
  r.post('/_/outbox/:id/retry', h(async (req) => {
    const x = await req.db.run("UPDATE integration_outbox SET status='pending', next_try_at=?, attempts=LEAST(attempts, max_attempts-1), updated_at=? WHERE id=? AND status IN ('failed','dead')", [C.now(), C.now(), int(req.params.id)]);
    if (!x.affectedRows) throw new C.AcctError('Only failed or dead jobs can be retried');
    await C.audit(req.db, req.user.username, 'integration.retry', 'outbox', req.params.id, {});
    IC.kick(req.db);
    return { ok: true };
  }, OPS));
  r.post('/_/outbox/:id/cancel', h(async (req) => {
    const x = await req.db.run("UPDATE integration_outbox SET status='dead', last_error=CONCAT(COALESCE(last_error,''),' [cancelled by ', ?, ']'), updated_at=? WHERE id=? AND status IN ('pending','failed')", [req.user.username, C.now(), int(req.params.id)]);
    if (!x.affectedRows) throw new C.AcctError('Job is not waiting');
    return { ok: true };
  }, OPS));
  r.post('/_/outbox/run', h(async () => ({ processed: await IC.processOutbox({ limit: 25 }) }), OPS));
  r.get('/_/outbox/:id', h(async (req) => {
    const j = await req.db.get('SELECT * FROM integration_outbox WHERE id=?', [int(req.params.id)]);
    if (!j) throw new HttpError(404, 'Not found'); return j;
  }, VIEW));

  r.get('/_/inbox', h(async (req) => {
    const w = [], a = [];
    if (req.query.provider) { w.push('provider=?'); a.push(str(req.query.provider)); }
    if (req.query.status) { w.push('status=?'); a.push(str(req.query.status)); }
    return { rows: await req.db.all(`SELECT id,provider,event_id,kind,status,note,entity,entity_id,created_at,processed_at FROM integration_inbox ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC LIMIT 200`, a) };
  }, VIEW));
  r.get('/_/log', h(async (req) => {
    const w = [], a = [];
    if (req.query.provider) { w.push('provider=?'); a.push(str(req.query.provider)); }
    if (req.query.failed) w.push('ok=0');
    return { rows: await req.db.all(`SELECT id,ts,provider,direction,action,http_status,ok,duration_ms,ref FROM integration_log ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC LIMIT 200`, a) };
  }, VIEW));
  r.get('/_/log/:id', h(async (req) => {
    const x = await req.db.get('SELECT * FROM integration_log WHERE id=?', [int(req.params.id)]);
    if (!x) throw new HttpError(404, 'Not found'); return x;
  }, VIEW));

  for (const [id, p] of Object.entries(IC.providers())) {
    if (!p.mountApi) continue;
    const sub = express.Router();
    p.mountApi(sub, H);
    r.use(`/${id}`, sub);
  }
  api.use('/integrations', r);
};
