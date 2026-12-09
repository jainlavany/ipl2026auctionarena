/**
 * BULK CSV IMPORTER: Populate Career T20 Stats & Ratings into data/players_master.json
 * Supports either ONE combined CSV or TWO separate Batting + Bowling CSVs (Kaggle / Cricsheet / Cricinfo).
 *
 * Usage:
 *   node scripts/import_stats_csv.mjs path/to/t20_stats.csv
 *   node scripts/import_stats_csv.mjs path/to/batting.csv path/to/bowling.csv
 *   node scripts/import_stats_csv.mjs path/to/t20_stats.csv --force   (overwrite already-synced players)
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLAYERS_PATH = path.resolve(__dirname, '../data/players_master.json');

function computeT20Rating(stats, role) {
  const batScore = Math.min(45, (stats.avg || 0) * 0.7 + Math.max(0, (stats.sr || 100) - 100) * 0.35);
  const bowlScore = (stats.wkts || 0) > 0
    ? Math.min(45, Math.min(25, stats.wkts * 0.14) + Math.max(0, 10 - (stats.econ || 9)) * 6)
    : 0;
  const expBonus = Math.min(10, (stats.mat || 0) * 0.08);

  if (role === 'BAT' || role === 'WK') return Math.round(Math.min(100, 42 + batScore + expBonus));
  if (role === 'BOWL') return Math.round(Math.min(100, 42 + bowlScore + expBonus));
  return Math.round(Math.min(100, 40 + batScore * 0.6 + bowlScore * 0.6 + expBonus));
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function parseCsv(text) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
  return lines.slice(1).map((line) => {
    const cols = parseCsvLine(line);
    const row = {};
    headers.forEach((h, idx) => { row[h] = cols[idx] ?? ''; });
    return row;
  });
}

function normalizeName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\(.*?\)/g, '') // Strip country suffix like "(IND)"
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function toShortKey(normName) {
  const parts = normName.split(' ').filter(Boolean);
  if (parts.length < 2) return normName;
  return `${parts[0][0]} ${parts[parts.length - 1]}`;
}

function pickNum(row, keys) {
  for (const k of keys) {
    if (row[k] !== undefined && row[k] !== '' && row[k] !== '-' && row[k] !== 'NA' && row[k] !== 'null') {
      const n = Number(String(row[k]).replace(/[*+,]/g, ''));
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

function pickStr(row, keys) {
  for (const k of keys) {
    if (row[k]) return row[k];
  }
  return '';
}

async function main() {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const csvFiles = args.filter((a) => !a.startsWith('--'));

  if (csvFiles.length === 0) {
    console.error('Usage: node scripts/import_stats_csv.mjs <stats.csv> [bowling.csv] [--force]');
    process.exit(1);
  }

  // Merge all CSV rows keyed by normalized player name
  const statsByFull = new Map();
  const statsByShort = new Map();

  for (const file of csvFiles) {
    const text = await fs.readFile(path.resolve(file), 'utf8');
    const rows = parseCsv(text);
    console.log(`Read ${rows.length} rows from ${path.basename(file)}`);

    for (const row of rows) {
      const rawName = pickStr(row, ['player', 'player_name', 'name', 'full_name', 'batter', 'batsman', 'bowler']);
      const norm = normalizeName(rawName);
      if (!norm) continue;

      const cur = statsByFull.get(norm) || { mat: null, runs: null, avg: null, sr: null, wkts: null, econ: null };
      const mat = pickNum(row, ['mat', 'matches', 'm', 'match', 'inns', 'innings']);
      const runs = pickNum(row, ['runs', 'r', 'total_runs', 'bat_runs', 'runs_scored']);
      const avg = pickNum(row, ['bat_avg', 'batting_avg', 'batting_average', 'avg', 'ave', 'average']);
      const sr = pickNum(row, ['bat_sr', 'batting_sr', 'strike_rate', 'sr', 'batting_strike_rate']);
      const wkts = pickNum(row, ['wkts', 'wickets', 'w', 'total_wickets', 'wickets_taken']);
      const econ = pickNum(row, ['econ', 'economy', 'eco', 'bowl_econ', 'economy_rate']);

      if (mat != null) cur.mat = Math.max(cur.mat || 0, Math.round(mat));
      if (runs != null) cur.runs = Math.round(runs);
      if (avg != null && (runs != null || cur.avg == null)) cur.avg = Number(avg.toFixed(2));
      if (sr != null && (runs != null || cur.sr == null)) cur.sr = Number(sr.toFixed(2));
      if (wkts != null) cur.wkts = Math.round(wkts);
      if (econ != null) cur.econ = Number(econ.toFixed(2));

      statsByFull.set(norm, cur);
      const shortKey = toShortKey(norm);
      if (!statsByShort.has(shortKey)) statsByShort.set(shortKey, cur);
      else statsByShort.set(shortKey, null); // Mark ambiguous short key
    }
  }

  const players = JSON.parse(await fs.readFile(PLAYERS_PATH, 'utf8'));
  let updated = 0;
  let skippedExisting = 0;
  let unmatched = 0;

  for (const p of players) {
    if (p.t20Stats?.statsSynced && !force) {
      skippedExisting++;
      continue;
    }
    const norm = normalizeName(p.name);
    const match = statsByFull.get(norm) || statsByShort.get(toShortKey(norm));
    if (!match || (match.mat == null && match.runs == null && match.wkts == null)) {
      unmatched++;
      continue;
    }

    const cleanStats = {
      mat: match.mat ?? 0,
      runs: match.runs ?? 0,
      avg: match.avg,
      sr: match.sr,
      wkts: match.wkts ?? 0,
      econ: match.econ
    };
    p.t20Stats = {
      ...cleanStats,
      rating: computeT20Rating(cleanStats, p.role),
      statsSynced: true
    };
    updated++;
  }

  await fs.writeFile(PLAYERS_PATH, JSON.stringify(players));
  console.log(`\nImport complete!`);
  console.log(`- Updated players: ${updated}`);
  console.log(`- Kept already-synced players: ${skippedExisting}`);
  console.log(`- Remaining without CSV match: ${unmatched}`);
  console.log(`\nNext: run 'node scripts/seed_supabase.mjs' and redeploy Netlify to publish the new stats.`);
}

main().catch((err) => {
  console.error('Import failed:', err.message);
  process.exit(1);
});
