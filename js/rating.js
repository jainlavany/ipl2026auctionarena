// =========================================================
// Post-Auction Team Rating Algorithm
// Team Score = (sum of player T20 ratings × position weight)
//            + squad balance bonus
//            + overseas balance bonus
//            + value-for-money bonus
//            − weak-position penalty
// Value Score = player_T20_rating / purchase_price_in_Cr
// =========================================================

import { MIN_SQUAD_SIZE, getOverseasCount } from './rules.js';

export const POSITION_WEIGHTS = {
  AR: 1.15,
  WK: 1.10,
  BOWL: 1.05,
  BAT: 1.00
};

export function getPlayerRating(player) {
  if (player?.t20Stats?.statsSynced && Number.isFinite(Number(player.t20Stats.rating))) {
    return { value: Number(player.t20Stats.rating), baseline: false };
  }
  // Transparent deterministic baseline until one-time DB T20 stats sync is run
  const base = player?.capped ? 76 : 66;
  const priceBoost = Math.min(12, Math.floor((player?.officialBasePriceLakhs || 30) / 25));
  return { value: Math.min(92, base + priceBoost), baseline: true };
}

export function computePlayerValueScore(player, priceLakhs) {
  const { value: rating } = getPlayerRating(player);
  const priceCr = Math.max(0.3, (priceLakhs || 30) / 100); // Floor at ₹30 L (0.3 Cr)
  return rating / priceCr;
}

export function rateTeam(team) {
  const squad = team.squad || [];
  const counts = { BAT: 0, WK: 0, AR: 0, BOWL: 0 };
  let usingBaselineRatings = false;

  const evaluated = squad.map((item) => {
    const role = item.player.role || 'BAT';
    if (counts[role] != null) counts[role] += 1;
    const { value: rating, baseline } = getPlayerRating(item.player);
    if (baseline) usingBaselineRatings = true;
    const weight = POSITION_WEIGHTS[role] || 1.0;
    const weightedRating = rating * weight;
    const valueScore = computePlayerValueScore(item.player, item.price);
    return {
      player: item.player,
      price: item.price,
      acquisition: item.acquisition,
      rating,
      weight,
      weightedRating,
      valueScore
    };
  });

  // Sort by weighted rating descending so Best 11 carry full weight and bench adds 25% depth value
  const sortedByQuality = [...evaluated].sort((a, b) => b.weightedRating - a.weightedRating);
  const xi = sortedByQuality.slice(0, 11);
  const bench = sortedByQuality.slice(11);

  const weightedQualityScore =
    xi.reduce((s, p) => s + p.weightedRating, 0) +
    bench.reduce((s, p) => s + p.weightedRating * 0.25, 0);

  // Squad Balance Bonus (max +120)
  let squadBalanceBonus = 0;
  if (counts.BAT >= 4) squadBalanceBonus += 25;
  if (counts.WK >= 2) squadBalanceBonus += 25;
  if (counts.AR >= 3) squadBalanceBonus += 25;
  if (counts.BOWL >= 5) squadBalanceBonus += 25;
  if (squad.length >= MIN_SQUAD_SIZE) squadBalanceBonus += 20;

  // Overseas Balance Bonus (max +60; ideal IPL squad has 4–8 overseas options)
  const overseasCount = getOverseasCount(team);
  let overseasBalanceBonus = 0;
  if (overseasCount >= 4 && overseasCount <= 8) overseasBalanceBonus = 60;
  else if (overseasCount >= 2 && overseasCount < 4) overseasBalanceBonus = 30;
  else if (overseasCount === 1) overseasBalanceBonus = 10;

  // Value-for-Money Bonus: average capped player Value Score scaled cleanly (max +150)
  const avgCappedValue = evaluated.length > 0
    ? evaluated.reduce((s, p) => s + Math.min(250, p.valueScore), 0) / evaluated.length
    : 0;
  const valueForMoneyBonus = Math.min(150, avgCappedValue * 0.6);

  // Weak-Position Penalty
  let weakPositionPenalty = 0;
  const weaknesses = [];
  if (counts.WK < 1) { weakPositionPenalty += 50; weaknesses.push('No WK'); }
  if (counts.BAT < 3) { weakPositionPenalty += 40; weaknesses.push('Thin Batting (<3)'); }
  if (counts.AR < 2) { weakPositionPenalty += 35; weaknesses.push('Few All-Rounders (<2)'); }
  if (counts.BOWL < 4) { weakPositionPenalty += 50; weaknesses.push('Weak Bowling (<4)'); }
  if (squad.length < MIN_SQUAD_SIZE) {
    weakPositionPenalty += 60;
    weaknesses.push(`Under Min Squad (${squad.length}/${MIN_SQUAD_SIZE})`);
  }

  const totalScore = Math.max(
    0,
    weightedQualityScore + squadBalanceBonus + overseasBalanceBonus + valueForMoneyBonus - weakPositionPenalty
  );

  const bestValuePick = evaluated.length > 0
    ? [...evaluated].sort((a, b) => b.valueScore - a.valueScore)[0]
    : null;

  return {
    teamId: team.id,
    teamName: team.name,
    color: team.color,
    ownerName: team.ownerName || '',
    squadSize: squad.length,
    overseasCount,
    purseLeft: team.purse,
    counts,
    weightedQualityScore: Number(weightedQualityScore.toFixed(1)),
    squadBalanceBonus,
    overseasBalanceBonus,
    valueForMoneyBonus: Number(valueForMoneyBonus.toFixed(1)),
    weakPositionPenalty,
    weaknesses,
    totalScore: Number(totalScore.toFixed(1)),
    bestValuePick,
    usingBaselineRatings
  };
}

export function rateAllTeams(teams) {
  return teams
    .map((t) => rateTeam(t))
    .sort((a, b) => b.totalScore - a.totalScore)
    .map((entry, idx) => ({ ...entry, rank: idx + 1 }));
}

const ROLE_ORDER = { BAT: 1, WK: 2, AR: 3, BOWL: 4 };

export function buildBestPlayingXI(team) {
  const squad = (team?.squad || []).map((item) => {
    const { value: rating, baseline } = getPlayerRating(item.player);
    return {
      player: item.player,
      price: item.price,
      acquisition: item.acquisition,
      rating,
      baseline,
      role: item.player?.role || 'BAT',
      overseas: Boolean(item.player?.overseas)
    };
  });

  const sorted = [...squad].sort((a, b) => b.rating - a.rating);
  const picked = [];
  const pickedIds = new Set();
  let osUsed = 0;

  const tryPick = (predicate) => {
    const candidate = sorted.find(
      (item) =>
        !pickedIds.has(item.player.id) &&
        (!item.overseas || osUsed < 4) &&
        predicate(item)
    );
    if (!candidate) return false;
    picked.push(candidate);
    pickedIds.add(candidate.player.id);
    if (candidate.overseas) osUsed += 1;
    return true;
  };

  // 1. Mandatory 1 Wicketkeeper
  tryPick((p) => p.role === 'WK');

  // 2. Core Bowling Attack (target 3 specialist BOWL + 2 AR/BOWL = 5 bowling options)
  for (let i = 0; i < 3; i++) tryPick((p) => p.role === 'BOWL');
  for (let i = 0; i < 2; i++) tryPick((p) => p.role === 'AR');

  // 3. Top-order Batters (target at least 3 BAT/WK)
  while (picked.filter((p) => p.role === 'BAT' || p.role === 'WK').length < 4 && picked.length < 11) {
    if (!tryPick((p) => p.role === 'BAT' || p.role === 'WK')) break;
  }

  // 4. Ensure at least 5 bowling options (BOWL + AR) if available
  while (picked.filter((p) => p.role === 'BOWL' || p.role === 'AR').length < 5 && picked.length < 11) {
    if (!tryPick((p) => p.role === 'BOWL' || p.role === 'AR')) break;
  }

  // 5. Fill remaining slots up to 11 with highest-rated eligible players (max 4 overseas)
  while (picked.length < 11) {
    if (!tryPick(() => true)) break;
  }

  // Realistic batting order: BAT -> WK -> AR -> BOWL (highest rating first within role)
  const xi = [...picked].sort((a, b) => {
    const ra = ROLE_ORDER[a.role] || 5;
    const rb = ROLE_ORDER[b.role] || 5;
    if (ra !== rb) return ra - rb;
    return b.rating - a.rating;
  });

  // Impact Player: highest-rated bench player (if XI already has 4 OS, prefer Indian Impact Sub per IPL rules)
  const bench = sorted.filter((p) => !pickedIds.has(p.player.id));
  const impactSub =
    (osUsed >= 4 ? bench.find((p) => !p.overseas) : bench[0]) ||
    bench[0] ||
    null;

  const avgOf = (arr) => (arr.length > 0 ? Number((arr.reduce((s, p) => s + p.rating, 0) / arr.length).toFixed(1)) : 0);
  const batters = xi.filter((p) => p.role === 'BAT' || p.role === 'WK' || p.role === 'AR');
  const bowlers = xi.filter((p) => p.role === 'BOWL' || p.role === 'AR');
  const allRounders = xi.filter((p) => p.role === 'AR');

  return {
    teamId: team?.id || '',
    teamName: team?.name || '',
    color: team?.color || '#facc15',
    xi,
    impactSub,
    overseasCount: osUsed,
    bowlingOptions: bowlers.length,
    hasWk: xi.some((p) => p.role === 'WK'),
    xiAvgRating: avgOf(xi),
    battingStrength: avgOf(batters),
    bowlingStrength: avgOf(bowlers),
    allRounderStrength: avgOf(allRounders)
  };
}

export function compareTwoTeams(teamA, teamB) {
  const rateA = rateTeam(teamA);
  const rateB = rateTeam(teamB);
  const xiA = buildBestPlayingXI(teamA);
  const xiB = buildBestPlayingXI(teamB);

  const metrics = [
    { label: 'OVERALL TEAM SCORE', a: rateA.totalScore, b: rateB.totalScore, suffix: ' PTS' },
    { label: 'PLAYING XI AVG RATING', a: xiA.xiAvgRating, b: xiB.xiAvgRating, suffix: '/100' },
    { label: 'BATTING STRENGTH', a: xiA.battingStrength, b: xiB.battingStrength, suffix: '/100' },
    { label: 'BOWLING STRENGTH', a: xiA.bowlingStrength, b: xiB.bowlingStrength, suffix: '/100' },
    { label: 'ALL-ROUNDER DEPTH', a: xiA.allRounderStrength, b: xiB.allRounderStrength, suffix: '/100' },
    { label: 'VALUE-FOR-MONEY BONUS', a: rateA.valueForMoneyBonus, b: rateB.valueForMoneyBonus, suffix: ' PTS' }
  ];

  let winsA = 0;
  let winsB = 0;
  for (const m of metrics) {
    if (m.a > m.b) winsA += 1;
    else if (m.b > m.a) winsB += 1;
  }

  return { rateA, rateB, xiA, xiB, metrics, winsA, winsB };
}


// =========================================================
// Post-Auction IPL 2026 Season Simulator (League + Playoffs)
// =========================================================
function computeTeamMatchProfile(team) {
  const xiRes = buildBestPlayingXI(team);
  const rated = rateTeam(team);
  const completeness = Math.min(1, xiRes.xi.length / 11);
  const batBase = (xiRes.battingStrength || 60) * (0.65 + 0.35 * completeness);
  const bowlBase = (xiRes.bowlingStrength || 60) * (0.65 + 0.35 * completeness);
  const balanceBonus =
    (xiRes.hasWk ? 2.0 : -3.5) +
    (xiRes.bowlingOptions >= 5 ? 2.0 : -3.0) +
    (xiRes.impactSub ? Math.min(3, (xiRes.impactSub.rating - 68) * 0.12) : 0);
  return {
    teamId: team.id,
    teamName: team.name,
    color: team.color || '#facc15',
    text: team.text || '#07090f',
    xiRes,
    rated,
    batPower: Math.max(45, batBase + balanceBonus * 0.5),
    bowlPower: Math.max(45, bowlBase + balanceBonus * 0.5),
    overallPower: Math.max(45, (batBase + bowlBase) / 2 + balanceBonus)
  };
}

function randNormal(mean = 0, std = 1) {
  const u1 = Math.max(1e-7, Math.random());
  const u2 = Math.random();
  return mean + std * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function simulateT20Match(profA, profB, playerStatsMap) {
  // First innings: Team A bats vs Team B bowls
  const expA = 172 + (profA.batPower - profB.bowlPower) * 1.15;
  const runsA = Math.max(108, Math.min(252, Math.round(expA + randNormal(0, 18))));
  const wktsA = Math.max(1, Math.min(10, Math.round(5.5 + (profB.bowlPower - profA.batPower) * 0.08 + randNormal(0, 2.0))));

  // Second innings: Team B chases vs Team A bowls
  const expB = 171 + (profB.batPower - profA.bowlPower) * 1.15;
  let runsB = Math.max(105, Math.min(256, Math.round(expB + randNormal(0, 18))));
  if (runsB === runsA) {
    // Super Over tie-breaker biased slightly by overall strength
    const aWinsSuper = Math.random() < (0.5 + (profA.overallPower - profB.overallPower) * 0.012);
    if (aWinsSuper) runsB = runsA - 1;
    else runsB = runsA + 1;
  }

  let winner, loser, oversA = 20.0, oversB = 20.0, wktsB, margin;
  if (runsA > runsB) {
    winner = profA.teamId;
    loser = profB.teamId;
    wktsB = Math.max(4, Math.min(10, Math.round(7.2 + (runsA - runsB) * 0.05 + randNormal(0, 1.4))));
    margin = `${profA.teamId} won by ${runsA - runsB} runs`;
  } else {
    winner = profB.teamId;
    loser = profA.teamId;
    runsB = Math.min(runsA + 4, Math.max(runsA + 1, runsB));
    wktsB = Math.max(1, Math.min(9, Math.round(4.2 - (profB.overallPower - profA.overallPower) * 0.04 + randNormal(0, 1.8))));
    const ballsSaved = Math.max(1, Math.min(26, Math.round(6 + (profB.batPower - profA.bowlPower) * 0.25 + Math.random() * 10)));
    oversB = Number(((120 - ballsSaved) / 6).toFixed(2));
    margin = `${profB.teamId} won by ${10 - wktsB} wkts`;
  }

  // Credit realistic individual runs & wickets to Best XI players for Orange/Purple Cap + MVP
  const distributeBatting = (prof, totalRuns) => {
    const batters = prof.xiRes.xi.filter((p) => p.role === 'BAT' || p.role === 'WK' || p.role === 'AR');
    if (batters.length === 0) return;
    const weights = batters.map((b, idx) => Math.max(1, (b.rating - 55) * (idx < 4 ? 1.35 : 0.75) * (0.6 + Math.random() * 0.8)));
    const wSum = weights.reduce((s, w) => s + w, 0);
    batters.forEach((b, idx) => {
      const share = Math.round((totalRuns * 0.86) * (weights[idx] / wSum));
      const key = `${prof.teamId}:${b.player.id}`;
      const rec = playerStatsMap.get(key) || {
        player: b.player, teamId: prof.teamId, teamColor: prof.color, rating: b.rating, runs: 0, wickets: 0, matches: 0
      };
      rec.runs += share;
      rec.matches += 1;
      playerStatsMap.set(key, rec);
    });
  };

  const distributeBowling = (prof, totalWkts) => {
    const bowlers = prof.xiRes.xi.filter((p) => p.role === 'BOWL' || p.role === 'AR');
    if (bowlers.length === 0) return;
    let remaining = Math.min(10, totalWkts);
    const weights = bowlers.map((b) => Math.max(1, (b.rating - 55) * (b.role === 'BOWL' ? 1.4 : 0.8) * (0.5 + Math.random())));
    const wSum = weights.reduce((s, w) => s + w, 0);
    bowlers.forEach((b, idx) => {
      const key = `${prof.teamId}:${b.player.id}`;
      const rec = playerStatsMap.get(key) || {
        player: b.player, teamId: prof.teamId, teamColor: prof.color, rating: b.rating, runs: 0, wickets: 0, matches: 0
      };
      const w = idx === bowlers.length - 1
        ? Math.min(remaining, Math.round(totalWkts * (weights[idx] / wSum)))
        : Math.min(remaining, Math.round(totalWkts * (weights[idx] / wSum)));
      remaining = Math.max(0, remaining - w);
      rec.wickets += w;
      if (rec.matches === 0) rec.matches += 1;
      playerStatsMap.set(key, rec);
    });
  };

  distributeBatting(profA, runsA);
  distributeBatting(profB, runsB);
  distributeBowling(profB, wktsA);
  distributeBowling(profA, wktsB);

  return {
    teamA: profA.teamId,
    teamB: profB.teamId,
    runsA,
    wktsA,
    oversA,
    runsB,
    wktsB,
    oversB,
    winner,
    loser,
    margin,
    scoreA: `${runsA}/${wktsA}`,
    scoreB: `${runsB}/${wktsB}`
  };
}

export function simulateIplSeason(teams) {
  if (!Array.isArray(teams) || teams.length < 4) return null;
  const profiles = teams.map(computeTeamMatchProfile);
  const byId = Object.fromEntries(profiles.map((p) => [p.teamId, p]));
  const playerStatsMap = new Map();

  // Initialize League Table
  const tableMap = Object.fromEntries(
    profiles.map((p) => [
      p.teamId,
      {
        teamId: p.teamId,
        teamName: p.teamName,
        color: p.color,
        xiAvgRating: p.xiRes.xiAvgRating,
        played: 0,
        won: 0,
        lost: 0,
        pts: 0,
        runsFor: 0,
        oversFor: 0,
        runsAgainst: 0,
        oversAgainst: 0,
        nrr: 0
      }
    ])
  );

  // Build balanced 14-match IPL schedule (each of 10 teams plays 9 others once + 5 others twice = 70 league matches)
  const ids = profiles.map((p) => p.teamId);
  const fixtures = [];
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      fixtures.push([ids[i], ids[j]]);
    }
  }
  // Second leg: 5 extra matches per team (25 fixtures) via circular pairing
  const n = ids.length;
  for (let i = 0; i < n; i++) {
    for (let step = 1; step <= 2; step++) {
      const j = (i + step) % n;
      fixtures.push([ids[j], ids[i]]);
    }
  }
  for (let i = 0; i < Math.floor(n / 2); i++) {
    fixtures.push([ids[i], ids[i + Math.floor(n / 2)]]);
  }

  for (const [aId, bId] of fixtures) {
    const res = simulateT20Match(byId[aId], byId[bId], playerStatsMap);
    const rowA = tableMap[aId];
    const rowB = tableMap[bId];
    rowA.played += 1;
    rowB.played += 1;
    rowA.runsFor += res.runsA;
    rowA.oversFor += res.oversA;
    rowA.runsAgainst += res.runsB;
    rowA.oversAgainst += res.oversB;
    rowB.runsFor += res.runsB;
    rowB.oversFor += res.oversB;
    rowB.runsAgainst += res.runsA;
    rowB.oversAgainst += res.oversA;
    if (res.winner === aId) {
      rowA.won += 1;
      rowA.pts += 2;
      rowB.lost += 1;
    } else {
      rowB.won += 1;
      rowB.pts += 2;
      rowA.lost += 1;
    }
  }

  const standings = Object.values(tableMap)
    .map((r) => {
      const forRate = r.oversFor > 0 ? r.runsFor / r.oversFor : 0;
      const agRate = r.oversAgainst > 0 ? r.runsAgainst / r.oversAgainst : 0;
      return { ...r, nrr: Number((forRate - agRate).toFixed(3)) };
    })
    .sort((a, b) => b.pts - a.pts || b.nrr - a.nrr || b.xiAvgRating - a.xiAvgRating)
    .map((r, idx) => ({ ...r, pos: idx + 1 }));

  const top4 = standings.slice(0, 4).map((r) => r.teamId);
  const q1 = simulateT20Match(byId[top4[0]], byId[top4[1]], playerStatsMap);
  const elim = simulateT20Match(byId[top4[2]], byId[top4[3]], playerStatsMap);
  const q2 = simulateT20Match(byId[q1.loser], byId[elim.winner], playerStatsMap);
  const finalMatch = simulateT20Match(byId[q1.winner], byId[q2.winner], playerStatsMap);

  const allPlayerStats = Array.from(playerStatsMap.values());
  const orangeCap = [...allPlayerStats].sort((a, b) => b.runs - a.runs)[0] || null;
  const purpleCap = [...allPlayerStats].sort((a, b) => b.wickets - a.wickets)[0] || null;
  const mvp = [...allPlayerStats]
    .map((p) => ({
      ...p,
      mvpPoints: Math.round(p.runs * 0.45 + p.wickets * 14 + (p.teamId === finalMatch.winner ? 25 : 0))
    }))
    .sort((a, b) => b.mvpPoints - a.mvpPoints)[0] || null;

  return {
    simulatedAt: Date.now(),
    standings,
    playoffs: { q1, elim, q2, final: finalMatch },
    champion: byId[finalMatch.winner],
    runnerUp: byId[finalMatch.loser],
    orangeCap,
    purpleCap,
    mvp
  };
}
