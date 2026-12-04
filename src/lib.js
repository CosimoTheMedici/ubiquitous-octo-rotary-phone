// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
const crypto = require('crypto');
const core = require('./core');
const { withDb, tx, audit, SoDError, AcctError, toCents } = core;

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

const ROLE_LABEL = { admin: 'Administrator', clerk: 'Clerk (maker)', accountant: 'Accountant (checker)', manager: 'Finance Manager', auditor: 'Internal Auditor' };
const MAKERS = ['clerk', 'accountant', 'manager'];
const CHECKERS = ['accountant', 'manager'];

// lazily-required sibling modules (written by other workers; resolved at call time)
const S = () => require('./services');
const R = () => require('./reports');
const A = () => require('./audit');
/** first defined export among candidate names (camelCase first, snake_case fallback) */
function pick(mod, ...names) {
  for (const n of names) if (mod[n] !== undefined) return mod[n];
  throw new Error(`module is missing export ${names.join(' / ')}`);
}

async function loadUser(req, db) {
  req.user = null;
  const uid = req.session && req.session.uid;
  if (uid) {
    const u = await db.get('SELECT * FROM users WHERE id=? AND active=1 AND locked=0', [uid]);
    if (u) req.user = u;
  }
}

/**
 * Route wrapper. Acquires one pooled connection per request, loads the user, enforces roles,
 * and wraps non-GET requests in a transaction. The handler RETURNS the JSON payload (or sends
 * the response itself, e.g. CSV); the payload is sent only after COMMIT. A SoDError is written
 * to the audit log (outside the rolled-back transaction), like the Python edition's guard().
 */
function h(fn, rolesAllowed) {
  return async (req, res, next) => {
    try {
      await withDb(async db => {
        req.db = db;
        await loadUser(req, db);
        if (rolesAllowed !== null) { // null = public route
          if (!req.user) throw new HttpError(401, 'Sign in required');
          if (Array.isArray(rolesAllowed) && !rolesAllowed.includes(req.user.role)) throw new HttpError(403, 'Your role is not permitted to do this');
        }
        let out;
        try {
          out = req.method === 'GET' ? await fn(req, res) : await tx(db, () => fn(req, res));
        } catch (e) {
          if (e instanceof SoDError && req.user) {
            try { await audit(db, req.user.username, 'control.blocked', '', '', { why: e.message, path: req.originalUrl.split('?')[0] }); } catch (_) { /* ignore */ }
          }
          throw e;
        }
        if (!res.headersSent) res.json(out === undefined ? { ok: true } : out);
      });
    } catch (e) { next(e); }
  };
}
/** h(fn) = any signed-in user; h(fn, [roles]) = those roles; h(fn, null) = public */
const any = fn => h(fn, true);

// ---------- input parsing (JSON bodies: money fields arrive as KES strings/numbers) ----------
const money = v => toCents(v === undefined || v === null || v === '' ? '0' : String(v));
function num(v) {
  if (v === undefined || v === null || String(v).trim() === '') return 0;
  const n = Number(String(v).replace(/,/g, ''));
  if (!Number.isFinite(n)) throw new AcctError(`Invalid number: ${v}`);
  return n;
}
function int(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = parseInt(String(v), 10);
  if (!Number.isFinite(n)) throw new AcctError(`Invalid number: ${v}`);
  return n;
}
const str = v => (v === undefined || v === null ? '' : String(v).trim());
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
function needDate(v, label = 'Date') { const s = str(v); if (!isDate(s)) throw new AcctError(`${label} must be YYYY-MM-DD`); return s; }
const rowsOf = (list) => list.map(r => ({ ...r }));
const safeEq = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const userView = u => (u ? { id: u.id, username: u.username, full_name: u.full_name, role: u.role } : null);

module.exports = { HttpError, ROLE_LABEL, MAKERS, CHECKERS, S, R, A, pick, loadUser, h, any, money, num, int, str, needDate, isDate, rowsOf, safeEq, userView };
