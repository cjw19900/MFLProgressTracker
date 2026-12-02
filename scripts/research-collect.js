// Phase 1 progression research — collect historical data for a stratified sample of players.
// Per player: full experience history (every dated attribute change, tagged TRAINING / MATCH / DEVELOPMENT_CENTER /
// NEW_AGE / INITIAL), last ~50 match stat lines (position, minutes, rating, own and opponent division, competition),
// contract history, and today's MFL observations (training fit, match fit, tiredness). Resumable: each run carries
// on where the last stopped until the whole sample is done.
//
// Output (OUT_DIR = api-research checkout): research/sample.json, research/parts/part-<n>.ndjson.gz, research/progress.json
// env: OUT_DIR, SAMPLE_SIZE (6000), TIME_BUDGET_MIN (300), MFL_API_TOKEN, MFL_RATE_MS (1000)
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const M = require('./lib/mfl');

const OUT = path.resolve(process.env.OUT_DIR || 'out');
const R = path.join(OUT, 'research');
const SAMPLE_SIZE = Number(process.env.SAMPLE_SIZE || 6000);
const BUDGET = Number(process.env.TIME_BUDGET_MIN || 300) * 60000;
const t0 = Date.now();
const rd = (f, d) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : d);

// deterministic shuffle so the sample is reproducible
function rng(seed) { return () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; }; }

async function buildSample() {
  const man = await M.getManifest('active');
  const players = await M.downloadExport(man.url);
  const ageBand = a => (a <= 20 ? '≤20' : a <= 23 ? '21-23' : a <= 26 ? '24-26' : a <= 29 ? '27-29' : a <= 32 ? '30-32' : '33+');
  const ovrBand = o => (o < 50 ? '<50' : o < 60 ? '50s' : o < 70 ? '60s' : o < 80 ? '70s' : '80+');
  const cells = new Map();
  for (const p of players.values()) {
    const inTeam = p.clubId != null && p.clubDivision != null;
    const k = `${inTeam ? 'team' : 'noteam'}|${ageBand(p.age)}|${ovrBand(p.overall)}`;
    if (!cells.has(k)) cells.set(k, []);
    cells.get(k).push(p);
  }
  // 85% from league-team players spread evenly across age x OVR cells, 15% control group without a team
  const r = rng(20261202), pick = [];
  const teamCells = [...cells.entries()].filter(([k]) => k.startsWith('team'));
  const noTeam = [...cells.entries()].filter(([k]) => k.startsWith('noteam')).flatMap(([, v]) => v);
  const perCell = Math.ceil((SAMPLE_SIZE * 0.85) / teamCells.length);
  for (const [, list] of teamCells) {
    const l = list.slice().sort(() => r() - 0.5);
    pick.push(...l.slice(0, perCell));
  }
  pick.push(...noTeam.sort(() => r() - 0.5).slice(0, Math.round(SAMPLE_SIZE * 0.15)));
  const sample = pick.map(p => ({ id: p.id, age: p.age, ovr: p.overall, pos: p.positions, ry: p.retirementYears, energy: p.energy,
    clubId: p.clubId, division: p.clubDivision, owner: p.owner, stats: [p.pace, p.shooting, p.passing, p.dribbling, p.defense, p.physical, p.goalkeeping] }));
  return { createdAt: new Date().toISOString(), exportSeason: man.season, exportGeneratedAt: man.generatedAt, size: sample.length,
    cells: Object.fromEntries([...cells].map(([k, v]) => [k, v.length])), players: sample };
}

const REASON = { INITIAL: 'I', TRAINING: 'T', MATCH: 'M', DEVELOPMENT_CENTER: 'D', NEW_AGE: 'A' };
const compactHistory = h => h.sort((a, b) => a.date - b.date).map(e => [Math.round(e.date / 1000), REASON[e.reasonType] || e.reasonType, e.values]);
const compactMatch = (m, clubId) => {
  const x = m.match || {}, s = m.stats || {};
  const home = x.homeSquad && x.homeSquad.club, away = x.awaySquad && x.awaySquad.club;
  const own = m.side === 'home' ? home : away, opp = m.side === 'home' ? away : home;
  return [Math.round((x.startDate || 0) / 1000), x.type, x.competition && x.competition.withXp ? 1 : 0, own && own.division, opp && opp.division,
    s.position, s.time, s.rating, m.side === 'home' ? x.homeScore : x.awayScore, m.side === 'home' ? x.awayScore : x.homeScore, own && own.id];
};

(async () => {
  fs.mkdirSync(path.join(R, 'parts'), { recursive: true });
  let sample = rd(path.join(R, 'sample.json'), null);
  if (!sample) {
    console.log('Building stratified sample from today\'s players export...');
    sample = await buildSample();
    fs.writeFileSync(path.join(R, 'sample.json'), JSON.stringify(sample));
    console.log(`Sample: ${sample.size} players`);
  }
  const prog = rd(path.join(R, 'progress.json'), { done: 0, parts: 0, errors: 0 });
  if (prog.done >= sample.players.length) { console.log('Phase 1 collection already complete.'); return; }
  const lines = [];
  const flush = () => {
    if (!lines.length) return;
    fs.writeFileSync(path.join(R, 'parts', `part-${String(prog.parts).padStart(3, '0')}.ndjson.gz`), zlib.gzipSync(lines.join('\n')));
    prog.parts++; lines.length = 0;
    fs.writeFileSync(path.join(R, 'progress.json'), JSON.stringify(prog));
  };
  for (let i = prog.done; i < sample.players.length; i++) {
    if (Date.now() - t0 > BUDGET) { console.log('Time budget reached — the next run carries on.'); break; }
    const p = sample.players[i];
    const rec = { id: p.id };
    try {
      rec.h = compactHistory(await M.api(`/players/${p.id}/experiences/history`));
      const ms = [];
      let before = null;
      for (let pg = 0; pg < 2; pg++) {
        const page = await M.api(`/players/${p.id}/matches/stats?limit=25${before ? `&beforeId=${before}` : ''}`);
        if (!Array.isArray(page) || !page.length) break;
        ms.push(...page.map(m => compactMatch(m)));
        if (page.length < 25) break;
        before = page[page.length - 1].id;
      }
      rec.m = ms;
      const ev = await M.api(`/events?playerId=${p.id}&type=players.contractSigned,players.contractRenewed,players.contractEnded&limit=25`);
      rec.c = (ev.items || []).map(e => [Math.round(e.date / 1000), e.type.replace('players.contract', ''), e.data && e.data.club, e.data && e.data.revenueShare, e.data && e.data.startSeason]);
      rec.o = await M.api(`/players/${p.id}/observations`);
    } catch (e) {
      prog.errors++; rec.err = e.message.slice(0, 120);
      if (e.blocked) { console.warn('Blocked by MFL — stopping this run.'); lines.push(JSON.stringify(rec)); prog.done = i + 1; break; }
    }
    lines.push(JSON.stringify(rec));
    prog.done = i + 1;
    if (lines.length >= 250) { flush(); console.log(`  ${prog.done}/${sample.players.length} players · ${M.callCount()} calls · ${Math.round((Date.now() - t0) / 60000)} min`); }
  }
  flush();
  console.log(`Done this run: ${prog.done}/${sample.players.length} players, ${prog.errors} errors, ${M.callCount()} API calls.`);
})().catch(e => { console.error(e); process.exit(1); });
