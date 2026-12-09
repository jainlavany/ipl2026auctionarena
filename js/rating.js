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
