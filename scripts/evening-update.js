// Evening match update: stat gains since this morning's 09:00 export build, for everyone in a league team.
// Read-only on tracker state — tomorrow morning's daily run still records the day properly.
// Writes latest/evening_latest.xlsx (and seasons/S<n>/evening_<date>.xlsx).
const fs = require('fs'), path = require('path');
const ExcelJS = require('exceljs');
const M = require('./lib/mfl'), FV = require('./lib/fairvalue');
const OUT = process.env.OUT_DIR;
const rd = (f, d) => { const p = path.join(OUT, f); return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : d; };
const STATS = ['pace', 'shooting', 'passing', 'dribbling', 'defense', 'physical'];
const isTeam = p => p.clubId != null && p.clubDivision != null;

(async () => {
  const st = rd('state/tracker.json', null);
  const manifest = await M.getManifest('active');
  const b = [manifest, ...(manifest.previous || [])].filter(x => x.trigger !== 'MANUAL').sort((a, c) => c.generatedAt - a.generatedAt)[0];
  const since = process.env.SINCE ? Date.parse(process.env.SINCE) : b.generatedAt;
  if (!process.env.SINCE && Date.now() - since < 2 * 3600e3) {
    console.log(`Latest export build is under 2 hours old (${new Date(since).toISOString()}): the morning tracker already covers last night's matches. Nothing to do.`);
    return;
  }
  console.log(`Gains since export build ${new Date(since).toISOString()} (${b.trigger}).`);
  const players = await M.downloadExport(b.url);
  const team = [...players.values()].filter(isTeam);
  const V = (rd('state/firstteam.json', { verdicts: {} })).verdicts;
  const todayFile = rd(`seasons/S${st.season}/days/${new Date(since).toISOString().slice(0, 10)}.json`, { changes: {} });
  const fvFile = process.env.FV_FILE; const fvData = fvFile && fs.existsSync(fvFile) ? JSON.parse(fs.readFileSync(fvFile, 'utf8')) : null;
  const gf = fvFile && path.join(path.dirname(fvFile), 'fv_model_grid.json'); const fvGrid = gf && fs.existsSync(gf) ? JSON.parse(fs.readFileSync(gf, 'utf8')).grid : null;

  const rostered = new Set(todayFile.rostered || []);
  const gains = {};
  for (let i = 0; i < team.length; i += 1000) {
    const ids = team.slice(i, i + 1000).map(p => p.id);
    const r = await M.api(`/players/progressions?playersIds=${ids.join(',')}&minDate=${since}`);
    for (const id of ids) { const g = r[id]; if (!g) continue; const t = STATS.reduce((s, k) => s + (g[k] || 0), 0); if (t > 0) gains[id] = { t, g }; }
  }
  console.log(`API problems: ${JSON.stringify(M.problems)} over ${M.callCount()} calls. ${Object.keys(gains).length} team players gained since the morning build.`);

  const rows = team.filter(p => gains[p.id]).map(p => {
    const best = M.bestPosition(p.positions, p);
    const fv = fvData ? FV.lookupWithModel(fvData.table, fvGrid, { ovr: best.ovr, age: p.age, pos: M.pooled(best.pos), fwdYears: FV.currentRetireBucket(p.retirementYears) }) : null;
    const v = V[p.id], fresh = !!(v && v.s === 'N');
    const morning = todayFile.changes[p.id] ? todayFile.changes[p.id][1] : 0;
    const late = rostered.size > 0 && !rostered.has(p.id); // joined a team after the morning build: missed training, not yet checked
    return { p, best, fv, fresh, morning, late, g: gains[p.id] };
  }).sort((a, c) => (c.fresh - a.fresh) || (c.late - a.late) || (c.morning > 0) - (a.morning > 0) || c.g.t - a.g.t || a.p.age - c.p.age);

  const date = new Date().toISOString().slice(0, 10);
  const evDate = new Date(since).toISOString().slice(0, 10);
  // Live market state, so the evening workbook doesn't show players bought or delisted since the 09:00 export.
  let listings = null, owners = null; const listOwners = {};
  try {
    listings = {}; let before = null, pages = 0;
    for (;;) {
      const page = await M.api(`/listings?type=PLAYER&status=AVAILABLE&limit=50${before ? `&beforeListingId=${before}` : ''}`);
      if (!Array.isArray(page) || !page.length) break;
      for (const l of page) if (l.player && l.player.id != null) { listings[l.player.id] = Number(l.price); const ob = l.player.ownedBy; if (ob) listOwners[l.player.id] = ob.name || ob.walletAddress; }
      pages++; before = page[page.length - 1].listingResourceId;
      if (page.length < 50 || !before || pages > 2000) break;
    }
    console.log(`Live listings: ${Object.keys(listings).length.toLocaleString()} players listed now (${pages} pages).`);
  } catch (e) { console.warn(`Live listings failed (${e.message}); evening workbook keeps the morning listing prices.`); listings = null; }
  // Live owners for fresh-to-game players who have gained this season (bulk lookup by ID isn't supported: one call each).
  try {
    const gained = new Set(Object.keys(gains));
    for (const d of st.days || []) { const f = rd(`seasons/S${st.season}/days/${d}.json`, { changes: {} }); for (const [id, c] of Object.entries(f.changes)) if (c[1] > 0) gained.add(id); }
    // Listed players' owners come free with the listings; look up the rest one by one, capped (the full set hit the
    // 60-minute limit on 27 Dec at ~4,400 calls). Priority: gained tonight, then youngest.
    const cap = Number(process.env.OWNER_LOOKUP_CAP || 900);
    const age = Object.fromEntries(team.map(p => [String(p.id), p.age]));
    const ids = Object.entries(V).filter(([id, v]) => v.s === 'N' && gained.has(id) && !listOwners[id]).map(([id]) => id)
      .sort((a, b) => (!!gains[b] - !!gains[a]) || (age[a] ?? 99) - (age[b] ?? 99)).slice(0, cap);
    owners = {}; let failed = 0;
    for (const id of ids) {
      try { const r = await M.api(`/players/${id}`); const x = r.player || r; if (x.ownedBy) owners[id] = x.ownedBy.name || x.ownedBy.walletAddress; }
      catch (e) { if (e.blocked) throw e; if (++failed > 20) throw e; }
    }
    Object.assign(owners, listOwners);
    console.log(`Live owners: ${Object.keys(listOwners).length.toLocaleString()} from listings + ${ids.length} looked up (cap ${cap}).`);
  } catch (e) { console.warn(`Owner refresh failed (${e.message}).`); owners = Object.keys(owners || {}).length ? owners : null; }
  if (!process.env.SINCE) {
    const jf = path.join(OUT, `seasons/S${st.season}/evening/${evDate}.json`);
    fs.mkdirSync(path.dirname(jf), { recursive: true });
    fs.writeFileSync(jf, JSON.stringify({ date: evDate, since, takenAt: Date.now(), listings, owners, gains: Object.fromEntries(Object.entries(gains).map(([id, x]) => [id, x.t])) }));
  }
  const file = path.join(OUT, `seasons/S${st.season}/evening_${date}.xlsx`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Evening Gains', { views: [{ state: 'frozen', xSplit: 3, ySplit: 1 }] });
  ws.columns = [['ID', 10], ['Name', 24], ['OVR', 7], ['Position', 9], ['Age', 6], ['Owner', 20], ['Club', 22], ['Listed Price', 12], ['Fair Value', 11],
    ['Fresh To Game', 10], ['Joined Team After Morning Build', 14], ['Morning Training Change', 12], ['Gains Since 09:00', 11], ['Stats Gained', 30]].map(([header, width]) => ({ header, width }));
  ws.getRow(1).font = { bold: true }; ws.getRow(1).alignment = { wrapText: true, vertical: 'top' }; ws.getRow(1).height = 45;
  for (const r of rows) ws.addRow([r.p.id, r.p.name, r.p.overall, r.best.pos, r.p.age, r.p.owner, r.p.clubName, r.p.listPrice ?? '', r.fv ? r.fv.fairValue : '',
    r.fresh ? 'YES' : '', r.late ? 'YES – missed training, fresh status checked in tomorrow\'s run' : '', r.morning, r.g.t, STATS.filter(k => r.g.g[k]).map(k => `${k} +${r.g.g[k]}`).join(', ')]);
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 14 } };
  const n = wb.addWorksheet('Notes');
  [['What', `Stat gains (six outfield stats) since the ${new Date(since).toISOString().slice(0, 16)} UTC export build — mainly tonight\'s match gains. Run after the last match (~22:30 UK).`],
   ['Order', 'Fresh-to-game players first, then players who also gained in this morning\'s training, then biggest gain, then youngest.'],
   ['Note', 'Snapshot only. Tomorrow morning\'s main tracker records these gains in its next day column (matches of D-1 + training of D).'],
   ['Counts', `${team.length.toLocaleString()} players in league teams; ${rows.length.toLocaleString()} gained; ${rows.filter(r => r.fresh).length} of them fresh to the game.`]].forEach(r => n.addRow(r));
  await wb.xlsx.writeFile(file);
  fs.mkdirSync(path.join(OUT, 'latest'), { recursive: true });
  fs.copyFileSync(file, path.join(OUT, 'latest', 'evening_latest.xlsx'));
  console.log(`Wrote ${file}: ${rows.length} gainers, ${rows.filter(r => r.fresh).length} fresh.`);
})().catch(e => { console.error(e); process.exit(1); });
