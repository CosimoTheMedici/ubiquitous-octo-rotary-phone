// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
/**
 * Integration framework shared by every provider (M-Pesa, KRA eTIMS, banks, webhooks).
 *  - encrypted per-provider configuration (AES-256-GCM, key from INTEGRATION_KEY)
 *  - HTTP client with timeouts and a redacted request/response log
 *  - transactional OUTBOX with retry/backoff (nothing leaves the system inside a DB transaction)
 *  - idempotent INBOX for inbound callbacks (provider + event id is unique)
 *
 * Modes: 'simulator' (built-in fake Safaricom/KRA, needs no credentials), 'sandbox', 'production'.
 */
const crypto = require('crypto');
const C = require('../core');

// ---------- secrets ----------
function keyBytes() {
  const k = process.env.INTEGRATION_KEY || process.env.SESSION_SECRET || 'refours-dev-only-integration-key-change-me';
  return crypto.createHash('sha256').update(String(k)).digest();
}
function encrypt(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyBytes(), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
function decrypt(b64) {
  if (!b64) return {};
  const raw = Buffer.from(b64, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', keyBytes(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'));
}
const MASK = '********';

// ---------- provider registry ----------
const PROVIDER_IDS = ['mpesa', 'etims', 'bank', 'webhooks'];
const _cache = {};
function providers() {
  const out = {};
  for (const id of PROVIDER_IDS) {
    if (!_cache[id]) {
      try { _cache[id] = require(`./${id}`); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND' || !String(e.message).includes(`./${id}`)) throw e; _cache[id] = null; }
    }
    if (_cache[id]) out[id] = _cache[id];
  }
  return out;
}
const provider = id => providers()[id];

// ---------- configuration ----------
/** -> { mode, enabled, config } (secrets decrypted; for server use only) */
async function getConfig(db, id) {
  const r = await db.get('SELECT * FROM integration_config WHERE provider=?', [id]);
  const p = provider(id);
  const defaults = (p && p.defaults) || {};
  if (!r) return { mode: 'simulator', enabled: false, config: { ...defaults }, exists: false };
  return { mode: r.mode, enabled: !!r.enabled, config: { ...defaults, ...decrypt(r.config_enc) }, exists: true };
}
/** config as shown to the UI: secret fields masked */
async function publicConfig(db, id) {
  const p = provider(id); const c = await getConfig(db, id);
  const cfg = { ...c.config };
  for (const f of (p.configFields || [])) if (f.secret && cfg[f.key]) cfg[f.key] = MASK;
  return { mode: c.mode, enabled: c.enabled, config: cfg };
}
/** input values equal to MASK keep the stored secret */
async function saveConfig(db, id, { mode, enabled, config }, user) {
  const p = provider(id); if (!p) throw new C.AcctError('Unknown integration');
  if (mode && !['simulator', 'sandbox', 'production'].includes(mode)) throw new C.AcctError('Invalid mode');
  const cur = await getConfig(db, id);
  const next = { ...cur.config };
  const allowed = new Set((p.configFields || []).map(f => f.key));
  for (const [k, v] of Object.entries(config || {})) {
    if (!allowed.has(k)) continue;
    if (v === MASK) continue;
    next[k] = typeof v === 'string' ? v.trim() : v;
  }
  if (!next.webhook_secret) next.webhook_secret = crypto.randomBytes(16).toString('hex'); // path token for public callbacks
  await db.run('REPLACE INTO integration_config(provider,mode,enabled,config_enc,updated_by,updated_at) VALUES(?,?,?,?,?,?)',
    [id, mode || cur.mode, enabled === undefined ? (cur.enabled ? 1 : 0) : (enabled ? 1 : 0), encrypt(next), user, C.now()]);
  await C.audit(db, user, 'integration.config', 'integration', id, { mode: mode || cur.mode, enabled, keys: Object.keys(config || {}) });
}
/** base URL of the provider's API for the configured mode (simulator = this server's /sim) */
function selfUrl() { return process.env.SELF_URL || `http://127.0.0.1:${process.env.PORT || 4000}`; }
function baseUrl(id, mode, cfg) {
  if (mode === 'simulator') return `${selfUrl()}/sim/${id}`;
  const p = provider(id);
  const u = p.baseUrls && p.baseUrls[mode];
  return (cfg && cfg.base_url_override) || u;
}
/** public URL Safaricom/the bank should call back; callbacks land on /hooks/<provider>/<secret>/... */
function hookUrl(cfg, id, path) {
  const base = (cfg.public_url || process.env.PUBLIC_URL || selfUrl()).replace(/\/$/, '');
  return `${base}/hooks/${id}/${cfg.webhook_secret}/${path}`;
}

// ---------- redaction + HTTP ----------
const SECRET_KEYS = /(password|secret|passkey|credential|authorization|cmckey|consumer|token|access_token)/i;
function redact(v) {
  if (v == null) return v;
  if (Array.isArray(v)) return v.map(redact);
  if (typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = SECRET_KEYS.test(k) ? '***' : redact(x); return o; }
  return v;
}
async function writeLog(db, provider, direction, action, httpStatus, ok, ms, request, response, ref = '') {
  const cut = s => { const t = typeof s === 'string' ? s : JSON.stringify(redact(s)); return t && t.length > 20000 ? t.slice(0, 20000) + '...[truncated]' : t; };
  try {
    await db.run('INSERT INTO integration_log(ts,provider,direction,action,http_status,ok,duration_ms,request,response,ref) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [C.now(), provider, direction, action, httpStatus, ok ? 1 : 0, ms, cut(request), cut(response), String(ref).slice(0, 64)]);
  } catch (_) { /* logging must never break the flow */ }
}
/** JSON HTTP call. Returns { ok, status, data, text }. Never throws on HTTP errors; throws on network failure/timeouts. */
async function httpJson(db, provider, { method = 'POST', url, headers = {}, body, timeoutMs = 20000, action = '', ref = '' }) {
  const t0 = Date.now();
  const ac = new AbortController(); const to = setTimeout(() => ac.abort(), timeoutMs);
  let res, text = '';
  try {
    res = await fetch(url, { method, headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body), signal: ac.signal });
    text = await res.text();
  } catch (e) {
    await writeLog(db, provider, 'out', action, 0, false, Date.now() - t0, { method, url, headers: redact(headers), body: redact(body) }, String(e.message), ref);
    throw new Error(`${provider} network error: ${e.name === 'AbortError' ? 'timeout' : e.message}`);
  } finally { clearTimeout(to); }
  let data = null; try { data = text ? JSON.parse(text) : null; } catch (_) { /* non-JSON */ }
  await writeLog(db, provider, 'out', action, res.status, res.ok, Date.now() - t0, { method, url, headers: redact(headers), body: redact(body) }, data ?? text, ref);
  return { ok: res.ok, status: res.status, data, text };
}

// ---------- outbox ----------
const BACKOFF_MIN = [1, 5, 15, 60, 240, 720];
const addMinutes = (ts, m) => { const d = new Date(ts.replace(' ', 'T') + 'Z'); d.setUTCMinutes(d.getUTCMinutes() + m); return d.toISOString().slice(0, 19).replace('T', ' '); };
/** Queue work for the background worker. dedupeKey makes enqueueing idempotent. Returns id (or existing id). */
async function enqueue(db, { provider, action, entity = '', entityId = '', payload = {}, dedupeKey = null, createdBy = '', maxAttempts = 6, delayMin = 0 }) {
  if (dedupeKey) {
    const ex = await db.get('SELECT id FROM integration_outbox WHERE dedupe_key=?', [dedupeKey]);
    if (ex) return ex.id;
  }
  const ts = C.now();
  const r = await db.run('INSERT INTO integration_outbox(provider,action,entity,entity_id,dedupe_key,payload,status,attempts,max_attempts,next_try_at,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [provider, action, entity, String(entityId), dedupeKey, JSON.stringify(payload), 'pending', 0, maxAttempts, addMinutes(ts, delayMin), createdBy, ts, ts]);
  return r.insertId;
}
/** Run due jobs once. Handlers: provider(id).handlers[action](db, job, payload) -> result (JSON-able); throw to retry. */
async function processOutbox({ limit = 10, only = null } = {}) {
  let done = 0;
  for (let i = 0; i < limit; i++) {
    const job = await C.withDb(async db => {
      const where = ["status IN ('pending','failed')", 'next_try_at<=?']; const args = [C.now()];
      if (only) { where.push('provider=?'); args.push(only); }
      const j = await db.get(`SELECT * FROM integration_outbox WHERE ${where.join(' AND ')} ORDER BY id LIMIT 1`, args);
      if (!j) return null;
      const claim = await db.run("UPDATE integration_outbox SET status='sending', updated_at=? WHERE id=? AND status IN ('pending','failed')", [C.now(), j.id]);
      return claim.affectedRows ? j : undefined;
    });
    if (job === null) break;
    if (job === undefined) continue;
    await C.withDb(async db => {
      const p = provider(job.provider);
      const fn = p && p.handlers && p.handlers[job.action];
      try {
        if (!fn) throw new Error(`No handler for ${job.provider}.${job.action}`);
        const res = await fn(db, job, JSON.parse(job.payload || '{}'));
        await db.run("UPDATE integration_outbox SET status='sent', attempts=attempts+1, result=?, last_error=NULL, updated_at=? WHERE id=?", [JSON.stringify(res === undefined ? {} : res), C.now(), job.id]);
      } catch (e) {
        const attempts = job.attempts + 1;
        const dead = attempts >= job.max_attempts || e.permanent;
        await db.run('UPDATE integration_outbox SET status=?, attempts=?, last_error=?, next_try_at=?, updated_at=? WHERE id=?',
          [dead ? 'dead' : 'failed', attempts, String(e.message).slice(0, 2000), addMinutes(C.now(), BACKOFF_MIN[Math.min(attempts - 1, BACKOFF_MIN.length - 1)]), C.now(), job.id]);
      }
    });
    done++;
  }
  return done;
}
/** process this provider's due jobs as soon as the current transaction commits */
function kick(db, only) { C.afterCommit(db, () => setImmediate(() => processOutbox({ only, limit: 10 }).catch(() => {}))); }
let _timer = null;
function startWorker(intervalMs = 15000) {
  if (_timer) return;
  _timer = setInterval(() => { processOutbox().catch(e => console.error('outbox worker:', e.message)); }, intervalMs);
  _timer.unref();
}
function stopWorker() { if (_timer) { clearInterval(_timer); _timer = null; } }

// ---------- inbox ----------
/** Idempotently record an inbound callback. -> { id, duplicate } */
async function recordInbox(db, { provider, eventId, kind, raw, entity = '', entityId = '' }) {
  try {
    const r = await db.run('INSERT INTO integration_inbox(provider,event_id,kind,raw,status,entity,entity_id,created_at) VALUES(?,?,?,?,?,?,?,?)',
      [provider, String(eventId).slice(0, 190), kind, typeof raw === 'string' ? raw : JSON.stringify(raw), 'received', entity, String(entityId), C.now()]);
    await writeLog(db, provider, 'in', kind, 200, true, 0, raw, '', eventId);
    return { id: r.insertId, duplicate: false };
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') { const ex = await db.get('SELECT id FROM integration_inbox WHERE provider=? AND event_id=?', [provider, String(eventId).slice(0, 190)]); return { id: ex.id, duplicate: true }; }
    throw e;
  }
}
async function markInbox(db, id, status, note = '', entity = null, entityId = null) {
  await db.run('UPDATE integration_inbox SET status=?, note=?, processed_at=?, entity=COALESCE(?,entity), entity_id=COALESCE(?,entity_id) WHERE id=?',
    [status, String(note).slice(0, 1000), C.now(), entity, entityId == null ? null : String(entityId), id]);
}

// ---------- document events (called from the document routes) ----------
/** event: 'created' | 'approved' | 'rejected' | 'reversed'; every provider may react via onDocEvent. Never throws. */
async function onDocEvent(db, ev) {
  for (const [id, p] of Object.entries(providers())) {
    if (!p.onDocEvent) continue;
    try {
      const cfg = await getConfig(db, id);
      if (cfg.enabled) await p.onDocEvent(db, ev, cfg);
    } catch (e) { console.error(`integration ${id} onDocEvent:`, e.message); await writeLog(db, id, 'out', 'onDocEvent', 0, false, 0, ev, e.message); }
  }
}

/** a system user used as the "maker" of documents created from callbacks (so SoD still forces a human to approve) */
async function systemUser(db, name = 'integration', role = 'clerk') {
  let u = await db.get('SELECT * FROM users WHERE username=?', [name]);
  if (!u) {
    await db.run("INSERT INTO users(username,full_name,pw_hash,role,active,locked) VALUES(?,?,?,?,1,1)", [name, 'Integration (system)', '!', role]);
    u = await db.get('SELECT * FROM users WHERE username=?', [name]);
  }
  return u;
}

module.exports = {
  encrypt, decrypt, MASK, PROVIDER_IDS, providers, provider, getConfig, publicConfig, saveConfig, selfUrl, baseUrl, hookUrl,
  redact, writeLog, httpJson, enqueue, processOutbox, kick, startWorker, stopWorker, recordInbox, markInbox, onDocEvent, systemUser, addMinutes,
};
