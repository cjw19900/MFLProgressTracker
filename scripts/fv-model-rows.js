// Rebuilt, filtered sales (ts, price, type, pid, ovr, pooled pos, age, retire bucket) for scripts/fv-model.py.
// Usage: node scripts/fv-model-rows.js <sales_rows.json> <out.json>
'use strict';
const fs = require('fs'); const M = require('./lib/mfl'), FV = require('./lib/fairvalue');
const src = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); const sales = [];
for (const r of src.rows) {
  const [tsSec, price, type, pid, posStr, age, pace, shooting, passing, dribbling, defense, physical, goalkeeping, raw] = r;
  const st = { pace, shooting, passing, dribbling, defense, physical, goalkeeping, age };
  const best = M.bestPosition(posStr ? posStr.split('|') : [], st);
  if (!best || !Number.isFinite(best.ovr) || age == null) continue;
  sales.push({ ts: tsSec * 1000, price, type, pid, ovr: best.ovr, pos: M.pooled(best.pos), age, fwd: FV.retireBucket(raw) ?? -1 });
}
fs.writeFileSync(process.argv[3], JSON.stringify(FV.filterSales(sales).kept.map(s => [s.ts, s.price, s.type, s.pid, s.ovr, s.pos, s.age, s.fwd === null ? -2 : s.fwd])));
