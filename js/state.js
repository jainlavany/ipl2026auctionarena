// =========================================================
// Application State & Automated Auctioneer Engine
// =========================================================

import {
  MAX_OVERSEAS,
  MAX_PRE_AUCTION_RETENTIONS,
  computeMiniAuctionBasePrice,
  MIN_SQUAD_SIZE,
  getEffectiveRetentionCost,
  getAuctionSetId,
  getAuctionSetMeta,
  getEffectiveSquadSize,
  getOverseasCount,
  sortPoolByAuctionSets,
  getNextBidAmount,
  getRemainingRtmCards,
  validateBid
} from './rules.js';
import {
  buildBidCommentary,
  buildNewLotCommentary,
  buildOutcomeCommentary,
  buildRtmOfferCommentary,
  buildTradeCommentary
} from './commentary.js';
import { getAiDifficultyProfile, pickNextAiBidder, shouldAiUseRtm } from './ai.js';
import {
  announceBid,
  announceCountdown,
  announceNewLot,
  announceOutcome,
  announceRtmOffer,
  announceTrade
} from './announcer.js';

export const MODE_META = {
  fresh: {
    id: 'fresh',
    label: 'Mode 1 · Fresh Auction',
    short: 'Fresh Auction',
    desc: 'All players enter the pool. Every franchise starts with an empty squad and full ₹125 Cr purse.'
  },
  retention_rtm: {
    id: 'retention_rtm',
    label: 'Mode 2 · Retention + RTM',
    short: 'Retention + RTM',
    desc: 'Retain up to 3 players pre-auction at actual cost, then use RTM cards during live bidding (up to 5 total).'
  },
  mini_2026: {
    id: 'mini_2026',
    label: 'Mode 3 · Mini Auction (IPL 2026)',
    short: 'Mini Auction 2026',
    desc: 'Keep official IPL 2026 retained squads & remaining purses. Auction pool uses your value-based base-price formula.'
  }
};

let countdownInterval = null;
let transitionTimeout = null;
let aiBidTimeout = null;
let onStateChange = () => {};
let onNotify = () => {};
let onPlaySound = () => {};

export let state = {};

export function registerCallbacks({ renderFn, toastFn, soundFn }) {
  onStateChange = renderFn;
  onNotify = toastFn;
  onPlaySound = soundFn;
}

export function clearTimers() {
  if (countdownInterval) {
    clearInterval(countdownInterval);
    countdownInterval = null;
  }
  if (transitionTimeout) {
    clearTimeout(transitionTimeout);
    transitionTimeout = null;
  }
  if (aiBidTimeout) {
    clearTimeout(aiBidTimeout);
    aiBidTimeout = null;
  }
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const len = 8;
  let code = '';
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    const bytes = new Uint8Array(len);
    crypto.getRandomValues(bytes);
    for (let i = 0; i < len; i++) code += chars[bytes[i] % chars.length];
  } else {
    for (let i = 0; i < len; i++) code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

export function createInitialState(franchisesData, playersData) {
  clearTimers();
  return {
    masterFranchises: franchisesData,
    masterPlayers: playersData,
    phase: 'home', // 'home' | 'lobby' | 'retention' | 'live' | 'rtm' | 'between' | 'finished'
    roomCode: generateRoomCode(),
    mode: 'mini_2026',
    freshPurseLakhs: 12500,
    miniPursesLakhs: Object.fromEntries(franchisesData.map((f) => [f.id, f.miniRemainingPurseLakhs])),
    myTeamId: 'CSK',
    myClientId: null,
    claimedTeams: {},
    acceleratedRoundStarted: false,
    myOwnerName: '',
    bidTimerSeconds: 10,
    aiEnabled: true,
    aiDifficulty: 'medium',
    endedTeamIds: [],
    secondsLeft: 10,
    activeTab: 'floor',
    poolFilterSet: 'ALL',
    poolFilterRole: 'ALL',
    poolFilterSearch: '',
    retainedFilterTeam: 'ALL',
    mySquadFilter: 'ALL',
    ratingsXiTeamId: null,
    compareTeamA: null,
    compareTeamB: null,
    retentionSelectedTeamId: 'CSK',
    preRetentionPicks: Object.fromEntries(franchisesData.map((f) => [f.id, []])), // franchiseId -> playerIds[]
    teams: franchisesData.map((f) => ({
      ...f,
      ownerName: '',
      purse: f.freshPurseLakhs,
      squad: [],
      preAuctionRetentions: 0,
      rtmsUsed: 0,
      baseSquadOffset: 0,
      baseOverseasOffset: 0
    })),
    pool: [],
    sold: [],
    unsold: [],
    currentPlayer: null,
    currentBid: 0,
    highestBidderId: null,
    bidHistory: [],
    skippedTeamIds: [],
    rtmOffer: null, // { player, winningTeamId, rtmTeamId, price }
    lastOutcome: null,
    chatMessages: [],
    chatOpen: false,
    unreadChatCount: 0,
    watchlistIds: [],
    commentaryFeed: [],
    commentaryExpanded: false,
    seasonSimulation: null,
    tradeProposals: [],
    tradeHistory: [],
    tradeTargetTeamId: null,
    tradeOfferPlayerId: null,
    tradeRequestPlayerId: null
  };
}

export function loadPrivateWatchlist(roomCode) {
  try {
    const key = `ipl26_watchlist_${String(roomCode || state.roomCode || 'LOCAL').toUpperCase()}`;
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    state.watchlistIds = Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch (_) {
    state.watchlistIds = [];
  }
}

export function toggleWatchlistPlayer(playerId) {
  if (!playerId) return;
  if (!Array.isArray(state.watchlistIds)) state.watchlistIds = [];
  const exists = state.watchlistIds.includes(playerId);
  state.watchlistIds = exists
    ? state.watchlistIds.filter((id) => id !== playerId)
    : [...state.watchlistIds, playerId];
  try {
    const key = `ipl26_watchlist_${String(state.roomCode || 'LOCAL').toUpperCase()}`;
    localStorage.setItem(key, JSON.stringify(state.watchlistIds));
  } catch (_) {}
  onStateChange();
}

export function pushCommentary(entry) {
  if (!entry || !entry.text) return;
  if (!Array.isArray(state.commentaryFeed)) state.commentaryFeed = [];
  if (state.commentaryFeed[0]?.text === entry.text) return;
  state.commentaryFeed.unshift(entry);
  if (state.commentaryFeed.length > 25) state.commentaryFeed.length = 25;
}

export function initState(franchisesData, playersData) {
  state = createInitialState(franchisesData, playersData);
  loadPrivateWatchlist(state.roomCode);
  onStateChange();
}

export function togglePreRetentionPick(teamId, playerId) {
  if (state.phase !== 'retention') return;
  const picks = state.preRetentionPicks[teamId] || [];
  const exists = picks.includes(playerId);
  if (exists) {
    state.preRetentionPicks[teamId] = picks.filter((id) => id !== playerId);
  } else {
    if (picks.length >= MAX_PRE_AUCTION_RETENTIONS) {
      onNotify(`Max ${MAX_PRE_AUCTION_RETENTIONS} pre-auction retentions allowed per franchise.`, 'warn');
      return;
    }
    state.preRetentionPicks[teamId] = [...picks, playerId];
  }
  onStateChange();
}

export function proceedFromLobby() {
  const myTeam = state.teams.find((t) => t.id === state.myTeamId);
  if (myTeam) myTeam.ownerName = state.myOwnerName || 'You';

  if (state.mode === 'retention_rtm') {
    state.phase = 'retention';
    state.retentionSelectedTeamId = state.myTeamId;
    onNotify('Select up to 3 pre-auction retentions per team, then start the live auction.', 'info');
    onStateChange();
    return;
  }

  launchLiveAuction();
}

export function launchLiveAuction() {
  clearTimers();
  const mode = state.mode;

  // Reset teams cleanly according to mode
  state.teams = state.masterFranchises.map((f) => {
    const isMine = f.id === state.myTeamId;
    const purse = mode === 'mini_2026' ? (state.miniPursesLakhs?.[f.id] ?? f.miniRemainingPurseLakhs) : state.freshPurseLakhs;
    return {
      ...f,
      ownerName: isMine ? (state.myOwnerName || 'You') : '',
      purse,
      squad: [],
      preAuctionRetentions: 0,
      rtmsUsed: 0,
      baseSquadOffset: 0,
      baseOverseasOffset: 0
    };
  });

  state.sold = [];
  state.unsold = [];
  state.pool = [];

  if (mode === 'fresh') {
    // Mode 1: All players enter the pool
    state.pool = state.masterPlayers.map((p) => ({
      ...p,
      activeBasePrice: p.officialBasePriceLakhs,
      formerFranchise: null
    }));
  } else if (mode === 'retention_rtm') {
    // Mode 2: Apply up to 3 pre-auction retentions at actual cost; rest enter pool with RTM eligibility
    for (const p of state.masterPlayers) {
      const picks = p.retainedBy ? (state.preRetentionPicks[p.retainedBy] || []) : [];
      if (p.retainedBy && picks.includes(p.id)) {
        const team = state.teams.find((t) => t.id === p.retainedBy);
        const { amount } = getEffectiveRetentionCost(p);
        if (team && team.purse >= amount) {
          team.purse -= amount;
          team.squad.push({ player: p, price: amount, acquisition: 'RETAINED' });
          team.preAuctionRetentions += 1;
          continue;
        }
      }
      state.pool.push({
        ...p,
        activeBasePrice: p.officialBasePriceLakhs,
        formerFranchise: p.retainedBy || null
      });
    }
  } else {
    // Mode 3: Mini Auction 2026 — keep retained squads & official remaining purses; auction pool uses custom base-price formula
    for (const p of state.masterPlayers) {
      if (p.poolType === 'retained' && p.retainedBy) {
        const team = state.teams.find((t) => t.id === p.retainedBy);
        if (team) {
          const { amount } = getEffectiveRetentionCost(p);
          team.squad.push({ player: p, price: amount, acquisition: 'RETAINED' });
        }
      } else {
        state.pool.push({
          ...p,
          activeBasePrice: computeMiniAuctionBasePrice(p),
          formerFranchise: null
        });
      }
    }
  }

  // In Mode 3, align squad/overseas totals with official IPL 2026 retention counts when starter JSON is a subset
  if (mode === 'mini_2026') {
    for (const t of state.teams) {
      const loadedCount = t.squad.length;
      const loadedOs = t.squad.filter((x) => x.player.overseas).length;
      t.baseSquadOffset = Math.max(0, (t.officialRetainedCount || 0) - loadedCount);
      t.baseOverseasOffset = Math.max(0, (t.officialOverseasRetained || 0) - loadedOs);
    }
  }
  state.acceleratedRoundStarted = false;
  state.endedTeamIds = [];

  // Sort auction pool by active base price descending so marquee players come out first
  state.pool = sortPoolByAuctionSets(state.pool.map((p) => ({ ...p, auctionSet: getAuctionSetId(p) })));

  state.activeTab = 'floor';
  onNotify(`Room ${state.roomCode} is live! Automated auctioneer started.`, 'success');
  loadNextPlayerAutomatically();
}

function loadNextPlayerAutomatically() {
  clearTimers();
  if (state.pool.length === 0) {
    const anyTeamUnderMin = state.teams.some((t) => getEffectiveSquadSize(t) < MIN_SQUAD_SIZE);
    if (!state.acceleratedRoundStarted && state.unsold.length > 0 && anyTeamUnderMin) {
      state.acceleratedRoundStarted = true;
      state.pool = [...state.unsold];
      state.unsold = [];
      onNotify('Accelerated Round started! Unsold players are back at base price so teams can reach 18.', 'info');
    }
  }
  if (state.pool.length === 0) {
    state.phase = 'finished';
    state.currentPlayer = null;
    state.currentBid = 0;
    state.highestBidderId = null;
    state.bidHistory = [];
  state.skippedTeamIds = [];
    state.skippedTeamIds = [];
    state.rtmOffer = null;
    state.lastOutcome = null;
    onPlaySound(660, 0.22, 'triangle');
    onStateChange();
    return;
  }

  const prevSet = state.lastSetId || null;
  state.phase = 'live';
  state.rtmOffer = null;
  state.lastOutcome = null;
  state.currentPlayer = state.pool.shift();
  const nextSet = state.currentPlayer.auctionSet || getAuctionSetId(state.currentPlayer);
  state.lastSetId = nextSet;
  if (prevSet && prevSet !== nextSet) {
    const meta = getAuctionSetMeta(nextSet);
    onNotify(`Entering Set ${meta.order}: ${meta.label}!`, 'info');
  }
  state.currentBid = state.currentPlayer.activeBasePrice;
  state.highestBidderId = null;
  state.bidHistory = [];
  state.skippedTeamIds = [];
  state.secondsLeft = state.bidTimerSeconds;

  const isTarget = Array.isArray(state.watchlistIds) && state.watchlistIds.includes(state.currentPlayer.id);
  pushCommentary(buildNewLotCommentary(state.currentPlayer, isTarget));
  announceNewLot(state.currentPlayer);
  onPlaySound(520, 0.09, 'triangle');
  startCountdownTimer();
  scheduleLocalAiBid();
  onStateChange();
}

function startCountdownTimer() {
  clearTimers();
  countdownInterval = setInterval(() => {
    if (state.phase === 'live' && state.currentPlayer) {
      state.secondsLeft -= 1;
      if (state.secondsLeft <= 3 && state.secondsLeft > 0) {
        onPlaySound(440, 0.05, 'sine');
        announceCountdown({
          phase: state.phase,
          playerId: state.currentPlayer.id,
          currentBid: state.currentBid,
          highestBidderId: state.highestBidderId,
          secondsLeft: state.secondsLeft
        });
      }
      if (state.secondsLeft <= 0) {
        resolveCurrentPlayerAutomatically();
      } else {
        onStateChange(true); // lightweight timer-only tick
      }
    } else if (state.phase === 'rtm' && state.rtmOffer) {
      state.secondsLeft -= 1;
      if (state.secondsLeft <= 0) {
        decideRtm(false);
      } else {
        onStateChange(true);
      }
    } else {
      clearTimers();
    }
  }, 1000);
}

function resolveCurrentPlayerAutomatically() {
  clearTimers();
  const player = state.currentPlayer;
  if (!player) return;

  // Mode 2 RTM check: if sold to another team & former franchise still has RTM cards and legal purse/squad room
  if (
    state.mode === 'retention_rtm' &&
    state.highestBidderId &&
    player.formerFranchise &&
    player.formerFranchise !== state.highestBidderId
  ) {
    const rtmTeam = state.teams.find((t) => t.id === player.formerFranchise);
    if (rtmTeam && getRemainingRtmCards(rtmTeam) > 0) {
      const check = validateBid(rtmTeam, player, state.currentBid);
      if (check.allowed) {
        state.phase = 'rtm';
        state.rtmOffer = {
          player,
          winningTeamId: state.highestBidderId,
          rtmTeamId: rtmTeam.id,
          price: state.currentBid
        };
        state.secondsLeft = 8;
        pushCommentary(buildRtmOfferCommentary(state.rtmOffer));
        announceRtmOffer(state.rtmOffer);
        onPlaySound(600, 0.14, 'triangle');
        startCountdownTimer();
        if (state.aiEnabled && rtmTeam.id !== state.myTeamId) {
          aiBidTimeout = setTimeout(() => {
            if (state.phase === 'rtm' && state.rtmOffer && state.rtmOffer.rtmTeamId === rtmTeam.id) {
              decideRtm(shouldAiUseRtm(rtmTeam, player, state.rtmOffer.price, state.aiDifficulty || 'medium'));
            }
          }, 1500);
        }
        onStateChange();
        return;
      }
    }
  }

  finalizePlayerSale(state.highestBidderId, state.currentBid, false);
}

export function decideRtm(useRtm) {
  if (state.phase !== 'rtm' || !state.rtmOffer) return;
  clearTimers();
  const { winningTeamId, rtmTeamId, price } = state.rtmOffer;
  if (useRtm) {
    const rtmTeam = state.teams.find((t) => t.id === rtmTeamId);
    if (rtmTeam) rtmTeam.rtmsUsed += 1;
    finalizePlayerSale(rtmTeamId, price, true);
  } else {
    finalizePlayerSale(winningTeamId, price, false);
  }
}

function finalizePlayerSale(winnerTeamId, price, viaRtm) {
  const player = state.currentPlayer;
  if (!player) return;

  if (winnerTeamId) {
    const team = state.teams.find((t) => t.id === winnerTeamId);
    team.purse -= price;
    team.squad.push({ player, price, acquisition: viaRtm ? 'RTM' : 'BOUGHT' });
    state.sold.unshift({ player, teamId: team.id, price, viaRtm });
    state.lastOutcome = {
      type: viaRtm ? 'RTM' : 'SOLD',
      playerName: player.name,
      teamId: team.id,
      price
    };
    onPlaySound(880, 0.18, 'triangle');
  } else {
    state.unsold.push(player);
    state.lastOutcome = { type: 'UNSOLD', playerName: player.name };
    onPlaySound(260, 0.15, 'sawtooth');
  }

  pushCommentary(buildOutcomeCommentary(state.lastOutcome, player));
  announceOutcome(state.lastOutcome);
  state.phase = 'between';
  state.rtmOffer = null;
  state.currentPlayer = null;
  state.currentBid = 0;
  state.highestBidderId = null;
  state.bidHistory = [];
  state.skippedTeamIds = [];
  onStateChange();

  transitionTimeout = setTimeout(() => {
    loadNextPlayerAutomatically();
  }, 2100);
}

export function placeBid(teamId) {
  if (state.phase !== 'live' || !state.currentPlayer) return;
  const team = state.teams.find((t) => t.id === teamId);
  if (!team) return;

  if (state.highestBidderId === teamId) {
    onNotify(`${team.id} is already the highest bidder.`, 'warn');
    return;
  }
  if ((state.skippedTeamIds || []).includes(teamId)) {
    onNotify(`${team.id} already skipped this player.`, 'warn');
    return;
  }

  const nextAmount = getNextBidAmount(
    state.currentBid,
    state.currentPlayer.activeBasePrice,
    state.highestBidderId !== null
  );

  const check = validateBid(team, state.currentPlayer, nextAmount);
  if (!check.allowed) {
    onNotify(check.reason, 'warn');
    return;
  }

  state.currentBid = nextAmount;
  state.highestBidderId = teamId;
  state.bidHistory.unshift({ teamId, amount: nextAmount });
  state.secondsLeft = state.bidTimerSeconds;
  const bidMeta = {
    player: state.currentPlayer,
    teamId,
    amount: nextAmount,
    bidHistory: state.bidHistory
  };
  pushCommentary(buildBidCommentary(bidMeta));
  announceBid(bidMeta);
  onPlaySound(680, 0.07, 'sine');
  scheduleLocalAiBid();
  onStateChange();
}


export function skipCurrentPlayer(teamId) {
  if (state.phase !== 'live' || !state.currentPlayer) return;
  if (state.highestBidderId === teamId) {
    onNotify(`${teamId} is currently the highest bidder and cannot skip.`, 'warn');
    return;
  }
  if (!state.skippedTeamIds) state.skippedTeamIds = [];
  if (state.skippedTeamIds.includes(teamId)) return;

  state.skippedTeamIds.push(teamId);
  onPlaySound(300, 0.08, 'sine');

  // In local single-browser mode, participating owners = [myTeamId]
  const participating = state.claimedTeams && Object.keys(state.claimedTeams).length > 0
    ? Object.keys(state.claimedTeams)
    : [state.myTeamId];

  const eligibleToSkip = participating.filter((id) => id !== state.highestBidderId);
  const allSkipped = eligibleToSkip.length > 0 && eligibleToSkip.every((id) => state.skippedTeamIds.includes(id));

  if (allSkipped) {
    if (state.aiEnabled && !state.myClientId) {
      const nextAmt = getNextBidAmount(state.currentBid, state.currentPlayer.activeBasePrice, state.highestBidderId !== null);
      const aiIds = new Set(state.teams.map((t) => t.id).filter((id) => id !== state.myTeamId));
      const aiWinner = pickNextAiBidder({
        teams: state.teams,
        aiTeamIds: aiIds,
        player: state.currentPlayer,
        nextBid: nextAmt,
        highestBidderId: state.highestBidderId,
        skippedTeamIds: state.skippedTeamIds,
        bidHistory: state.bidHistory || [],
        difficulty: state.aiDifficulty || 'medium'
      });
      if (aiWinner) {
        if (aiBidTimeout) clearTimeout(aiBidTimeout);
        aiBidTimeout = setTimeout(() => {
          if (state.phase === 'live' && state.currentPlayer) {
            placeBid(aiWinner);
          }
        }, 380);
        onStateChange();
        return;
      }
    }
    onNotify(
      state.highestBidderId
        ? `All other participants skipped — hammered SOLD to ${state.highestBidderId}!`
        : `All participants skipped — ${state.currentPlayer.name} eliminated (UNSOLD).`,
      'info'
    );
    resolveCurrentPlayerAutomatically();
  } else {
    onStateChange();
  }
}


// =========================================================
// Local / Offline Post-Auction Trade Window Helpers
// =========================================================
export function proposeLocalTrade(targetTeamId, offerPlayerId, requestPlayerId) {
  if (state.phase !== 'finished') {
    onNotify('Trade Window opens once the auction finishes.', 'warn');
    return;
  }
  const fromTeam = state.teams.find((t) => t.id === state.myTeamId);
  const toTeam = state.teams.find((t) => t.id === targetTeamId);
  if (!fromTeam || !toTeam || fromTeam.id === toTeam.id) {
    onNotify('Select another franchise to trade with.', 'warn');
    return;
  }
  const offerItem = fromTeam.squad.find((s) => s.player.id === offerPlayerId);
  const reqItem = toTeam.squad.find((s) => s.player.id === requestPlayerId);
  if (!offerItem || !reqItem) {
    onNotify('Select valid players from both squads.', 'warn');
    return;
  }
  const newFromOs = getOverseasCount(fromTeam) - (offerItem.player.overseas ? 1 : 0) + (reqItem.player.overseas ? 1 : 0);
  const newToOs = getOverseasCount(toTeam) - (reqItem.player.overseas ? 1 : 0) + (offerItem.player.overseas ? 1 : 0);
  if (newFromOs > MAX_OVERSEAS || newToOs > MAX_OVERSEAS) {
    onNotify(`Swap blocked: exceeds max ${MAX_OVERSEAS} overseas limit.`, 'warn');
    return;
  }
  const prop = {
    id: `tr_${Date.now()}_local`,
    fromTeamId: fromTeam.id,
    toTeamId: toTeam.id,
    offerPlayerId,
    requestPlayerId,
    ts: Date.now()
  };
  if (!Array.isArray(state.tradeProposals)) state.tradeProposals = [];
  state.tradeProposals.unshift(prop);
  // In local solo mode, execute immediately on user confirmation or let user click Accept
  respondLocalTrade(prop.id, true);
}

export function respondLocalTrade(tradeId, accept) {
  if (!Array.isArray(state.tradeProposals)) return;
  const idx = state.tradeProposals.findIndex((p) => p.id === tradeId);
  if (idx === -1) return;
  const prop = state.tradeProposals[idx];
  if (!accept) {
    state.tradeProposals.splice(idx, 1);
    onStateChange();
    return;
  }
  const fromTeam = state.teams.find((t) => t.id === prop.fromTeamId);
  const toTeam = state.teams.find((t) => t.id === prop.toTeamId);
  const oi = fromTeam ? fromTeam.squad.findIndex((s) => s.player.id === prop.offerPlayerId) : -1;
  const ri = toTeam ? toTeam.squad.findIndex((s) => s.player.id === prop.requestPlayerId) : -1;
  if (oi === -1 || ri === -1) {
    state.tradeProposals.splice(idx, 1);
    onStateChange();
    return;
  }
  const [fromEntry] = fromTeam.squad.splice(oi, 1);
  const [toEntry] = toTeam.squad.splice(ri, 1);
  fromTeam.squad.push({ ...toEntry, acquisition: 'TRADED' });
  toTeam.squad.push({ ...fromEntry, acquisition: 'TRADED' });
  state.tradeProposals.splice(idx, 1);

  const completed = {
    id: prop.id,
    fromTeamId: prop.fromTeamId,
    toTeamId: prop.toTeamId,
    offerPlayerId: prop.offerPlayerId,
    offerPlayerName: fromEntry.player.name,
    requestPlayerId: prop.requestPlayerId,
    requestPlayerName: toEntry.player.name,
    ts: Date.now()
  };
  if (!Array.isArray(state.tradeHistory)) state.tradeHistory = [];
  state.tradeHistory.unshift(completed);
  state.seasonSimulation = null; // Reset simulation so user can re-run with updated squads
  pushCommentary(buildTradeCommentary(completed));
  announceTrade(completed);
  onNotify(`Trade completed: ${completed.offerPlayerName} ↔ ${completed.requestPlayerName}!`, 'success');
  onPlaySound(780, 0.14, 'triangle');
  onStateChange();
}

export function cancelLocalTrade(tradeId) {
  if (!Array.isArray(state.tradeProposals)) return;
  state.tradeProposals = state.tradeProposals.filter((p) => p.id !== tradeId);
  onStateChange();
}


function scheduleLocalAiBid() {
  if (aiBidTimeout) {
    clearTimeout(aiBidTimeout);
    aiBidTimeout = null;
  }
  if (!state.aiEnabled || state.myClientId || state.phase !== 'live' || !state.currentPlayer) return;
  const aiTeamIds = new Set(state.teams.map((t) => t.id).filter((id) => id !== state.myTeamId));
  if (aiTeamIds.size === 0) return;

  const nextAmt = getNextBidAmount(
    state.currentBid,
    state.currentPlayer.activeBasePrice,
    state.highestBidderId !== null
  );
  const diff = state.aiDifficulty || 'medium';
  const chosenTeamId = pickNextAiBidder({
    teams: state.teams,
    aiTeamIds,
    player: state.currentPlayer,
    nextBid: nextAmt,
    highestBidderId: state.highestBidderId,
    skippedTeamIds: state.skippedTeamIds,
    bidHistory: state.bidHistory || [],
    difficulty: diff
  });
  if (!chosenTeamId) return;

  const prof = getAiDifficultyProfile(diff);
  const humanSkipped = (state.skippedTeamIds || []).includes(state.myTeamId);
  const delayMs = humanSkipped ? 380 : (prof.delayMin + Math.floor(Math.random() * (prof.delayMax - prof.delayMin)));
  aiBidTimeout = setTimeout(() => {
    aiBidTimeout = null;
    if (state.phase === 'live' && state.currentPlayer && state.aiEnabled && !state.myClientId) {
      placeBid(chosenTeamId);
    }
  }, delayMs);
}


export function endMyAuctionLocal() {
  if (!['live', 'between', 'rtm'].includes(state.phase)) return;
  if (state.phase === 'live' && state.highestBidderId === state.myTeamId) {
    onNotify('You are currently the highest bidder — finish this lot first!', 'warn');
    return;
  }
  const myTeam = state.teams.find((t) => t.id === state.myTeamId);
  if (!myTeam) return;
  const effSize = getEffectiveSquadSize(myTeam);
  if (effSize < MIN_SQUAD_SIZE) {
    onNotify(`Need at least ${MIN_SQUAD_SIZE} players to end your auction (you have ${effSize}).`, 'warn');
    return;
  }
  if (!Array.isArray(state.endedTeamIds)) state.endedTeamIds = [];
  if (!state.endedTeamIds.includes(state.myTeamId)) {
    state.endedTeamIds.push(state.myTeamId);
  }
  // In local solo mode, all human players (you) have ended — eliminate AI & move to post-auction screens!
  clearTimers();
  state.phase = 'finished';
  state.currentPlayer = null;
  state.currentBid = 0;
  state.highestBidderId = null;
  state.bidHistory = [];
  state.skippedTeamIds = [];
  state.rtmOffer = null;
  state.lastOutcome = null;
  state.activeTab = 'ratings';
  onPlaySound(660, 0.22, 'triangle');
  onNotify('🏁 Auction ended & AI eliminated — welcome to Ratings, Trade Window & Season Simulator!', 'success');
  onStateChange();
}
