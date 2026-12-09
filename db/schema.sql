-- Virtual IPL 2026 Auction — Supabase (Postgres) Schema
-- Run once in Supabase SQL Editor. Live auctions read only from these tables (zero external cricket API calls).

create table if not exists public.franchises (
  id text primary key,
  name text not null,
  color text not null,
  text_color text not null,
  fresh_purse_lakhs integer not null default 12500,
  mini_remaining_purse_lakhs integer not null,
  mini_spent_lakhs integer not null,
  official_retained_count integer not null,
  official_overseas_retained integer not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.players (
  id text primary key,
  name text not null,
  country text not null,
  overseas boolean not null default false,
  role text not null check (role in ('BAT', 'WK', 'AR', 'BOWL')),
  capped boolean not null default true,
  pool_type text not null check (pool_type in ('retained', 'auction')),
  retained_by text references public.franchises(id),
  retention_cost_lakhs integer,
  previous_salary_lakhs integer,
  official_base_price_lakhs integer not null default 30,
  -- Career T20 stats (populated ONCE by scripts/sync_t20_stats_once.mjs, never fetched live)
  t20_matches integer,
  t20_runs integer,
  t20_bat_avg numeric(5,2),
  t20_strike_rate numeric(6,2),
  t20_wickets integer,
  t20_economy numeric(4,2),
  t20_rating integer,
  stats_synced boolean not null default false,
  updated_at timestamptz not null default now()
);

create index if not exists idx_players_pool_type on public.players(pool_type);
create index if not exists idx_players_retained_by on public.players(retained_by);
create index if not exists idx_players_role on public.players(role);

create table if not exists public.rooms (
  room_code text primary key,
  mode text not null check (mode in ('fresh', 'retention_rtm', 'mini_2026')),
  bid_timer_seconds integer not null default 10,
  status text not null default 'lobby' check (status in ('lobby', 'retention', 'live', 'finished')),
  created_at timestamptz not null default now()
);

create table if not exists public.auction_results (
  id bigserial primary key,
  room_code text not null references public.rooms(room_code) on delete cascade,
  franchise_id text not null references public.franchises(id),
  owner_name text,
  remaining_purse_lakhs integer not null,
  squad_json jsonb not null,
  team_rating numeric(6,2),
  created_at timestamptz not null default now()
);

-- Security: Enable Row Level Security (RLS) so public publishable keys cannot read/write directly.
-- Your Cloudflare Worker uses the private secret key server-side.
alter table public.franchises enable row level security;
alter table public.players enable row level security;
alter table public.rooms enable row level security;
alter table public.auction_results enable row level security;
