// Fair Value maths, shared by the sales report (builds the table) and the daily tracker (looks it up).
'use strict';

const HALF_LIFE_NORMAL = Number(process.env.HALF_LIFE_NORMAL || 180);   // days
const HALF_LIFE_RETIRING = Number(process.env.HALF_LIFE_RETIRING || 120);

function weightedMedian(items) { // items: [{price, w}]
  const s = [...items].sort((a, b) => a.price - b.price);
  const total = s.reduce((t, x) => t + x.w, 0);
  let cum = 0;
  for (const x of s) { cum += x.w; if (cum >= total / 2) return x.price; }
  return s.length ? s[s.length - 1].price : null;
}
const plainMedian = prices => {
  const s = [...prices].sort((a, b) => a - b), m = s.length >> 1;
  return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : null;
};

// Forward-looking retirement bucket. The game's figure counts the season in use, so raw 3 -> 2, raw 2 -> 1,
// raw 1 -> null (no forward valuation). Returns undefined when the player is not retiring.
function retireBucket(rawYears) {
  if (rawYears == null || rawYears === '' || rawYears > 3) return undefined;
  return rawYears >= 2 ? rawYears - 1 : null;
}

// Keys: normal -> ovr|age|pos (min 5) then ovr|age (min 10).
//       retiring -> ovr|Rn|pos (min 5) then ovr|Rn (min 10). Age ignored for retiring players.
function keysFor({ ovr, age, pos, fwdYears }) {
  if (fwdYears !== undefined) return [`${ovr}|R${fwdYears}|${pos}`, `${ovr}|R${fwdYears}`];
  return [`${ovr}|${age}|${pos}`, `${ovr}|${age}`];
}

// Drop sales that aren't real market prices: anything at or below MIN_PRICE (wallet-to-wallet transfers at $0.01),
// and anything below REL_FLOOR x the plain median of its broad group (ovr|age or ovr|Rn) when that group has 10+ sales.
const MIN_PRICE = Number(process.env.FV_MIN_PRICE || 0.05);
const REL_FLOOR = Number(process.env.FV_REL_FLOOR || 0.25);
function filterSales(sales) {
  const stage1 = sales.filter(s => s.price > MIN_PRICE);
  const broad = new Map();
  for (const s of stage1) { const k = keysFor(s)[1]; if (!broad.has(k)) broad.set(k, []); broad.get(k).push(s.price); }
  const med = new Map([...broad].map(([k, ps]) => [k, ps.length >= 10 ? plainMedian(ps) : null]));
  const kept = stage1.filter(s => { const m = med.get(keysFor(s)[1]); return m == null || s.price >= REL_FLOOR * m; });
  return { kept, dropped: { atOrBelowMin: sales.length - stage1.length, belowRelFloor: stage1.length - kept.length }, rules: { MIN_PRICE, REL_FLOOR } };
}

function buildTable(sales, nowMs) {
  const groups = new Map();
  for (const s of sales) {
    if (s.fwdYears === null) continue; // raw-1 retiring: excluded
    const hl = s.fwdYears !== undefined ? HALF_LIFE_RETIRING : HALF_LIFE_NORMAL;
    const ageDays = (nowMs - s.ts) / 86400000;
    const w = Math.pow(0.5, ageDays / hl);
    for (const k of keysFor(s)) {
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push({ price: s.price, w, ts: s.ts });
    }
  }
  const table = {};
  for (const [k, items] of groups) {
    const prices = items.map(x => x.price);
    const n = items.length;
    const min = Math.min(...prices), max = Math.max(...prices);
    const spread = min > 0 ? max / min : Infinity;
    const isPos = k.split('|').length === 3;
    const minNeeded = isPos ? 5 : 10;
    table[k] = {
      n, fairValue: round2(weightedMedian(items)), median: round2(plainMedian(prices)),
      min, max, latest: Math.max(...items.map(x => x.ts)),
      usable: n >= minNeeded,
      unreliable: n < 5 || (n < 15 && spread >= 100),
    };
  }
  return table;
}

// Lookup with fallback; returns {fairValue, basis, n, unreliable} or null.
function lookup(table, player) {
  const [posKey, broadKey] = keysFor(player);
  for (const [k, basis] of [[posKey, 'position'], [broadKey, 'broad']]) {
    const g = table[k];
    if (g && g.usable) return { fairValue: g.fairValue, basis, n: g.n, unreliable: g.unreliable };
  }
  return null;
}

const round2 = x => (x == null ? null : Math.round(x * 100) / 100);

module.exports = { filterSales, buildTable, lookup, retireBucket, keysFor, weightedMedian, HALF_LIFE_NORMAL, HALF_LIFE_RETIRING };
