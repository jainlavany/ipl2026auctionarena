// =========================================================
// Live IPL-Style Auction Commentary Engine (100% Client-Side, ₹0 Cost)
// =========================================================

import { formatPrice, getAuctionSetId, getAuctionSetMeta } from './rules.js';
import { getPlayerRating } from './rating.js';

function pick(list, seed) {
  return list[Math.abs(seed) % list.length];
}

export function createCommentaryEntry(tag, text, tone = 'info') {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    tag,
    text,
    tone, // 'info' | 'hype' | 'war' | 'sold' | 'steal' | 'rtm' | 'unsold' | 'trade'
    ts: Date.now()
  };
}

export function buildNewLotCommentary(player, isWatchlistTarget = false) {
  if (!player) return null;
  const setMeta = getAuctionSetMeta(player.auctionSet || getAuctionSetId(player));
  const { value: rating } = getPlayerRating(player);
  const baseStr = formatPrice(player.activeBasePrice);
  const seed = (player.name?.length || 0) + (player.activeBasePrice || 0);

  if (isWatchlistTarget) {
    return createCommentaryEntry(
      'TARGET LIVE',
      `⭐ Your watchlist target ${player.name} (${player.role}, ${player.country}) walks onto the podium at ${baseStr}!`,
      'hype'
    );
  }
  if (setMeta.id === 'MARQUEE' || rating >= 88) {
    const lines = [
      `🔥 MARQUEE ALERT! ${player.name} enters the arena at ${baseStr} — expect paddles flying immediately!`,
      `⚡ Big-ticket lot! ${player.name} (${player.role}, RTG ${rating}) opens at ${baseStr}. Who blinks first?`,
      `🏟️ The hall goes electric as ${player.name} hits the block at ${baseStr}!`
    ];
    return createCommentaryEntry('MARQUEE', pick(lines, seed), 'hype');
  }
  const lines = [
    `Next lot up: ${player.name} (${player.role} · ${player.country}) opens at ${baseStr}.`,
    `Auctioneer calls ${player.name} (${setMeta.short}) — opening bid set at ${baseStr}.`,
    `${player.name} steps up in the ${setMeta.short} set at base price ${baseStr}.`
  ];
  return createCommentaryEntry('ON BLOCK', pick(lines, seed), 'info');
}

export function buildBidCommentary({ player, teamId, amount, bidHistory = [] }) {
  if (!player || !teamId) return null;
  const priceStr = formatPrice(amount);
  const count = bidHistory.length;
  const uniqueTeams = [...new Set(bidHistory.map((b) => b.teamId))];
  const prevBidder = bidHistory[1]?.teamId || null;

  if (count === 1) {
    return createCommentaryEntry(
      'OPENING BID',
      `${teamId} raises the paddle first for ${player.name} at ${priceStr}.`,
      'info'
    );
  }

  if (amount === 1500 || (amount > 1500 && bidHistory[1] && bidHistory[1].amount < 1500)) {
    return createCommentaryEntry(
      'BLOCKBUSTER',
      `⚡ ₹15 CRORE BREACHED! ${teamId} goes massive at ${priceStr} for ${player.name} — the war room is on fire!`,
      'war'
    );
  }

  if (amount === 1000 || (amount > 1000 && bidHistory[1] && bidHistory[1].amount < 1000)) {
    return createCommentaryEntry(
      'BIDDING WAR',
      `🔥 DOUBLE DIGITS! ${teamId} takes ${player.name} past ₹10 Cr (${priceStr})!`,
      'war'
    );
  }

  if (uniqueTeams.length >= 3 && bidHistory.slice(1).every((b) => b.teamId !== teamId)) {
    return createCommentaryEntry(
      'LATE ENTRY',
      `👀 TWIST! ${teamId} crashes the party late with a ${priceStr} bid for ${player.name}!`,
      'hype'
    );
  }

  if (amount >= 1500) {
    return createCommentaryEntry(
      'MEGA DUEL',
      `💥 ${teamId} refuses to back down — ${priceStr} for ${player.name}${prevBidder ? ` against ${prevBidder}` : ''}!`,
      'war'
    );
  }

  if (count >= 6 && prevBidder) {
    const lines = [
      `⚔️ ${teamId} and ${prevBidder} going toe-to-toe! ${teamId} pushes it to ${priceStr}.`,
      `🔥 Relentless duel between ${prevBidder} and ${teamId} — bid climbs to ${priceStr}!`,
      `💰 Paddles won't go down! ${teamId} counters ${prevBidder} at ${priceStr}.`
    ];
    return createCommentaryEntry('DUEL', pick(lines, count + amount), 'hype');
  }

  if (count === 2 && prevBidder) {
    return createCommentaryEntry(
      'COUNTER BID',
      `${teamId} jumps in against ${prevBidder} — bidding moves to ${priceStr}.`,
      'info'
    );
  }

  // Emit periodic updates on longer rallies so the ticker stays lively without spamming
  if (count % 2 === 0 || amount >= 500) {
    return createCommentaryEntry(
      'BID UP',
      `${teamId} leads the race for ${player.name} at ${priceStr}.`,
      amount >= 1000 ? 'war' : 'info'
    );
  }
  return null;
}

export function buildRtmOfferCommentary(rtmOffer) {
  if (!rtmOffer || !rtmOffer.player) return null;
  return createCommentaryEntry(
    'RTM SUSPENSE',
    `🃏 DRAMA! ${rtmOffer.rtmTeamId} has the RTM card for ${rtmOffer.player.name} at ${formatPrice(rtmOffer.price)} — will they snatch from ${rtmOffer.winningTeamId}?`,
    'rtm'
  );
}

export function buildOutcomeCommentary(outcome, playerObj = null) {
  if (!outcome) return null;
  const name = outcome.playerName || playerObj?.name || 'Player';
  const priceStr = formatPrice(outcome.price);

  if (outcome.type === 'RTM') {
    return createCommentaryEntry(
      'RTM PLAYED',
      `🃏 RTM EXECUTED! ${outcome.teamId} reclaims ${name} at ${priceStr} — heartbreak for the highest bidder!`,
      'rtm'
    );
  }

  if (outcome.type === 'UNSOLD') {
    const rating = playerObj ? getPlayerRating(playerObj).value : 70;
    if (rating >= 82) {
      return createCommentaryEntry(
        'SHOCKER',
        `😱 UNSOLD SHOCKER! No takers for high-rated ${name} (RTG ${rating}) — stunner in the auction room!`,
        'unsold'
      );
    }
    return createCommentaryEntry(
      'UNSOLD',
      `Hammer falls — ${name} goes unsold and moves to the accelerated pool.`,
      'unsold'
    );
  }

  // SOLD
  const rating = playerObj ? getPlayerRating(playerObj).value : 72;
  const basePrice = playerObj?.activeBasePrice || 30;
  if (outcome.price >= 1500) {
    return createCommentaryEntry(
      'MEGA BUY',
      `🏆 BLOCKBUSTER! Hammer comes down — ${outcome.teamId} lands ${name} for a massive ${priceStr}!`,
      'sold'
    );
  }
  if (rating >= 82 && outcome.price <= Math.max(200, basePrice * 1.5)) {
    return createCommentaryEntry(
      'STEAL',
      `💎 ABSOLUTE STEAL! ${outcome.teamId} grabs ${name} (RTG ${rating}) for a bargain ${priceStr}!`,
      'steal'
    );
  }
  return createCommentaryEntry(
    'SOLD',
    `🔨 SOLD! ${name} heads to ${outcome.teamId} for ${priceStr}!`,
    'sold'
  );
}

export function buildTradeCommentary(trade) {
  if (!trade) return null;
  return createCommentaryEntry(
    'TRADE DONE',
    `🔄 BLOCKBUSTER SWAP! ${trade.fromTeamId} trades ${trade.offerPlayerName} to ${trade.toTeamId} for ${trade.requestPlayerName}!`,
    'trade'
  );
}
