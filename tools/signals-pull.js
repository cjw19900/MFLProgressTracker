// One-off raw pull for signal research (22 Dec 2026): loan contracts feed, market-wide offers probe,
// previous-season player stats, listings/sales feed. Raw JSON to OUT_DIR; analysed offline.
'use strict';
const fs = require('fs'), path = require('path'); const M = require('../scripts/lib/mfl');
const OUT = process.env.OUT_DIR; fs.mkdirSync(OUT, { recursive: true });
const save = (f, d) => fs.writeFileSync(path.join(OUT, f), JSON.stringify(d));
const log = []; const note = (...a) => { console.log(...a); log.push(a.join(' ')); };
async function pages(name, base, idKey, cursor, maxPages) {
  const all = []; let before = null;
  for (let i = 0; i < maxPages; i++) {
    let r; try { r = await M.api(base + (before ? `&${cursor}=${before}` : '')); } catch (e) { note(name, 'error', e.status || '', e.message.slice(0, 200)); break; }
    const arr = Array.isArray(r) ? r : (r.items || r.contracts || r.offers || r.listings || []);
    if (i === 0) note(name, 'first page keys:', Array.isArray(r) ? 'array' : Object.keys(r).join(','), 'items', arr.length);
    if (!arr.length) break; all.push(...arr);
    before = arr[arr.length - 1][idKey]; if (arr.length < 20 || before == null) break;
  }
  note(name, 'total', all.length); save(`${name}.json`, all); return all;
}
(async () => {
  if (!process.env.ONLY_STATS) {
  await pages('contracts_feed', '/contracts/feed?limit=20', 'id', 'beforeId', 300);
  for (const st of ['BOUGHT', 'AVAILABLE', 'REJECTED', 'CANCELED']) await pages(`offers_${st}`, `/marketplace/offers?assetType=players&status=${st}&limit=50`, 'id', 'beforeOfferId', 120);
  await pages('offers_any', '/marketplace/offers?assetType=players&limit=50&past=true', 'id', 'beforeOfferId', 60);
  await pages('listings_feed', '/listings/feed?assetType=PLAYER&limit=25', 'id', 'beforeListingId', 300);
  }
  if (process.env.SKIP_STATS) { save('log.json', log); return; }
  await pages('contracts_feed_small', '/contracts/feed?limit=10', 'id', 'beforeId', 3);
  // previous-season official stats for players in league teams (batches of 100 ids)
  const m = await M.getManifest('active');
  const b = [m, ...(m.previous || [])].filter(x => x.trigger !== 'MANUAL').sort((a, c) => c.generatedAt - a.generatedAt)[0];
  const players = [...(await M.downloadExport(b.url)).values()].filter(p => p.clubId != null && p.clubDivision != null);
  const ids = players.map(p => p.id).sort(() => Math.random() - 0.5).slice(0, 30000);
  const stats = [];
  for (let i = 0; i < ids.length; i += 100) {
    try { const r = await M.api(`/players/stats?season=previous&type=official&playersIds=${ids.slice(i, i + 100).join(',')}`); const a = Array.isArray(r) ? r : Object.entries(r).map(([id, v]) => ({ id: Number(id), ...v })); if (i === 0) note('stats first keys', Array.isArray(r) ? 'array' : Object.keys(r).slice(0, 10).join(','), JSON.stringify(a[0]).slice(0, 300)); stats.push(...a); }
    catch (e) { note('stats error', e.status || '', e.message.slice(0, 200)); if (i === 0) break; }
  }
  note('stats total', stats.length); save('stats_previous.json', stats);
  save('players_snapshot.json', players.map(p => ({ id: p.id, ovr: p.overall, age: p.age, pos: p.positions, ry: p.retirementYears, div: p.clubDivision, list: p.listPrice ?? null, owner: p.owner })));
  save('log.json', log);
})().catch(e => { console.error(e); process.exit(1); });
