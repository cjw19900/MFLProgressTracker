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
    const sch = scheduleFor(state.season);
    if (sch && sch[date] && sch[date].training && Object.keys(changes).length < 200)
      console.warn(`  WARNING: ${date} is a scheduled training day but only ${Object.keys(changes).length} players changed — MFL may build its file before training; check the column labels.`);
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
function nonTeamDiagnostics(players, changes, clubs = rd('state/clubs.json', {})) {
  let n = 0, moved = 0; const by = {};
  for (const p of players.values()) if (p.clubId != null && p.clubDivision == null) {
    n++; const t = clubs[p.clubId] || 'type not looked up'; by[t] = by[t] || [0, 0]; by[t][0]++;
    if (changes[p.id]) { moved++; by[t][1]++; }
  }
  console.log(`  ${n.toLocaleString()} players in Arena/DC clubs (excluded), ${moved.toLocaleString()} of them changed stats`);
  console.log(`  by club type (players, changed): ${JSON.stringify(by)}`);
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
  // Contracts use their own season numbering (30 Nov 2026: export season 18 = contract season 28) and nearly
  // every contract is re-dated each season, so "this season" in contract numbering = the most common startSeason.
  const seasonNum = top.length && top[0][0] !== 'null' ? Number(top[0][0]) : null;
  console.log(`This season in contract numbering: ${seasonNum ?? 'unknown (checking all players in teams)'}`);
  state.contractSeason = seasonNum;
  // Contracts are re-dated every season, so startSeason can't pre-filter; the batched progression check does.
  const cands = inTeam.filter(p => !V[p.id]);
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
  // Safety net: a team contract dated before this season began is last season's, whatever the contract numbering said at the time
  // (the 8 Dec rollover run used the previous season's number, so ~2,900 players with Season 18 contracts were flagged as joiners).
  let downgraded = 0;
  for (const v of Object.values(V)) {
    if (v.s === 'N' && v.joined && v.joined < S0) { v.s = 'R'; v.why = 'team contract dated before this season started'; delete v.joined; downgraded++; }
  }
  if (downgraded) console.log(`Corrected ${downgraded} first-team verdicts: contract predates season start, so not a first-time joiner.`);

  // Stage 1: batched progressions ALL vs CURRENT_SEASON.
  const prior = {};
  for (let i = 0; i < cands.length && budget > 2; i += 1000) {
    const ids = cands.slice(i, i + 1000).map(p => p.id);
    const q = `playersIds=${ids.join(',')}`; // comma list: repeated playersIds= params are blocked by MFL's firewall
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
    const firstProgressed = null;
    if (prior[p.id]) {
      // Any attribute change before this season means he was already developing (in a team, or the DC).
      // Known gap: a Development Center graduate whose only earlier change was in the DC is treated as returning.
      V[p.id] = { s: 'R', why: 'progressed before this season' }; checked++; continue;
    }
    // Contract history (newest first). Any pre-season contract with a non-DC club = returning.
    let before = null, returning = false, joined = null, any = false, arena = false;
    for (let pg = 0; pg < 6 && budget > 0; pg++) {
      const r = await spend(`/events?playerId=${p.id}&type=players.contractSigned&limit=25${before ? `&beforeEventId=${before}` : ''}`);
      const items = r.items || [];
      for (const e of items) {
        any = true;
        const t = await clubType(e.data && e.data.club, clubs);
        if (t === 'ARENA' && e.date < S0) arena = true;
        if (NON_TEAM_TYPES.has(t)) continue;
        const sS = e.data && e.data.startSeason;
        const earlier = (seasonNum != null && sS != null ? sS < seasonNum : e.date < S0) || e.date < S0;
        if (earlier) { returning = true; break; }
        joined = joined == null ? e.date : Math.min(joined, e.date);
      }
      if (returning || items.length < 25) break;
      before = items[items.length - 1].id;
    }
    V[p.id] = returning
      ? { s: 'R', why: 'had a team contract before this season' }
      : { s: 'N', joined, firstProgressed, arena, arenaChecked: true, why: any ? 'first team contract this season' : 'no earlier contract found' };
    checked++;
    } catch (e) { if (e.blocked) { wr('state/firstteam.json', ft); throw e; } console.warn(`  player ${p.id}: ${e.message}`); }
  }
  // Backfill (Dec 2026): joiners checked before the Arena flag existed get their contract history re-read once.
  // Capped per run and saved as it goes: on 17 Dec a 12k-call backfill at 500ms hit repeated 429s on /events and timed out.
  let arenaBackfilled = 0; const arenaCap = Number(process.env.ARENA_BACKFILL_CAP || 2500); const p429 = M.problems.http429;
  for (const [id, v] of Object.entries(V)) {
    if (budget < 3 || arenaBackfilled >= arenaCap) break;
    if (M.problems.http429 - p429 >= 5) { console.warn('Arena backfill paused: MFL is rate-limiting /events.'); break; }
    if (arenaBackfilled && arenaBackfilled % 250 === 0) wr('state/firstteam.json', ft);
    if (v.s !== 'N' || v.arenaChecked) continue;
    try {
      const r = await spend(`/events?playerId=${id}&type=players.contractSigned&limit=25`);
      let arena = false;
      for (const e of r.items || []) if (e.date < S0 && (await clubType(e.data && e.data.club, clubs)) === 'ARENA') { arena = true; break; }
      v.arena = arena; v.arenaChecked = true; arenaBackfilled++;
    } catch (e) { if (e.blocked) { wr('state/firstteam.json', ft); throw e; } }
  }
  if (arenaBackfilled) console.log(`Arena flag backfilled for ${arenaBackfilled} joiners; ${Object.values(V).filter(v => v.s === 'N' && !v.arenaChecked).length} left.`);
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
  console.log(`API problems this run: ${JSON.stringify(M.problems)} over ${M.callCount()} calls at ${M.RATE_MS}ms/call`);
  wr('state/problems_log.json', [...rd('state/problems_log.json', []), { at: new Date().toISOString(), calls: M.callCount(), rateMs: M.RATE_MS, ...M.problems }].slice(-60));
  console.log(`First-team: checked ${checked} this run, ${nNew} joiners so far, ${remaining} still to check next run.`);
  ft.remaining = remaining;
  wr('state/firstteam.json', ft);
  return ft;
}

// ---------- Workbook ----------
// Season schedule (config/schedule-S<n>.json): a column dated D holds the previous evening's matches (D-1) plus
// that morning's training (D), because MFL builds the daily file at ~09:00 UTC.
function scheduleFor(season) {
  const f = path.join(__dirname, '..', 'config', `schedule-S${season}.json`);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')).days : null;
}
function midseasonWindow(season) {
  const f = path.join(__dirname, '..', 'config', `schedule-S${season}.json`);
  const w = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')).midseasonWindow : null;
  return w ? { ...w, t0: Date.parse(w.from + 'T00:00:00Z') } : null;
}
function dayLabel(sched, date) {
  if (!sched) return null;
  const prev = new Date(Date.parse(date + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
  const parts = [...((sched[prev] && sched[prev].matches) || [])];
  if (sched[date] && sched[date].training) parts.push('training');
  return parts.length ? parts.join(' + ') : '';
}
const fmtDay = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

async function writeWorkbook(players, clubs, state, baseline, ft) {
  const fvFile = process.env.FV_FILE || path.join(OUT, 'reports', 'fair_value.json');
  const fvData = fs.existsSync(fvFile) ? JSON.parse(fs.readFileSync(fvFile, 'utf8')) : null;
  const gridFile = path.join(path.dirname(fvFile), 'fv_model_grid.json');
  const fvGrid = fs.existsSync(gridFile) ? JSON.parse(fs.readFileSync(gridFile, 'utf8')).grid : null;
  const sched = scheduleFor(state.season);
  const msw = midseasonWindow(state.season);
  const allDays = state.days.slice().sort();
  const allFiles = allDays.map(d => rd(`seasons/S${state.season}/days/${d}.json`, { changes: {}, rostered: [] }));
  // Days with no progression (registrations, reward day, off days) get no column. Their (zero) change still counts in totals.
  const keep = allDays.map((d, i) => sched ? dayLabel(sched, d) !== '' : Object.keys(allFiles[i].changes).length > 0);
  const days = allDays.filter((d, i) => keep[i]);
  const dayFiles = allFiles.filter((f, i) => keep[i]);
  const hiddenDays = allDays.filter((d, i) => !keep[i]);
  const labels = days.map(d => dayLabel(sched, d));
  // Evening match snapshots (scripts/evening-update.js): seasons/S<n>/evening/<date>.json = six-stat gains between that
  // day's 09:00 build and the evening run (i.e. that evening's matches). When one exists for D-1, column D is split into
  // "D-1 · matches" and "D · training"; otherwise column D stays combined.
  const prevDay = d => new Date(Date.parse(d + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
  const evOf = d => rd(`seasons/S${state.season}/evening/${prevDay(d)}.json`, null);
  const evAll = allDays.map(evOf);
  // No match that evening (e.g. 30-31 Dec): no separate column; the handful of stray gains stay in the next training column.
  const evCols = days.map(d => (sched && !((sched[prevDay(d)] || {}).matches || []).length) ? null : evOf(d));
  const matchLabel = d => { const m = sched && sched[prevDay(d)] && sched[prevDay(d)].matches; return m && m.length ? m.join(' + ') : 'matches'; };
  const rosterSets = dayFiles.map(f => new Set(f.rostered));
  // Tonight: an evening snapshot taken after the latest build (no next-morning column yet) gets a provisional column
  // at the end, so the evening run can republish the whole workbook. Next morning it becomes a normal "(evening)" column.
  const lastDay = allDays[allDays.length - 1];
  const tonightRaw = lastDay ? rd(`seasons/S${state.season}/evening/${lastDay}.json`, null) : null;
  const tonight = tonightRaw && days[days.length - 1] === lastDay ? tonightRaw : null;
  const tonightIdx = days.length - 1;
  const tg = id => (tonight && tonight.gains[id]) || 0;
  // Evening rebuild: owner and listed price as of the evening run (live API), not the 09:00 export.
  if (tonight && tonight.listings) for (const p of players.values()) {
    if (!isTeam(p)) continue;
    p.listPrice = tonight.listings[p.id] ?? null;
    if (tonight.owners && tonight.owners[p.id]) p.owner = tonight.owners[p.id];
  }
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
    const fwdYears = FV.currentRetireBucket(p.retirementYears);
    const fv = fvData ? FV.lookupWithModel(fvData.table, fvGrid, { ovr: best.ovr, age: p.age, pos: M.pooled(best.pos), fwdYears }) : null;
    let tot6 = 0, totO = 0;
    const daily = days.map((d, i) => {
      if (!rosterSets[i].has(p.id)) return null;
      const c = dayFiles[i].changes[p.id] || [0, 0];
      tot6 += c[1]; totO += c[0];
      return c;
    });
    if (tonight && daily[tonightIdx]) tot6 += tg(p.id);
    const b = baseline[p.id];
    const v = V[p.id];
    rows.push({
      p, best, fv, daily, tot6, totO, ovrBefore: b ? b[0] : p.overall, v,
      joiner: v && v.s === 'N',
      mid: !!(msw && v && v.s === 'N' && v.joined && v.joined >= msw.t0), // first-ever league team came in/after the mid-season window
    });
  }
  rows.sort((a, b) => b.tot6 - a.tot6 || b.totO - a.totO);

  // ---- Personal training day (fresh-to-game players) ----
  // A fresh player's day 1 = the first scheduled training day on which he is in a league team (not season day 1).
  // A column dated D holds the morning training of D, so "in a team on D's file" = he trained that morning.
  const trainIdx = allDays.map((d, i) => i).filter(i => sched ? !!(sched[allDays[i]] && sched[allDays[i]].training) : Object.keys(allFiles[i].changes).length > 200);
  const trainSets = trainIdx.map(i => new Set(allFiles[i].rostered));
  const sigOf = n => n == null ? null : n === 1 ? 'DAY 1 – exceptional' : n <= 3 ? `Day ${n} – strong` : n <= 10 ? `Day ${n} – good` : `Day ${n} – late`;
  for (const r of rows) {
    if (!r.joiner) continue;
    let n = 0, firstDate = null, gainN = null, gainDate = null;
    trainIdx.forEach((i, k) => {
      const ev = evAll[i], mg = ev && ev.gains[r.p.id] || 0;
      // A match gain on the evening before this column belongs to the player's previous personal training day.
      if (gainN == null && mg > 0 && n >= 1) { gainN = n; gainDate = prevDay(allDays[i]); }
      if (!trainSets[k].has(r.p.id)) return;
      n++;
      if (n === 1) firstDate = allDays[i];
      const c = allFiles[i].changes[r.p.id];
      if (gainN == null && c && c[1] - mg > 0) { gainN = n; gainDate = allDays[i]; }
      // Joined after the morning build but played that evening: count the match as day 1 of his own.
      if (gainN == null && mg > 0 && n === 1) { gainN = 1; gainDate = prevDay(allDays[i]); }
    });
    if (gainN == null && n >= 1 && tg(r.p.id) > 0) { gainN = n; gainDate = lastDay; }
    r.pt = { n, firstDate, gainN, gainDate };
    r.signal = gainN != null ? sigOf(gainN) : n === 0 ? 'Waiting for first training day' : n <= 3 ? `No gain yet (day ${n})` : `No gain yet (${n} days)`;
    const o = r.p.overall % 10;
    r.tier = o === 4 ? 'x4: tier-break ahead – next +1 OVR can take far longer' : o === 3 ? 'x3: historically ~0.8 pts slower' : '';
    r.early = gainN != null && gainN <= 3;
    r.alert = r.early
      ? (r.p.listPrice == null ? 'Early gainer – not listed' : !r.fv ? `Early gainer – listed $${r.p.listPrice}, no Fair Value` : r.p.listPrice <= r.fv.fairValue ? `BUY CHECK – listed $${r.p.listPrice} at/below FV $${r.fv.fairValue}` : `Early gainer – listed $${r.p.listPrice} vs FV $${r.fv.fairValue}`)
      : '';
  }

  const date = days.length ? days[days.length - 1] : day(Date.now());
  const file = path.join(OUT, `seasons/S${state.season}/tracker_${date}.xlsx`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: file, useStyles: true });

  const notes = wb.addWorksheet('Notes');
  [
    ['Season', `${state.season} (season start ${state.seasonStart ? new Date(state.seasonStart).toISOString().slice(0, 16) : 'unknown'}; baseline build ${new Date(state.baselineGeneratedAt).toISOString().slice(0, 16)})`],
    ['Days tracked', days.join(', ') || 'none yet'],
    ['Daily columns', `Each column dated D = matches on the evening of D-1 + training on the morning of D (MFL builds its file ~09:00 UTC). Labels come from the season schedule${sched ? '' : ' (none loaded for this season)'}. Cup and playoff matches only apply to clubs still in them. "–" = not in a team that day.`],
    ['Days without a column', hiddenDays.length ? `${hiddenDays.join(', ')} (no training or match — e.g. registrations, reward day).` : 'none'],
    ['Evening split', 'When an evening match snapshot exists, that night\'s match gains get their own "(evening) · Change" column dated the match day, and the next morning\'s column shows training only. OVR Δ stays on the morning column (it includes the match). Nights without a snapshot stay combined ("MD + training"). Totals are the same either way.'],
    ['Total Change', 'Sum of the six attribute changes (PAC+SHO+PAS+DRI+DEF+PHY) only — OVR change is shown separately and is not added in.'],
    ['Rows', 'Players in a league team (clubs with a division; Arena and Development Center clubs excluded). All Players tab: unlisted players are hidden rows by default — unhide all rows to see everyone. First-Team Joiners tab shows everyone.'],
    ['Mid-season first timers', msw ? `Players whose first-ever league team contract is dated ${msw.from} or later (mid-season window ${msw.from} to ${msw.to}). Same first-timer test as First-Team Joiners: no stat gain and no league contract before this season. Their training day 1 is their own, so signals compare like for like with players who started on 16 Dec.` : 'No window set for this season.'],
    ['Personal training day', 'Fresh-to-game players: day 1 = the first scheduled training day on which the player is in a league team (a column dated D = training on the morning of D, so run after ~09:30 UK). First Gain On Training Day # counts his own training days. Signal: day 1 exceptional, days 2-3 strong, days 4-10 good, later = late. Gains in a column include the previous evening\'s match, so a day-1 gain could rarely be a match gain. Early Gainers tab = gain on training days 1-3 and currently listed; BUY CHECK = listed at or below Fair Value. Tier Note flags OVR ending in 4 (tier break) or 3.'],
    ['Fair Value', fvData ? `From sales report ${fvData.meta.from} to ${fvData.meta.to} (stats at sale, recency weighted). Retiring players valued by years left as shown (3 priced as 2), not age. Where the table has too few sales (mostly OVR 80+), basis \'model\' = a smooth model over all sales (less certain). Fair Value Range = where half of real sales land (25th–75th percentile in a Dec 2026 backtest: FV was unbiased, median error ~22%). Sales via accepted offers ran ~25% below fixed-price buys of the same group.` : 'No sales report yet — run the Sales Report workflow first.'],
    ['First-team joiners', ft.apiBlocked ? 'NOT UPDATED this run: the MFL API blocked the request (token needed). Tab shows joiners confirmed so far.' : `In a real league team for the first time this season (no earlier league contract, no team progression before season start). ${ft.remaining ? ft.remaining + ' players still waiting to be checked (next run).' : 'All candidates checked.'}`],
  ].forEach(r => notes.addRow(r).commit());
  notes.commit();

  const writeTab = (name, list, extra) => {
    const fixed = [
      ['ID', 10], ['Name', 24], ['OVR', 7], ['Position', 9], ['Age', 6], ['Retire yrs', 10], ['Owner', 20], ['Club', 22],
      ['Listed Price', 12], ['Fair Value', 11], ['Fair Value Range', 14], ['Listed − FV', 12], ['FV basis', 10],
      ...(extra ? [['Joined First Team On', 18], ['Previously In Arena', 11], ['First Training Day', 16], ['Training Days So Far', 14], ['First Gain On Training Day #', 14], ['First Gain Date', 14], ['Signal', 26], ['Tier Note', 34], ['Alert', 40]] : []),
      ['Stat Pts To Next OVR', 11], ['OVR Before', 11], ['Total OVR Δ', 11], ['Total Change (6 stats)', 20],
    ];
    const cols = fixed.map(([h, w]) => ({ header: h, width: w }));
    // Day columns: week 1 visible; later weeks grouped (collapsed) with a visible weekly total after each week.
    const plan = [];
    for (let w = 0; w * 7 < days.length; w++) {
      const span = days.slice(w * 7, w * 7 + 7).map((d, j) => w * 7 + j);
      for (const i of span) {
        const hid = { outlineLevel: w > 0 ? 1 : 0, hidden: w > 0 };
        if (evCols[i]) {
          plan.push({ type: 'match', i });
          cols.push({ header: `${fmtDay(prevDay(days[i]))} · ${matchLabel(days[i])} (evening) · Change`, width: 14, ...hid });
        }
        plan.push({ type: 'day', i, k: 1 }); // daily OVR Δ columns dropped (Chris, 21 Dec): OVR shown at the start and in weekly totals only
        const tag = evCols[i] ? (sched && sched[days[i]] && sched[days[i]].training ? ' · training' : '') : (labels[i] ? ` · ${labels[i]}` : '');
        cols.push({ header: `${fmtDay(days[i])}${tag} · Change`, width: 14, outlineLevel: w > 0 ? 1 : 0, hidden: w > 0 });
        if (tonight && i === tonightIdx) {
          plan.push({ type: 'tonight' });
          const m = sched && sched[lastDay] && sched[lastDay].matches;
          cols.push({ header: `${fmtDay(lastDay)} · ${m && m.length ? m.join(' + ') : 'matches'} (evening, provisional) · Change`, width: 16 });
        }
      }
      plan.push({ type: 'week', span, k: 0 }); plan.push({ type: 'week', span, k: 1 });
      cols.push({ header: `Week ${w + 1} OVR Δ`, width: 12 }); cols.push({ header: `Week ${w + 1} Change`, width: 13 });
    }
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', xSplit: 3, ySplit: 1 }], properties: { outlineProperties: { summaryRight: true } } });
    ws.columns = cols;
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
    const hr = ws.getRow(1); hr.font = { bold: true }; hr.alignment = { wrapText: true, vertical: 'top' }; hr.height = 48; hr.commit();
    for (const r of list) {
      const p = r.p, v = r.v || {};
      const vals = [
        p.id, p.name, p.overall, r.best.pos, p.age, p.retirementYears ?? '', p.owner, p.clubName,
        p.listPrice ?? '', r.fv ? r.fv.fairValue : '', (rg => rg ? `$${rg[0]}–$${rg[1]}` : '')(r.fv && FV.range(r.fv.fairValue, r.best.ovr, r.fv.basis)), r.fv && p.listPrice != null ? Math.round((p.listPrice - r.fv.fairValue) * 100) / 100 : '',
        r.fv ? r.fv.basis + (r.fv.unreliable ? ' (thin)' : '') : '',
        ...(extra ? [v.joined ? day(v.joined) : '', v.arena ? 'YES' : v.arenaChecked ? '' : '?', r.pt.firstDate || 'not yet', r.pt.n, r.pt.gainN ?? 'not yet', r.pt.gainDate || 'not yet', r.signal, r.tier, r.alert] : []),
        M.pointsToNextOvr(r.best.pos, p) ?? '', r.ovrBefore, r.totO, r.tot6,
      ];
      for (const c of plan) {
        if (c.type === 'match') { const d = r.daily[c.i]; vals.push(d ? (evCols[c.i].gains[p.id] || 0) : '–'); }
        else if (c.type === 'day') { const d = r.daily[c.i]; vals.push(d ? (c.k === 1 && evCols[c.i] ? d[1] - (evCols[c.i].gains[p.id] || 0) : d[c.k]) : '–'); }
        else if (c.type === 'tonight') vals.push(r.daily[tonightIdx] ? tg(p.id) : '–');
        else { const ds = c.span.map(i => r.daily[i]).filter(Boolean); vals.push(ds.length ? ds.reduce((t, d) => t + d[c.k], 0) + (c.k === 1 && tonight && c.span.includes(tonightIdx) && r.daily[tonightIdx] ? tg(p.id) : 0) : '–'); }
      }
      const row = ws.addRow(vals);
      if (!extra && p.listPrice == null) row.hidden = true;
      row.commit();
    }
    ws.commit();
  };
  writeTab('All Players', rows, false);
  writeTab('First-Team Joiners', rows.filter(r => r.joiner), true);
  // Same columns, only players whose first-ever league team came in the mid-season window or later. They stay in the tab above too.
  if (msw && Date.now() >= msw.t0) writeTab('Mid-Season First Timers', rows.filter(r => r.mid), true);
  // Tab 3: early gainers (personal training days 1-3) currently listed on the market, best signal first.
  {
    const eg = rows.filter(r => r.early && r.p.listPrice != null).sort((a, b) => a.pt.gainN - b.pt.gainN || ratio(a) - ratio(b) || a.p.age - b.p.age);
    function ratio(r) { return r.fv && r.fv.fairValue ? r.p.listPrice / r.fv.fairValue : 1e9; } // best price vs Fair Value first; no FV last
    const ws = wb.addWorksheet('Early Gainers (Listed)', { views: [{ state: 'frozen', xSplit: 3, ySplit: 1 }] });
    ws.columns = [['ID', 10], ['Name', 24], ['OVR', 7], ['Position', 9], ['Age', 6], ['Owner', 20], ['Club', 22], ['Listed Price', 12], ['Fair Value', 11], ['Listed ÷ FV', 11],
      ['First Gain On Training Day #', 14], ['First Gain Date', 14], ['Signal', 22], ['Tier Note', 34], ['Alert', 44]].map(([header, width]) => ({ header, width }));
    ws.getRow(1).font = { bold: true }; ws.getRow(1).alignment = { wrapText: true, vertical: 'top' }; ws.getRow(1).height = 48; ws.getRow(1).commit();
    if (!eg.length) ws.addRow(['No early gainers listed yet — first training day is 16 Dec. Players whose first gain comes on their training day 1–3 and who are listed will appear here.']).commit();
    for (const r of eg) ws.addRow([r.p.id, r.p.name, r.p.overall, r.best.pos, r.p.age, r.p.owner, r.p.clubName, r.p.listPrice, r.fv ? r.fv.fairValue : '', r.fv && r.fv.fairValue ? Math.round(r.p.listPrice / r.fv.fairValue * 100) / 100 : '', r.pt.gainN, r.pt.gainDate, r.signal, r.tier, r.alert]).commit();
    ws.commit();
  }
  await wb.commit();
  // Fixed-name copy so there's one link that always opens the latest workbook.
  fs.mkdirSync(path.join(OUT, 'latest'), { recursive: true });
  fs.copyFileSync(file, path.join(OUT, 'latest', 'tracker_latest.xlsx'));
  console.log(`Wrote ${file}: ${rows.length.toLocaleString()} players, ${rows.filter(r => r.joiner).length} first-team joiners, ${rows.filter(r => r.mid).length} of them mid-season first timers.`);

  // Compact data for the web dashboard (dashboard/index.html): fresh-to-game players, everyone listed, and the
  // owners in DASH_OWNERS. Daily values = six-stat change per column (evening match columns separate), null = not in a team.
  {
    const owners = new Set((process.env.DASH_OWNERS || 'Sekret').split(',').map(x => x.trim()));
    const colsD = [];
    days.forEach((d, i) => {
      if (evCols[i]) colsD.push({ label: `${fmtDay(prevDay(d))} ${matchLabel(d)}`, kind: 'm', i });
      colsD.push({ label: evCols[i] ? `${fmtDay(d)} training` : `${fmtDay(d)}${labels[i] ? ' ' + labels[i] : ''}`, kind: 't', i });
    });
    if (tonight) colsD.push({ label: `${fmtDay(lastDay)} evening (provisional)`, kind: 'n', i: tonightIdx });
    const val = (r, c) => {
      const dd = r.daily[c.i]; if (!dd) return null;
      if (c.kind === 'm') return evCols[c.i].gains[r.p.id] || 0;
      if (c.kind === 'n') return tg(r.p.id);
      return evCols[c.i] ? dd[1] - (evCols[c.i].gains[r.p.id] || 0) : dd[1];
    };
    const pick = rows.filter(r => r.joiner || r.p.listPrice != null || owners.has(r.p.owner));
    const out = pick.map(r => {
      const rg = r.fv && FV.range(r.fv.fairValue, r.best.ovr, r.fv.basis);
      const o = { id: r.p.id, n: r.p.name, o: r.p.overall, ob: r.ovrBefore, p: r.best.pos, a: r.p.age, ry: r.p.retirementYears ?? null,
        ow: r.p.owner, c: r.p.clubName, l: r.p.listPrice ?? null, fv: r.fv ? r.fv.fairValue : null, lo: rg ? rg[0] : null, hi: rg ? rg[1] : null,
        b: r.fv ? r.fv.basis : null, nx: M.pointsToNextOvr(r.best.pos, r.p), t6: r.tot6, to: r.totO, d: colsD.map(c => val(r, c)) };
      if (r.joiner) Object.assign(o, { f: 1, ms: r.mid ? 1 : 0, j: r.v.joined ? day(r.v.joined) : null, pd: r.pt.n, g: r.pt.gainN, gd: r.pt.gainDate, sg: r.signal, ar: r.v && r.v.arena ? 1 : 0 });
      return o;
    });
    fs.writeFileSync(path.join(OUT, 'latest', 'dashboard.json'), JSON.stringify({ generatedAt: Date.now(), season: state.season, cols: colsD.map(c => c.label), owners: [...owners], rows: out }));
    console.log(`Dashboard data: ${out.length.toLocaleString()} players.`);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
