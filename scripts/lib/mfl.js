// Shared helpers for the MFL public API pipeline (sales report + daily tracker).
// Docs: https://guide.playmfl.com/developers/api  — spec: https://api.playmfl.com/openapi.json
'use strict';

const API = 'https://api.playmfl.com';
const EXPORT_MANIFEST = 'https://d13e14gtps4iwl.cloudfront.net/u/exports/players/active.json';
const RETIRED_MANIFEST = 'https://d13e14gtps4iwl.cloudfront.net/u/exports/players/retired.json';

const TOKEN = process.env.MFL_API_TOKEN || '';           // optional; X-MFL-Api-Token
const RATE_MS = parseInt(process.env.MFL_RATE_MS || (TOKEN ? '700' : '1050'), 10); // ~1 req/s guidance
const UA = 'MFLProgressTracker (github.com/cjw19900/MFLProgressTracker; personal progression tracker)';

const sleep = ms => new Promise(r => setTimeout(r, ms));
let lastCall = 0;
let callCount = 0;
const problems = { http429: 0, http5xx: 0, network: 0, blocked: 0, other4xx: 0, firstAt: null };

// Rate-limited GET with backoff on 429 / 5xx / network errors (5s, 10s, 30s, 60s, 60s...).
async function api(pathAndQuery, { raw = false } = {}) {
  const url = pathAndQuery.startsWith('http') ? pathAndQuery : API + pathAndQuery;
  const backoff = [5000, 10000, 30000, 60000, 60000, 120000];
  for (let attempt = 0; ; attempt++) {
    const wait = lastCall + RATE_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    callCount++;
    let res;
    try {
      const headers = { 'User-Agent': UA, Accept: 'application/json' };
      if (TOKEN && url.startsWith(API)) headers['X-MFL-Api-Token'] = TOKEN;
      res = await fetch(url, { headers });
    } catch (e) {
      if (attempt >= backoff.length) throw new Error(`Network error on ${url}: ${e.message}`);
      problems.network++;
      console.warn(`  network error (${e.message}), retrying in ${backoff[attempt] / 1000}s`);
      await sleep(backoff[attempt]);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      if (res.status === 429) problems.http429++; else problems.http5xx++;
      problems.firstAt = problems.firstAt || callCount;
      if (attempt >= backoff.length) throw new Error(`HTTP ${res.status} on ${url} after retries`);
      console.warn(`  HTTP ${res.status}, backing off ${backoff[attempt] / 1000}s`);
      await sleep(backoff[attempt]);
      continue;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const blocked = res.status === 403 && /<!DOCTYPE html|<html/i.test(body);
      const err = new Error(blocked ? `Blocked by MFL (HTTP 403 block page) on ${url}` : `HTTP ${res.status} on ${url}: ${body.slice(0, 200)}`);
      if (blocked) problems.blocked++; else problems.other4xx++;
      err.status = res.status;
      err.blocked = blocked;
      throw err;
    }
    return raw ? res : res.json();
  }
}

// ---------- CSV ----------
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', i = 0, inQ = false;
  const n = text.length;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (inQ) {
      if (c === 34) { // "
        if (text.charCodeAt(i + 1) === 34) { field += '"'; i += 2; continue; }
        inQ = false; i++; continue;
      }
      field += text[i]; i++; continue;
    }
    if (c === 34) { inQ = true; i++; continue; }
    if (c === 44) { row.push(field); field = ''; i++; continue; }
    if (c === 10 || c === 13) {
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
      if (c === 13 && text.charCodeAt(i + 1) === 10) i++;
      i++; continue;
    }
    field += text[i]; i++;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const header = rows.shift();
  return { header, rows };
}

const num = v => (v === '' || v == null ? null : Number(v));

// Download one export build (gzip is decoded by fetch) and return Map id -> player record.
async function downloadExport(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`Export download failed ${res.status}: ${url}`);
  const text = await res.text();
  const { header, rows } = parseCsv(text);
  const idx = Object.fromEntries(header.map((h, i) => [h, i]));
  const need = ['id', 'overall', 'pace', 'shooting', 'passing', 'dribbling', 'defense', 'physical', 'goalkeeping', 'positions', 'age'];
  for (const k of need) if (!(k in idx)) throw new Error(`Export missing column "${k}" — formatVersion may have changed`);
  const g = (r, k) => (k in idx ? r[idx[k]] : '');
  const map = new Map();
  for (const r of rows) {
    const id = Number(g(r, 'id'));
    if (!id) continue;
    map.set(id, {
      id,
      name: `${g(r, 'firstName')} ${g(r, 'lastName')}`.trim(),
      overall: num(g(r, 'overall')),
      positions: g(r, 'positions') ? g(r, 'positions').split('|') : [],
      age: num(g(r, 'age')),
      pace: num(g(r, 'pace')), shooting: num(g(r, 'shooting')), passing: num(g(r, 'passing')),
      dribbling: num(g(r, 'dribbling')), defense: num(g(r, 'defense')), physical: num(g(r, 'physical')),
      goalkeeping: num(g(r, 'goalkeeping')),
      retirementYears: num(g(r, 'retirementYears')),
      energy: num(g(r, 'energy')),
      owner: g(r, 'ownerName') || g(r, 'ownerWalletAddress'),
      clubId: num(g(r, 'clubId')),
      clubName: g(r, 'clubName'),
      clubDivision: num(g(r, 'clubDivision')),
      startSeason: num(g(r, 'startSeason')),
      nbSeasons: num(g(r, 'nbSeasons')),
      listPrice: num(g(r, 'mflListingPrice')),
    });
  }
  return map;
}

async function getManifest(which = 'active') {
  const res = await fetch(which === 'retired' ? RETIRED_MANIFEST : EXPORT_MANIFEST, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`Manifest fetch failed: ${res.status}`);
  const m = await res.json();
  if (m.formatVersion !== 1) console.warn(`WARNING: export formatVersion is ${m.formatVersion} (code written for 1) — check columns.`);
  return m;
}

// ---------- positions / overall ----------
// Coefficients from https://guide.playmfl.com/developers/resources/overall  [pace, sho, pas, dri, def, phy]
const COEF = {
  RB: [0.10, 0, 0.19, 0.17, 0.44, 0.10], LB: [0.10, 0, 0.19, 0.17, 0.44, 0.10],
  RWB: [0.10, 0, 0.19, 0.17, 0.44, 0.10], LWB: [0.10, 0, 0.19, 0.17, 0.44, 0.10],
  CB: [0.02, 0, 0.05, 0.09, 0.64, 0.20], CDM: [0, 0, 0.28, 0.17, 0.40, 0.15],
  CM: [0, 0.12, 0.43, 0.29, 0.10, 0.06], RM: [0, 0.12, 0.43, 0.29, 0.10, 0.06], LM: [0, 0.12, 0.43, 0.29, 0.10, 0.06],
  CAM: [0.07, 0.21, 0.34, 0.38, 0, 0], RW: [0.13, 0.23, 0.24, 0.40, 0, 0], LW: [0.13, 0.23, 0.24, 0.40, 0, 0],
  CF: [0.13, 0.23, 0.24, 0.40, 0, 0], ST: [0.10, 0.46, 0.10, 0.29, 0, 0.05],
};
const POOL = { LB: 'LB_RB', RB: 'LB_RB', LWB: 'LWB_RWB', RWB: 'LWB_RWB', LM: 'LM_RM', RM: 'LM_RM', LW: 'LW_RW', RW: 'LW_RW' };
const pooled = p => POOL[p] || p;

function ovrAt(pos, s) {
  if (pos === 'GK') return s.goalkeeping;
  const c = COEF[pos];
  if (!c) return null;
  return Math.round(s.pace * c[0] + s.shooting * c[1] + s.passing * c[2] + s.dribbling * c[3] + s.defense * c[4] + s.physical * c[5]);
}

// Best position: primary at full value, secondary/tertiary at -1 (out-of-position page). Ties keep primary.
function bestPosition(positions, stats) {
  let best = null;
  positions.forEach((p, i) => {
    const o = ovrAt(p, stats);
    if (o == null) return;
    const v = i === 0 ? o : o - 1;
    if (!best || v > best.ovr) best = { pos: p, ovr: v };
  });
  return best || { pos: positions[0] || '?', ovr: stats.overall };
}

// Fewest single-stat +1 gains needed to tick the position's OVR up by 1 (the game rounds the weighted sum).
// Dec 2026 sales history: buyers pay only ~3% more for a player 1 point from the next OVR than one who just rounded up.
function pointsToNextOvr(pos, s) {
  const c = COEF[pos]; if (!c) return null;
  const v = [s.pace, s.shooting, s.passing, s.dribbling, s.defense, s.physical];
  const raw = v.reduce((t, x, i) => t + x * c[i], 0), need = Math.round(raw) + 0.5 - raw;
  let best = null;
  c.forEach(w => { if (w > 0) { const n = Math.max(1, Math.ceil(need / w - 1e-9)); if (best == null || n < best) best = n; } });
  return best;
}

const six = s => s.pace + s.shooting + s.passing + s.dribbling + s.defense + s.physical;

// ---------- history ----------
// Replay /players/{id}/experiences/history up to timestamp ts (inclusive) -> stats at that moment.
function statsAt(history, ts) {
  const v = {};
  for (const e of history) {
    if (e.date > ts) break;
    Object.assign(v, e.values);
  }
  return v;
}
const newAgesAfter = (history, ts) => history.filter(e => e.reasonType === 'NEW_AGE' && e.date > ts).length;

module.exports = {
  api, sleep, parseCsv, downloadExport, getManifest, ovrAt, bestPosition, pooled, six, pointsToNextOvr, statsAt, newAgesAfter,
  callCount: () => callCount, problems, TOKEN, RATE_MS,
};
