/**
 * ONE-TIME SCRIPT: Seed franchises.json and players_master.json into Supabase Postgres.
 * After running this, your live auction reads strictly from Supabase — zero external API calls.
 *
 * Usage:
 *   SUPABASE_URL="https://xxxx.supabase.co" SUPABASE_SERVICE_ROLE_KEY="eyJ..." node scripts/seed_supabase.mjs
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variables.');
  process.exit(1);
}

async function upsertTable(table, rows) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates'
    },
    body: JSON.stringify(rows)
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Failed upserting ${table}: ${res.status} ${errText}`);
  }
}

async function main() {
  const franchises = JSON.parse(
    await fs.readFile(path.resolve(__dirname, '../data/franchises.json'), 'utf8')
  );
  const players = JSON.parse(
    await fs.readFile(path.resolve(__dirname, '../data/players_master.json'), 'utf8')
  );

  const franchiseRows = franchises.map((f) => ({
    id: f.id,
    name: f.name,
    color: f.color,
    text_color: f.text,
    fresh_purse_lakhs: f.freshPurseLakhs,
    mini_remaining_purse_lakhs: f.miniRemainingPurseLakhs,
    mini_spent_lakhs: f.miniSpentLakhs,
    official_retained_count: f.officialRetainedCount,
    official_overseas_retained: f.officialOverseasRetained
  }));

  const playerRows = players.map((p) => ({
    id: p.id,
    name: p.name,
    country: p.country,
    overseas: p.overseas,
    role: p.role,
    capped: p.capped,
    pool_type: p.poolType,
    retained_by: p.retainedBy,
    retention_cost_lakhs: p.retentionCostLakhs,
    previous_salary_lakhs: p.previousSalaryLakhs,
    official_base_price_lakhs: p.officialBasePriceLakhs,
    t20_matches: p.t20Stats?.mat ?? null,
    t20_runs: p.t20Stats?.runs ?? null,
    t20_bat_avg: p.t20Stats?.avg ?? null,
    t20_strike_rate: p.t20Stats?.sr ?? null,
    t20_wickets: p.t20Stats?.wkts ?? null,
    t20_economy: p.t20Stats?.econ ?? null,
    t20_rating: p.t20Stats?.rating ?? null,
    stats_synced: Boolean(p.t20Stats?.statsSynced)
  }));

  await upsertTable('franchises', franchiseRows);
  console.log(`Seeded ${franchiseRows.length} franchises.`);

  // Upsert players in batches of 100
  for (let i = 0; i < playerRows.length; i += 100) {
    await upsertTable('players', playerRows.slice(i, i + 100));
  }
  console.log(`Seeded ${playerRows.length} players into Supabase Postgres.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
