// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
require('dotenv').config({ quiet: true });
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const core = require('./core');
const { AcctError, SoDError } = core;
const { HttpError, ROLE_LABEL, safeEq } = require('./lib');

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', process.env.TRUST_PROXY === '1');
  app.use(express.json({ limit: '1mb' }));
  const secret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
  app.use(session({
    name: 'refours.sid', secret, resave: false, saveUninitialized: true,
    cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === '1', maxAge: 8 * 3600 * 1000 },
  }));
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
    next();
  });

  // public integration endpoints: provider callbacks and built-in simulators (disabled when NODE_ENV=production)
  const hooks = require('./integrations/hooks');
  app.use('/hooks', hooks.hooksRouter());
  if (process.env.NODE_ENV !== 'production' && process.env.ENABLE_SIMULATOR !== '0') app.use('/sim', hooks.simRouter());

  const api = express.Router();
  // CSRF: every state-changing request (except login) must echo the session token in X-CSRF-Token
  api.use((req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.path === '/login') return next();
    if (!req.session.csrf || !safeEq(req.get('X-CSRF-Token'), req.session.csrf)) return res.status(403).json({ error: 'Invalid or missing CSRF token' });
    next();
  });
  require('./routes/auth')(api);
  require('./routes/dashboard')(api);
  require('./routes/docs')(api);
  require('./routes/masters')(api);
  require('./routes/admin')(api);
  require('./routes/reports')(api);
  require('./routes/audit')(api);
  require('./routes/integrations')(api);
  require('./routes/users')(api);
  require('./routes/hr')(api);
  const { KINDS, kindMeta } = require('./routes/docs');
  const { MASTERS } = require('./routes/masters');
  api.get('/meta', require('./lib').any(async (req) => ({
    company: await core.setting(req.db, 'company'), roles: ROLE_LABEL, kinds: kindMeta(),
    reports: require('./routes/reports').catalogue(),
    masters: Object.fromEntries(Object.entries(MASTERS).map(([k, m]) => [k, { columns: m.columns, canEdit: m.write.includes(req.user.role), canView: !m.read || m.read.includes(req.user.role) }])),
  })));
  api.use((req, res) => res.status(404).json({ error: 'Not found' }));
  app.use('/api', api);

  // static client build (single-page app fallback)
  const dist = path.resolve(__dirname, '../../client/dist');
  if (fs.existsSync(path.join(dist, 'index.html'))) {
    app.use(express.static(dist));
    app.get(/^(?!\/api\/).*/, (req, res) => res.sendFile(path.join(dist, 'index.html')));
  }

  // error handler: business rules -> 400, SoD -> 403
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    let status = 500, msg = 'Internal server error';
    if (err instanceof SoDError) { status = 403; msg = err.message; }
    else if (err instanceof AcctError) { status = 400; msg = err.message; }
    else if (err instanceof HttpError) { status = err.status; msg = err.message; }
    else if (err && err.type === 'entity.parse.failed') { status = 400; msg = 'Invalid JSON body'; }
    else if (err && err.sqlState === '45000') { status = 400; msg = err.sqlMessage || err.message; } // immutability triggers
    else if (err && err.code === 'ER_DUP_ENTRY') { status = 400; msg = 'Duplicate record'; }
    else console.error(err);
    if (!res.headersSent) res.status(status).json(err && err.overridable ? { error: msg, override_required: true } : { error: msg });
  });
  return app;
}

module.exports = { createApp };

if (require.main === module) {
  const port = Number(process.env.PORT || 4000);
  createApp().listen(port, process.env.HOST || '0.0.0.0', () => {
    console.log(`Refours API listening on http://localhost:${port}`);
    if (process.env.INTEGRATION_WORKER !== '0') require('./integrations/core').startWorker(Number(process.env.OUTBOX_INTERVAL_MS || 15000));
  });
}
