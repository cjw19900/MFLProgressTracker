// Build reports/fair_value.json + sales_report xlsx from per-sale rows collected outside GitHub (browser run).
// Input: JSON {meta, rows} where each row is [tsSec, price, type, pid, positions, ageAtSale, pace, shooting, passing,
// dribbling, defense, physical, goalkeeping, retireRawAtSale]. Usage: node build-fair-value.js <rows.json> <outDir>
'use strict';
const fs = require('fs');
const path = require('path');
const M = require('./lib/mfl');
const FV = require('./lib/fairvalue');
process.env.OUT_DIR = path.resolve(process.argv[3] || 'out'); // sales-report reads OUT_DIR when loaded
const { writeXlsx } = require('./sales-report');

(async () => {
  const [inFile, outDir] = process.argv.slice(2);
  const src = JSON.parse(fs.readFileSync(inFile, 'utf8'));
  const now = Date.parse(src.meta.generatedAt) || Date.now();
  const rebuilt = [];
  let noStats = 0;
  for (const r of src.rows) {
    const [tsSec, price, type, pid, posStr, age, pace, shooting, passing, dribbling, defense, physical, goalkeeping, raw] = r;
    const st = { pace, shooting, passing, dribbling, defense, physical, goalkeeping, age };
    const best = M.bestPosition(posStr ? posStr.split('|') : [], st);
    if (!best || !Number.isFinite(best.ovr) || age == null) { noStats++; continue; }
    rebuilt.push({
      ts: tsSec * 1000, price, type: type === 'O' ? 'OFFER' : 'SALE', playerId: pid, ovr: best.ovr, pos: M.pooled(best.pos), bestPos: best.pos,
      age, stats: st, rawYears: raw != null && raw <= 3 ? raw : null, fwdYears: FV.retireBucket(raw), retireSource: 'active',
      feedMeta: { firstName: '', lastName: '' }, feedOvr: '', feedAge: '',
    });
  }
  const filt = FV.filterSales(rebuilt);
  const table = FV.buildTable(filt.kept, now);
  const mono = FV.enforceAgeMonotonic(table);
  console.log(`Age-monotonic fit: ${JSON.stringify(mono)}`);
  const meta = {
    generatedAt: new Date(now).toISOString(), source: src.meta.method || 'browser run (stats at sale = current stats minus progression since the sale)',
    days: Math.round((Date.parse(src.meta.to) - Date.parse(src.meta.from)) / 86400000), from: src.meta.from, to: src.meta.to, sales: src.rows.length, used: filt.kept.length,
    droppedNonMarket: filt.dropped, filterRules: filt.rules, ageMonotonic: mono, skipped: { noHistory: 0, noStats }, incomplete: false,
    halfLifeNormal: FV.HALF_LIFE_NORMAL, halfLifeRetiring: FV.HALF_LIFE_RETIRING, apiCalls: src.meta.calls,
  };
  fs.mkdirSync(path.join(outDir, 'reports'), { recursive: true });
  fs.writeFileSync(path.join(outDir, 'reports', 'fair_value.json'), JSON.stringify({ meta, table }));
  const keptSet = new Set(filt.kept);
  await writeXlsx(rebuilt.filter(s => keptSet.has(s)), table, meta);
  console.log(JSON.stringify(meta));
})().catch(e => { console.error(e); process.exit(1); });
