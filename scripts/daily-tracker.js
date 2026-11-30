// Daily progression tracker built on the public Players Export + API.
//
// Tab 1 "All Players": everyone in a (non-DC) team, daily OVR change and six-stat change, running Total Change
//        (six stats only — never OVR), Listed Price, Fair Value.
// Tab 2 "First-Team Joiners": same tracking, only players in a real team for the first time this season.
//
// State lives in OUT_DIR (a checkout of the api-data branch):
//   state/tracker.json, state/prev.json, state/baseline.json, state/firstteam.json, state/clubs.json
//   seasons/S<n>/days/<date>.json, seasons/S<n>/tracker_<date>.xlsx
//
// env: OUT_DIR, MFL_API_TOKEN (optional), SEASON_START (ms or ISO, optional override),
//      MAX_CHECK_CALLS (first-team checks per run, default 6000), BOOTSTRAP_DAYS (default 7)
'use strict';
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const M = require('./lib/mfl');
const FV = require('./lib/fairvalue');

const OUT = path.resolve(process.env.OUT_DIR || 'out');
const MAX_CHECK_CALLS = Number(process.env.MAX_CHECK_CALLS || 6000);
const day = ts => new Date(ts).toISOString().slice(0, 10);
const rd = (f, d) => { const p = path.join(OUT, f); return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : d; };
const wr = (f, o) => { const p = path.join(OUT, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o)); };
const slim = p => [p.overall, p.pace, p.shooting, p.passing, p.dribbling, p.defense, p.physical, p.goalkeeping];
const six = a => a[1] + a[2] + a[3] + a[4] + a[5] + a[6];

async function main() {
  const t0 = Date.now();
  const st = rd('state/tracker.json', null);
  const manifest = await M.getManifest('active');
  const builds = [manifest, ...(manifest.previous || [])]
    .filter(b => b.trigger !== 'MANUAL')
    .sort((a, b) => a.generatedAt - b.generatedAt);
  const fresh = builds.filter(b => !st || b.generatedAt > st.lastGeneratedAt);
  console.log(`Manifest: season ${manifest.season}, ${builds.length} builds available, ${fresh.length} new.`);
  const force = process.env.FORCE_REBUILD === '1' || fs.existsSync(path.join(OUT, 'imports', 'firstteam_verdicts.json'));
  if (!fresh.length && !(st && force)) { console.log('Nothing new to process.'); return; }
  if (!fresh.length) console.log('No new export build — rebuilding the workbook from the latest build (import or forced rebuild).');

  let state = st;
  let prev = st ? rd('state/prev.json', {}) : null;
  let baseline = st ? rd('state/baseline.json', {}) : null;
  const clubs = rd('state/clubs.json', {}); // clubId -> type ('REGULAR' | 'DEVELOPMENT_CENTER' | ...)
  let latest = null;

  for (const b of fresh) {
    console.log(`Build ${new Date(b.generatedAt).toISOString()} (${b.trigger}, season ${b.season})...`);
    const players = await M.downloadExport(b.url);
    latest = { build: b, players };
    const snap = {};
    for (const p of players.values()) snap[p.id] = slim(p);

    if (!state || b.season !== state.season) {
      if (state) console.log(`Season changed ${state.season} -> ${b.season}: new baseline, previous season files kept as-is.`);
      state = { season: b.season, baselineGeneratedAt: b.generatedAt, lastGeneratedAt: b.generatedAt, days: [], seasonStart: b.trigger === 'ROLLOVER' ? b.generatedAt : null };
      baseline = snap; prev = snap;
      wr('state/firstteam.json', { season: b.season, verdicts: {} });
      continue; // baseline build: no diff
    }

    const changes = {}, rostered = [];
    for (const p of players.values()) {
      if (!baseline[p.id]) baseline[p.id] = snap[p.id];
      if (!isTeam(p)) continue;
      rostered.push(p.id);
      const a = prev[p.id], c = snap[p.id];
      if (!a) continue;
      const dO = c[0] - a[0], d6 = six(c) - six(a);
      if (dO || d6) changes[p.id] = [dO, d6];
    }
    const allChanged = {};
    for (const p of players.values()) { const a = prev[p.id], c = snap[p.id]; if (a && (c[0] !== a[0] || six(c) !== six(a))) allChanged[p.id] = 1; }
    nonTeamDiagnostics(players, allChanged);
    const date = day(b.generatedAt);
    wr(`seasons/S${state.season}/days/${date}.json`, { date, generatedAt: b.generatedAt, changes, rostered });
    state.days = state.days.filter(d => d !== date).concat(date);
    state.lastGeneratedAt = b.generatedAt;
    prev = snap;
    console.log(`  ${date}: ${rostered.length.toLocaleString()} in teams, ${Object.keys(changes).length.toLocaleString()} changed`);
  }

  wr('state/prev.json', prev);
  wr('state/baseline.json', baseline);
  wr('state/clubs.json', clubs);
  wr('state/tracker.json', state);

  if (!latest) {
    const b = builds.find(x => x.generatedAt === state.lastGeneratedAt) || builds[builds.length - 1];
    latest = { build: b, players: await M.downloadExport(b.url) };
  }
  const { players } = latest;
  let ft;
  try {
    ft = await firstTeam(players, clubs, state);
  } catch (e) {
    if (!e.blocked) throw e;
    console.warn(`MFL API is blocking this runner (${e.message}). First-team checks skipped this run — Tab 1 is unaffected; progress so far is kept and checks resume when access works.`);
    ft = rd('state/firstteam.json', { season: state.season, verdicts: {} });
    ft.apiBlocked = true;
    wr('state/firstteam.json', ft);
  }
  wr('state/tracker.json', state);
  wr('state/clubs.json', clubs);

  await writeWorkbook(players, clubs, state, baseline, ft);
  console.log(`Done in ${Math.round((Date.now() - t0) / 1000)}s, ${M.callCount()} API calls.`);
}

// A league team is a club with a division. Arena and Development Center clubs have no division (checked
// 30 Nov 2026: the division-less clubs are type ARENA), so this needs no API call.
const isTeam = p => p.clubId != null && p.clubDivision != null;
const NON_TEAM_TYPES = new Set(['DEVELOPMENT_CENTER', 'ARENA']);

// Log how many players sit in division-less (Arena / DC) clubs, and whether any of them progressed.
function nonTeamDiagnostics(players, changes) {
  let n = 0, moved = 0;
  for (const p of players.values()) if (p.clubId != null && p.clubDivision == null) { n++; if (changes[p.id]) moved++; }
  console.log(`  ${n.toLocaleString()} players in Arena/DC clubs (excluded), ${moved.toLocaleString()} of them changed stats`);
}

async function clubType(id, clubs) {
  if (id == null) return null;
  if (clubs[id]) return clubs[id];
  try { const r = await M.api(`/clubs/${id}`); const c = r.club || r; clubs[id] = c.type || c.clubType || 'REGULAR'; }
  catch (e) { if (e.blocked) throw e; clubs[id] = 'UNKNOWN'; }
  return clubs[id];
}

// ---------- First time in a real team this season ----------
async function firstTeam(players, clubs, state) {
  const ft = rd('state/firstteam.json', { season: state.season, verdicts: {} });
  if (ft.season !== state.season) { ft.season = state.season; ft.verdicts = {}; }
  const V = ft.verdicts;
  let budget = MAX_CHECK_CALLS;
  const spend = async q => { budget--; return M.api(q); };

  // Import verdicts produced outside GitHub (e.g. a browser run while the API blocks this runner).
  const impFile = path.join(OUT, 'imports', 'firstteam_verdicts.json');
  if (fs.existsSync(impFile)) {
    const imp = JSON.parse(fs.readFileSync(impFile, 'utf8'));
    if (imp.season === state.season) {
      Object.assign(V, imp.verdicts || {});
      if (imp.seasonStart && !state.seasonStart) state.seasonStart = imp.seasonStart;
      console.log(`Imported ${Object.keys(imp.verdicts || {}).length} first-team verdicts (${imp.source || 'external'}).`);
    }
    fs.unlinkSync(impFile);
    wr('state/firstteam.json', ft);
  }

  const inTeam = [...players.values()].filter(p => isTeam(p));
  // Contract seasons vs export season: log distribution so numbering can be confirmed.
  const dist = {};
  for (const p of inTeam) dist[p.startSeason] = (dist[p.startSeason] || 0) + 1;
  const top = Object.entries(dist).sort((a, b) => b[1] - a[1]).slice(0, 6);
  console.log(`Contract startSeason distribution (top): ${top.map(([s, n]) => `${s}:${n}`).join(', ')}  | export season ${state.season}`);
  // Contract season numbering may differ from the export's season number, so work out "this season" in contract
  // numbering: the export's own number if contracts use it, otherwise the highest startSeason held by >=100 players.
  let seasonNum = dist[state.season] ? state.season : null;
  if (seasonNum == null) {
    const big = Object.entries(dist).filter(([k, n]) => k !== 'null' && n >= 100).map(([k]) => Number(k));
    seasonNum = big.length ? Math.max(...big) : null;
  }
  console.log(`This season in contract numbering: ${seasonNum ?? 'unknown (checking all players in teams)'}`);
  state.contractSeason = seasonNum;
  let cands = inTeam.filter(p => !V[p.id]);
  if (seasonNum != null) cands = cands.filter(p => p.startSeason == null || p.startSeason >= seasonNum);
  // Candidate list for an external (browser) run — written before any API call so it exists even when blocked.
  wr('state/ft_candidates.json', { season: state.season, contractSeason: seasonNum, seasonStart: state.seasonStart || null,
    ids: cands.map(p => p.id), joinersNeedingFirstProgress: Object.entries(V).filter(([, v]) => v.s === 'N' && !v.firstProgressed && !v.fpChecked).map(([id]) => Number(id)) });

  // Season start = most recent rollover = latest NEW_AGE date (every player ages at the rollover).
  if (process.env.SEASON_START) state.seasonStart = isNaN(process.env.SEASON_START) ? Date.parse(process.env.SEASON_START) : Number(process.env.SEASON_START);
  if (!state.seasonStart) {
    const dates = [];
    for (const p of inTeam.slice(0, 5)) {
      const h = await spend(`/players/${p.id}/experiences/history`);
      const na = h.filter(e => e.reasonType === 'NEW_AGE').map(e => e.date);
      if (na.length) dates.push(Math.max(...na));
    }
    dates.sort((a, b) => a - b);
    state.seasonStart = dates[dates.length >> 1] || null;
    console.log(`Season start (derived from latest age-up): ${state.seasonStart ? new Date(state.seasonStart).toISOString() : 'unknown'}`);
  }
  const S0 = state.seasonStart;
  if (!S0) { console.warn('No season start — skipping first-team checks.'); return ft; }
  console.log(`First-team candidates to check: ${cands.length.toLocaleString()} (budget ${budget} calls)`);

  // Stage 1: batched progressions ALL vs CURRENT_SEASON.
  const prior = {};
  for (let i = 0; i < cands.length && budget > 2; i += 1000) {
    const ids = cands.slice(i, i + 1000).map(p => p.id);
    const q = ids.map(id => `playersIds=${id}`).join('&');
    const all = await spend(`/players/progressions?${q}&interval=ALL`);
    const cs = await spend(`/players/progressions?${q}&interval=CURRENT_SEASON`);
    for (const id of ids) {
      const a = all[id] || {}, c = cs[id] || {};
      prior[id] = ['pace', 'shooting', 'passing', 'dribbling', 'defense', 'physical', 'goalkeeping'].some(k => (a[k] || 0) !== (c[k] || 0));
    }
  }

  // Stage 2+3: history for players with earlier change; contract events for everyone left.
  let checked = 0;
  for (const p of cands) {
    if (budget < 3) break;
    if (!(p.id in prior)) continue;
    try {
    let firstProgressed = null;
    if (prior[p.id]) {
      const h = (await spend(`/players/${p.id}/experiences/history`)).sort((a, b) => a.date - b.date);
      if (h.some(e => (e.reasonType === 'TRAINING' || e.reasonType === 'MATCH') && e.date < S0)) {
        V[p.id] = { s: 'R', why: 'progressed in a team before this season' }; checked++; continue;
      }
      const f = h.find(e => (e.reasonType === 'TRAINING' || e.reasonType === 'MATCH') && e.date >= S0);
      firstProgressed = f ? f.date : null;
    }
    // Contract history (newest first). Any pre-season contract with a non-DC club = returning.
    let before = null, returning = false, joined = null, any = false;
    for (let pg = 0; pg < 6 && budget > 0; pg++) {
      const r = await spend(`/events?playerId=${p.id}&type=players.contractSigned&limit=25${before ? `&beforeEventId=${before}` : ''}`);
      const items = r.items || [];
      for (const e of items) {
        any = true;
        const t = await clubType(e.data && e.data.club, clubs);
        if (NON_TEAM_TYPES.has(t)) continue;
        const sS = e.data && e.data.startSeason;
        const earlier = seasonNum != null && sS != null ? sS < seasonNum : e.date < S0;
        if (earlier) { returning = true; break; }
        joined = joined == null ? e.date : Math.min(joined, e.date);
      }
      if (returning || items.length < 25) break;
      before = items[items.length - 1].id;
    }
    V[p.id] = returning
      ? { s: 'R', why: 'had a team contract before this season' }
      : { s: 'N', joined, firstProgressed, why: any ? 'first team contract this season' : 'no earlier contract found' };
    checked++;
    } catch (e) { if (e.blocked) { wr('state/firstteam.json', ft); throw e; } console.warn(`  player ${p.id}: ${e.message}`); }
  }
  // Players confirmed new with no first progression yet get it from history once (cheap: only joiners).
  for (const [id, v] of Object.entries(V)) {
    if (budget < 1) break;
    if (v.s !== 'N' || v.firstProgressed || v.fpChecked) continue;
    const h = (await spend(`/players/${id}/experiences/history`)).sort((a, b) => a.date - b.date);
    const f = h.find(e => (e.reasonType === 'TRAINING' || e.reasonType === 'MATCH') && e.date >= S0);
    v.firstProgressed = f ? f.date : null; v.fpChecked = true;
  }
  const remaining = cands.filter(p => !V[p.id]).length;
  const nNew = Object.values(V).filter(v => v.s === 'N').length;
  console.log(`First-team: checked ${checked} this run, ${nNew} joiners so far, ${remaining} still to check next run.`);
  ft.remaining = remaining;
  wr('state/firstteam.json', ft);
  return ft;
}

// ---------- Workbook ----------
async function writeWorkbook(players, clubs, state, baseline, ft) {
  const fvFile = process.env.FV_FILE || path.join(OUT, 'reports', 'fair_value.json');
  const fvData = fs.existsSync(fvFile) ? JSON.parse(fs.readFileSync(fvFile, 'utf8')) : null;
  const days = state.days.slice().sort();
  const dayFiles = days.map(d => rd(`seasons/S${state.season}/days/${d}.json`, { changes: {}, rostered: [] }));
  const rosterSets = dayFiles.map(f => new Set(f.rostered));
  const V = ft.verdicts;

  // Daily-diff fallback for "First Progressed On" once tracking is running.
  for (const [id, v] of Object.entries(V)) {
    if (v.s !== 'N' || v.firstProgressed) continue;
    for (let i = 0; i < days.length; i++) {
      const c = dayFiles[i].changes[id];
      if (c && (c[1] > 0 || c[0] > 0) && (!v.joined || dayFiles[i].generatedAt >= v.joined)) { v.firstProgressed = dayFiles[i].generatedAt; break; }
    }
  }
  wr('state/firstteam.json', ft);

  const rows = [];
  for (const p of players.values()) {
    if (!isTeam(p)) continue;
    const best = M.bestPosition(p.positions, p);
    const fwdYears = FV.retireBucket(p.retirementYears);
    const fv = fvData ? FV.lookup(fvData.table, { ovr: best.ovr, age: p.age, pos: M.pooled(best.pos), fwdYears }) : null;
    let tot6 = 0, totO = 0;
    const daily = days.map((d, i) => {
      if (!rosterSets[i].has(p.id)) return null;
      const c = dayFiles[i].changes[p.id] || [0, 0];
      tot6 += c[1]; totO += c[0];
      return c;
    });
    const b = baseline[p.id];
    const v = V[p.id];
    rows.push({
      p, best, fv, daily, tot6, totO, ovrBefore: b ? b[0] : p.overall, v,
      joiner: v && v.s === 'N',
    });
  }
  rows.sort((a, b) => b.tot6 - a.tot6 || b.totO - a.totO);

  const date = days.length ? days[days.length - 1] : day(Date.now());
  const file = path.join(OUT, `seasons/S${state.season}/tracker_${date}.xlsx`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: file, useStyles: true });

  const notes = wb.addWorksheet('Notes');
  [
    ['Season', `${state.season} (season start ${state.seasonStart ? new Date(state.seasonStart).toISOString().slice(0, 16) : 'unknown'}; baseline build ${new Date(state.baselineGeneratedAt).toISOString().slice(0, 16)})`],
    ['Days tracked', days.join(', ') || 'none yet'],
    ['Daily columns', 'Each day = previous evening match + that morning\'s training (export builds daily ~09:00 UTC). "–" = not in a team that day.'],
    ['Total Change', 'Sum of the six attribute changes (PAC+SHO+PAS+DRI+DEF+PHY) only — OVR change is shown separately and is not added in.'],
    ['Rows', 'Players in a league team (clubs with a division; Arena and Development Center clubs excluded). All Players tab: unlisted players are hidden rows by default — unhide all rows to see everyone. First-Team Joiners tab shows everyone.'],
    ['Fair Value', fvData ? `From sales report ${fvData.meta.from} to ${fvData.meta.to} (stats at sale, recency weighted). Retiring players valued by years left, not age.` : 'No sales report yet — run the Sales Report workflow first.'],
    ['First-team joiners', ft.apiBlocked ? 'NOT UPDATED this run: the MFL API blocked the request (token needed). Tab shows joiners confirmed so far.' : `In a real league team for the first time this season (no earlier league contract, no team progression before season start). ${ft.remaining ? ft.remaining + ' players still waiting to be checked (next run).' : 'All candidates checked.'}`],
  ].forEach(r => notes.addRow(r).commit());
  notes.commit();

  const writeTab = (name, list, extra) => {
    const fixed = [
      ['ID', 10], ['Name', 24], ['Position', 9], ['Age', 6], ['Retire yrs', 10], ['Owner', 20], ['Club', 22],
      ['Listed Price', 12], ['Fair Value', 11], ['Listed − FV', 12], ['FV basis', 10],
      ...(extra ? [['Joined First Team On', 18], ['First Progressed On', 18], ['Days in Team', 12]] : []),
      ['OVR Before', 11], ['OVR After', 10], ['Total OVR Δ', 11], ['Total Change (6 stats)', 20],
    ];
    const cols = fixed.map(([h, w]) => ({ header: h, width: w }));
    // Day columns: week 1 visible; later weeks grouped (collapsed) with a visible weekly total after each week.
    const plan = [];
    for (let w = 0; w * 7 < days.length; w++) {
      const span = days.slice(w * 7, w * 7 + 7).map((d, j) => w * 7 + j);
      for (const i of span) {
        plan.push({ type: 'day', i, k: 0 }); plan.push({ type: 'day', i, k: 1 });
        cols.push({ header: `${days[i].slice(5)} OVR Δ`, width: 10, outlineLevel: w > 0 ? 1 : 0, hidden: w > 0 });
        cols.push({ header: `${days[i].slice(5)} Change`, width: 10, outlineLevel: w > 0 ? 1 : 0, hidden: w > 0 });
      }
      plan.push({ type: 'week', span, k: 0 }); plan.push({ type: 'week', span, k: 1 });
      cols.push({ header: `Week ${w + 1} OVR Δ`, width: 12 }); cols.push({ header: `Week ${w + 1} Change`, width: 13 });
    }
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', xSplit: 2, ySplit: 1 }], properties: { outlineProperties: { summaryRight: true } } });
    ws.columns = cols;
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
    const hr = ws.getRow(1); hr.font = { bold: true }; hr.commit();
    for (const r of list) {
      const p = r.p, v = r.v || {};
      const vals = [
        p.id, p.name, r.best.pos, p.age, p.retirementYears ?? '', p.owner, p.clubName,
        p.listPrice ?? '', r.fv ? r.fv.fairValue : '', r.fv && p.listPrice != null ? Math.round((p.listPrice - r.fv.fairValue) * 100) / 100 : '',
        r.fv ? r.fv.basis + (r.fv.unreliable ? ' (thin)' : '') : '',
        ...(extra ? [v.joined ? day(v.joined) : '', v.firstProgressed ? day(v.firstProgressed) : 'not yet', v.joined ? Math.max(1, Math.ceil((Date.now() - v.joined) / 86400000)) : ''] : []),
        r.ovrBefore, p.overall, r.totO, r.tot6,
      ];
      for (const c of plan) {
        if (c.type === 'day') { const d = r.daily[c.i]; vals.push(d ? d[c.k] : '–'); }
        else { const ds = c.span.map(i => r.daily[i]).filter(Boolean); vals.push(ds.length ? ds.reduce((t, d) => t + d[c.k], 0) : '–'); }
      }
      const row = ws.addRow(vals);
      if (!extra && p.listPrice == null) row.hidden = true;
      row.commit();
    }
    ws.commit();
  };
  writeTab('All Players', rows, false);
  writeTab('First-Team Joiners', rows.filter(r => r.joiner), true);
  await wb.commit();
  // Fixed-name copy so there's one link that always opens the latest workbook.
  fs.mkdirSync(path.join(OUT, 'latest'), { recursive: true });
  fs.copyFileSync(file, path.join(OUT, 'latest', 'tracker_latest.xlsx'));
  console.log(`Wrote ${file}: ${rows.length.toLocaleString()} players, ${rows.filter(r => r.joiner).length} first-team joiners.`);
}

main().catch(e => { console.error(e); process.exit(1); });
