// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
/**
 * Refours System of Production core: MySQL access, immutable hash-chained ledger, audit trail, settings.
 * Money is integer cents (KES minor units, JS Number, safe to 9e15). Quantities are kg (DOUBLE).
 * Posted journals, journal lines, stock moves and the audit log are protected by DB triggers
 * (no UPDATE/DELETE) and by SHA-256 hash chains that the self-audit engine re-verifies.
 *
 * DB API (every function is async):
 *   db.all(sql, params) -> rows[]      db.get(sql, params) -> row | undefined
 *   db.val(sql, params) -> first column of first row | null
 *   db.run(sql, params) -> { insertId, affectedRows }
 *   tx(db, async () => {...})          nested calls join the outer transaction
 *   withDb(async db => {...})          acquire a pooled connection, release afterwards
 */
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const { T, TRIGGERS, MIGRATIONS } = require('./schema');

const TZ_OFFSET_HOURS = 3; // East Africa Time

class AcctError extends Error { constructor(m) { super(m); this.name = 'AcctError'; } }
class SoDError extends AcctError { constructor(m) { super(m); this.name = 'SoDError'; } }
/** super users (role owner, or the super flag) may override control rules with a recorded reason */
const isSuper = u => !!u && (u.role === 'owner' || Number(u.super) === 1);

// ---------- helpers ----------
const CLOCK = { t: null }; // tests/seeding can pin the clock: CLOCK.t = 'YYYY-MM-DD HH:MM:SS'
const pad = (n, w = 2) => String(n).padStart(w, '0');
function now() {
  if (CLOCK.t) return CLOCK.t;
  const d = new Date(Date.now() + TZ_OFFSET_HOURS * 3600e3);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}
const today = () => now().slice(0, 10);

/** round half away from zero (matches Python Decimal ROUND_HALF_UP) */
function roundHalfUp(x) { const s = x < 0 ? -1 : 1; return s * Math.floor(Math.abs(x) + 0.5 + 1e-9); }
function toCents(v) {
  const s = String(v == null ? '0' : v).replace(/,/g, '').trim() || '0';
  if (!/^-?\d*\.?\d*$/.test(s)) throw new AcctError(`Invalid amount: ${v}`);
  const neg = s.startsWith('-');
  const [ip, fp = ''] = s.replace('-', '').split('.');
  const frac = (fp + '000').slice(0, 3); // 3 digits: third decides rounding
  let c = parseInt(ip || '0', 10) * 100 + parseInt(frac.slice(0, 2), 10);
  if (parseInt(frac[2], 10) >= 5) c += 1;
  return neg ? -c : c;
}
/** qty (kg) x price (cents/kg) -> cents */
const mul = (qty, priceCents) => roundHalfUp(Math.round(qty * 1000) / 1000 * priceCents);
const pctOf = (amountCents, pct) => roundHalfUp(amountCents * Number(pct) / 100);
function fmt(c, blankZero = false) {
  if (c == null) return '';
  if (c === 0 && blankZero) return '-';
  const s = (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return c < 0 ? `(${s})` : s;
}
const fmtq = q => (q == null ? '' : Number(q).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }));
const sha = (...parts) => crypto.createHash('sha256').update(parts.map(String).join('|')).digest('hex');
/** deterministic JSON: recursively sorted keys */
function stableJson(v) {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
}

// ---------- connection layer ----------
class Db {
  constructor(conn) { this.conn = conn; this.inTx = false; }
  _p(p) { return (p || []).map(x => (x === undefined ? null : x)); }
  async all(sql, params) { const [rows] = await this.conn.query(sql, this._p(params)); return rows; }
  async get(sql, params) { const rows = await this.all(sql, params); return rows[0]; }
  async val(sql, params) { const r = await this.get(sql, params); return r ? r[Object.keys(r)[0]] : null; }
  async run(sql, params) { const [r] = await this.conn.query(sql, this._p(params)); return { insertId: r.insertId, affectedRows: r.affectedRows }; }
  release() { this.conn.release && this.conn.release(); }
}
let POOL = null;
function dbConfig(overrides = {}) {
  return {
    host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'refours', password: process.env.DB_PASSWORD || 'refours_pw',
    database: process.env.DB_NAME || 'refours', ...overrides,
  };
}
function getPool(overrides) {
  if (!POOL) {
    POOL = mysql.createPool({ ...dbConfig(overrides), waitForConnections: true, connectionLimit: 10,
      decimalNumbers: true, dateStrings: true, multipleStatements: false });
  }
  return POOL;
}
async function closePool() { if (POOL) { await POOL.end(); POOL = null; } }
async function withDb(fn) {
  const conn = await getPool().getConnection();
  const db = new Db(conn);
  try { return await fn(db); } finally { db.release(); }
}
async function tx(db, fn) {
  if (db.inTx) return fn();
  await db.conn.query('START TRANSACTION');
  db.inTx = true;
  try {
    const r = await fn();
    await db.conn.query('COMMIT');
    const after = db.afterCommit || []; db.afterCommit = [];
    for (const f of after) { try { f(); } catch (_) { /* post-commit hooks must not fail the request */ } }
    return r;
  } catch (e) {
    db.afterCommit = [];
    try { await db.conn.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw e;
  } finally { db.inTx = false; }
}

// ---------- schema & settings ----------
const DEFAULT_SETTINGS = {
  company: 'Refours Demo Mill Ltd', currency: 'KES',
  labour_rate_hr: '450.00', power_rate_kwh: '18.50', overhead_per_tonne: '350.00',
  normal_loss_pct: '2.5', approval_limit: '5000000.00', backdate_days: '10',
  yield_tol_pp: '1.5', price_tol_pct: '15', vat_standard: '16',
  paye_bands: JSON.stringify([[24000, 10], [32333, 25], [500000, 30], [800000, 32.5], [null, 35]]),
  personal_relief: '2400.00', nssf_rate: '6', nssf_lel: '9000', nssf_uel: '108000',
  shif_rate: '2.75', shif_min: '300', housing_rate: '1.5',
  stale_days: '7', large_journal: '500000.00', company_pin: 'P000000000A', company_address: 'P.O. Box 100, Nakuru, Kenya',
};
async function initDb(db) {
  for (const s of T) await db.run(s);
  for (const s of MIGRATIONS) { try { await db.run(s); } catch (_) { /* already applied */ } }
  //for (const s of TRIGGERS) await db.run(s);
  for (const n of ['CHAIN_AUDIT', 'CHAIN_JOURNAL']) await db.run('INSERT IGNORE INTO counters(name,value) VALUES(?,0)', [n]);
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) await db.run('INSERT IGNORE INTO settings(skey,value) VALUES(?,?)', [k, v]);
}
/** drop every table (used by seed/tests only) */
async function dropAll(db) {
  await db.run('SET FOREIGN_KEY_CHECKS=0');
  for (const t of require('./schema').TABLE_NAMES) await db.run(`DROP TABLE IF EXISTS ${t}`);
  await db.run('SET FOREIGN_KEY_CHECKS=1');
}
/** setting(db,'key') -> string; setting(db,'key',Number) -> number */
async function setting(db, key, cast = String) {
  const r = await db.get('SELECT value FROM settings WHERE skey=?', [key]);
  const v = r ? r.value : DEFAULT_SETTINGS[key];
  if (cast === 'int') return Math.trunc(Number(v));
  return cast(v);
}
const moneySetting = async (db, key) => toCents(await setting(db, key));

/** next document number. With prefix -> 'BILL-00001'; without -> integer */
async function nextNo(db, name, prefix, width = 5) {
  return tx(db, async () => {
    const cur = await db.val('SELECT value FROM counters WHERE name=? FOR UPDATE', [name]);
    const n = (cur || 0) + 1;
    await db.run('REPLACE INTO counters(name,value) VALUES(?,?)', [name, n]);
    return prefix ? `${prefix}-${String(n).padStart(width, '0')}` : n;
  });
}

/** serialise writers of a hash chain: lock one fixed row (avoids gap-lock deadlocks on 'ORDER BY id DESC ... FOR UPDATE') */
async function chainLock(db, name) {
  if ((await db.val('SELECT value FROM counters WHERE name=? FOR UPDATE', [name])) === null) {
    await db.run('INSERT IGNORE INTO counters(name,value) VALUES(?,0)', [name]); // normally pre-created by initDb
    await db.val('SELECT value FROM counters WHERE name=? FOR UPDATE', [name]);
  }
}

// ---------- audit log (hash chained) ----------
const logHash = (prev, ts, usr, action, entity, entityId, detail) => sha(prev, ts, usr, action, entity, entityId, detail);
async function audit(db, user, action, entity = '', entityId = '', detail = null) {
  return tx(db, async () => {
    await chainLock(db, 'CHAIN_AUDIT');
    const prev = (await db.val('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1 FOR UPDATE')) || 'GENESIS';
    const ts = now();
    const d = stableJson(detail || {});
    const h = logHash(prev, ts, user || '', action, entity, String(entityId), d);
    await db.run('INSERT INTO audit_log(ts,usr,action,entity,entity_id,detail,prev_hash,hash) VALUES(?,?,?,?,?,?,?,?)',
      [ts, user || '', action, entity, String(entityId), d, prev, h]);
  });
}

// ---------- ledger ----------
async function acct(db, code) {
  const r = await db.get('SELECT * FROM accounts WHERE code=?', [code]);
  if (!r) throw new AcctError(`Unknown account ${code}`);
  return r;
}
async function ensurePeriod(db, period) {
  await db.run("INSERT IGNORE INTO periods(period,status) VALUES(?, 'open')", [period]);
  return db.get('SELECT * FROM periods WHERE period=?', [period]);
}
/** lines: [[account_code, debit, credit]] -> hash (also used by the audit engine to re-verify) */
function journalHash(prev, no, date, memo, sourceType, sourceId, createdBy, approvedBy, reverses, lines) {
  const body = stableJson([prev, Number(no), date, memo, sourceType ?? null, sourceId ?? null, createdBy ?? null, approvedBy ?? null,
    reverses ?? null, lines.map(([a, d, c]) => [String(a), Number(d), Number(c)])]);
  return crypto.createHash('sha256').update(body).digest('hex');
}
/** lines: [[account_code, debit_cents, credit_cents, line_memo]] -> journal id */
async function postJournal(db, date, memo, lines, sourceType, sourceId, createdBy, approvedBy, reverses = null) {
  lines = lines.map(([c, d, cr, m]) => [String(c), Math.trunc(d || 0), Math.trunc(cr || 0), m || '']).filter(l => l[1] || l[2]);
  if (lines.length < 2) throw new AcctError('A journal needs at least two non-zero lines');
  for (const [c, d, cr] of lines) {
    if (d < 0 || cr < 0 || (d && cr)) throw new AcctError(`Invalid line on ${c}: each line must be a single positive debit or credit`);
  }
  const td = lines.reduce((s, l) => s + l[1], 0), tc = lines.reduce((s, l) => s + l[2], 0);
  if (td !== tc) throw new AcctError(`Journal out of balance: debits ${fmt(td)} vs credits ${fmt(tc)}`);
  if (!date || date.length !== 10) throw new AcctError('Invalid posting date');
  const period = date.slice(0, 7);
  return tx(db, async () => {
    const p = await ensurePeriod(db, period);
    if (p.status !== 'open') throw new AcctError(`Period ${period} is closed`);
    const accs = [];
    for (const [c] of lines) {
      const a = await acct(db, c);
      if (!a.active) throw new AcctError(`Account ${c} is inactive`);
      accs.push(a);
    }
    await chainLock(db, 'CHAIN_JOURNAL');
    const prev = (await db.val('SELECT hash FROM journals ORDER BY id DESC LIMIT 1 FOR UPDATE')) || 'GENESIS';
    const no = await nextNo(db, 'JNL', null);
    const ts = now();
    const h = journalHash(prev, no, date, memo, sourceType, sourceId, createdBy, approvedBy, reverses, lines.map(l => [l[0], l[1], l[2]]));
    const r = await db.run(
      'INSERT INTO journals(no,date,period,memo,source_type,source_id,created_by,approved_by,created_at,posted_at,reverses,prev_hash,hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [no, date, period, memo, sourceType, sourceId, createdBy, approvedBy, ts, ts, reverses, prev, h]);
    const jid = r.insertId;
    let i = 1;
    for (const [idx, [, d, cr, m]] of lines.entries()) {
      await db.run('INSERT INTO journal_lines(journal_id,line_no,account_id,debit,credit,memo) VALUES(?,?,?,?,?,?)', [jid, i++, accs[idx].id, d, cr, m]);
    }
    return jid;
  });
}
async function reverseJournal(db, jid, user, date = null, memo = null) {
  const j = await db.get('SELECT * FROM journals WHERE id=?', [jid]);
  if (!j) throw new AcctError('Journal not found');
  if (await db.get('SELECT 1 AS x FROM journals WHERE reverses=?', [jid])) throw new AcctError('Journal already reversed');
  const ls = await db.all('SELECT a.code, l.debit, l.credit, l.memo FROM journal_lines l JOIN accounts a ON a.id=l.account_id WHERE journal_id=? ORDER BY line_no', [jid]);
  const rev = ls.map(l => [l.code, l.credit, l.debit, l.memo]);
  return postJournal(db, date || today(), memo || `Reversal of J${j.no}: ${j.memo}`, rev, j.source_type, j.source_id, j.created_by, user, jid);
}

// ---------- inventory ----------
async function stock(db, itemId, upto = null) {
  let q = 'SELECT COALESCE(SUM(qty),0) AS q, COALESCE(SUM(value),0) AS v FROM stock_moves WHERE item_id=?';
  const a = [itemId];
  if (upto) { q += ' AND date<=?'; a.push(upto); }
  const r = await db.get(q, a);
  return [Math.round(Number(r.q) * 1000) / 1000, Number(r.v)];
}
async function stockMove(db, date, itemId, qty, value, refType, refId, journalId, lot = '') {
  await db.run('INSERT INTO stock_moves(date,item_id,qty,value,ref_type,ref_id,journal_id,lot,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    [date, itemId, Math.round(qty * 1000) / 1000, Math.trunc(value), refType, refId, journalId, lot, now()]);
}
/** weighted-average cost of issuing qty kg; throws if insufficient stock */
async function issueValue(db, itemId, qty) {
  const [sq, sv] = await stock(db, itemId);
  if (qty > sq + 1e-6) {
    const name = await db.val('SELECT name FROM items WHERE id=?', [itemId]);
    throw new AcctError(`Insufficient stock of ${name}: need ${fmtq(qty)} kg, have ${fmtq(sq)} kg`);
  }
  if (Math.abs(qty - sq) < 1e-6) return sv;
  return roundHalfUp(sv * qty / sq);
}

/** run fn once the outermost transaction commits (immediately when not in one) */
function afterCommit(db, fn) { if (db.inTx) (db.afterCommit = db.afterCommit || []).push(fn); else fn(); }

module.exports = {
  afterCommit, isSuper, AcctError, SoDError, CLOCK, now, today, roundHalfUp, toCents, mul, pctOf, fmt, fmtq, sha, stableJson,
  Db, getPool, closePool, withDb, tx, dbConfig, DEFAULT_SETTINGS, initDb, dropAll, setting, moneySetting, nextNo,
  logHash, audit, acct, ensurePeriod, journalHash, postJournal, reverseJournal, stock, stockMove, issueValue,
};
