// =========================================================
// Smart Multi-AI Franchise Engine (Cloudflare Worker DO)
// - Supports Difficulty Modes: 'easy' | 'medium' | 'hard'
// - Forms 3+ AI bidding-war cohorts with staggered ceilings so
//   rivals rotate actively and drop out one-by-one realistically
// =========================================================

import {
  MIN_SQUAD_SIZE,
  MAX_OVERSEAS,
  MAX_SQUAD_SIZE,
  MIN_BASE_PRICE_LAKHS,
  getAuctionSetId,
  getEffectiveSquadSize,
  getMinReserveNeeded,
  getOverseasCount,
  validateBid
} from './rules.js';

export const AI_DIFFICULTY_PROFILES = {
  easy: {
    valMult: 0.74,
    capRatio: 0.55,
    minContenders: 3,
    maxContenders: 3,
    delayMin: 1350,
    delayMax: 2450,
    rtmFactor: 1.08,
    antiStealBoost: 0
  },
  medium: {
    valMult: 1.0,
    capRatio: 0.72,
    minContenders: 3,
    maxContenders: 4,
    delayMin: 950,
    delayMax: 1950,
    rtmFactor: 0.94,
    antiStealBoost: 120
  },
  hard: {
    valMult: 1.22,
    capRatio: 0.86,
    minContenders: 4,
    maxContenders: 5,
    delayMin: 700,
    delayMax: 1500,
    rtmFactor: 0.84,
    antiStealBoost: 280
  }
};

export function getAiDifficultyProfileServer(difficulty) {
  return AI_DIFFICULTY_PROFILES[difficulty] || AI_DIFFICULTY_PROFILES.medium;
}

function getServerPlayerRating(player) {
  if (player?.t20Stats?.statsSynced && Number.isFinite(Number(player.t20Stats.rating))) {
    return Number(player.t20Stats.rating);
  }
  const base = player?.capped ? 76 : 66;
  const priceBoost = Math.min(12, Math.floor((player?.officialBasePriceLakhs || 30) / 25));
  return Math.min(92, base + priceBoost);
}

function hashUnit(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1000) / 1000;
}

function getBaseMarketValueLakhs(rating, capped) {
  if (rating >= 92) return 1900;
  if (rating >= 88) return 1420;
  if (rating >= 84) return 980;
  if (rating >= 80) return 620;
  if (rating >= 76) return 350;
  if (rating >= 72) return 180;
  if (rating >= 68) return 95;
  return capped ? 65 : 45;
}

function getServerMaxSafeBid(hydratedTeam, player) {
  if (!hydratedTeam || !player) return 0;
  if (getEffectiveSquadSize(hydratedTeam) >= MAX_SQUAD_SIZE) return 0;
  if (player.overseas && getOverseasCount(hydratedTeam) >= MAX_OVERSEAS) return 0;
  const reserveNeeded = getMinReserveNeeded(getEffectiveSquadSize(hydratedTeam) + 1);
  return Math.max(0, (hydratedTeam.purse || 0) - reserveNeeded);
}

export function computeAiPlayerValuationServer(hydratedTeam, player, difficulty = 'medium') {
  if (!hydratedTeam || !player) return 0;
  const prof = getAiDifficultyProfileServer(difficulty);
  const maxSafe = getServerMaxSafeBid(hydratedTeam, player);
  const base = player.activeBasePrice || player.officialBasePriceLakhs || MIN_BASE_PRICE_LAKHS;
  if (maxSafe < base) return 0;

  const rating = getServerPlayerRating(player);
  const baseVal = getBaseMarketValueLakhs(rating, player.capped);

  const counts = { BAT: 0, WK: 0, AR: 0, BOWL: 0 };
  for (const item of hydratedTeam.squad || []) {
    const r = item.player?.role || 'BAT';
    if (counts[r] != null) counts[r] += 1;
  }

  const role = player.role || 'BAT';
  let needMult = 1.0;
  if (role === 'WK') {
    needMult = counts.WK === 0 ? 1.42 : counts.WK === 1 ? 1.15 : counts.WK >= 3 ? 0.5 : 0.85;
  } else if (role === 'BOWL') {
    needMult = counts.BOWL < 3 ? 1.32 : counts.BOWL < 5 ? 1.14 : counts.BOWL >= 8 ? 0.55 : 0.88;
  } else if (role === 'AR') {
    needMult = counts.AR < 2 ? 1.3 : counts.AR < 4 ? 1.12 : counts.AR >= 6 ? 0.58 : 0.9;
  } else {
    needMult = counts.BAT < 3 ? 1.24 : counts.BAT < 5 ? 1.08 : counts.BAT >= 8 ? 0.58 : 0.9;
  }

  const purseFactor = Math.max(0.45, Math.min(1.45, (hydratedTeam.purse || 0) / 3500));
  const affinity = 0.78 + hashUnit(`${hydratedTeam.id}:${player.id}`) * 0.44;
  const effSize = getEffectiveSquadSize(hydratedTeam);
  const urgencyBoost = effSize < MIN_SQUAD_SIZE ? 1.1 : 0.92;

  const marqueeMult = (player.auctionSet || getAuctionSetId(player)) === 'MARQUEE' ? 1.48 : 1.0;
  const rawVal = baseVal * marqueeMult * prof.valMult * needMult * (0.7 + 0.3 * purseFactor) * affinity * urgencyBoost;
  const maxSingleCap = effSize >= 15
    ? maxSafe
    : Math.max(base, Math.floor(maxSafe * prof.capRatio));

  return Math.min(Math.round(rawVal), maxSingleCap);
}

export function pickNextAiBidderServer({
  hydratedTeams,
  aiTeamIds,
  player,
  nextBid,
  highestBidderId,
  skippedTeamIds = [],
  bidHistory = [],
  difficulty = 'medium'
}) {
  if (!player || !Array.isArray(hydratedTeams) || !aiTeamIds || aiTeamIds.size === 0) return null;
  const prof = getAiDifficultyProfileServer(difficulty);
  const skipped = new Set(skippedTeamIds || []);
  const rating = getServerPlayerRating(player);
  const basePrice = player.activeBasePrice || MIN_BASE_PRICE_LAKHS;

  const scored = [];
  for (const team of hydratedTeams) {
    if (!aiTeamIds.has(team.id)) continue;
    const maxSafe = getServerMaxSafeBid(team, player);
    if (maxSafe < basePrice) continue;
    const rawValuation = computeAiPlayerValuationServer(team, player, difficulty);
    scored.push({ team, rawValuation, maxSafe });
  }
  if (scored.length === 0) return null;

  scored.sort((a, b) => b.rawValuation - a.rawValuation);
  const cohortSize = Math.min(scored.length, prof.maxContenders);
  const topAnchor = scored[0].rawValuation;

  const tierFactors = difficulty === 'easy'
    ? [1.0, 0.85, 0.74, 0.62, 0.52]
    : difficulty === 'hard'
      ? [1.06, 0.97, 0.89, 0.80, 0.72]
      : [1.0, 0.91, 0.82, 0.71, 0.61];

  const humanLeading = Boolean(highestBidderId && !aiTeamIds.has(highestBidderId));
  const antiStealBonus = humanLeading && rating >= 78 ? prof.antiStealBoost : 0;

  const contenders = scored.slice(0, cohortSize).map((entry, idx) => {
    const tierTarget = Math.round(topAnchor * (tierFactors[idx] ?? 0.55));
    const minWarFloor = Math.min(entry.maxSafe, basePrice + (basePrice >= 200 ? 100 : 30));
    const blended = idx < prof.minContenders
      ? Math.max(entry.rawValuation, Math.min(tierTarget, entry.maxSafe), minWarFloor)
      : entry.rawValuation;
    const ceiling = Math.min(entry.maxSafe, blended + (idx < 2 ? antiStealBonus : 0));
    return { team: entry.team, teamId: entry.team.id, ceiling };
  });

  const active = contenders.filter((c) => {
    if (c.teamId === highestBidderId) return false;
    if (skipped.has(c.teamId)) return false;
    if (c.ceiling < nextBid) return false;
    return validateBid(c.team, player, nextBid).allowed;
  });

  if (active.length === 0) return null;

  const recentOrder = bidHistory.slice(0, 6).map((b) => b.teamId);
  active.sort((a, b) => {
    const recA = recentOrder.indexOf(a.teamId);
    const recB = recentOrder.indexOf(b.teamId);
    const scoreA = (recA === -1 ? 10 : recA) * 100 + (a.ceiling - nextBid) * 0.15;
    const scoreB = (recB === -1 ? 10 : recB) * 100 + (b.ceiling - nextBid) * 0.15;
    return scoreB - scoreA;
  });

  return active[0].teamId;
}

export function shouldAiUseRtmServer(hydratedTeam, player, price, difficulty = 'medium') {
  if (!hydratedTeam || !player) return false;
  const check = validateBid(hydratedTeam, player, price);
  if (!check.allowed) return false;
  const prof = getAiDifficultyProfileServer(difficulty);
  return computeAiPlayerValuationServer(hydratedTeam, player, difficulty) >= price * prof.rtmFactor;
}
