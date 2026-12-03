"""Build analysis tables from the Phase 1 research collection.

Outputs (pickled pandas DataFrames in /home/claude/analysis/):
  events.pkl   one row per T/M/D progression event: pid, ts, reason, season, gain (sum of stat increments, excl. overall)
  ps.pkl       one row per player-season: age, ovr at season start, contract coverage, training/match/DC gains, event counts
  matches.pkl  one row per match stat line, linked to any match progression event in the hours after the match
  players.pkl  one row per player: sample info + current observations
"""
import pickle, json, bisect, collections
import numpy as np, pandas as pd

recs = pickle.load(open('/home/claude/recs.pkl', 'rb'))
S = json.load(open('/home/claude/research_data/research/sample.json'))
sample = {p['id']: p for p in S['players']}
STATS = ['pace', 'shooting', 'passing', 'dribbling', 'defense', 'physical', 'goalkeeping']
DAY = 86400

# Season boundaries = global rollover days (NEW_AGE events on a day with >300 players). Season 18 starts 2026-10-26.
ac = collections.Counter(e[0] // DAY for r in recs for e in r['h'] if e[1] == 'A')
roll = sorted(d for d, n in ac.items() if n > 300)
starts = [d * DAY for d in roll]
S18 = len(starts) - 1          # index of the current season start
def season_of(ts):
    i = bisect.bisect_right(starts, ts) - 1
    return 18 - (S18 - i) if i >= 0 else None
SEASON_START = {18 - (S18 - i): s for i, s in enumerate(starts)}
SEASON_END = {k: SEASON_START.get(k + 1, 1796256000) for k in SEASON_START}   # S18 ends at collection time (~2 Dec)

def is_gk(pos): return bool(pos) and pos[0] == 'GK'

events, ps_rows, match_rows, pl_rows = [], [], [], []
for r in recs:
    pid = r['id']; sp = sample[pid]
    cur, age, ovr = {}, None, None
    snap = {}                              # season -> (age, ovr, statsum) at first sight in that season
    for ts, rs, v in r['h']:
        se = season_of(ts)
        if se is not None and se not in snap and age is not None:
            snap[se] = (age, ovr, sum(cur.get(k, 0) for k in STATS))
        g = 0; nst = 0
        for k, x in v.items():
            if k in STATS:
                if k in cur: g += x - cur[k]; nst += 1
                cur[k] = x
        if 'age' in v: age = v['age']
        if 'overall' in v: ovr = v['overall']
        if se is not None and se not in snap:
            snap[se] = (age, ovr, sum(cur.get(k, 0) for k in STATS))
        if rs in 'TMD' and g > 0:
            events.append((pid, ts, rs, se, g, nst, v.get('overall') is not None))
    # contract intervals (any club): Signed -> next Ended for that club
    iv, open_ = [], {}
    for ts, typ, club, rev, ss in sorted(r['c'], key=lambda c: c[0]):
        if typ == 'Signed': open_[club] = ts
        elif typ == 'Ended' and club in open_: iv.append((open_.pop(club), ts))
    for club, t0 in open_.items(): iv.append((t0, 1796256000))
    first_c = min((c[0] for c in r['c']), default=None)
    capped = len(r['c']) >= 25
    for se in SEASON_START:
        a, b = SEASON_START[se], SEASON_END[se]
        cov = sum(max(0, min(b, y) - max(a, x)) for x, y in iv) / (b - a)
        st = snap.get(se)
        if st is None: continue           # player did not exist yet
        ps_rows.append(dict(pid=pid, season=se, age=st[0], ovr=st[1], statsum=st[2], ccov=min(cov, 1.0),
                            known=(not capped) or (first_c is not None and first_c <= a)))
    for m in r['m']:
        match_rows.append(dict(pid=pid, ts=m[0], type=m[1], xp=m[2], own_div=m[3], opp_div=m[4], pos=m[5],
                               secs=m[6], rating=m[7], gf=m[8], ga=m[9]))
    obs = {o['type']: o for o in (r.get('o') or [])}
    tr, mp, pf = obs.get('progression.training.status', {}), obs.get('progression.match.status', {}), obs.get('performance.match.status', {})
    pl_rows.append(dict(pid=pid, age=sp['age'], ovr=sp['ovr'], pos=(sp['pos'] or ['?'])[0], gk=is_gk(sp['pos']), ry=sp['ry'],
                        energy=sp['energy'], team=sp['clubId'] is not None and sp['division'] is not None, division=sp['division'],
                        club=sp['clubId'], tr_status=tr.get('status'), tr_diff=tr.get('overallDiff'), mp_status=mp.get('status'),
                        mp_diff=mp.get('overallDiff'), mp_n=mp.get('nbMatches'), pf_status=pf.get('status'), pf_rating=pf.get('rating'),
                        too_tired='progression.training.tooTired' in obs))

ev = pd.DataFrame(events, columns=['pid', 'ts', 'reason', 'season', 'gain', 'nstats', 'ovr_up'])
ps = pd.DataFrame(ps_rows)
pl = pd.DataFrame(pl_rows).set_index('pid')
agg = ev.groupby(['pid', 'season', 'reason']).agg(g=('gain', 'sum'), n=('gain', 'size')).unstack('reason').fillna(0)
agg.columns = [f'{a}_{b}' for a, b in agg.columns]
ps = ps.merge(agg, left_on=['pid', 'season'], right_index=True, how='left').fillna(0)
for c in ['g_T', 'g_M', 'g_D', 'n_T', 'n_M', 'n_D']:
    if c not in ps: ps[c] = 0.0
ps = ps.join(pl[['pos', 'gk', 'team', 'ry']], on='pid')

# training days per season = distinct days with any training event (across the whole sample)
tdays = ev[ev.reason == 'T'].assign(day=lambda d: d.ts // DAY).groupby('season').day.nunique()
ps['tdays'] = ps.season.map(tdays).fillna(0)

# link matches to match-progression events: an M event within 0-14h after kick-off
m = pd.DataFrame(match_rows)
mev = ev[ev.reason == 'M'][['pid', 'ts', 'gain']].sort_values(['pid', 'ts'])
byp = {p: (g.ts.values, g.gain.values) for p, g in mev.groupby('pid')}
gain_after = []
for p, t in zip(m.pid.values, m.ts.values):
    tsv, gv = byp.get(p, (np.array([]), np.array([])))
    i = np.searchsorted(tsv, t); j = np.searchsorted(tsv, t + 14 * 3600)
    gain_after.append(gv[i:j].sum())
m['gain'] = gain_after
m['season'] = [season_of(t) for t in m.ts]
m['mins'] = m.secs.fillna(0) / 60
m['gap'] = m.opp_div - m.own_div       # >0: opponent is in a LOWER division (bigger number)

for name, df in [('events', ev), ('ps', ps), ('matches', m), ('players', pl)]:
    df.to_pickle(f'/home/claude/analysis/{name}.pkl')
print('seasons', {k: pd.Timestamp(v, unit='s').date().isoformat() for k, v in sorted(SEASON_START.items())[-8:]})
print('events', len(ev), 'player-seasons', len(ps), 'matches', len(m), 'players', len(pl))
print('training days per season', tdays.tail(10).to_dict())
