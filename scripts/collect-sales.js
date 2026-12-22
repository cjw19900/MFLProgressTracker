// Collect the last N days of player sales with each player's stats AT THE TIME OF SALE, using the fast method:
// stats at sale = current stats (from the sales feed) minus the progression since the sale (/players/progressions
// with minDate, batched per training day). Writes the same per-sale rows format as the browser run, which
// build-fair-value.js turns into fair_value.json + the sales report.
//
// env: DAYS (120), OUT (output rows file), MFL_API_TOKEN, FEED_BUDGET_MIN (optional: stop paging the feed after N minutes)
'use strict';
const fs = require('fs');
const M = require('./lib/mfl');

const DAYS = Number(process.env.DAYS || 120);
const OUT = process.env.OUT || 'sales_rows.json';
const DAY = 86400000, BUCKET_OFFSET = 9 * 3600000 + 300000; // training-day buckets start 09:05 UTC
const bucketOf = ts => Math.floor((ts - BUCKET_OFFSET) / DAY) * DAY + BUCKET_OFFSET;
const STATS = ['pace', 'shooting', 'passing', 'dribbling', 'defense', 'physical', 'goalkeeping'];

(async () => {
  const t0 = Date.now(), now = Date.now(), cutoff = now - DAYS * DAY;
  // 1) sales feed
  const sales = [], seen = new Set();
  let before = null, pages = 0;
  for (;;) {
    const page = await M.api(`/listings/feed?assetType=PLAYER&limit=25${before ? `&beforeListingId=${before}` : ''}`);
    pages++;
    if (!Array.isArray(page) || !page.length) break;
    let fresh = 0, oldest = Infinity;
    for (const l of page) {
      if (seen.has(l.id)) continue;
      seen.add(l.id); fresh++;
      oldest = Math.min(oldest, l.purchaseDateTime || Infinity);
      if (l.status !== 'BOUGHT' || !l.player || !l.purchaseDateTime || l.purchaseDateTime < cutoff) continue;
      const m = l.player.metadata || {};
      sales.push({ ts: l.purchaseDateTime, price: Number(l.price), type: l.type === 'OFFER' ? 'O' : 'S', pid: l.player.id,
        pos: (m.positions || []).join('|'), age: m.age, ry: m.retirementYears ?? null, s: STATS.map(k => m[k]) });
    }
    if (pages % 100 === 0) console.log(`  feed page ${pages}: ${sales.length} sales`);
    if (!fresh || oldest < cutoff) break;
    if (process.env.FEED_BUDGET_MIN && Date.now() - t0 > Number(process.env.FEED_BUDGET_MIN) * 60000) { console.log(`Feed time budget reached at page ${pages}; oldest sale ${new Date(oldest).toISOString()}`); break; }
    before = page[page.length - 1].id;
  }
  console.log(`Feed: ${sales.length} sales in ${pages} pages`);

  // 2) rollover dates (everyone ages at the rollover), deduped by day
  const rollDays = new Map();
  for (const pid of [112531, 169130, 289199]) {
    const h = await M.api(`/players/${pid}/experiences/history`);
    for (const e of h) if (e.reasonType === 'NEW_AGE') {
      const d = new Date(e.date).toISOString().slice(0, 10);
      rollDays.set(d, Math.min(rollDays.get(d) ?? Infinity, e.date));
    }
  }
  const rolls = [...rollDays.values()].sort((a, b) => a - b);
  console.log(`Rollovers: ${[...rollDays.keys()].sort().slice(-4).join(', ')} …`);

  // 3) progression since each sale's training-day bucket
  const byBucket = new Map();
  for (const s of sales) { const b = bucketOf(s.ts); if (!byBucket.has(b)) byBucket.set(b, new Set()); byBucket.get(b).add(s.pid); }
  const chg = new Map();
  for (const [b, set] of byBucket) {
    const ids = [...set];
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      const r = await M.api(`/players/progressions?playersIds=${part.join(',')}&minDate=${b}`);
      for (const id of part) chg.set(`${b}:${id}`, (r && r[id]) || {});
    }
  }
  console.log(`Progressions: ${byBucket.size} day buckets`);

  // 4) rows: [tsSec, price, type, pid, positions, ageAtSale, pace..goalkeeping, retireRawAtSale]
  const rows = [];
  for (const s of sales) {
    const c = chg.get(`${bucketOf(s.ts)}:${s.pid}`);
    if (!c) continue;
    const since = rolls.filter(r => r > s.ts).length;
    rows.push([Math.round(s.ts / 1000), s.price, s.type, s.pid, s.pos, s.age - since,
      ...s.s.map((v, i) => (v == null ? null : v - (c[STATS[i]] || 0))), s.ry == null ? null : s.ry + since]);
  }
  const meta = { generatedAt: new Date(now).toISOString(), method: 'progressions-since-sale (GitHub)', from: new Date(cutoff).toISOString().slice(0, 10),
    to: new Date(now).toISOString().slice(0, 10), sales: sales.length, rows: rows.length, rollovers: rolls.map(r => new Date(r).toISOString()),
    calls: M.callCount(), minutes: Math.round((Date.now() - t0) / 60000) };
  fs.writeFileSync(OUT, JSON.stringify({ meta, rows }));
  console.log(JSON.stringify(meta));
})().catch(e => { console.error(e); process.exit(1); });
