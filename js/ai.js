// =========================================================
// Smart AI Franchise Bidding & RTM Engine (Client / Local Mode)
// =========================================================

import {
  MIN_SQUAD_SIZE,
  getEffectiveSquadSize,
  getMaxSafeBid,
  validateBid
} from './rules.js';
import { getPlayerRating } from './rating.js';

// Deterministic hash in [0, 1) so each franchise has a consistent personality per player
function hashUnit(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1000) / 1000;
}

function getBaseMarketValueLakhs(rating, capped) {
  if (rating >= 92) return 1850;      // ₹18.5 Cr
  if (rating >= 88) return 1350;      // ₹13.5 Cr
  if (rating >= 84) return 920;       // ₹9.2 Cr
  if (rating >= 80) return 580;       // ₹5.8 Cr
  if (rating >= 76) return 320;       // ₹3.2 Cr
  if (rating >= 72) return 160;       // ₹1.6 Cr
  if (rating >= 68) return 85;        // ₹85 L
  return capped ? 60 : 40;
}

/**
 * Computes the maximum bid (in Lakhs) that an AI franchise is willing to pay for `player`.
 */
export function computeAiPlayerValuation(team, player) {
  if (!team || !player) return 0;
  const { value: rating } = getPlayerRating(player);
  const baseVal = getBaseMarketValueLakhs(rating, player.capped);

  const squad = team.squad || [];
  const counts = { BAT: 0, WK: 0, AR: 0, BOWL: 0 };
  for (const item of squad) {
    const r = item.player?.role || 'BAT';
    if (counts[r] != null) counts[r] += 1;
  }

  // Role need multiplier
  const role = player.role || 'BAT';
  let needMult = 1.0;
  if (role === 'WK') {
    needMult = counts.WK === 0 ? 1.38 : counts.WK === 1 ? 1.12 : counts.WK >= 3 ? 0.45 : 0.8;
  } else if (role === 'BOWL') {
    needMult = counts.BOWL < 3 ? 1.28 : counts.BOWL < 5 ? 1.12 : counts.BOWL >= 8 ? 0.5 : 0.85;
  } else if (role === 'AR') {
    needMult = counts.AR < 2 ? 1.26 : counts.AR < 4 ? 1.08 : counts.AR >= 6 ? 0.55 : 0.88;
  } else {
    needMult = counts.BAT < 3 ? 1.22 : counts.BAT < 5 ? 1.06 : counts.BAT >= 8 ? 0.55 : 0.88;
  }

  // Purse comfort multiplier (normalized around ₹35 Cr remaining)
  const purseFactor = Math.max(0.45, Math.min(1.4, (team.purse || 0) / 3500));

  // Per-team, per-player affinity variance (0.72x to 1.28x)
  const affinity = 0.72 + hashUnit(`${team.id}:${player.id}`) * 0.56;

  // Urgency boost if team still needs players to reach 18
  const effSize = getEffectiveSquadSize(team);
  const urgencyBoost = effSize < MIN_SQUAD_SIZE ? 1.08 : 0.92;

  const rawVal = baseVal * needMult * (0.65 + 0.35 * purseFactor) * affinity * urgencyBoost;

  // Guard: don't blow >70% of safe purse on a single player unless squad already has 14+ players
  const safe = getMaxSafeBid(team, player);
  if (!safe.allowed || safe.maxBid <= 0) return 0;
  const maxSingleCap = effSize >= 14 ? safe.maxBid : Math.max(player.activeBasePrice || 30, Math.floor(safe.maxBid * 0.7));

  return Math.min(Math.round(rawVal), maxSingleCap);
}

/**
 * Picks the next AI-controlled franchise willing to place `nextBid` on `player`,
 * or returns null if no AI franchise wants to bid higher.
 */
export function pickNextAiBidder({ teams, aiTeamIds, player, nextBid, highestBidderId, skippedTeamIds = [] }) {
  if (!player || !Array.isArray(teams) || !aiTeamIds || aiTeamIds.size === 0) return null;
  const skipped = new Set(skippedTeamIds || []);
  const candidates = [];

  for (const team of teams) {
    if (!aiTeamIds.has(team.id)) continue;
    if (team.id === highestBidderId) continue;
    if (skipped.has(team.id)) continue;

    const check = validateBid(team, player, nextBid);
    if (!check.allowed) continue;

    const valuation = computeAiPlayerValuation(team, player);
    if (valuation >= nextBid) {
      candidates.push({ teamId: team.id, surplus: valuation - nextBid, valuation });
    }
  }

  if (candidates.length === 0) return null;
  // Sort by highest surplus + slight random tie-break so wars feel organic
  candidates.sort((a, b) => (b.surplus + (Math.random() - 0.5) * 80) - (a.surplus + (Math.random() - 0.5) * 80));
  return candidates[0].teamId;
}

/**
 * Decides whether an AI-controlled franchise should exercise its RTM card.
 */
export function shouldAiUseRtm(team, player, price) {
  if (!team || !player) return false;
  const check = validateBid(team, player, price);
  if (!check.allowed) return false;
  const valuation = computeAiPlayerValuation(team, player);
  return valuation >= price * 0.92;
}
