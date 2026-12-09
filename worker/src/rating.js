// =========================================================
// Server-Side Post-Auction Team Rating (Cloudflare Durable Object)
// =========================================================

import { MIN_SQUAD_SIZE, getOverseasCount } from './rules.js';

const POSITION_WEIGHTS = { AR: 1.15, WK: 1.10, BOWL: 1.05, BAT: 1.00 };

function getPlayerRating(player) {
  if (player?.t20Stats?.statsSynced && Number.isFinite(Number(player.t20Stats.rating))) {
    return Number(player.t20Stats.rating);
  }
  const base = player?.capped ? 76 : 66;
  const priceBoost = Math.min(12, Math.floor((player?.officialBasePriceLakhs || 30) / 25));
  return Math.min(92, base + priceBoost);
}

export function rateTeamServer(team) {
  const squad = team.squad || [];
  const counts = { BAT: 0, WK: 0, AR: 0, BOWL: 0 };

  const evaluated = squad.map((item) => {
    const role = item.player.role || 'BAT';
    if (counts[role] != null) counts[role] += 1;
    const rating = getPlayerRating(item.player);
    const weight = POSITION_WEIGHTS[role] || 1.0;
    const priceCr = Math.max(0.3, (item.price || 30) / 100);
    return { weightedRating: rating * weight, valueScore: rating / priceCr };
  });

  const sorted = [...evaluated].sort((a, b) => b.weightedRating - a.weightedRating);
  const weightedQualityScore =
    sorted.slice(0, 11).reduce((s, p) => s + p.weightedRating, 0) +
    sorted.slice(11).reduce((s, p) => s + p.weightedRating * 0.25, 0);

  let squadBalanceBonus = 0;
  if (counts.BAT >= 4) squadBalanceBonus += 25;
  if (counts.WK >= 2) squadBalanceBonus += 25;
  if (counts.AR >= 3) squadBalanceBonus += 25;
  if (counts.BOWL >= 5) squadBalanceBonus += 25;
  if (squad.length >= MIN_SQUAD_SIZE) squadBalanceBonus += 20;

  const os = getOverseasCount(team);
  const overseasBalanceBonus = os >= 4 && os <= 8 ? 60 : os >= 2 && os < 4 ? 30 : os === 1 ? 10 : 0;

  const avgVal = evaluated.length > 0
    ? evaluated.reduce((s, p) => s + Math.min(250, p.valueScore), 0) / evaluated.length
    : 0;
  const valueForMoneyBonus = Math.min(150, avgVal * 0.6);

  let weakPositionPenalty = 0;
  if (counts.WK < 1) weakPositionPenalty += 50;
  if (counts.BAT < 3) weakPositionPenalty += 40;
  if (counts.AR < 2) weakPositionPenalty += 35;
  if (counts.BOWL < 4) weakPositionPenalty += 50;
  if (squad.length < MIN_SQUAD_SIZE) weakPositionPenalty += 60;

  return Number(
    Math.max(0, weightedQualityScore + squadBalanceBonus + overseasBalanceBonus + valueForMoneyBonus - weakPositionPenalty).toFixed(2)
  );
}
