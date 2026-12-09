// =========================================================
// Smart AI Franchise Bidding & RTM Engine (Cloudflare Worker DO)
// =========================================================

import {
  MIN_SQUAD_SIZE,
  MAX_OVERSEAS,
  MAX_SQUAD_SIZE,
  MIN_BASE_PRICE_LAKHS,
  getEffectiveSquadSize,
  getMinReserveNeeded,
  getOverseasCount,
  validateBid
} from './rules.js';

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
  if (rating >= 92) return 1850;
  if (rating >= 88) return 1350;
  if (rating >= 84) return 920;
  if (rating >= 80) return 580;
  if (rating >= 76) return 320;
  if (rating >= 72) return 160;
  if (rating >= 68) return 85;
  return capped ? 60 : 40;
}

export function computeAiPlayerValuationServer(hydratedTeam, player) {
  if (!hydratedTeam || !player) return 0;
  if (getEffectiveSquadSize(hydratedTeam) >= MAX_SQUAD_SIZE) return 0;
  if (player.overseas && getOverseasCount(hydratedTeam) >= MAX_OVERSEAS) return 0;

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
    needMult = counts.WK === 0 ? 1.38 : counts.WK === 1 ? 1.12 : counts.WK >= 3 ? 0.45 : 0.8;
  } else if (role === 'BOWL') {
    needMult = counts.BOWL < 3 ? 1.28 : counts.BOWL < 5 ? 1.12 : counts.BOWL >= 8 ? 0.5 : 0.85;
  } else if (role === 'AR') {
    needMult = counts.AR < 2 ? 1.26 : counts.AR < 4 ? 1.08 : counts.AR >= 6 ? 0.55 : 0.88;
  } else {
    needMult = counts.BAT < 3 ? 1.22 : counts.BAT < 5 ? 1.06 : counts.BAT >= 8 ? 0.55 : 0.88;
  }

  const purseFactor = Math.max(0.45, Math.min(1.4, (hydratedTeam.purse || 0) / 3500));
  const affinity = 0.72 + hashUnit(`${hydratedTeam.id}:${player.id}`) * 0.56;
  const effSize = getEffectiveSquadSize(hydratedTeam);
  const urgencyBoost = effSize < MIN_SQUAD_SIZE ? 1.08 : 0.92;

  const rawVal = baseVal * needMult * (0.65 + 0.35 * purseFactor) * affinity * urgencyBoost;
  const reserveNeeded = getMinReserveNeeded(effSize + 1);
  const maxSafe = Math.max(0, (hydratedTeam.purse || 0) - reserveNeeded);
  const base = player.activeBasePrice || player.officialBasePriceLakhs || MIN_BASE_PRICE_LAKHS;
  if (maxSafe < base) return 0;

  const maxSingleCap = effSize >= 14 ? maxSafe : Math.max(base, Math.floor(maxSafe * 0.7));
  return Math.min(Math.round(rawVal), maxSingleCap);
}

export function pickNextAiBidderServer({ hydratedTeams, aiTeamIds, player, nextBid, highestBidderId, skippedTeamIds = [] }) {
  if (!player || !Array.isArray(hydratedTeams) || !aiTeamIds || aiTeamIds.size === 0) return null;
  const skipped = new Set(skippedTeamIds || []);
  const candidates = [];

  for (const team of hydratedTeams) {
    if (!aiTeamIds.has(team.id)) continue;
    if (team.id === highestBidderId) continue;
    if (skipped.has(team.id)) continue;

    const check = validateBid(team, player, nextBid);
    if (!check.allowed) continue;

    const valuation = computeAiPlayerValuationServer(team, player);
    if (valuation >= nextBid) {
      candidates.push({ teamId: team.id, surplus: valuation - nextBid });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => (b.surplus + (Math.random() - 0.5) * 80) - (a.surplus + (Math.random() - 0.5) * 80));
  return candidates[0].teamId;
}

export function shouldAiUseRtmServer(hydratedTeam, player, price) {
  if (!hydratedTeam || !player) return false;
  const check = validateBid(hydratedTeam, player, price);
  if (!check.allowed) return false;
  return computeAiPlayerValuationServer(hydratedTeam, player) >= price * 0.92;
}
