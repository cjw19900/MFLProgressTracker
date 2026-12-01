// One-off sales report: last N days of completed player sales, each rebuilt to the player's stats AT THE
// TIME OF SALE (the sales feed only carries current stats), then recency-weighted Fair Value tables.
//
// env: DAYS (120), OUT_DIR (output root, the api-data checkout), TIME_BUDGET_MIN (320), MFL_API_TOKEN (optional)
'use strict';
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const M = require('./lib/mfl');
const FV = require('./lib/fairvalue');

const DAYS = Number(process.env.DAYS || 120);
const OUT = path.resolve(process.env.OUT_DIR || 'out');
const BUDGET_MS = Number(process.env.TIME_BUDGET_MIN || 320) * 60000;
const t0 = Date.now();
const now = Date.now();
const cutoff = now - DAYS * 86400000;
const day = ts => new Date(ts).toISOString().slice(0, 10);

const cacheFile = path.join(OUT, 'cache', 'history.json');

async function main() {
  fs.mkdirSync(path.join(OUT, 'reports'), { recursive: true });
  fs.mkdirSync(path.join(OUT, 'cache'), { recursive: true });

  console.log('Loading players exports (active + retired)...');
  const am = await M.getManifest('active');
  const active = await M.downloadExport(am.url);
  const rm = await M.getManifest('retired');
  const retired = await M.downloadExport(rm.url);
  console.log(`  active ${active.size.toLocaleString()} (season ${am.season}), retired ${retired.size.toLocaleString()}`);

  // 1) Sales feed, newest first, back to the cutoff.
  console.log(`Paging sales feed back ${DAYS} days (to ${day(cutoff)})...`);
  const sales = [];
  const seen = new Set();
  let before = null, pages = 0;
  while (true) {
    const page = await M.api(`/listings/feed?assetType=PLAYER&limit=25${before ? `&beforeListingId=${before}` : ''}`);
    pages++;
    if (!Array.isArray(page) || page.length === 0) break;
    let fresh = 0, oldest = Infinity;
    for (const l of page) {
      if (seen.has(l.id)) continue;
      seen.add(l.id); fresh++;
      oldest = Math.min(oldest, l.purchaseDateTime || Infinity);
      if (l.status !== 'BOUGHT' || !l.player || !l.purchaseDateTime || l.purchaseDateTime < cutoff) continue;
      sales.push({
        listingId: l.id, ts: l.purchaseDateTime, price: Number(l.price), type: l.type,
        playerId: l.player.id, feedMeta: l.player.metadata,
      });
    }
    if (pages % 40 === 0) console.log(`  page ${pages}: ${sales.length.toLocaleString()} sales, at ${day(oldest)}`);
    if (!fresh || oldest < cutoff) break;
    before = page[page.length - 1].id;
  }
  console.log(`  ${sales.length.toLocaleString()} sales from ${pages} pages`);

  // 2) Experience history per unique player (cached between runs).
  const cache = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : {};
  const ids = [...new Set(sales.map(s => s.playerId))];
  const todo = ids.filter(id => !cache[id]);
  console.log(`History: ${ids.length.toLocaleString()} players, ${todo.length.toLocaleString()} to fetch (~${Math.round(todo.length * M.RATE_MS / 60000)} min)`);
  let fetched = 0, incomplete = false;
  for (const id of todo) {
    if (Date.now() - t0 > BUDGET_MS) { incomplete = true; console.warn('Time budget reached — stopping history fetch; rerun to finish (cache kept).'); break; }
    try {
      const h = await M.api(`/players/${id}/experiences/history`);
      cache[id] = Array.isArray(h) ? h.sort((a, b) => a.date - b.date) : [];
    } catch (e) {
      console.warn(`  history ${id} failed: ${e.message}`);
    }
    if (++fetched % 500 === 0) {
      console.log(`  ${fetched.toLocaleString()}/${todo.length.toLocaleString()}`);
      fs.writeFileSync(cacheFile, JSON.stringify(cache));
    }
  }
  fs.writeFileSync(cacheFile, JSON.stringify(cache));

  // 3) Rebuild each sale.
  const rebuilt = [];
  const skipped = { noHistory: 0, noStats: 0 };
  for (const s of sales) {
    const h = cache[s.playerId];
    if (!h || !h.length) { skipped.noHistory++; continue; }
    const st = M.statsAt(h, s.ts);
    if (st.pace == null && st.goalkeeping == null) { skipped.noStats++; continue; }
    const cur = active.get(s.playerId) || retired.get(s.playerId);
    const positions = (cur && cur.positions.length ? cur.positions : s.feedMeta.positions) || [];
    const best = M.bestPosition(positions, st);
    if (!Number.isFinite(best.ovr) || st.age == null) { skipped.noStats++; continue; }
    const seasonsSince = M.newAgesAfter(h, s.ts);
    let rawYears, retireSource;
    if (active.has(s.playerId)) {
      const ry = active.get(s.playerId).retirementYears;
      rawYears = ry == null ? null : ry + seasonsSince;
      retireSource = 'active';
    } else if (retired.has(s.playerId)) {
      rawYears = seasonsSince + 1; // assumes no NEW_AGE at the retirement rollover — see Notes
      retireSource = 'retired(est)';
    } else { rawYears = null; retireSource = 'unknown'; }
    const fwdYears = FV.retireBucket(rawYears);
    rebuilt.push({
      ...s, ovr: best.ovr, pos: M.pooled(best.pos), bestPos: best.pos, age: st.age, stats: st,
      rawYears: rawYears != null && rawYears <= 3 ? rawYears : null, fwdYears, retireSource,
      feedOvr: s.feedMeta.overall, feedAge: s.feedMeta.age,
    });
  }

  // 4) Fair value table.
  const filt = FV.filterSales(rebuilt);
  console.log(`Filtered non-market sales: ${JSON.stringify(filt.dropped)}`);
  const table = FV.buildTable(filt.kept, now);
  const mono = FV.enforceAgeMonotonic(table);
  console.log(`Age-monotonic fit: ${JSON.stringify(mono)}`);
  const meta = {
    generatedAt: new Date().toISOString(), days: DAYS, from: day(cutoff), to: day(now),
    sales: sales.length, used: filt.kept.length, droppedNonMarket: filt.dropped, filterRules: filt.rules, ageMonotonic: mono, skipped, incomplete,
    halfLifeNormal: FV.HALF_LIFE_NORMAL, halfLifeRetiring: FV.HALF_LIFE_RETIRING, apiCalls: M.callCount(),
  };
  fs.writeFileSync(path.join(OUT, 'reports', 'fair_value.json'), JSON.stringify({ meta, table }));
  console.log('Meta:', JSON.stringify(meta));

  await writeXlsx(rebuilt, table, meta);
  console.log(`Done in ${Math.round((Date.now() - t0) / 60000)} min, ${M.callCount()} API calls.`);
}

async function writeXlsx(rebuilt, table, meta) {
  module.exports.lastMeta = meta;
  const wb = new ExcelJS.Workbook();
  const hdr = ws => { ws.getRow(1).font = { bold: true }; ws.views = [{ state: 'frozen', ySplit: 1 }]; ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } }; };

  const notes = wb.addWorksheet('Notes');
  notes.columns = [{ width: 34 }, { width: 110 }];
  [
    ['Sales window', `${meta.from} to ${meta.to} (${meta.days} days)`],
    ['Sales found / used', `${meta.sales} / ${meta.used}  (skipped: ${JSON.stringify(meta.skipped)})${meta.incomplete ? '  — INCOMPLETE: time budget hit, rerun to finish' : ''}`],
    ['Stats at sale', 'Rebuilt from each player\'s experience history up to the moment of sale (the sales feed only shows current stats).'],
    ['Position', 'Best position: primary at full OVR, secondary/tertiary at -1; computed from stats at sale. Mirror positions pooled (LB_RB, LWB_RWB, LM_RM, LW_RW). Positions themselves are current (history does not record them).'],
    ['Normal players', `Group overall | age | position (min 5 sales), fallback overall | age (min 10). Weighted median, half-life ${meta.halfLifeNormal} days.`],
    ['Retiring players', `Age ignored. Group overall | R(years forward) | position (min 5), fallback overall | R (min 10). Half-life ${meta.halfLifeRetiring} days. Game value shifted one season: raw 3 -> R2, raw 2 -> R1, raw 1 excluded.`],
    ['Retirement at sale', 'Active players: current retirement years + seasons since the sale (NEW_AGE entries after it); above 3 = was not retiring then. Retired players: seasons since sale + 1 (assumes no age-up at the retirement rollover) — spot-check these.'],
    ['Non-market sales', `Removed before valuing: sales at or below $${meta.filterRules.MIN_PRICE} (wallet transfers) and sales under ${meta.filterRules.REL_FLOOR * 100}% of their overall/age (or overall/years-left) group's median when that group has 10+ sales. Removed: ${JSON.stringify(meta.droppedNonMarket)}.`],
    ['Age smoothing', `Value never rises with age at the same overall + position, and never falls with more years left for retiring players. Out-of-order groups are pooled (weighted by sale count, on log prices) so well-traded groups barely move. ${JSON.stringify(meta.ageMonotonic || {})}`],
    ['Unreliable flag', 'Fewer than 5 sales, or fewer than 15 sales with a max/min price spread of 100x or more.'],
    ['Weights', 'A sale\'s weight halves every half-life (normal: 180 days -> 120-day-old sale ≈ 63%; retiring: 120 days -> ≈ 50%).'],
    ['API calls', String(meta.apiCalls)],
  ].forEach(r => notes.addRow(r));
  notes.getColumn(1).font = { bold: true };

  const groupSheet = (name, retiring) => {
    const ws = wb.addWorksheet(name);
    ws.columns = [
      { header: 'Overall', key: 'ovr', width: 9 },
      { header: retiring ? 'Years left (fwd)' : 'Age', key: 'b', width: 15 },
      { header: 'Position', key: 'pos', width: 11 },
      { header: 'Fair Value', key: 'fv', width: 12, style: { numFmt: '$#,##0.00' } },
      { header: 'Before age smoothing', key: 'raw', width: 20, style: { numFmt: '$#,##0.00' } },
      { header: 'Plain median', key: 'med', width: 13, style: { numFmt: '$#,##0.00' } },
      { header: 'Sales', key: 'n', width: 8 },
      { header: 'Min', key: 'min', width: 10, style: { numFmt: '$#,##0.00' } },
      { header: 'Max', key: 'max', width: 10, style: { numFmt: '$#,##0.00' } },
      { header: 'Latest sale', key: 'latest', width: 12 },
      { header: 'Usable', key: 'usable', width: 8 },
      { header: 'Unreliable', key: 'unrel', width: 10 },
      { header: retiring ? 'Smoothed (years left)' : 'Smoothed (age)', key: 'adj', width: 16 },
      { header: 'From any-position group', key: 'der', width: 22 },
    ];
    const rows = Object.entries(table)
      .filter(([k]) => (k.split('|')[1].startsWith('R')) === retiring)
      .map(([k, g]) => { const [o, b, p] = k.split('|'); return { ovr: +o, b: retiring ? +b.slice(1) : +b, pos: p || '(all)', fv: g.fairValue, raw: g.rawFairValue ?? g.fairValue, adj: g.ageAdjusted ? 'Y' : '', der: g.derivedFromBroad ? 'Y' : '', med: g.median, n: g.n, min: g.min, max: g.max, latest: day(g.latest), usable: g.usable ? 'Y' : '', unrel: g.unreliable ? 'Y' : '' }; })
      .sort((a, b) => b.ovr - a.ovr || a.b - b.b || a.pos.localeCompare(b.pos));
    rows.forEach(r => ws.addRow(r));
    hdr(ws);
  };
  groupSheet('Fair Value - Normal', false);
  groupSheet('Fair Value - Retiring', true);

  const ws = wb.addWorksheet('Sales (stats at sale)');
  ws.columns = [
    { header: 'Sale date', key: 'd', width: 12 }, { header: 'Type', key: 'type', width: 8 },
    { header: 'Price', key: 'price', width: 10, style: { numFmt: '$#,##0.00' } },
    { header: 'Player ID', key: 'id', width: 10 }, { header: 'Name', key: 'name', width: 24 },
    { header: 'Best pos', key: 'bp', width: 9 }, { header: 'OVR at sale', key: 'ovr', width: 11 }, { header: 'Age at sale', key: 'age', width: 11 },
    { header: 'Retire yrs at sale (raw)', key: 'ry', width: 20 }, { header: 'Retire source', key: 'rs', width: 13 },
    { header: 'PAC', key: 'pac', width: 6 }, { header: 'SHO', key: 'sho', width: 6 }, { header: 'PAS', key: 'pas', width: 6 },
    { header: 'DRI', key: 'dri', width: 6 }, { header: 'DEF', key: 'def', width: 6 }, { header: 'PHY', key: 'phy', width: 6 }, { header: 'GK', key: 'gk', width: 5 },
    { header: 'Feed OVR (current)', key: 'fo', width: 17 }, { header: 'Feed age (current)', key: 'fa', width: 17 },
  ];
  for (const s of rebuilt.sort((a, b) => b.ts - a.ts)) {
    const st = s.stats;
    ws.addRow({ d: day(s.ts), type: s.type, price: s.price, id: s.playerId, name: `${s.feedMeta.firstName} ${s.feedMeta.lastName}`, bp: s.bestPos, ovr: s.ovr, age: s.age, ry: s.rawYears ?? '', rs: s.retireSource, pac: st.pace, sho: st.shooting, pas: st.passing, dri: st.dribbling, def: st.defense, phy: st.physical, gk: st.goalkeeping, fo: s.feedOvr, fa: s.feedAge });
  }
  hdr(ws);

  const file = path.join(OUT, 'reports', `sales_report_${day(now)}.xlsx`);
  await wb.xlsx.writeFile(file);
  console.log(`Wrote ${file}`);
}

if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = { writeXlsx };
