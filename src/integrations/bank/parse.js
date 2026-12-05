// Copyright (c) 2026 Michael Ngaru. All rights reserved. Proprietary and confidential; see LICENSE.
'use strict';
/** Bank statement parsers: CSV (auto-detected or mapped columns) and SWIFT MT940. Output lines: { date, value_date, ref, description, amount (cents, + credit / - debit), balance (cents|null) } */
const C = require('../../core');

function parseCsvRows(text) {
  const rows = []; let row = [], cur = '', q = false;
  const s = String(text).replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',' || ch === ';' || ch === '\t') { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && s[i + 1] === '\n') i++; row.push(cur); if (row.some(x => x.trim() !== '')) rows.push(row.map(x => x.trim())); row = []; cur = ''; }
    else cur += ch;
  }
  row.push(cur); if (row.some(x => x.trim() !== '')) rows.push(row.map(x => x.trim()));
  return rows;
}
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function parseDate(v) {
  const s = String(v || '').trim(); let m;
  const p2 = n => String(n).padStart(2, '0');
  if ((m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(s))) return `${m[1]}-${p2(m[2])}-${p2(m[3])}`;
  if ((m = /^(\d{1,2})[-/ .]([A-Za-z]{3})[a-z]*[-/ .](\d{2,4})/.exec(s)) && MON[m[2].toLowerCase()]) return `${m[3].length === 2 ? '20' + m[3] : m[3]}-${p2(MON[m[2].toLowerCase()])}-${p2(m[1])}`;
  if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/.exec(s))) return `${m[3].length === 2 ? '20' + m[3] : m[3]}-${p2(m[2])}-${p2(m[1])}`; // Kenyan banks: day first
  return null;
}
function money(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s || s === '-') return null;
  const neg = /^\(.*\)$/.test(s) || /^-/.test(s) || /DR$/i.test(s);
  const c = C.toCents(s.replace(/[^\d.]/g, '') || '0');
  return neg ? -c : c;
}
const DETECT = { date: /^(txn |transaction |posting |booking )?date$|^date/i, value_date: /value/i, description: /desc|narrat|particular|detail|remark/i, ref: /ref|cheque|chq|trans(action)? ?id|receipt|voucher/i,
  debit: /debit|withdraw|paid out|money out|dr\b/i, credit: /credit|deposit|paid in|money in|cr\b/i, amount: /^amount/i, balance: /balance/i };
/** mapping: { date, description, ref, debit, credit, amount, balance } as column header names or 0-based indexes */
function parseCsv(text, mapping = {}) {
  const rows = parseCsvRows(text);
  if (rows.length < 2) throw new C.AcctError('The file has no data rows');
  let hi = rows.findIndex(r => r.some(c => DETECT.date.test(c)) && r.some(c => DETECT.amount.test(c) || DETECT.debit.test(c) || DETECT.credit.test(c)));
  if (hi < 0) hi = 0;
  const head = rows[hi];
  const col = k => {
    const m = mapping[k];
    if (m !== undefined && m !== null && m !== '') { if (/^\d+$/.test(String(m))) return Number(m); const i = head.findIndex(h => h.toLowerCase() === String(m).toLowerCase()); if (i < 0) throw new C.AcctError(`Column "${m}" not found`); return i; }
    const order = k === 'description' ? head.map((h, i) => [h, i]) : head.map((h, i) => [h, i]);
    const hit = order.find(([h]) => DETECT[k].test(h) && !(k === 'date' && DETECT.value_date.test(h)));
    return hit ? hit[1] : -1;
  };
  const c = { date: col('date'), value_date: col('value_date'), description: col('description'), ref: col('ref'), debit: col('debit'), credit: col('credit'), amount: col('amount'), balance: col('balance') };
  if (c.date < 0 || (c.amount < 0 && c.debit < 0 && c.credit < 0)) throw new C.AcctError('Could not find date and amount columns; supply a column mapping');
  const out = [], warn = [];
  rows.slice(hi + 1).forEach((r, i) => {
    const d = parseDate(r[c.date]);
    if (!d) { if (r.join('').trim()) warn.push(`Row ${hi + i + 2}: unreadable date "${r[c.date]}"`); return; }
    let amt;
    if (c.amount >= 0 && r[c.amount] !== undefined && r[c.amount] !== '') amt = money(r[c.amount]);
    else { const cr = c.credit >= 0 ? money(r[c.credit]) : null, db = c.debit >= 0 ? money(r[c.debit]) : null; amt = (cr || 0) - Math.abs(db || 0); }
    if (amt === null || amt === 0) { warn.push(`Row ${hi + i + 2}: no amount`); return; }
    out.push({ date: d, value_date: c.value_date >= 0 ? parseDate(r[c.value_date]) || d : d, ref: (c.ref >= 0 ? r[c.ref] : '') || '', description: c.description >= 0 ? r[c.description] || '' : '', amount: amt, balance: c.balance >= 0 ? money(r[c.balance]) : null });
  });
  return { lines: out, warnings: warn };
}

/** SWIFT MT940: :60F: opening, :61: statement line, :86: narrative, :62F: closing */
function parseMt940(text) {
  const tags = []; let cur = null;
  for (const raw of String(text).replace(/\r/g, '').split('\n')) {
    const m = /^:(\d{2}[A-Z]?):(.*)$/.exec(raw);
    if (m) { cur = { tag: m[1], v: m[2] }; tags.push(cur); } else if (cur && raw.trim() && !/^-}?$/.test(raw.trim())) cur.v += '\n' + raw.trim();
  }
  const amt = s => C.toCents(String(s).replace(',', '.'));
  const bal = v => { const m = /^([CD])(\d{6})([A-Z]{3})([\d,]+)/.exec(v.trim()); return m ? { date: `20${m[2].slice(0, 2)}-${m[2].slice(2, 4)}-${m[2].slice(4, 6)}`, cents: (m[1] === 'D' ? -1 : 1) * amt(m[4]) } : null; };
  const out = []; let opening = null, closing = null, account = null, last = null;
  for (const t of tags) {
    if (t.tag === '25') account = t.v.trim().split('/')[0];
    else if (t.tag === '60F' || t.tag === '60M') opening = opening || bal(t.v);
    else if (t.tag === '62F' || t.tag === '62M') closing = bal(t.v);
    else if (t.tag === '61') {
      const m = /^(\d{6})(\d{4})?(R?[CD])([A-Z])?([\d,]+)N([A-Z0-9]{3})([^\n/]*)(?:\/\/([^\n]*))?/.exec(t.v.split('\n')[0]);
      if (!m) continue;
      const date = `20${m[1].slice(0, 2)}-${m[1].slice(2, 4)}-${m[1].slice(4, 6)}`;
      const sign = m[3].endsWith('C') ? 1 : -1;
      const rev = m[3].startsWith('R') ? -1 : 1;
      last = { date, value_date: date, ref: (m[8] || m[7] || '').trim(), description: '', amount: sign * rev * amt(m[5]), balance: null };
      out.push(last);
    } else if (t.tag === '86' && last) { last.description = t.v.replace(/\n/g, ' ').replace(/\s+/g, ' ').trim(); last = null; }
  }
  if (!out.length) throw new C.AcctError('No :61: transaction lines found: is this an MT940 file?');
  return { lines: out, warnings: [], opening, closing, account };
}
module.exports = { parseCsv, parseMt940, parseDate, money };
