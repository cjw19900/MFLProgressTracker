// One-off (30 Dec 2026): training facilities (and anything else the club endpoints return) for sampled clubs
// whose players progress fastest / slowest / in the middle this season. Raw JSON to OUT.
'use strict';
const fs = require('fs'); const M = require('../scripts/lib/mfl');
(async () => {
  const sel = JSON.parse(fs.readFileSync(__dirname + '/club_sample.json', 'utf8'));
  const m = await M.getManifest('active');
  const b = [m, ...(m.previous || [])].filter(x => x.trigger !== 'MANUAL').sort((a, c) => c.generatedAt - a.generatedAt)[0];
  const byName = {};
  for (const p of (await M.downloadExport(b.url)).values()) if (p.clubId != null && p.clubName) byName[p.clubName] = p.clubId;
  const out = {};
  for (const [grp, names] of Object.entries(sel)) for (const name of names) {
    const id = byName[name]; if (id == null) continue;
    const rec = { grp, name, id };
    for (const [k, url] of [['facilities', `/clubs/${id}/training/facilities`], ['club', `/clubs/${id}`]]) {
      try { rec[k] = await M.api(url); } catch (e) { rec[k] = { error: e.status || e.message.slice(0, 120) }; }
    }
    out[id] = rec;
  }
  fs.mkdirSync('out', { recursive: true }); fs.writeFileSync('out/club_facilities.json', JSON.stringify(out));
  console.log(Object.keys(out).length, 'clubs', JSON.stringify(Object.values(out)[0]).slice(0, 600));
})().catch(e => { console.error(e); process.exit(1); });
