// =========================================================
// Application State & Automated Auctioneer Engine
// =========================================================

import {
  MAX_PRE_AUCTION_RETENTIONS,
  computeMiniAuctionBasePrice,
  MIN_SQUAD_SIZE,
  getEffectiveRetentionCost,
  getAuctionSetId,
  getAuctionSetMeta,
  getEffectiveSquadSize,
  sortPoolByAuctionSets,
  getNextBidAmount,
  getRemainingRtmCards,
  validateBid
} from './rules.js';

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
    unreadChatCount: 0
  };
}

export function initState(franchisesData, playersData) {
  state = createInitialState(franchisesData, playersData);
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

  onPlaySound(520, 0.09, 'triangle');
  startCountdownTimer();
  onStateChange();
}

function startCountdownTimer() {
  clearTimers();
  countdownInterval = setInterval(() => {
    if (state.phase === 'live' && state.currentPlayer) {
      state.secondsLeft -= 1;
      if (state.secondsLeft <= 3 && state.secondsLeft > 0) onPlaySound(440, 0.05, 'sine');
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
        onPlaySound(600, 0.14, 'triangle');
        startCountdownTimer();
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
  onPlaySound(680, 0.07, 'sine');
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
