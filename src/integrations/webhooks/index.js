// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
/**
 * Outbound webhooks and read-only API keys: lets other systems (BI tools, CRMs, e-commerce, ERP bridges) follow the books.
 * Deliveries go through the outbox with retries. Each delivery is signed:  X-Refours-Signature: sha256=<hex HMAC of the body>.
 * API keys (Authorization: Bearer rk_...) grant READ-ONLY access (GET) at auditor level; see lib.loadUser.
 */
const crypto = require('crypto');
const C = require('../../core');
const IC = require('../core');
const { HttpError } = require('../../lib');

const OPS = ['admin'];
const VIEW = ['admin', 'manager', 'accountant', 'auditor'];
const EVENTS = {
  'sale.posted': 'Invoice approved and posted', 'bill.posted': 'Supplier bill posted', 'payment.posted': 'Receipt or payment posted',
  'run.posted': 'Milling run posted', 'journal.posted': 'Manual journal posted', 'payroll.posted': 'Payroll posted', 'depn.posted': 'Depreciation posted', 'asset.posted': 'Fixed asset posted',
  'document.reversed': 'Any document reversed or voided',
};
const KIND_EVENT = { sale: 'sale.posted', bill: 'bill.posted', payment: 'payment.posted', run: 'run.posted', mj: 'journal.posted', payroll: 'payroll.posted', depn: 'depn.posted', asset: 'asset.posted' };
const sign = (secret, body) => 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
const hashKey = k => crypto.createHash('sha256').update(k).digest('hex');

async function onDocEvent(db, ev) {
  const name = ev.event === 'approved' ? KIND_EVENT[ev.kind] : ev.event === 'reversed' ? 'document.reversed' : null;
  if (!name || (ev.event === 'approved' && ev.status !== 'posted')) return;
  const subs = (await db.all('SELECT * FROM webhook_subscriptions WHERE active=1')).filter(s => { const e = (s.events || '').split(',').map(x => x.trim()); return e.includes('*') || e.includes(name); });
  if (!subs.length) return;
  const table = require('../../services').TABLES[ev.kind];
  const d = table ? await db.get(`SELECT * FROM ${table} WHERE id=?`, [ev.id]) : null;
  const data = d ? Object.fromEntries(Object.entries(d).filter(([k]) => !/hash|lines_json|rates_json/.test(k))) : { id: ev.id };
  for (const s of subs) {
    await IC.enqueue(db, { provider: 'webhooks', action: 'deliver', entity: ev.kind, entityId: ev.id, dedupeKey: `wh:${s.id}:${name}:${ev.kind}:${ev.id}:${ev.event}`, payload: { sub_id: s.id, event: name, data, occurred_at: C.now() }, createdBy: ev.user, maxAttempts: 6 });
  }
  IC.kick(db, 'webhooks');
}

async function deliver(db, job, p) {
  const s = await db.get('SELECT * FROM webhook_subscriptions WHERE id=?', [p.sub_id]);
  if (!s || !s.active) return { skipped: 'subscription inactive' };
  const body = { event: p.event, id: job.id, occurred_at: p.occurred_at, data: p.data };
  const text = JSON.stringify(body);
  const r = await IC.httpJson(db, 'webhooks', { url: s.url, body, timeoutMs: 10000, action: p.event, ref: String(job.id),
    headers: { 'X-Refours-Event': p.event, 'X-Refours-Delivery': String(job.id), 'X-Refours-Signature': sign(s.secret, text) } });
  if (!r.ok) throw new Error(`Receiver answered HTTP ${r.status}`);
  return { status: r.status };
}

function mountApi(r, H) {
  const { h, str, int } = H;
  const url = u => { let x; try { x = new URL(u); } catch (_) { throw new C.AcctError('Enter a valid URL'); } if (!/^https?:$/.test(x.protocol)) throw new C.AcctError('URL must be http(s)'); return x.toString(); };
  const evs = b => { const l = (Array.isArray(b.events) ? b.events : String(b.events || '').split(',')).map(x => String(x).trim()).filter(Boolean); if (!l.length) throw new C.AcctError('Choose at least one event'); for (const e of l) if (e !== '*' && !EVENTS[e]) throw new C.AcctError(`Unknown event ${e}`); return l.join(','); };
  r.get('/events', h(async () => ({ events: Object.entries(EVENTS).map(([k, v]) => ({ key: k, label: v })) }), VIEW));
  r.get('/subscriptions', h(async (req) => ({ rows: (await req.db.all('SELECT * FROM webhook_subscriptions ORDER BY id')).map(s => ({ ...s, secret: s.secret.slice(0, 4) + '********' })) }), VIEW));
  r.post('/subscriptions', h(async (req) => {
    const b = req.body || {}; if (!str(b.name)) throw new C.AcctError('Name is required');
    const secret = crypto.randomBytes(24).toString('hex');
    const x = await req.db.run('INSERT INTO webhook_subscriptions(name,url,secret,events,active,created_at) VALUES(?,?,?,?,1,?)', [str(b.name), url(str(b.url)), secret, evs(b), C.now()]);
    await C.audit(req.db, req.user.username, 'webhook.create', 'webhook', x.insertId, { url: str(b.url) });
    return { id: x.insertId, secret }; // shown once
  }, OPS));
  r.put('/subscriptions/:id', h(async (req) => {
    const b = req.body || {};
    const x = await req.db.run('UPDATE webhook_subscriptions SET name=?, url=?, events=?, active=? WHERE id=?', [str(b.name), url(str(b.url)), evs(b), b.active === false ? 0 : 1, int(req.params.id)]);
    if (!x.affectedRows) throw new HttpError(404, 'Not found'); return { ok: true };
  }, OPS));
  r.delete('/subscriptions/:id', h(async (req) => { await req.db.run('UPDATE webhook_subscriptions SET active=0 WHERE id=?', [int(req.params.id)]); await C.audit(req.db, req.user.username, 'webhook.disable', 'webhook', req.params.id, {}); return { ok: true }; }, OPS));
  r.post('/subscriptions/:id/test', h(async (req) => {
    const s = await req.db.get('SELECT * FROM webhook_subscriptions WHERE id=?', [int(req.params.id)]); if (!s) throw new HttpError(404, 'Not found');
    // delivered synchronously on this connection (a queued job would not be visible until the request commits)
    try { await deliver(req.db, { id: 0 }, { sub_id: s.id, event: 'ping', data: { message: 'Test delivery from Refours' }, occurred_at: C.now() }); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message }; }
  }, OPS));

  r.get('/api-keys', h(async (req) => ({ rows: await req.db.all('SELECT id,name,prefix,active,created_by,created_at,last_used_at FROM api_keys ORDER BY id DESC') }), ['admin']));
  r.post('/api-keys', h(async (req) => {
    if (!str(req.body.name)) throw new C.AcctError('Name the key (who or what will use it)');
    const key = 'rk_' + crypto.randomBytes(24).toString('hex');
    const x = await req.db.run('INSERT INTO api_keys(name,prefix,key_hash,active,created_by,created_at) VALUES(?,?,?,1,?,?)', [str(req.body.name), key.slice(0, 10), hashKey(key), req.user.username, C.now()]);
    await C.audit(req.db, req.user.username, 'apikey.create', 'api_key', x.insertId, { name: str(req.body.name) });
    return { id: x.insertId, key, note: 'Copy this key now; it cannot be shown again. It gives read-only access.' };
  }, ['admin']));
  r.post('/api-keys/:id/revoke', h(async (req) => { await req.db.run('UPDATE api_keys SET active=0 WHERE id=?', [int(req.params.id)]); await C.audit(req.db, req.user.username, 'apikey.revoke', 'api_key', req.params.id, {}); return { ok: true }; }, ['admin']));
}

module.exports = {
  id: 'webhooks', title: 'Webhooks and API keys', description: 'Notify other systems when documents post (signed webhooks with retries) and give them read-only API keys.',
  configFields: [], defaults: {}, baseUrls: {}, handlers: { deliver }, onDocEvent, mountApi, EVENTS, sign, hashKey,
};
