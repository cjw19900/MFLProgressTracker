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

// Bucket for a player's CURRENT retirement figure, used when looking up a value (daily tracker). Use the number
// shown, with no season taken off; 3 is priced as 2 because the table has no 3-season group.
// retireBucket above is still what converts a past sale's figure when the table is built.
function currentRetireBucket(years) {
  if (years == null || years === '' || years > 3) return undefined;
  return years >= 1 ? Math.min(years, 2) : null;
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

// ---------- Age monotonicity ----------
// Value must never rise with age at the same overall + position (and never fall with more years left for retiring
// players). Weighted isotonic regression (pool adjacent violators) on log prices, weighted by sale count, so groups
// with many sales barely move and thin ones give way. Applied to the broad (ovr|age) series first, then to each
// position's effective series (its own group where usable, else the age-adjusted broad value), so the two levels
// can't contradict each other. Raw values are kept as rawFairValue.
function paNonIncreasing(pts) { // pts: [{v, w}] in order; returns fitted values (non-increasing)
  const blocks = [];
  for (const p of pts) {
    blocks.push({ sum: Math.log(Math.max(p.v, 0.01)) * p.w, w: p.w, n: 1 });
    while (blocks.length > 1) {
      const b = blocks[blocks.length - 1], a = blocks[blocks.length - 2];
      if (a.sum / a.w >= b.sum / b.w) break;
      a.sum += b.sum; a.w += b.w; a.n += b.n; blocks.pop();
    }
  }
  const out = [];
  for (const b of blocks) for (let i = 0; i < b.n; i++) out.push(Math.round(Math.exp(b.sum / b.w) * 100) / 100);
  return out;
}

function enforceAgeMonotonic(table) {
  const usable = k => table[k] && table[k].usable;
  const setFV = (k, v) => { const g = table[k]; if (g.rawFairValue == null) g.rawFairValue = g.fairValue; if (Math.abs(v - g.fairValue) > 0.004) g.ageAdjusted = true; g.fairValue = v; };
  // order key: ages ascending for normal; years left descending (R2 then R1) for retiring
  const series = new Map(); // `${ovr}|${kind}` -> Set(order values)
  const positions = new Set();
  for (const k of Object.keys(table)) {
    if (!usable(k)) continue;
    const [o, b, pos] = k.split('|');
    const kind = b.startsWith('R') ? 'R' : 'A';
    if (pos) positions.add(pos);
    const id = `${o}|${kind}`;
    if (!series.has(id)) series.set(id, new Set());
    series.get(id).add(b);
  }
  const ord = (kind, list) => [...list].sort((x, y) => kind === 'A' ? Number(x) - Number(y) : Number(y.slice(1)) - Number(x.slice(1)));
  let adjustedBroad = 0, adjustedPos = 0, derived = 0;
  for (const [id, set] of series) {
    const [o, kind] = id.split('|');
    const steps = ord(kind, set);
    // 1) broad series
    const bk = steps.map(b => `${o}|${b}`).filter(usable);
    const fitB = paNonIncreasing(bk.map(k => ({ v: table[k].fairValue, w: table[k].n })));
    bk.forEach((k, i) => { setFV(k, fitB[i]); if (table[k].ageAdjusted) adjustedBroad++; });
    // 2) each position's effective series
    for (const pos of positions) {
      const pts = steps.map(b => {
        const pk = `${o}|${b}|${pos}`, bkk = `${o}|${b}`;
        if (usable(pk)) return { b, k: pk, v: table[pk].fairValue, w: table[pk].n, own: true };
        if (usable(bkk)) return { b, k: pk, v: table[bkk].fairValue, w: table[bkk].n, own: false, from: bkk };
        return null;
      }).filter(Boolean);
      if (!pts.some(p => p.own) || pts.length < 2) continue;
      const fit = paNonIncreasing(pts);
      pts.forEach((p, i) => {
        if (p.own) { setFV(p.k, fit[i]); if (table[p.k].ageAdjusted) adjustedPos++; }
        else if (Math.abs(fit[i] - p.v) > 0.004) {
          // fallback value would break the curve for this position: store a position-level derived value
          const src = table[p.from];
          table[p.k] = { n: src.n, fairValue: fit[i], rawFairValue: src.fairValue, median: src.median, min: src.min, max: src.max,
            latest: src.latest, usable: true, unreliable: src.unreliable, derivedFromBroad: true, ageAdjusted: true };
          derived++;
        }
      });
    }
  }
  return { adjustedBroad, adjustedPos, derived };
}

// Lookup with fallback; returns {fairValue, basis, n, unreliable} or null.
function lookup(table, player) {
  const [posKey, broadKey] = keysFor(player);
  for (const [k, basis] of [[posKey, 'position'], [broadKey, 'broad']]) {
    const g = table[k];
    if (g && g.usable) return { fairValue: g.fairValue, basis: g.derivedFromBroad ? 'broad' : basis, n: g.n, unreliable: g.unreliable, ageAdjusted: !!g.ageAdjusted };
  }
  return null;
}

const round2 = x => (x == null ? null : Math.round(x * 100) / 100);

// Typical spread of real sale prices around Fair Value (25th-75th percentile of price / FV), from the 21 Dec 2026
// backtest (6,000 sales in the 30 days after the table was built). Shown as "Fair Value Range".
const RANGE_BANDS = [[50, 0.70, 1.25], [60, 0.71, 1.12], [65, 0.75, 1.20], [70, 0.87, 1.33], [75, 0.83, 1.26], [80, 0.85, 1.36], [85, 0.81, 1.43], [999, 0.80, 1.45]];
function range(fairValue, ovr, basis) {
  if (fairValue == null) return null;
  const [, lo, hi] = RANGE_BANDS.find(b => ovr <= b[0]);
  const wide = basis === 'model' ? 1.15 : 1; // model fill-ins are a bit less certain
  return [Math.round(fairValue * lo / wide * 100) / 100, Math.round(fairValue * hi * wide * 100) / 100];
}
// Table first; where the table has no usable group, the model grid (scripts/fv-model.py) fills in, basis 'model'.
function lookupWithModel(table, grid, player) {
  const r = lookup(table, player);
  if (r || !grid) return r;
  const k = player.fwdYears !== undefined ? `${player.ovr}|R${player.fwdYears}|${player.pos}` : `${player.ovr}|${player.age}|${player.pos}`;
  return grid[k] != null ? { fairValue: grid[k], basis: 'model', n: 0, unreliable: false } : null;
}

module.exports = { range, lookupWithModel, filterSales, enforceAgeMonotonic, buildTable, lookup, retireBucket, currentRetireBucket, keysFor, weightedMedian, HALF_LIFE_NORMAL, HALF_LIFE_RETIRING };
