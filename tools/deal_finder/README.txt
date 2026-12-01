MFL Deal Finder
===============

1. Open config.json in Notepad and replace PASTE_YOUR_DISCORD_WEBHOOK_URL_HERE with your Discord webhook URL
   (Discord: channel settings -> Integrations -> Webhooks -> Copy Webhook URL). Keep the quotes.
2. Double-click "Dry Run (no Discord).bat" first. It checks the latest 200 listings and prints any that would
   alert — nothing is posted. Good for checking it works.
3. Double-click "Start Deal Finder.bat" to run it for real. Leave the window open; close it to stop.

What it does
- Every 20 seconds: checks new marketplace listings and alerts on ones well below Fair Value.
- Every 6 hours (and once at start-up): sweeps every listing on the market for stale bargains
  (top 25 by potential profit per sweep, so Discord isn't flooded). Each listing alerts only once.
- Fair Value comes from the tracker's sales report on GitHub and refreshes itself every 6 hours.

Alert rule (config.json -> discount_curve): needs 45% below Fair Value up to $20, 40% at $50, 37% at $100,
33% at $200+ (smooth in between), AND at least $2 potential profit (min_profit). Players with 1 season left
and thin price groups never alert.

Files it creates here: last_seen_ts.txt (where it got up to) and alerted_listings.json (so you don't get
the same listing twice). Delete last_seen_ts.txt to start watching from "now" again.

If MFL gives you an API token, paste it into "api_token" in config.json.
