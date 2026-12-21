// One-off: every active player owned by OWNER (name or wallet) from the latest export, plus experience history
// for those in or recently in teams (for progression rates). Writes OUT (json).
'use strict';
const fs = require('fs'); const M = require('../scripts/lib/mfl');
(async () => {
  const owner = process.env.OWNER, out = process.env.OUT;
  const m = await M.getManifest('active');
  const b = [m, ...(m.previous || [])].filter(x => x.trigger !== 'MANUAL').sort((a, c) => c.generatedAt - a.generatedAt)[0];
  const players = await M.downloadExport(b.url);
  const mine = [...players.values()].filter(p => p.owner === owner);
  console.log(`${mine.length} players owned by ${owner}`);
  const hist = {};
  for (const p of mine) {
    try { hist[p.id] = await M.api(`/players/${p.id}/experiences/history`); } catch (e) { console.warn(p.id, e.message); }
  }
  fs.writeFileSync(out, JSON.stringify({ generatedAt: b.generatedAt, players: mine, hist }));
  console.log(`history for ${Object.keys(hist).length}`);
})().catch(e => { console.error(e); process.exit(1); });
