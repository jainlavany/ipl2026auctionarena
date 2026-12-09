# Virtual IPL 2026 Auction — Step 3 (Modular Frontend + Cloudflare Durable Objects)

## Project Structure (Separate Files)

```text
ipl-auction-2026/
├── index.html                    # Clean HTML shell
├── styles.css                    # Custom styles
├── js/
│   ├── rules.js                  # Bid ladder, Mode 3 base-price formula, custom purse (10–200 Cr), validation
│   ├── state.js                  # Lobby, 3 modes, automated countdown auctioneer, RTM decision window
│   ├── network.js                # WebSocket client for Cloudflare Durable Object rooms
│   ├── ui.js                     # Modular DOM renderer
│   └── app.js                    # Data loading, JSON import, and event wiring
├── data/
│   ├── franchises.json           # 10 IPL 2026 franchises with official purses
│   └── players_master.json       # IPL 2026 retained players (by franchise) + auction pool players
├── db/
│   └── schema.sql                # Supabase Postgres tables
├── scripts/
│   ├── sync_t20_stats_once.mjs   # One-time T20 stats sync (never called during live auction)
│   └── seed_supabase.mjs         # One-time Supabase Postgres seeder
└── worker/                       # Cloudflare Workers + Durable Objects real-time backend
    ├── wrangler.toml             # Durable Object binding (AuctionRoom)
    ├── package.json
    └── src/
        ├── index.js              # Worker router (/health, /ws/:roomCode)
        ├── rules.js              # Server-side IPL validation (anti-cheat)
        └── auctionRoom.js        # Durable Object with WebSocket Hibernation API + Alarms
```

## Deploy the Real-Time Backend (Cloudflare Free Tier)

1. Run `db/schema.sql` and `node scripts/seed_supabase.mjs` once so your players live in Supabase Postgres.
2. Deploy the Cloudflare Worker:
   ```bash
   cd worker
   npm install
   npx wrangler secret put SUPABASE_URL
   npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
   npx wrangler deploy
   ```
3. Copy your deployed Worker URL (e.g. `wss://ipl-auction-2026-worker.<your-subdomain>.workers.dev`), paste it into the **Multiplayer Server** box in the Lobby, share the 6-character Room Code with friends, and click **Connect Live Room**.
