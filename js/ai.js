// =========================================================
// Smart Multi-AI Franchise Engine (Client / Local Mode)
// - Supports Difficulty Modes: 'easy' | 'medium' | 'hard'
// - Forms 3+ AI bidding-war cohorts with staggered ceilings so
//   rivals rotate actively and drop out one-by-one realistically
// =========================================================

import {
  MIN_SQUAD_SIZE,
  getAuctionSetId,
  getEffectiveSquadSize,
  getMaxSafeBid,
  validateBid
} from './rules.js';
import { getPlayerRating } from './rating.js';

export const AI_DIFFICULTY_PROFILES = {
  easy: {
    label: 'Easy',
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
    label: 'Medium',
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
    label: 'Hard',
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

export function getAiDifficultyProfile(difficulty) {
  return AI_DIFFICULTY_PROFILES[difficulty] || AI_DIFFICULTY_PROFILES.medium;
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
  if (rating >= 92) return 1900;      // ₹19.0 Cr
  if (rating >= 88) return 1420;      // ₹14.2 Cr
  if (rating >= 84) return 980;       // ₹9.8 Cr
  if (rating >= 80) return 620;       // ₹6.2 Cr
  if (rating >= 76) return 350;       // ₹3.5 Cr
  if (rating >= 72) return 180;       // ₹1.8 Cr
  if (rating >= 68) return 95;        // ₹95 L
  return capped ? 65 : 45;
}

/**
 * Computes the intrinsic valuation (in Lakhs) for `team` on `player`
 * under the chosen `difficulty` ('easy' | 'medium' | 'hard').
 */
export function computeAiPlayerValuation(team, player, difficulty = 'medium') {
  if (!team || !player) return 0;
  const prof = getAiDifficultyProfile(difficulty);
  const { value: rating } = getPlayerRating(player);
  const baseVal = getBaseMarketValueLakhs(rating, player.capped);

  const squad = team.squad || [];
  const counts = { BAT: 0, WK: 0, AR: 0, BOWL: 0 };
  for (const item of squad) {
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

  const purseFactor = Math.max(0.45, Math.min(1.45, (team.purse || 0) / 3500));
  const affinity = 0.78 + hashUnit(`${team.id}:${player.id}`) * 0.44;
  const effSize = getEffectiveSquadSize(team);
  const urgencyBoost = effSize < MIN_SQUAD_SIZE ? 1.1 : 0.92;

  const marqueeMult = (player.auctionSet || getAuctionSetId(player)) === 'MARQUEE' ? 1.48 : 1.0;
  const rawVal = baseVal * marqueeMult * prof.valMult * needMult * (0.7 + 0.3 * purseFactor) * affinity * urgencyBoost;

  const safe = getMaxSafeBid(team, player);
  if (!safe.allowed || safe.maxBid <= 0) return 0;
  const basePrice = player.activeBasePrice || 30;
  const maxSingleCap = effSize >= 15
    ? safe.maxBid
    : Math.max(basePrice, Math.floor(safe.maxBid * prof.capRatio));

  return Math.min(Math.round(rawVal), maxSingleCap);
}

/**
 * Builds a staggered multi-AI bidding cohort (at least 3 AI teams when eligible)
 * so multiple AI franchises actively fight and drop out one-by-one as price rises.
 */
function buildLotAiContenders({ teams, aiTeamIds, player, difficulty, highestBidderId, bidHistory = [] }) {
  const prof = getAiDifficultyProfile(difficulty);
  const { value: rating } = getPlayerRating(player);
  const basePrice = player.activeBasePrice || 30;

  const scored = [];
  for (const team of teams) {
    if (!aiTeamIds.has(team.id)) continue;
    const safe = getMaxSafeBid(team, player);
    if (!safe.allowed || safe.maxBid < basePrice) continue;
    const rawValuation = computeAiPlayerValuation(team, player, difficulty);
    scored.push({ team, rawValuation, maxSafe: safe.maxBid });
  }
  if (scored.length === 0) return [];

  scored.sort((a, b) => b.rawValuation - a.rawValuation);
  const cohortSize = Math.min(scored.length, prof.maxContenders);
  const topAnchor = scored[0].rawValuation;

  // Staggered dropout multipliers: Contender #1 holds longest, #2 drops before #1, #3 drops before #2, etc.
  const tierFactors = difficulty === 'easy'
    ? [1.0, 0.85, 0.74, 0.62, 0.52]
    : difficulty === 'hard'
      ? [1.06, 0.97, 0.89, 0.80, 0.72]
      : [1.0, 0.91, 0.82, 0.71, 0.61];

  // Anti-steal pressure: if a human currently leads cheaply on a strong player, Hard/Medium AI pushes harder
  const humanLeading = Boolean(highestBidderId && !aiTeamIds.has(highestBidderId));
  const antiStealBonus = humanLeading && rating >= 78 ? prof.antiStealBoost : 0;

  return scored.slice(0, cohortSize).map((entry, idx) => {
    const tierTarget = Math.round(topAnchor * (tierFactors[idx] ?? 0.55));
    // Guarantee at least 3 contenders enter the early war when the player has real value
    const minWarFloor = Math.min(entry.maxSafe, basePrice + (basePrice >= 200 ? 100 : 30));
    const blended = idx < prof.minContenders
      ? Math.max(entry.rawValuation, Math.min(tierTarget, entry.maxSafe), minWarFloor)
      : entry.rawValuation;
    const ceiling = Math.min(entry.maxSafe, blended + (idx < 2 ? antiStealBonus : 0));
    return { team: entry.team, teamId: entry.team.id, tier: idx + 1, ceiling };
  });
}

/**
 * Picks the next AI franchise to bid `nextBid` on `player`, rotating smoothly
 * across all active contenders so 3+ AI teams battle and drop out one-by-one.
 */
export function pickNextAiBidder({
  teams,
  aiTeamIds,
  player,
  nextBid,
  highestBidderId,
  skippedTeamIds = [],
  bidHistory = [],
  difficulty = 'medium'
}) {
  if (!player || !Array.isArray(teams) || !aiTeamIds || aiTeamIds.size === 0) return null;
  const skipped = new Set(skippedTeamIds || []);

  const contenders = buildLotAiContenders({
    teams,
    aiTeamIds,
    player,
    difficulty,
    highestBidderId,
    bidHistory
  });

  const active = contenders.filter((c) => {
    if (c.teamId === highestBidderId) return false;
    if (skipped.has(c.teamId)) return false;
    if (c.ceiling < nextBid) return false;
    return validateBid(c.team, player, nextBid).allowed;
  });

  if (active.length === 0) return null;

  // Smart rotation: prioritize active contenders who haven't bid most recently
  // so 3+ AI franchises visibly trade blows before lower tiers drop out one-by-one!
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

export function shouldAiUseRtm(team, player, price, difficulty = 'medium') {
  if (!team || !player) return false;
  const check = validateBid(team, player, price);
  if (!check.allowed) return false;
  const prof = getAiDifficultyProfile(difficulty);
  const valuation = computeAiPlayerValuation(team, player, difficulty);
  return valuation >= price * prof.rtmFactor;
}
