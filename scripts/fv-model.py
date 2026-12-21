"""Fair Value gap-filler (added 21 Dec 2026).

The sales table gives no value where a group has too few sales (mostly OVR 80+ and low-rated retiring players).
This fits one smooth model of log(price) on OVR, age, position and retirement years across ALL recent sales
(recency weighted, half-life 180 days; price non-decreasing in OVR) and writes a grid the tracker uses only where
the table has nothing. Backtest (train to 21 Nov, predict the next 30 days): median error 25% vs 22% for the table,
so the table stays first choice; at OVR 80-85 the model was better (25% vs 29%).

Usage: python scripts/fv-model.py <sales_flat.json from fv-model-rows.js> <out grid json>
"""
import json, sys
import numpy as np, pandas as pd
from sklearn.ensemble import HistGradientBoostingRegressor

src, out = sys.argv[1], sys.argv[2]
S = pd.DataFrame(json.load(open(src)), columns=['ts', 'price', 'type', 'pid', 'ovr', 'pos', 'age', 'fwd'])
S = S[(S.fwd != -2) & (S.price > 0)]
S['lp'] = np.log(S.price)
S['ret'] = (S.fwd >= 0).astype(int)
cats = list(S.pos.astype('category').cat.categories)
S['posc'] = S.pos.map({c: i for i, c in enumerate(cats)})
X = ['ovr', 'age', 'posc', 'ret', 'fwd']
w = 0.5 ** ((S.ts.max() - S.ts) / 86400000 / 180)
m = HistGradientBoostingRegressor(max_iter=400, learning_rate=0.05, categorical_features=[2],
                                  monotonic_cst=[1, 0, 0, 0, 0], loss='absolute_error', random_state=0).fit(S[X], S.lp, sample_weight=w)
rows, keys = [], []
for ovr in range(35, 100):
    for i, pos in enumerate(cats):
        for age in range(16, 41):
            rows.append([ovr, age, i, 0, -1]); keys.append(f'{ovr}|{age}|{pos}')
        for fwd in (1, 2):
            rows.append([ovr, 32, i, 1, fwd]); keys.append(f'{ovr}|R{fwd}|{pos}')
pred = np.exp(m.predict(pd.DataFrame(rows, columns=X)))
grid = dict(zip(keys, pred))
# value never rises with age for the same OVR/position (same rule as the table's age smoothing)
for ovr in range(35, 100):
    for pos in cats:
        best = None
        for age in range(16, 41):
            k = f'{ovr}|{age}|{pos}'
            if best is not None and grid[k] > best: grid[k] = best
            best = grid[k]
grid = {k: round(float(v), 2) for k, v in grid.items()}
json.dump({'meta': {'sales': int(len(S)), 'from': int(S.ts.min()), 'to': int(S.ts.max()), 'positions': cats}, 'grid': grid}, open(out, 'w'))
print(f'fv model grid: {len(grid)} cells from {len(S)} sales')
