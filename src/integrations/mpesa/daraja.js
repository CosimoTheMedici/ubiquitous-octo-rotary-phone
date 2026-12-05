// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
/** Safaricom Daraja client helpers: phone normalisation, timestamp/password, OAuth token cache, security credential, API call. */
const crypto = require('crypto');
const C = require('../../core');
const IC = require('../core');

const SIM_DEFAULTS = { consumer_key: 'sim-key', consumer_secret: 'sim-secret', shortcode: '174379', passkey: 'sim-passkey', initiator_name: 'testapi', initiator_password: 'sim-pass', till_or_paybill: 'paybill' };

/** 07xx / 01xx / +2547xx / 2547xx / 7xx -> 2547XXXXXXXX */
function normalisePhone(v) {
  const s = String(v == null ? '' : v).replace(/[\s+\-()]/g, '');
  let m;
  if ((m = /^0([17]\d{8})$/.exec(s))) return '254' + m[1];
  if ((m = /^254([17]\d{8})$/.exec(s))) return '254' + m[1];
  if ((m = /^([17]\d{8})$/.exec(s))) return '254' + m[1];
  throw new C.AcctError('Invalid Kenyan mobile number (use 07XX XXX XXX or 2547XXXXXXXX)');
}
/** YYYYMMDDHHmmss in East Africa Time (core.now() is already EAT) */
const timestamp = () => C.now().replace(/\D/g, '');
const password = (shortcode, passkey, ts) => Buffer.from(`${shortcode}${passkey}${ts}`).toString('base64');
/** 'YYYYMMDDHHmmss' -> 'YYYY-MM-DD' */
const dateOf = t => { const s = String(t || ''); return /^\d{8}/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : C.today(); };

/** effective configuration: stored values, with harmless defaults filled in for simulator mode */
function effective(cfg) {
  const c = { ...cfg.config };
  if (cfg.mode === 'simulator') for (const [k, v] of Object.entries(SIM_DEFAULTS)) if (!c[k]) c[k] = v;
  return { mode: cfg.mode, enabled: cfg.enabled, c };
}
const tokens = new Map(); // `${base}|${key}` -> { token, exp }
async function getToken(db, e, force = false) {
  const base = IC.baseUrl('mpesa', e.mode, e.c);
  if (!base) throw new C.AcctError('M-Pesa base URL is not configured');
  if (!e.c.consumer_key || !e.c.consumer_secret) throw new C.AcctError('M-Pesa consumer key/secret are not configured');
  const k = `${base}|${e.c.consumer_key}`;
  const hit = tokens.get(k);
  if (!force && hit && hit.exp > Date.now()) return hit.token;
  const basic = Buffer.from(`${e.c.consumer_key}:${e.c.consumer_secret}`).toString('base64');
  const r = await IC.httpJson(db, 'mpesa', { method: 'GET', url: `${base}/oauth/v1/generate?grant_type=client_credentials`, headers: { Authorization: `Basic ${basic}` }, action: 'oauth' });
  if (!r.ok || !r.data || !r.data.access_token) throw new C.AcctError(`M-Pesa authentication failed (HTTP ${r.status})`);
  const ttl = Math.min(Number(r.data.expires_in) || 3599, 3599) - 60;
  tokens.set(k, { token: r.data.access_token, exp: Date.now() + ttl * 1000 });
  return r.data.access_token;
}
/** authenticated POST to a Daraja path. Returns { ok, status, data }. Retries once with a fresh token on 401. */
async function call(db, e, path, body, action, ref = '') {
  const base = IC.baseUrl('mpesa', e.mode, e.c);
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getToken(db, e, attempt > 0);
    const r = await IC.httpJson(db, 'mpesa', { url: base + path, headers: { Authorization: `Bearer ${token}` }, body, action, ref });
    if (r.status === 401 && attempt === 0) continue;
    return r;
  }
}
/** RSA (PKCS#1 v1.5) encrypt the initiator password with Safaricom's public certificate/key PEM -> base64 */
function securityCredential(e) {
  if (e.mode === 'simulator' && !e.c.cert_pem) return Buffer.from(`SIM:${e.c.initiator_password}`).toString('base64');
  if (!e.c.cert_pem || !e.c.initiator_password) throw new C.AcctError('Initiator password and Safaricom certificate are required for payouts/balance queries');
  let key;
  try { key = crypto.createPublicKey(e.c.cert_pem); } catch (_) { key = new crypto.X509Certificate(e.c.cert_pem).publicKey; }
  return crypto.publicEncrypt({ key, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(e.c.initiator_password)).toString('base64');
}
/** Daraja reports failures as {errorCode,errorMessage} or ResponseCode != '0' */
const apiFailed = r => !r.ok || !r.data || (r.data.ResponseCode !== undefined && String(r.data.ResponseCode) !== '0');
const apiMessage = r => (r.data && (r.data.errorMessage || r.data.ResponseDescription || r.data.CustomerMessage)) || `HTTP ${r.status}`;

module.exports = { SIM_DEFAULTS, normalisePhone, timestamp, password, dateOf, effective, getToken, call, securityCredential, apiFailed, apiMessage, tokens };
