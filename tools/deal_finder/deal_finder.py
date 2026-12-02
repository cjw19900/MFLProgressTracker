#!/usr/bin/env python3
"""
MFL Deal Finder — local edition (runs on your PC from CMD).

Watches new MFL marketplace player listings and posts a Discord alert when one is priced well below
Fair Value. Fair Value comes from the MFLProgressTracker sales report on GitHub (120 days of sales,
stats at the time of sale, non-market sales removed, recency weighted, age-smoothed) and is refreshed
automatically every few hours.

Also sweeps the WHOLE marketplace every few hours for stale listings that have become bargains
(e.g. priced weeks ago, or the player has since progressed).

Only uses Python's standard library — nothing to install.
Run:  python deal_finder.py            (normal)
      python deal_finder.py --dry-run  (check the latest listings and print would-be alerts; posts nothing)
"""

import collections
import json
import math
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import datetime as dt
from pathlib import Path

HERE = Path(__file__).resolve().parent
API = "https://api.playmfl.com"
UA = "MFL-Deal-Finder (personal use; github.com/cjw19900/MFLProgressTracker)"

# ─── Config ───────────────────────────────────────────────────────────────────

DEFAULTS = {
    "discord_webhook_url": "",
    "fair_value_url": "https://raw.githubusercontent.com/cjw19900/MFLProgressTracker/api-sales/reports/fair_value.json",
    "fair_value_refresh_hours": 6,
    # Discount needed below Fair Value, by Fair Value ($). Interpolated between points (log scale).
    "discount_curve": [[20, 0.45], [50, 0.40], [100, 0.37], [200, 0.33]],
    "min_profit": 2.0,          # Fair Value minus price must be at least this ($)
    "min_fair_value": 3.0,      # ignore players worth less than this
    "skip_thin_groups": True,   # never alert on groups marked thin/unreliable
    "poll_interval_seconds": 20,
    "full_sweep_hours": 6,      # 0 = off. Scans every available listing for stale bargains.
    "max_sweep_alerts": 25,     # cap per sweep (biggest discounts first) so Discord isn't flooded
    "heartbeat_minutes": 60,    # 0 = off
    "request_gap_seconds": 1.05,  # MFL asks for ~1 request per second on average
    "api_token": "",            # optional MFL API token (X-MFL-Api-Token)
}


def load_config():
    p = HERE / "config.json"
    cfg = dict(DEFAULTS)
    if p.exists():
        with open(p, encoding="utf-8") as f:
            cfg.update(json.load(f))
        if "PASTE_YOUR" in str(cfg.get("discord_webhook_url", "")):
            cfg["discord_webhook_url"] = ""
    else:
        with open(p, "w", encoding="utf-8") as f:
            json.dump(DEFAULTS, f, indent=2)
        print(f"Created {p.name} — add your Discord webhook URL to it, then run again.")
    return cfg


CFG = load_config()
DRY_RUN = "--dry-run" in sys.argv or "--sweep-report" in sys.argv

# ─── HTTP ─────────────────────────────────────────────────────────────────────

_last_call = [0.0]


def http_get(url, is_api=True, timeout=20):
    """Rate-limited GET with backoff on 429/5xx. Returns parsed JSON, or None after repeated failure."""
    backoff = [5, 10, 30, 60, 120]
    for attempt in range(len(backoff) + 1):
        if is_api:
            wait = _last_call[0] + CFG["request_gap_seconds"] - time.time()
            if wait > 0:
                time.sleep(wait)
            _last_call[0] = time.time()
        headers = {"User-Agent": UA, "Accept": "application/json"}
        if is_api and CFG.get("api_token"):
            headers["X-MFL-Api-Token"] = CFG["api_token"]
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=timeout) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code == 429 or e.code >= 500:
                if attempt < len(backoff):
                    log(f"HTTP {e.code} — backing off {backoff[attempt]}s")
                    time.sleep(backoff[attempt])
                    continue
            elif e.code == 403:
                log("HTTP 403 — MFL blocked the request (firewall). Waiting 2 minutes.")
                time.sleep(120)
                return None
            log(f"HTTP {e.code} on {url[:120]}")
            return None
        except Exception as e:
            if attempt < len(backoff):
                log(f"Network error ({e}) — retrying in {backoff[attempt]}s")
                time.sleep(backoff[attempt])
                continue
            return None
    return None


def post_discord(payload):
    url = CFG.get("discord_webhook_url")
    if DRY_RUN or not url:
        return
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json", "User-Agent": UA})
    for attempt in range(3):
        try:
            urllib.request.urlopen(req, timeout=15).read()
            return
        except urllib.error.HTTPError as e:
            if e.code == 429:  # Discord rate limit
                time.sleep(3)
                continue
            log(f"Discord error HTTP {e.code}")
            return
        except Exception as e:
            log(f"Discord error: {e}")
            time.sleep(2)

# ─── Valuation (mirrors scripts/lib/mfl.js + fairvalue.js in the tracker) ─────

# MFL overall coefficients [pace, shooting, passing, dribbling, defense, physical]
COEF = {
    "RB": [.10, 0, .19, .17, .44, .10], "LB": [.10, 0, .19, .17, .44, .10],
    "RWB": [.10, 0, .19, .17, .44, .10], "LWB": [.10, 0, .19, .17, .44, .10],
    "CB": [.02, 0, .05, .09, .64, .20], "CDM": [0, 0, .28, .17, .40, .15],
    "CM": [0, .12, .43, .29, .10, .06], "RM": [0, .12, .43, .29, .10, .06], "LM": [0, .12, .43, .29, .10, .06],
    "CAM": [.07, .21, .34, .38, 0, 0], "RW": [.13, .23, .24, .40, 0, 0], "LW": [.13, .23, .24, .40, 0, 0],
    "CF": [.13, .23, .24, .40, 0, 0], "ST": [.10, .46, .10, .29, 0, .05],
}
POOL = {"LB": "LB_RB", "RB": "LB_RB", "LWB": "LWB_RWB", "RWB": "LWB_RWB",
        "LM": "LM_RM", "RM": "LM_RM", "LW": "LW_RW", "RW": "LW_RW"}
STATS = ["pace", "shooting", "passing", "dribbling", "defense", "physical"]


def js_round(x):  # JavaScript Math.round (half up), to match the tracker exactly
    return math.floor(x + 0.5)


def ovr_at(pos, m):
    if pos == "GK":
        return m.get("goalkeeping")
    c = COEF.get(pos)
    if not c or any(m.get(s) is None for s in STATS):
        return None
    total = 0.0
    for s, w in zip(STATS, c):  # plain left-to-right addition (not sum()) so x.5 edge cases round like the tracker
        total = total + m[s] * w
    return js_round(total)


def best_position(m):
    best = None
    for i, p in enumerate(m.get("positions") or []):
        o = ovr_at(p, m)
        if o is None:
            continue
        v = o if i == 0 else o - 1   # secondary/tertiary positions play at -1
        if best is None or v > best[1]:
            best = (p, v)
    return best


def retire_bucket(raw):
    """Forward-looking years left: raw 3 -> 2, raw 2 -> 1, raw 1 -> None (no value). 'normal' if not retiring."""
    if raw is None or raw == "" or raw > 3:
        return "normal"
    return raw - 1 if raw >= 2 else None


class FairValues:
    def __init__(self):
        self.table, self.meta, self.loaded_at = {}, {}, 0

    def refresh(self, force=False):
        if not force and time.time() - self.loaded_at < CFG["fair_value_refresh_hours"] * 3600:
            return
        data = http_get(CFG["fair_value_url"] + f"?t={int(time.time())}", is_api=False, timeout=60)
        if data and data.get("table"):
            self.table, self.meta, self.loaded_at = data["table"], data.get("meta", {}), time.time()
            usable = sum(1 for g in self.table.values() if g.get("usable"))
            log(f"Fair Value loaded: {usable:,} usable groups (sales {self.meta.get('from')} to {self.meta.get('to')})")
        elif not self.table:
            log("Could not load Fair Value data — retrying in 5 minutes.")
            time.sleep(300)
            self.refresh(force=True)

    def lookup(self, m):
        b = best_position(m)
        if not b or m.get("age") is None:
            return None
        pos, ovr = POOL.get(b[0], b[0]), b[1]
        fwd = retire_bucket(m.get("retirementYears"))
        if fwd is None:
            return None  # 1 season left: no forward value
        keys = ([(f"{ovr}|R{fwd}|{pos}", "OVR+YRS+POS"), (f"{ovr}|R{fwd}", "OVR+YRS")] if fwd != "normal"
                else [(f"{ovr}|{m['age']}|{pos}", "OVR+AGE+POS"), (f"{ovr}|{m['age']}", "OVR+AGE")])
        for k, basis in keys:
            g = self.table.get(k)
            if g and g.get("usable"):
                if g.get("derivedFromBroad"):
                    basis = keys[1][1]
                return {"fv": g["fairValue"], "n": g["n"], "basis": basis, "thin": bool(g.get("unreliable")),
                        "smoothed": bool(g.get("ageAdjusted")), "best_pos": b[0], "best_ovr": ovr}
        return None


def needed_discount(fv):
    pts = CFG["discount_curve"]
    if fv <= pts[0][0]:
        return pts[0][1]
    if fv >= pts[-1][0]:
        return pts[-1][1]
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        if fv <= x1:
            return y0 + (y1 - y0) * math.log(fv / x0) / math.log(x1 / x0)
    return pts[-1][1]


def evaluate(listing, fvs, detail=False):
    """Return an alert dict if this listing is a deal, else None. With detail=True, return the numbers for any
    valued listing (used by the sweep report)."""
    p = listing.get("player") or {}
    m = p.get("metadata") or {}
    try:
        ask = float(listing.get("price") or 0)
    except (TypeError, ValueError):
        return None
    if ask <= 0:
        return None
    v = fvs.lookup(m)
    if not v or v["fv"] < CFG["min_fair_value"]:
        return None
    if v["thin"] and CFG["skip_thin_groups"]:
        return None
    disc = 1 - ask / v["fv"]
    need = needed_discount(v["fv"])
    profit = v["fv"] - ask
    if detail:
        return {"listing": listing, "player": p, "meta": m, "ask": ask, "disc": disc, "need": need, "profit": profit,
                "deal": disc >= need and profit >= CFG["min_profit"], **v}
    if disc >= need and profit >= CFG["min_profit"]:
        return {"listing": listing, "player": p, "meta": m, "ask": ask, "disc": disc, "need": need, "profit": profit, **v}
    return None

# ─── Discord messages ─────────────────────────────────────────────────────────

def colour(disc):
    if disc >= 0.60: return 0xFF0000
    if disc >= 0.50: return 0xFF6600
    if disc >= 0.40: return 0xFFAA00
    return 0x00CC44


def send_alert(a, kind):
    m, pid = a["meta"], a["player"].get("id", "")
    name = f"{m.get('firstName', '')} {m.get('lastName', '')}".strip()
    ry = m.get("retirementYears")
    ret = {1: "🔴 1 season left", 2: "🟠 2 seasons left", 3: "🟡 3 seasons left"}.get(ry, "—")
    if a["best_pos"] == "GK":
        stats = f"GK {m.get('goalkeeping', '?')}"
    else:
        stats = " · ".join(f"{s[:3].upper()} {m.get(s, '?')}" for s in STATS)
    pos_note = a["best_pos"] + ("" if a["best_pos"] == (m.get("positions") or ["?"])[0] else f" (listed {(m.get('positions') or ['?'])[0]})")
    created = a["listing"].get("createdDateTime")
    listed = dt.datetime.fromtimestamp(created / 1000, tz=dt.timezone.utc).strftime("%d %b %H:%M UTC") if created else "?"
    conf = "Elite" if a["n"] >= 50 else "Very high" if a["n"] >= 25 else "High" if a["n"] >= 10 else "Medium"
    embed = {
        "title": f"{'🔔' if kind == 'new' else '🕰️'} {name} · {pos_note} · OVR {a['best_ovr']}",
        "url": f"https://app.playmfl.com/players/{pid}",
        "color": colour(a["disc"]),
        "fields": [
            {"name": "Ask", "value": f"**${a['ask']:.2f}**", "inline": True},
            {"name": "Fair Value", "value": f"${a['fv']:.2f}", "inline": True},
            {"name": "Below FV", "value": f"**{a['disc'] * 100:.0f}%** (needs {a['need'] * 100:.0f}%)", "inline": True},
            {"name": "Potential profit", "value": f"${a['profit']:.2f}", "inline": True},
            {"name": "Age", "value": str(m.get("age", "?")), "inline": True},
            {"name": "Retirement", "value": ret, "inline": True},
            {"name": "Confidence", "value": f"{conf} ({a['n']} sales){' · age-smoothed' if a['smoothed'] else ''}", "inline": True},
            {"name": "Basis", "value": a["basis"], "inline": True},
            {"name": "Listed", "value": listed + ("" if kind == "new" else " · found in sweep"), "inline": True},
            {"name": "Stats", "value": stats, "inline": False},
        ],
        "footer": {"text": f"MFL Deal Finder · {now()} UTC"},
    }
    post_discord({"embeds": [embed]})
    log(f"{'DRY-RUN ' if DRY_RUN else ''}ALERT {kind}: {name} {a['best_pos']} {a['best_ovr']} age {m.get('age')} "
        f"@ ${a['ask']:.2f} vs FV ${a['fv']:.2f} ({a['disc'] * 100:.0f}% below, +${a['profit']:.2f})")


def send_status(title, desc, colour_=0x00CC44):
    post_discord({"embeds": [{"title": title, "description": desc, "color": colour_,
                              "footer": {"text": f"MFL Deal Finder · {now()} UTC"}}]})

# ─── State files ──────────────────────────────────────────────────────────────

WM_FILE, ALERTED_FILE = HERE / "last_seen_ts.txt", HERE / "alerted_listings.json"


def load_wm():
    try:
        v = int(WM_FILE.read_text().strip())
        return v if 1.5e12 < v < 4e12 else None
    except Exception:
        return None


def load_alerted():
    try:
        d = json.loads(ALERTED_FILE.read_text())
        cutoff = time.time() - 14 * 86400  # forget after 2 weeks
        return {k: t for k, t in d.items() if t > cutoff}
    except Exception:
        return {}


def save_alerted(d):
    ALERTED_FILE.write_text(json.dumps(d))

# ─── Listings ─────────────────────────────────────────────────────────────────

LISTINGS_Q = "/listings?type=PLAYER&status=AVAILABLE&limit=50&sorts=listing.createdDateTime&sortsOrders=DESC"


def fetch_new(wm, max_pages=10):
    out, before = [], None
    for _ in range(max_pages):
        page = http_get(API + LISTINGS_Q + (f"&beforeListingId={before}" if before else ""))
        if not isinstance(page, list) or not page:
            break
        for item in page:
            if wm and int(item.get("createdDateTime") or 0) <= wm:
                return out
            out.append(item)
        before = page[-1].get("listingResourceId")
        if not before:
            break
    if wm and len(out) >= max_pages * 50:
        log(f"⚠️ Catch-up capped at {max_pages * 50} listings — older new listings will be picked up by the next full sweep.")
    return out


def full_sweep(fvs, alerted):
    log("Full sweep of all available listings for stale bargains...")
    before, pages, seen, deals = None, 0, 0, []
    while True:
        page = http_get(API + LISTINGS_Q + (f"&beforeListingId={before}" if before else ""))
        if not isinstance(page, list) or not page:
            break
        pages += 1
        for item in page:
            seen += 1
            lid = str(item.get("listingResourceId"))
            if lid in alerted:
                continue
            a = evaluate(item, fvs)
            if a:
                deals.append((lid, a))
        before = page[-1].get("listingResourceId")
        if not before or pages >= 1000:
            break
    deals.sort(key=lambda d: -d[1]["profit"])
    for lid, a in deals[:CFG["max_sweep_alerts"]]:
        send_alert(a, "sweep")
        alerted[lid] = time.time()
    if len(deals) > CFG["max_sweep_alerts"]:
        send_status("🕰️ Sweep: more deals than shown",
                    f"{len(deals)} stale listings qualified; showed the top {CFG['max_sweep_alerts']} by potential profit. "
                    "The rest will appear in later sweeps if still listed.", 0xAAAAAA)
    save_alerted(alerted)
    log(f"Sweep done: {seen:,} listings checked in {pages} pages, {len(deals)} deal(s), {min(len(deals), CFG['max_sweep_alerts'])} alerted.")

# ─── Main loop ────────────────────────────────────────────────────────────────

def now():
    return dt.datetime.now(dt.timezone.utc).strftime("%H:%M:%S")


def log(msg):
    print(f"[{now()}] {msg}", flush=True)


def sweep_report(fvs):
    """One pass over every listing: how far below Fair Value they get, and the nearest misses. Posts nothing."""
    log("SWEEP REPORT — scanning every available listing (about 10 minutes); nothing is posted to Discord.")
    before, rows, total = None, [], 0
    skipped = collections.Counter()
    nogroup = collections.Counter()
    nogroup_big = []
    while True:
        page = http_get(API + LISTINGS_Q + (f"&beforeListingId={before}" if before else ""))
        if not isinstance(page, list) or not page:
            break
        for item in page:
            total += 1
            d = evaluate(item, fvs, detail=True)
            if d:
                rows.append(d)
            else:
                mm = (item.get("player") or {}).get("metadata") or {}
                vv = fvs.lookup(mm)
                if not vv:
                    skipped["no Fair Value group"] += 1
                    try:
                        ask_ = float(item.get("price") or 0)
                    except (TypeError, ValueError):
                        ask_ = 0.0
                    ov = mm.get("overall") or 0
                    nogroup["retiring" if mm.get("retirementYears") else "not retiring"] += 1
                    nogroup[f"OVR {ov // 10 * 10}s"] += 1
                    nogroup["ask " + ("under $3" if ask_ < 3 else "$3-10" if ask_ < 10 else "$10-30" if ask_ < 30
                                      else "$30-100" if ask_ < 100 else "$100+")] += 1
                    if ask_ >= 10:
                        nogroup_big.append((ask_, mm))
                elif vv["fv"] < CFG["min_fair_value"]:
                    skipped[f"Fair Value under ${CFG['min_fair_value']:g}"] += 1
                elif vv["thin"] and CFG["skip_thin_groups"]:
                    skipped["thin group (too few sales)"] += 1
                else:
                    skipped["no/zero asking price"] += 1
        before = page[-1].get("listingResourceId")
        if not before:
            break
    print(f"\nListings: {total:,} · with a usable Fair Value: {len(rows):,}")
    bands = [(-9, 0, "at or above FV"), (0, .1, "0-10% below"), (.1, .2, "10-20% below"), (.2, .3, "20-30% below"),
             (.3, .4, "30-40% below"), (.4, .5, "40-50% below"), (.5, 9, "50%+ below")]
    for lo, hi, name in bands:
        n = sum(1 for r in rows if lo <= r["disc"] < hi)
        print(f"  {name:16s} {n:7,}  ({n / max(1, len(rows)) * 100:.1f}%)")
    print("\nListings with no usable Fair Value, by reason:")
    for k, n in skipped.most_common():
        print(f"  {k:32s} {n:7,}")
    print("\nBreakdown of the listings with no Fair Value group:")
    for k in sorted(nogroup):
        print(f"  {k:20s} {nogroup[k]:7,}")
    nogroup_big.sort(key=lambda t: -t[0])
    print("  Highest-priced listings with no Fair Value group (up to 20):")
    for ask_, mm in nogroup_big[:20]:
        print(f"    {mm.get('firstName', '')} {mm.get('lastName', '')} · {(mm.get('positions') or ['?'])[0]} "
              f"OVR {mm.get('overall')} · age {mm.get('age')} · ask ${ask_:.2f} · retirement {mm.get('retirementYears') or '-'}")
    print("\nWhat-if: alerts this sweep would have produced if the curve were looser (minimum profit unchanged):")
    for cut in (0, .05, .10, .15, .20):
        hit = [r for r in rows if r["disc"] >= max(0.0, r["need"] - cut) and r["profit"] >= CFG["min_profit"]]
        big = sum(1 for r in hit if r["profit"] >= 10)
        print(f"  curve {cut * 100:.0f} points looser: {len(hit):4d} alerts ({big} with profit of $10+)")
    loose = sorted((r for r in rows if r["disc"] >= max(0.0, r["need"] - .10) and r["profit"] >= CFG["min_profit"]),
                   key=lambda r: -r["profit"])
    print("\nBiggest-profit listings a curve 10 points looser would catch (up to 25):")
    for r in loose[:25]:
        m = r["meta"]
        print(f"  {m.get('firstName', '')} {m.get('lastName', '')} · {r['best_pos']} {r['best_ovr']} · age {m.get('age')} · "
              f"ask ${r['ask']:.2f} vs FV ${r['fv']:.2f} · {r['disc'] * 100:.0f}% below · profit ${r['profit']:.2f} · "
              f"{r['n']} sales · retirement {m.get('retirementYears') or '-'}")
    print("\nNearest misses (closest to the alert rule, by discount minus discount needed):")
    rows.sort(key=lambda r: -(r["disc"] - r["need"]))
    for r in rows[:15]:
        m = r["meta"]
        why = "ALERT" if r["deal"] else ("profit < min" if r["disc"] >= r["need"] else f"needs {r['need'] * 100:.0f}%")
        print(f"  {m.get('firstName', '')} {m.get('lastName', '')} · {r['best_pos']} {r['best_ovr']} · age {m.get('age')} · "
              f"ask ${r['ask']:.2f} vs FV ${r['fv']:.2f} · {r['disc'] * 100:.0f}% below · {why} · {r['n']} sales{' (thin)' if r['thin'] else ''}")


def dry_run(fvs):
    log("DRY RUN — checking the latest 200 listings; nothing is posted to Discord.")
    items = fetch_new(None, max_pages=4)
    hits = 0
    for it in items:
        a = evaluate(it, fvs)
        if a:
            send_alert(a, "new")
            hits += 1
    valued = sum(1 for it in items if fvs.lookup((it.get("player") or {}).get("metadata") or {}))
    log(f"Dry run: {len(items)} listings, {valued} had a Fair Value, {hits} would have alerted.")


def main():
    print("=" * 60)
    print("MFL Deal Finder — local edition")
    print(f"Started {dt.datetime.now(dt.timezone.utc):%Y-%m-%d %H:%M} UTC · poll every {CFG['poll_interval_seconds']}s")
    print(f"Curve: {', '.join(f'${x:g} → {y * 100:.0f}%' for x, y in CFG['discount_curve'])} · min profit ${CFG['min_profit']:g}")
    print("=" * 60)
    if not CFG.get("discord_webhook_url") and not DRY_RUN:
        print("No discord_webhook_url in config.json — alerts will only print here.")

    fvs = FairValues()
    fvs.refresh(force=True)
    if "--sweep-report" in sys.argv:
        sweep_report(fvs)
        return
    if DRY_RUN:
        dry_run(fvs)
        return

    alerted = load_alerted()
    wm = load_wm()
    if wm is None:
        first = fetch_new(None, max_pages=1)
        wm = int(first[0]["createdDateTime"]) if first else int(time.time() * 1000)
        WM_FILE.write_text(str(wm))
        log("First run — watermark set to the newest listing; watching from now on.")
    else:
        log(f"Resuming from {dt.datetime.fromtimestamp(wm / 1000, tz=dt.timezone.utc):%Y-%m-%d %H:%M} UTC")

    send_status("✅ MFL Deal Finder started",
                f"Polling every **{CFG['poll_interval_seconds']}s**. Curve: "
                + ", ".join(f"${x:g} → {y * 100:.0f}%" for x, y in CFG["discount_curve"])
                + f". Min profit ${CFG['min_profit']:g}. Full sweep every {CFG['full_sweep_hours']}h.")

    stats = {"polls": 0, "new": 0, "alerts": 0}
    last_hb = last_sweep = time.time()
    if CFG["full_sweep_hours"]:
        last_sweep = 0  # sweep once at start-up
    while True:
        t0 = time.time()
        try:
            fvs.refresh()
            stats["polls"] += 1
            items = fetch_new(wm)
            if items:
                wm = max(int(i.get("createdDateTime") or 0) for i in items)
                WM_FILE.write_text(str(wm))
                stats["new"] += len(items)
                for it in items:
                    lid = str(it.get("listingResourceId"))
                    a = evaluate(it, fvs)
                    if a and lid not in alerted:
                        send_alert(a, "new")
                        alerted[lid] = time.time()
                        stats["alerts"] += 1
                save_alerted(alerted)
            if stats["polls"] % 30 == 0:
                log(f"Watching… polls {stats['polls']:,} · new listings {stats['new']:,} · alerts {stats['alerts']:,}")
            if CFG["full_sweep_hours"] and time.time() - last_sweep >= CFG["full_sweep_hours"] * 3600:
                full_sweep(fvs, alerted)
                last_sweep = time.time()
            if CFG["heartbeat_minutes"] and time.time() - last_hb >= CFG["heartbeat_minutes"] * 60:
                send_status("💚 MFL Deal Finder running",
                            f"Polls {stats['polls']:,} · new listings {stats['new']:,} · alerts {stats['alerts']:,}", 0x00AA44)
                last_hb = time.time()
        except KeyboardInterrupt:
            raise
        except Exception as e:
            log(f"❌ Unexpected error: {e} — carrying on")
        time.sleep(max(0, CFG["poll_interval_seconds"] - (time.time() - t0)))


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nStopped.")
