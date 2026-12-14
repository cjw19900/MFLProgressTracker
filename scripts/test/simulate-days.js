// Dry run of the first training days, against a COPY of the tracker state (never published).
// Takes the latest real export, fakes training builds for 16 and 17 Dec with random +1 stat gains
// (10% of team players per day, plus every listed first-team joiner on day 1 / unlisted ones with even ID on day 2),
// then runs the normal daily tracker so every tab, column and the Early Gainers alert path is exercised.
const M = require('../lib/mfl');
const STATS = ['pace', 'shooting', 'passing', 'dribbling', 'defense', 'physical'];
const realManifest = M.getManifest, realDownload = M.downloadExport;
const fs = require('fs'), path = require('path');
const OUT = process.env.OUT_DIR;
const ft = JSON.parse(fs.readFileSync(path.join(OUT, 'state/firstteam.json'), 'utf8')).verdicts;
let base = null, fakes = [];
M.getManifest = async which => {
  const m = await realManifest(which);
  const all = [m, ...(m.previous || [])].filter(b => b.trigger !== 'MANUAL').sort((a, b) => a.generatedAt - b.generatedAt);
  const last = all[all.length - 1];
  fakes = ['2026-12-16', '2026-12-17'].map((d, k) => ({ ...last, url: `FAKE:${k}`, generatedAt: Date.parse(d + 'T09:00:00Z'), trigger: 'SIMULATED' }));
  base = last;
  return { ...m, previous: [...(m.previous || []), ...fakes] };
};
let cum = null;
M.downloadExport = async url => {
  if (!url.startsWith('FAKE:')) return realDownload(url);
  const k = Number(url.slice(5));
  if (!cum) cum = await realDownload(base.url);
  let n = 0;
  for (const p of cum.values()) {
    if (p.clubId == null || p.clubDivision == null) continue;
    const v = ft[p.id], joiner = v && v.s === 'N';
    const force = joiner && (k === 0 ? p.listPrice != null : p.id % 2 === 0 && p.listPrice == null);
    if (force || Math.random() < 0.10) { p[STATS[(p.id + k) % 6]] += 1; n++; }
  }
  console.log(`[SIMULATION] fake build ${url}: +1 to ${n} players`);
  return new Map([...cum].map(([id, p]) => [id, { ...p }]));
};
require('../daily-tracker.js');
