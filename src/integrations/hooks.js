// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
/** Public routers: /hooks/<provider>/<secret>/... (callbacks from Safaricom, banks...) and /sim/<provider>/... (built-in simulators). */
const express = require('express');
const C = require('../core');
const IC = require('./core');
const { safeEq } = require('../lib');

/**
 * Wrap a public callback handler. fn(db, cfg, req, res) -> JSON body to return. The URL secret is checked
 * against the provider's stored webhook_secret (Daraja callbacks are not signed, so the secret in the path is
 * the shared secret; also use HTTPS and, if you wish, allow-list Safaricom's IPs at your proxy).
 * Handler errors are logged and acknowledged (so the sender does not hammer us); the raw event is already in the inbox.
 */
function hookRoute(providerId, fn, { okBody = { ResultCode: 0, ResultDesc: 'Accepted' } } = {}) {
  return async (req, res) => {
    try {
      await C.withDb(async db => {
        const cfg = await IC.getConfig(db, providerId);
        if (!cfg.exists || !safeEq(req.params.secret, cfg.config.webhook_secret)) { res.status(404).json({ error: 'Not found' }); return; }
        if (!cfg.enabled) { res.json(okBody); return; }
        let out;
        try { out = await C.tx(db, () => fn(db, cfg, req, res)); }
        catch (e) { console.error(`hook ${providerId}:`, e.message); await IC.writeLog(db, providerId, 'in', 'error', 500, false, 0, req.body, e.message); out = okBody; }
        if (!res.headersSent) res.json(out === undefined ? okBody : out);
      });
    } catch (e) { console.error(e); if (!res.headersSent) res.status(500).json({ error: 'Server error' }); }
  };
}

function hooksRouter() {
  const r = express.Router();
  for (const [id, p] of Object.entries(IC.providers())) {
    if (!p.mountHooks) continue;
    const sub = express.Router({ mergeParams: true });
    p.mountHooks(sub, { hookRoute: (fn, opts) => hookRoute(id, fn, opts), IC, C });
    r.use(`/${id}/:secret`, sub);
  }
  return r;
}
function simRouter() {
  const r = express.Router();
  for (const [id, p] of Object.entries(IC.providers())) {
    if (!p.mountSim) continue;
    const sub = express.Router();
    p.mountSim(sub, { IC, C });
    r.use(`/${id}`, sub);
  }
  // practice receiver for outbound webhooks: POST /sim/sink accepts any event, GET /sim/sink shows the last 50
  const seen = [];
  r.post('/sink', express.json({ limit: '1mb' }), (req, res) => {
    seen.unshift({ at: new Date().toISOString(), event: req.get('X-Refours-Event'), signature: req.get('X-Refours-Signature'), body: req.body });
    seen.length = Math.min(seen.length, 50);
    res.json({ ok: true });
  });
  r.get('/sink', (req, res) => res.json({ rows: seen }));
  return r;
}
module.exports = { hooksRouter, simRouter, hookRoute };
