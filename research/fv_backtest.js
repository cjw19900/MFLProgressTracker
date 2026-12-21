// Fair Value backtest: build the table from sales before a cutoff, predict the sales after it.
// Usage: node research/fv_backtest.js <sales_rows.json> [holdoutDays=30] [variant=default|nomono]
'use strict';
const fs = require('fs');
const M = require('../scripts/lib/mfl'), FV = require('../scripts/lib/fairvalue');
const [inFile, hd = '30', variant = 'default'] = process.argv.slice(2);
const src = JSON.parse(fs.readFileSync(inFile, 'utf8'));
const sales = [];
for (const r of src.rows) {
  const [tsSec, price, type, pid, posStr, age, pace, shooting, passing, dribbling, defense, physical, goalkeeping, raw] = r;
  const st = { pace, shooting, passing, dribbling, defense, physical, goalkeeping, age };
  const best = M.bestPosition(posStr ? posStr.split('|') : [], st);
  if (!best || !Number.isFinite(best.ovr) || age == null) continue;
  sales.push({ ts: tsSec * 1000, price, type, pid, ovr: best.ovr, pos: M.pooled(best.pos), age, fwdYears: FV.retireBucket(raw) });
}
const kept = FV.filterSales(sales).kept;
const tmax = Math.max(...kept.map(s => s.ts)), cut = tmax - Number(hd) * 86400000;
const train = kept.filter(s => s.ts < cut), test = kept.filter(s => s.ts >= cut && s.fwdYears !== null);
const table = FV.buildTable(train, cut);
if (variant !== 'nomono') FV.enforceAgeMonotonic(table);
const out = [];
for (const s of test) {
  const r = FV.lookup(table, s);
  out.push({ ovr: s.ovr, age: s.age, pos: s.pos, ret: s.fwdYears !== undefined, type: s.type, price: s.price, fv: r ? r.fairValue : null, basis: r ? r.basis : null, n: r ? r.n : 0, unreliable: r ? !!r.unreliable : null });
}
// Offer-vs-fixed-price within the same (ovr|age|pos) group, training window
const g = new Map();
for (const s of train) { if (s.fwdYears !== undefined) continue; const k = `${s.ovr}|${s.age}|${s.pos}`; if (!g.has(k)) g.set(k, { O: [], S: [] }); g.get(k)[s.type === 'O' ? 'O' : 'S'].push(s.price); }
const med = a => { const b = [...a].sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
const ratios = [];
for (const [k, v] of g) if (v.O.length >= 3 && v.S.length >= 3) ratios.push({ k, ovr: Number(k.split('|')[0]), r: med(v.O) / med(v.S), nO: v.O.length, nS: v.S.length });
fs.writeFileSync(`/home/claude/night/backtest_${variant}_${hd}.json`, JSON.stringify({ cut, n_train: train.length, n_test: test.length, typeCounts: { O: kept.filter(s => s.type === 'O').length, S: kept.filter(s => s.type === 'S').length }, out, ratios }));
console.log(variant, hd, 'train', train.length, 'test', test.length);
