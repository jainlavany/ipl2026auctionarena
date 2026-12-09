/**
 * ONE-TIME SCRIPT: Fetch Career T20 Stats once and cache into data/players_master.json.
 * Never call any external cricket API during a live auction!
 *
 * Usage:
 *   CRICKET_API_URL="https://api.cricapi.com/v1" CRICKET_API_KEY="your_key" node scripts/sync_t20_stats_once.mjs
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLAYERS_PATH = path.resolve(__dirname, '../data/players_master.json');

const API_URL = process.env.CRICKET_API_URL || '';
const API_KEY = process.env.CRICKET_API_KEY || '';
const RATE_LIMIT_DELAY_MS = 3200; // Respect free-tier limits (~18 req/min)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function computeT20Rating(stats, role) {
  const batScore = Math.min(45, (stats.avg || 0) * 0.7 + Math.max(0, (stats.sr || 100) - 100) * 0.35);
  const bowlScore = stats.wkts > 0
    ? Math.min(45, Math.min(25, stats.wkts * 0.14) + Math.max(0, 10 - (stats.econ || 9)) * 6)
    : 0;
  const expBonus = Math.min(10, (stats.mat || 0) * 0.08);

  if (role === 'BAT' || role === 'WK') return Math.round(Math.min(100, 42 + batScore + expBonus));
  if (role === 'BOWL') return Math.round(Math.min(100, 42 + bowlScore + expBonus));
  return Math.round(Math.min(100, 40 + batScore * 0.6 + bowlScore * 0.6 + expBonus));
}

async function fetchCareerT20Stats(playerName) {
  if (!API_URL || !API_KEY) {
    throw new Error('Set CRICKET_API_URL and CRICKET_API_KEY environment variables before running.');
  }
  const searchUrl = `${API_URL}/players?apikey=${encodeURIComponent(API_KEY)}&search=${encodeURIComponent(playerName)}`;
  const searchRes = await fetch(searchUrl);
  const searchJson = await searchRes.json();
  const match = searchJson?.data?.[0];
  if (!match?.id) return null;

  await sleep(RATE_LIMIT_DELAY_MS);
  const infoUrl = `${API_URL}/players_info?apikey=${encodeURIComponent(API_KEY)}&id=${encodeURIComponent(match.id)}`;
  const infoRes = await fetch(infoUrl);
  const infoJson = await infoRes.json();
  const rows = infoJson?.data?.stats || [];

  const getStat = (fn, stat) => {
    const row = rows.find((r) => r.matchtype === 't20' && r.fn === fn && r.stat === stat);
    return row ? Number(row.value) || 0 : 0;
  };

  return {
    mat: getStat('batting', 'm') || getStat('bowling', 'm'),
    runs: getStat('batting', 'runs'),
    avg: getStat('batting', 'avg'),
    sr: getStat('batting', 'sr'),
    wkts: getStat('bowling', 'wkts'),
    econ: getStat('bowling', 'econ')
  };
}

async function main() {
  const raw = await fs.readFile(PLAYERS_PATH, 'utf8');
  const players = JSON.parse(raw);

  const pending = players.filter((p) => !p.t20Stats?.statsSynced);
  console.log(`Loaded ${players.length} players. ${pending.length} need one-time T20 stats sync.`);

  for (const player of pending) {
    try {
      const stats = await fetchCareerT20Stats(player.name);
      if (stats) {
        player.t20Stats = {
          ...stats,
          rating: computeT20Rating(stats, player.role),
          statsSynced: true
        };
        console.log(`Synced: ${player.name} (Rating ${player.t20Stats.rating})`);
      } else {
        console.log(`No match found for: ${player.name}`);
      }
      // Save after each player so progress is never lost if free-tier daily quota is reached
      await fs.writeFile(PLAYERS_PATH, JSON.stringify(players, null, 2));
      await sleep(RATE_LIMIT_DELAY_MS);
    } catch (err) {
      console.error(`Stopped on ${player.name}:`, err.message);
      break;
    }
  }
  console.log('Done. Next step: run `node scripts/seed_supabase.mjs` to store permanently in Postgres.');
}

main();
