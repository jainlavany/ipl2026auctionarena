import { deleteCookie, getCookie, setCookie } from './cookies.js';
// =========================================================
// App Entry Point — Data Loading, Audio & Event Wiring
// =========================================================

import {
  cancelLocalTrade,
  decideRtm,
  endMyAuctionLocal,
  initState,
  launchLiveAuction,
  loadPrivateWatchlist,
  placeBid,
  proposeLocalTrade,
  pushCommentary,
  respondLocalTrade,
  skipCurrentPlayer,
  proceedFromLobby,
  registerCallbacks,
  state,
  togglePreRetentionPick,
  toggleWatchlistPlayer
} from './state.js';
import { clampCustomPurseLakhs, MAX_CUSTOM_PURSE_CR, MIN_CUSTOM_PURSE_CR } from './rules.js';
import { simulateIplSeason } from './rating.js';
import {
  buildBidCommentary,
  buildNewLotCommentary,
  buildOutcomeCommentary,
  buildRtmOfferCommentary,
  buildTradeCommentary
} from './commentary.js';
import { connectRoom, disconnectRoom, isConnected, sendAction } from './network.js';
import { openSquadModal, render, renderBidTick, renderChatWidget, renderCommentaryStrip, renderVoiceControls, showChatPopup, showToast, spawnFloatingReaction } from './ui.js';
import { cleanupVoice, getVoiceState, handleVoicePeersUpdate, handleVoiceSignal, initVoice, setVoiceIceServers, setVoiceTeamId, toggleMic, toggleSpeaker } from './voice.js';
import {
  announceBid,
  announceCountdown,
  announceNewLot,
  announceOutcome,
  announceRtmOffer,
  announceTrade,
  initAnnouncer,
  isAnnouncerEnabled,
  stopAnnouncer,
  toggleAnnouncer
} from './announcer.js';

let soundEnabled = true;
let audioCtx = null;
let loadedFranchises = [];
let loadedPlayers = [];
let liveDisplayTimer = null;
let serverClockOffsetMs = 0;
let pendingBidResetTimer = null;
const DEFAULT_WORKER_URL = 'wss://ipl-auction-2026-worker.lavany-jain25.workers.dev';


function applyServerState(serverState) {
  if (!serverState) return;
  const prevPhase = state.phase;
  const prevPlayer = state.currentPlayer;
  const prevPlayerId = prevPlayer?.id || null;
  const prevRoomCode = state.roomCode;
  const prevIncomingCount = (state.tradeProposals || []).filter((p) => p.toTeamId === state.myTeamId).length;

  if (serverState.compact) {
    const playersById = Object.fromEntries(loadedPlayers.map((p) => [p.id, p]));
    const franchisesById = Object.fromEntries(loadedFranchises.map((f) => [f.id, f]));

    const hydrateEntry = (e) => {
      if (!e || !playersById[e.id]) return null;
      return {
        ...playersById[e.id],
        activeBasePrice: e.activeBasePrice,
        formerFranchise: e.formerFranchise || null,
        auctionSet: e.auctionSet
      };
    };

    state.roomCode = serverState.roomCode || state.roomCode;
    state.phase = serverState.phase;
    state.mode = serverState.mode;
    state.freshPurseLakhs = serverState.freshPurseLakhs;
    if (serverState.miniPursesLakhs) state.miniPursesLakhs = serverState.miniPursesLakhs;
    state.bidTimerSeconds = serverState.bidTimerSeconds;
    state.aiEnabled = Boolean(serverState.aiEnabled);
    state.aiDifficulty = serverState.aiDifficulty || 'medium';
    state.endedTeamIds = Array.isArray(serverState.endedTeamIds) ? serverState.endedTeamIds : [];
    state.deadlineMs = serverState.deadlineMs;
    state.claimedTeams = serverState.claimedTeams || {};
    state.preRetentionPicks = serverState.preRetentionPicks || state.preRetentionPicks;
    state.acceleratedRoundStarted = Boolean(serverState.acceleratedRoundStarted);
    state.teams = (serverState.compactTeams || []).map((t) => ({
      ...(franchisesById[t.id] || { id: t.id, name: t.id, color: '#eab308', text: '#111' }),
      ...t,
      squad: (t.squad || [])
        .map((s) => ({ player: playersById[s.playerId], price: s.price, acquisition: s.acquisition }))
        .filter((s) => Boolean(s.player))
    }));
    state.pool = (serverState.poolEntries || []).map(hydrateEntry).filter(Boolean);
    state.sold = (serverState.soldEntries || [])
      .map((s) => ({
        player: playersById[s.id] ? { ...playersById[s.id], activeBasePrice: s.activeBasePrice } : null,
        teamId: s.teamId,
        price: s.price,
        viaRtm: Boolean(s.viaRtm)
      }))
      .filter((s) => Boolean(s.player));
    state.unsold = (serverState.unsoldEntries || []).map(hydrateEntry).filter(Boolean);
    state.currentPlayer = hydrateEntry(serverState.currentEntry);
    state.currentBid = serverState.currentBid || 0;
    state.highestBidderId = serverState.highestBidderId || null;
    state.bidHistory = serverState.bidHistory || [];
    state.skippedTeamIds = serverState.skippedTeamIds || [];
    state.rtmOffer = serverState.rtmOfferCompact && playersById[serverState.rtmOfferCompact.playerId]
      ? { ...serverState.rtmOfferCompact, player: playersById[serverState.rtmOfferCompact.playerId] }
      : null;
    state.lastOutcome = serverState.lastOutcome || null;
    state.tradeProposals = Array.isArray(serverState.tradeProposals) ? serverState.tradeProposals : [];
    state.tradeHistory = Array.isArray(serverState.tradeHistory) ? serverState.tradeHistory : [];
  } else {
    const safe = { ...serverState };
    if (!safe.masterFranchises || safe.masterFranchises.length === 0) delete safe.masterFranchises;
    Object.assign(state, safe);
  }

  if (serverState.serverNowMs) serverClockOffsetMs = serverState.serverNowMs - Date.now();
  if (serverState.deadlineMs && serverState.serverNowMs) {
    state.secondsLeft = Math.max(0, Math.ceil((serverState.deadlineMs - serverState.serverNowMs) / 1000));
  }
  if (state.phase === 'retention' && prevPhase !== 'retention' && state.myTeamId) {
    state.retentionSelectedTeamId = state.myTeamId;
  }
  if (state.phase === 'finished' && prevPhase !== 'finished' && prevPhase !== 'home' && prevPhase !== 'lobby') {
    state.activeTab = 'ratings';
    showToast('🏁 Auction Finished! Opening Ratings, Trade Window & Season Simulator.', 'success');
    playTone(740, 0.18, 'triangle');
  }
  if (state.roomCode && state.roomCode !== prevRoomCode) {
    loadPrivateWatchlist(state.roomCode);
  }
  if (state.phase === 'live' && state.currentPlayer && state.currentPlayer.id !== prevPlayerId) {
    const isTarget = Array.isArray(state.watchlistIds) && state.watchlistIds.includes(state.currentPlayer.id);
    pushCommentary(buildNewLotCommentary(state.currentPlayer, isTarget));
    announceNewLot(state.currentPlayer);
    if (isTarget) {
      showToast(`⭐ Watchlist Target LIVE: ${state.currentPlayer.name}!`, 'warn');
      playTone(840, 0.12, 'triangle');
    }
  }
  if (state.phase === 'rtm' && prevPhase !== 'rtm' && state.rtmOffer) {
    pushCommentary(buildRtmOfferCommentary(state.rtmOffer));
    announceRtmOffer(state.rtmOffer);
  }
  if (state.phase === 'between' && prevPhase !== 'between' && state.lastOutcome) {
    pushCommentary(buildOutcomeCommentary(state.lastOutcome, prevPlayer));
    announceOutcome(state.lastOutcome);
    if (state.lastOutcome.type === 'SOLD' || state.lastOutcome.type === 'RTM') {
      playGavelSound();
    }
  }
  const newIncomingCount = (state.tradeProposals || []).filter((p) => p.toTeamId === state.myTeamId).length;
  if (newIncomingCount > prevIncomingCount) {
    showToast('🔄 New incoming trade offer in the Ratings → Trade Window!', 'success');
    playTone(740, 0.1, 'sine');
  }
  render();
}


function connectToLiveServer(roomCode, action = 'create') {
  if (window.__INLINE_DATA__) return;
  const normalizedCode = String(roomCode || '').trim().toUpperCase();
  if (action !== 'create' && getCookie(`ipl_quit_${normalizedCode}`) === '1') {
    deleteCookie('ipl_last_room');
    state.phase = 'home';
    render();
    showToast('You permanently quit this room and cannot join again.', 'warn');
    return;
  }
  connectRoom({
    workerBaseUrl: DEFAULT_WORKER_URL,
    roomCode,
    action,
    onRoomNotFound: (message) => {
      disconnectRoom();
      deleteCookie('ipl_last_room');
      state.phase = 'home';
      render();
      showToast(message, 'warn');
    },
    onRoomAlreadyStarted: (message) => {
      disconnectRoom();
      deleteCookie('ipl_last_room');
      state.phase = 'home';
      render();
      showToast(message, 'warn');
    },
    onQuitBlocked: (message) => {
      disconnectRoom();
      setCookie(`ipl_quit_${normalizedCode}`, '1', 12);
      deleteCookie('ipl_last_room');
      state.phase = 'home';
      render();
      showToast(message, 'warn');
    },
    onQuitConfirmed: (code) => {
      const qCode = String(code || state.roomCode || '').toUpperCase();
      if (qCode) setCookie(`ipl_quit_${qCode}`, '1', 12);
      deleteCookie('ipl_last_room');
      cleanupVoice(false);
      setVoiceTeamId(null);
      disconnectRoom();
      stopLiveDisplayTicker();
      initState(loadedFranchises, loadedPlayers);
      document.getElementById('ownerNameInput').value = '';
      showToast('You permanently left the room.', 'info');
    },
    onRoomEnded: (message) => {
      deleteCookie('ipl_last_room');
      cleanupVoice(false);
      setVoiceTeamId(null);
      disconnectRoom();
      stopLiveDisplayTicker();
      initState(loadedFranchises, loadedPlayers);
      showToast(message || 'All players left — room has ended.', 'info');
    },
    onWelcome: (msg) => {
      state.roomCode = roomCode;
      setCookie('ipl_last_room', roomCode, 12);
      state.myClientId = msg.clientId;
      if (msg.reclaimedTeamId) setVoiceTeamId(msg.reclaimedTeamId);
      if (Array.isArray(msg.voicePeers)) handleVoicePeersUpdate(msg.voicePeers);
      state.isRoomCreator = Boolean(msg.isCreator);
      state.chatMessages = Array.isArray(msg.chatHistory) ? msg.chatHistory : [];
      state.unreadChatCount = 0;
      if (state.phase === 'home') state.phase = 'lobby';
      if (msg.reclaimedTeamId) {
        state.myTeamId = msg.reclaimedTeamId;
        state.retentionSelectedTeamId = msg.reclaimedTeamId;
      }
      applyServerState(msg.state);
      if (!msg.reclaimedTeamId) {
        sendAction({ type: 'CLAIM_TEAM', teamId: state.myTeamId, ownerName: state.myOwnerName, autoAssign: true });
      }
      startLiveDisplayTicker();
      showToast(`Connected to live room ${roomCode}!`, 'success');
    },
    onTeamAssigned: (teamId) => {
      if (teamId) {
        state.myTeamId = teamId;
        state.retentionSelectedTeamId = teamId;
        setVoiceTeamId(teamId);
        render();
      }
    },
    onBidTick: (tick) => {
      if (!tick) return;
      if (pendingBidResetTimer) {
        clearTimeout(pendingBidResetTimer);
        pendingBidResetTimer = null;
      }
      const bidChanged = tick.highestBidderId && (tick.currentBid !== state.currentBid || tick.highestBidderId !== state.highestBidderId);
      state.currentBid = tick.currentBid;
      state.highestBidderId = tick.highestBidderId;
      state.bidHistory = tick.bidHistory || [];
      state.skippedTeamIds = tick.skippedTeamIds || [];
      state.deadlineMs = tick.deadlineMs;
      if (tick.serverNowMs) serverClockOffsetMs = tick.serverNowMs - Date.now();
      if (tick.deadlineMs && tick.serverNowMs) {
        state.secondsLeft = Math.max(0, Math.ceil((tick.deadlineMs - tick.serverNowMs) / 1000));
      }
      if (bidChanged && state.currentPlayer) {
        const bidMeta = {
          player: state.currentPlayer,
          teamId: tick.highestBidderId,
          amount: tick.currentBid,
          bidHistory: state.bidHistory
        };
        pushCommentary(buildBidCommentary(bidMeta));
        announceBid(bidMeta);
        playTone(680, 0.05, 'sine');
      }
      renderBidTick();
    },
    onState: (serverState) => {
      applyServerState(serverState);
    },
    onChatMessage: (message) => {
      if (!message || !message.text) return;
      if (!Array.isArray(state.chatMessages)) state.chatMessages = [];
      if (message.id && state.chatMessages.some((m) => m.id === message.id)) return;
      state.chatMessages.push(message);
      if (state.chatMessages.length > 50) {
        state.chatMessages.splice(0, state.chatMessages.length - 50);
      }
      if (!state.chatOpen) {
        state.unreadChatCount = (state.unreadChatCount || 0) + 1;
        if (message.teamId !== state.myTeamId) {
          showChatPopup(message);
          playTone(760, 0.05, 'sine');
        }
      }
      renderChatWidget();
    },
    onFloorReaction: (ev) => spawnFloatingReaction(ev),
    onTradeCompleted: (trade) => {
      if (!trade) return;
      state.seasonSimulation = null;
      pushCommentary(buildTradeCommentary(trade));
      announceTrade(trade);
      showToast(`🔄 Trade done: ${trade.fromTeamId} (${trade.offerPlayerName}) ↔ ${trade.toTeamId} (${trade.requestPlayerName})`, 'success');
      playTone(820, 0.14, 'triangle');
      render();
    },
    onVoiceConfig: (servers) => setVoiceIceServers(servers),
    onVoicePeers: (peers) => handleVoicePeersUpdate(peers),
    onVoiceSignal: (payload) => handleVoiceSignal(payload),
    onError: (message) => {
      if (pendingBidResetTimer) {
        clearTimeout(pendingBidResetTimer);
        pendingBidResetTimer = null;
        renderBidTick();
      }
      showToast(message, 'warn');
    },
    onClose: () => {
      stopLiveDisplayTicker();
      cleanupVoice(false);
      setVoiceTeamId(null);
      state.myClientId = null;
    }
  });
}

function stopLiveDisplayTicker() {
  if (liveDisplayTimer) { clearInterval(liveDisplayTimer); liveDisplayTimer = null; }
}

function startLiveDisplayTicker() {
  stopLiveDisplayTicker();
  liveDisplayTimer = setInterval(() => {
    if (!isConnected() || !state.deadlineMs) return;
    const nowServerMs = Date.now() + serverClockOffsetMs;
    const left = Math.max(0, Math.ceil((state.deadlineMs - nowServerMs) / 1000));
    if (left !== state.secondsLeft) {
      state.secondsLeft = left;
      if (state.phase === 'live' && state.currentPlayer) {
        announceCountdown({
          phase: state.phase,
          playerId: state.currentPlayer.id,
          currentBid: state.currentBid,
          highestBidderId: state.highestBidderId,
          secondsLeft: left
        });
      }
      render(true);
    }
  }, 250);
}

function playGavelSound() {
  if (!soundEnabled) return;
  // Crisp double wooden gavel knock + celebratory sold chime
  playTone(170, 0.07, 'triangle');
  setTimeout(() => playTone(150, 0.08, 'triangle'), 140);
  setTimeout(() => playTone(880, 0.18, 'sine'), 270);
}

function playTone(freq, duration = 0.09, type = 'sine') {
  if (!soundEnabled) return;
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = type;
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.08, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + duration);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + duration);
  } catch (_) {}
}

function copyRoomCode() {
  let shareText = state.roomCode;
  try {
    if (window.location && window.location.protocol.startsWith('http')) {
      const u = new URL(window.location.href);
      u.search = '';
      u.hash = `#/room/${state.roomCode}`;
      shareText = u.toString();
    }
  } catch (_) {}
  const text = shareText;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text)
      .then(() => showToast(`Room code ${text} copied!`, 'success'))
      .catch(() => fallbackCopy(text));
  } else {
    fallbackCopy(text);
  }
}

function fallbackCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    showToast(`Room code ${text} copied!`, 'success');
  } catch (_) {
    showToast(`Room code: ${text}`, 'info');
  }
  document.body.removeChild(ta);
}

async function loadInitialData() {
  if (window.__INLINE_DATA__) {
    return window.__INLINE_DATA__;
  }
  const [fRes, pRes] = await Promise.all([
    fetch('./data/franchises.json'),
    fetch('./data/players_master.json')
  ]);
  return {
    franchises: await fRes.json(),
    players: await pRes.json()
  };
}

function attachListeners() {
  document.getElementById('rejoinRoomBtn').addEventListener('click', () => {
    const code = getCookie('ipl_last_room');
    if (!code) return;
    state.roomCode = code;
    connectToLiveServer(code, 'join');
  });

  document.getElementById('dismissRejoinBtn').addEventListener('click', () => {
    deleteCookie('ipl_last_room');
    render();
  });

  function extractRoomCode(raw) {
    const text = String(raw || '').trim();
    const urlMatch = text.match(/#\/room\/([A-Za-z0-9_-]{3,16})/i) || text.match(/[?&]room=([A-Za-z0-9_-]{3,16})/i);
    if (urlMatch) return urlMatch[1].toUpperCase();
    return text.toUpperCase();
  }

  // Home Screen: Create New Room / Join Existing Room
  document.getElementById('homeCreateRoomBtn').addEventListener('click', () => {
    const owner = document.getElementById('homeCreateNameInput').value.trim();
    state.myOwnerName = owner;
    document.getElementById('ownerNameInput').value = owner;
    if (window.__INLINE_DATA__) {
      state.phase = 'lobby';
      render();
      return;
    }
    showToast(`Creating live room ${state.roomCode}...`, 'info');
    connectToLiveServer(state.roomCode, 'create');
  });

  document.getElementById('homeJoinRoomBtn').addEventListener('click', () => {
    const code = extractRoomCode(document.getElementById('homeJoinCodeInput').value);
    if (!/^[A-Z0-9_-]{3,16}$/.test(code)) {
      showToast('Please enter a valid room code or invite link.', 'warn');
      return;
    }
    const owner = document.getElementById('homeJoinNameInput').value.trim();
    state.myOwnerName = owner;
    state.roomCode = code;
    document.getElementById('ownerNameInput').value = owner;
    showToast(`Joining live room ${code}...`, 'info');
    connectToLiveServer(code, 'join');
  });


  document.getElementById('copyCodeBtn').addEventListener('click', copyRoomCode);

  document.getElementById('lobbyModeGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pick-mode]');
    if (btn) {
      state.mode = btn.dataset.pickMode;
      if (isConnected()) sendAction({ type: 'CONFIGURE_LOBBY', mode: state.mode });
      render();
    }
  });

  document.getElementById('lobbyTeamGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pick-team]');
    if (btn && !btn.disabled) {
      state.myTeamId = btn.dataset.pickTeam;
      state.retentionSelectedTeamId = state.myTeamId;
      if (isConnected()) sendAction({ type: 'CLAIM_TEAM', teamId: state.myTeamId, ownerName: state.myOwnerName });
      render();
    }
  });

  document.getElementById('ownerNameInput').addEventListener('input', (e) => {
    state.myOwnerName = e.target.value.trim();
  });


  document.getElementById('timerSecondsSelect').addEventListener('change', (e) => {
    state.bidTimerSeconds = parseInt(e.target.value, 10) || 10;
    if (isConnected()) sendAction({ type: 'CONFIGURE_LOBBY', bidTimerSeconds: state.bidTimerSeconds });
  });

  const purseInput = document.getElementById('freshPurseInput');
  purseInput.addEventListener('input', (e) => {
    const raw = e.target.value;
    if (raw === '') return;
    const val = Number(raw);
    if (Number.isFinite(val)) {
      if (val > MAX_CUSTOM_PURSE_CR) {
        e.target.value = String(MAX_CUSTOM_PURSE_CR);
        showToast(`Maximum custom purse is ₹${MAX_CUSTOM_PURSE_CR} Cr.`, 'warn');
      }
      state.freshPurseLakhs = clampCustomPurseLakhs(e.target.value);
      if (isConnected()) sendAction({ type: 'CONFIGURE_LOBBY', freshPurseCr: state.freshPurseLakhs / 100 });
      render();
    }
  });
  purseInput.addEventListener('blur', (e) => {
    const clampedLakhs = clampCustomPurseLakhs(e.target.value);
    state.freshPurseLakhs = clampedLakhs;
    e.target.value = String(clampedLakhs / 100);
    if (isConnected()) sendAction({ type: 'CONFIGURE_LOBBY', freshPurseCr: clampedLakhs / 100 });
    render();
  });

  document.getElementById('miniPurseInputsGrid').addEventListener('input', (e) => {
    const inp = e.target.closest('[data-mini-purse-team]');
    if (!inp) return;
    const tid = inp.dataset.miniPurseTeam;
    const val = Number(inp.value);
    if (!Number.isFinite(val)) return;
    const clampedCr = Math.min(200, Math.max(0.5, val));
    if (val > 200) {
      inp.value = '200';
      showToast('Maximum custom purse is ₹200 Cr.', 'warn');
    }
    state.miniPursesLakhs[tid] = Math.round(clampedCr * 100);
    // Update team card purse label without re-rendering input focus
    const teamCard = document.querySelector(`[data-pick-team="${tid}"] span:last-child`);
    if (teamCard && !teamCard.textContent.startsWith('Taken')) {
      const crStr = (state.miniPursesLakhs[tid] / 100).toFixed(2).replace(/\.00$/, '');
      teamCard.textContent = `₹${crStr} Cr`;
    }
  });


  document.getElementById('resetMiniPursesBtn').addEventListener('click', () => {
    for (const f of state.masterFranchises) {
      state.miniPursesLakhs[f.id] = f.miniRemainingPurseLakhs;
    }
    document.getElementById('miniPurseInputsGrid').innerHTML = '';
    showToast('Restored official IPL 2026 remaining purses.', 'info');
    render();
  });

  document.getElementById('startAuctionBtn').addEventListener('click', () => { if (isConnected()) sendAction({ type: 'START_AUCTION' }); else proceedFromLobby(); });

  // Mode 2 Retention Picker listeners
  document.getElementById('retentionTeamTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ret-team]');
    if (btn) {
      state.retentionSelectedTeamId = btn.dataset.retTeam;
      render();
    }
  });

  document.getElementById('retentionPlayerGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-toggle-ret]');
    if (btn) { if (isConnected()) sendAction({ type: 'TOGGLE_RETENTION', playerId: btn.dataset.toggleRet }); else togglePreRetentionPick(state.retentionSelectedTeamId, btn.dataset.toggleRet); }
  });

  document.getElementById('backToLobbyBtn').addEventListener('click', () => {
    state.phase = 'lobby';
    render();
  });

  document.getElementById('launchFromRetentionBtn').addEventListener('click', () => { if (isConnected()) sendAction({ type: 'START_AUCTION' }); else launchLiveAuction(); });

  // Mode 2 RTM Decision listeners
  document.getElementById('myBidBtn').addEventListener('click', () => {
    if (isConnected()) sendAction({ type: 'PLACE_BID' });
    else placeBid(state.myTeamId);
  });

  document.getElementById('skipPlayerBtn').addEventListener('click', () => {
    if (isConnected()) sendAction({ type: 'SKIP_PLAYER' });
    else skipCurrentPlayer(state.myTeamId);
  });

  document.getElementById('useRtmBtn').addEventListener('click', () => { if (isConnected()) sendAction({ type: 'DECIDE_RTM', useRtm: true }); else decideRtm(true); });
  document.getElementById('passRtmBtn').addEventListener('click', () => { if (isConnected()) sendAction({ type: 'DECIDE_RTM', useRtm: false }); else decideRtm(false); });

  // Main Tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTab = btn.dataset.tab;
      render();
    });
  });

  // Retained & Pool Filters
  document.getElementById('mySquadFilterPills').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mysquad-filter]');
    if (btn) {
      state.mySquadFilter = btn.dataset.mysquadFilter;
      render();
    }
  });

  document.getElementById('retainedTeamFilter').addEventListener('change', (e) => {
    state.retainedFilterTeam = e.target.value;
    render();
  });

  document.getElementById('poolSetPills').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pool-set]');
    if (btn) {
      state.poolFilterSet = btn.dataset.poolSet;
      render();
    }
  });

  document.getElementById('poolRoleFilter').addEventListener('change', (e) => {
    state.poolFilterRole = e.target.value;
    render();
  });

  document.getElementById('poolSearchInput').addEventListener('input', (e) => {
    state.poolFilterSearch = e.target.value;
    render();
  });

  // Private Target Watchlist Star Toggle (Pool Tab)
  const poolTbody = document.getElementById('poolTableBody');
  if (poolTbody) {
    poolTbody.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-toggle-watch]');
      if (!btn) return;
      const pid = btn.dataset.toggleWatch;
      const wasWatched = (state.watchlistIds || []).includes(pid);
      toggleWatchlistPlayer(pid);
      showToast(wasWatched ? 'Removed from private watchlist.' : '⭐ Added to your private watchlist!', 'info');
    });
  }

  // Live Commentary Feed Expand/Collapse
  const toggleCommBtn = document.getElementById('toggleCommentaryBtn');
  if (toggleCommBtn) {
    toggleCommBtn.addEventListener('click', () => {
      state.commentaryExpanded = !state.commentaryExpanded;
      renderCommentaryStrip();
    });
  }

  // IPL 2026 Season Simulator Button
  const runSimBtn = document.getElementById('runSeasonSimBtn');
  if (runSimBtn) {
    runSimBtn.addEventListener('click', () => {
      const result = simulateIplSeason(state.teams);
      if (!result) {
        showToast('Need squads loaded before simulating IPL 2026.', 'warn');
        return;
      }
      state.seasonSimulation = result;
      playTone(880, 0.15, 'triangle');
      showToast(`🏆 ${result.champion.teamId} wins the simulated IPL 2026 Final!`, 'success');
      render();
    });
  }

  // Post-Auction Trade Window Listeners (Delegated)
  const tradeBody = document.getElementById('tradeWindowBody');
  if (tradeBody) {
    tradeBody.addEventListener('change', (e) => {
      if (e.target.id === 'tradeTargetSelect') {
        state.tradeTargetTeamId = e.target.value;
        state.tradeRequestPlayerId = null;
        render();
      } else if (e.target.id === 'tradeOfferSelect') {
        state.tradeOfferPlayerId = e.target.value;
        render();
      } else if (e.target.id === 'tradeRequestSelect') {
        state.tradeRequestPlayerId = e.target.value;
        render();
      }
    });

    tradeBody.addEventListener('click', (e) => {
      if (e.target.closest('#submitTradeBtn')) {
        const targetId = state.tradeTargetTeamId;
        const offerId = state.tradeOfferPlayerId;
        const reqId = state.tradeRequestPlayerId;
        if (!targetId || !offerId || !reqId) return;
        if (isConnected()) {
          sendAction({ type: 'TRADE_PROPOSE', targetTeamId: targetId, offerPlayerId: offerId, requestPlayerId: reqId });
          showToast(`Trade offer sent to ${targetId}!`, 'info');
        } else {
          proposeLocalTrade(targetId, offerId, reqId);
        }
        return;
      }
      const accBtn = e.target.closest('[data-trade-accept]');
      if (accBtn) {
        const tradeId = accBtn.dataset.tradeAccept;
        if (isConnected()) sendAction({ type: 'TRADE_RESPOND', tradeId, accept: true });
        else respondLocalTrade(tradeId, true);
        return;
      }
      const decBtn = e.target.closest('[data-trade-decline]');
      if (decBtn) {
        const tradeId = decBtn.dataset.tradeDecline;
        if (isConnected()) sendAction({ type: 'TRADE_RESPOND', tradeId, accept: false });
        else respondLocalTrade(tradeId, false);
        return;
      }
      const canBtn = e.target.closest('[data-trade-cancel]');
      if (canBtn) {
        const tradeId = canBtn.dataset.tradeCancel;
        if (isConnected()) sendAction({ type: 'TRADE_CANCEL', tradeId });
        else cancelLocalTrade(tradeId);
      }
    });
  }

  // Quick Floor Reactions Bar
  const reactionBar = document.getElementById('floorReactionBar');
  if (reactionBar) {
    let lastReactMs = 0;
    reactionBar.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-floor-react]');
      if (!btn || state.phase === 'home' || state.phase === 'lobby') return;
      const now = Date.now();
      if (now - lastReactMs < 600) return;
      lastReactMs = now;
      const emoji = btn.dataset.floorReact;
      if (isConnected()) {
        sendAction({ type: 'REACTION_SEND', emoji });
      } else {
        spawnFloatingReaction({ teamId: state.myTeamId || 'CSK', emoji });
      }
      playTone(620, 0.04, 'sine');
    });
  }

  // Playing XI & Head-to-Head Comparator Listeners
  const xiPills = document.getElementById('xiTeamPills');
  if (xiPills) {
    xiPills.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-xi-team]');
      if (btn) {
        state.ratingsXiTeamId = btn.dataset.xiTeam;
        render();
      }
    });
  }
  const cmpA = document.getElementById('compareSelectA');
  const cmpB = document.getElementById('compareSelectB');
  if (cmpA) {
    cmpA.addEventListener('change', (e) => {
      state.compareTeamA = e.target.value;
      render();
    });
  }
  if (cmpB) {
    cmpB.addEventListener('change', (e) => {
      state.compareTeamB = e.target.value;
      render();
    });
  }

  // Bidding & Squad Inspection (instant 0ms tap feedback + double-tap guard)
  document.getElementById('bidButtonsGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-bid-team]');
    if (!btn || btn.disabled) return;
    if (isConnected()) {
      btn.disabled = true;
      btn.classList.add('opacity-70');
      const labelSpan = btn.querySelector('span');
      if (labelSpan) labelSpan.textContent = 'BIDDING...';
      playTone(520, 0.035, 'triangle');
      sendAction({ type: 'PLACE_BID' });
      if (pendingBidResetTimer) clearTimeout(pendingBidResetTimer);
      pendingBidResetTimer = setTimeout(() => {
        pendingBidResetTimer = null;
        renderBidTick();
      }, 2500);
    } else {
      placeBid(btn.dataset.bidTeam);
    }
  });

  document.getElementById('franchiseGrid').addEventListener('click', (e) => {
    const card = e.target.closest('[data-open-team]');
    if (card) openSquadModal(card.dataset.openTeam);
  });

  document.getElementById('playerStage').addEventListener('click', (e) => {
    if (e.target.closest('#openRatingsFromFinishBtn')) {
      state.activeTab = 'ratings';
      render();
    }
  });

  document.getElementById('closeModalBtn').addEventListener('click', () => {
    document.getElementById('squadModal').classList.add('hidden');
  });

  document.getElementById('squadModal').addEventListener('click', (e) => {
    if (e.target.id === 'squadModal') document.getElementById('squadModal').classList.add('hidden');
  });

  // Support Me Modal (Permanent Header Button)
  const supportModal = document.getElementById('supportModal');
  const openSupportBtn = document.getElementById('supportMeBtn');
  const closeSupportBtn = document.getElementById('closeSupportModalBtn');
  const copyUpiBtn = document.getElementById('copyUpiBtn');
  const UPI_ID = 'lavany.jain25-3@okicici';

  if (openSupportBtn && supportModal) {
    openSupportBtn.addEventListener('click', () => {
      supportModal.classList.remove('hidden');
    });
  }
  if (closeSupportBtn && supportModal) {
    closeSupportBtn.addEventListener('click', () => {
      supportModal.classList.add('hidden');
    });
  }
  if (supportModal) {
    supportModal.addEventListener('click', (e) => {
      if (e.target.id === 'supportModal') supportModal.classList.add('hidden');
    });
  }
  if (copyUpiBtn) {
    copyUpiBtn.addEventListener('click', () => {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(UPI_ID)
          .then(() => showToast('UPI ID copied!', 'success'))
          .catch(() => fallbackCopy(UPI_ID));
      } else {
        fallbackCopy(UPI_ID);
      }
    });
  }
  // Live Room Voice Controls (Optional Mic & Speaker)
  const voiceMicBtn = document.getElementById('voiceMicBtn');
  const voiceSpeakerBtn = document.getElementById('voiceSpeakerBtn');
  if (voiceMicBtn) {
    voiceMicBtn.addEventListener('click', () => {
      if (state.phase === 'home' || state.phase === 'lobby') return;
      toggleMic(isConnected());
    });
  }
  if (voiceSpeakerBtn) {
    voiceSpeakerBtn.addEventListener('click', () => {
      if (state.phase === 'home' || state.phase === 'lobby') return;
      toggleSpeaker(isConnected());
    });
  }

  // Live Room Chat Listeners
  const chatFabBtn = document.getElementById('chatFabBtn');
  const chatCloseBtn = document.getElementById('chatCloseBtn');
  const chatForm = document.getElementById('chatForm');
  const chatInput = document.getElementById('chatInput');
  const chatEmojiBar = document.getElementById('chatEmojiBar');

  if (chatFabBtn) {
    chatFabBtn.addEventListener('click', () => {
      state.chatOpen = !state.chatOpen;
      if (state.chatOpen) {
        state.unreadChatCount = 0;
        const popupStack = document.getElementById('chatPopupStack');
        if (popupStack) popupStack.innerHTML = '';
      }
      renderChatWidget();
      if (state.chatOpen && chatInput) chatInput.focus();
    });
  }

  if (chatCloseBtn) {
    chatCloseBtn.addEventListener('click', () => {
      state.chatOpen = false;
      renderChatWidget();
    });
  }

  if (chatEmojiBar && chatInput) {
    chatEmojiBar.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-chat-emoji]');
      if (!btn) return;
      const emoji = btn.dataset.chatEmoji || '';
      if ((chatInput.value + emoji).length <= 180) {
        chatInput.value += emoji;
      }
      chatInput.focus();
    });
  }

  if (chatForm && chatInput) {
    let lastChatSubmitMs = 0;
    chatForm.addEventListener('submit', (e) => {
      e.preventDefault();
      if (state.phase === 'home' || state.phase === 'lobby') return;
      const nowMs = Date.now();
      if (nowMs - lastChatSubmitMs < 600) return;
      const text = chatInput.value.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
      if (!text) return;
      lastChatSubmitMs = nowMs;
      chatInput.value = '';

      if (isConnected()) {
        sendAction({ type: 'CHAT_SEND', text });
      } else {
        // Local preview fallback (Canvas / offline testing)
        const myTeam = state.teams.find((t) => t.id === state.myTeamId);
        const localMsg = {
          id: `${Date.now()}-local`,
          teamId: state.myTeamId || 'CSK',
          teamColor: myTeam?.color || '#facc15',
          ownerName: state.myOwnerName || myTeam?.ownerName || 'You',
          text,
          ts: Date.now()
        };
        if (!Array.isArray(state.chatMessages)) state.chatMessages = [];
        state.chatMessages.push(localMsg);
        if (state.chatMessages.length > 50) state.chatMessages.splice(0, state.chatMessages.length - 50);
        renderChatWidget();
      }
    });
  }

  // Permanent Quit Room Modal
  const quitModal = document.getElementById('quitModal');
  const quitRoomBtn = document.getElementById('quitRoomBtn');
  const closeQuitModalBtn = document.getElementById('closeQuitModalBtn');
  const cancelQuitBtn = document.getElementById('cancelQuitBtn');
  const confirmQuitBtn = document.getElementById('confirmQuitBtn');

  const closeQuitModal = () => quitModal?.classList.add('hidden');

  if (quitRoomBtn && quitModal) {
    quitRoomBtn.addEventListener('click', () => {
      quitModal.classList.remove('hidden');
    });
  }
  if (closeQuitModalBtn) closeQuitModalBtn.addEventListener('click', closeQuitModal);
  if (cancelQuitBtn) cancelQuitBtn.addEventListener('click', closeQuitModal);
  if (quitModal) {
    quitModal.addEventListener('click', (e) => {
      if (e.target.id === 'quitModal') closeQuitModal();
    });
  }
  if (confirmQuitBtn) {
    confirmQuitBtn.addEventListener('click', () => {
      closeQuitModal();
      const qCode = String(state.roomCode || '').toUpperCase();
      if (qCode) setCookie(`ipl_quit_${qCode}`, '1', 12);
      deleteCookie('ipl_last_room');
      cleanupVoice(true); stopAnnouncer();
      setVoiceTeamId(null);
      if (isConnected()) {
        sendAction({ type: 'QUIT_ROOM' });
        // Fallback local reset if socket closes before QUIT_CONFIRMED
        setTimeout(() => {
          if (state.phase !== 'home') {
            disconnectRoom();
            stopLiveDisplayTicker();
            initState(loadedFranchises, loadedPlayers);
            document.getElementById('ownerNameInput').value = '';
          }
        }, 600);
      } else {
        stopLiveDisplayTicker();
        initState(loadedFranchises, loadedPlayers);
        document.getElementById('ownerNameInput').value = '';
        showToast('You permanently left the room.', 'info');
      }
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (supportModal && !supportModal.classList.contains('hidden')) {
        supportModal.classList.add('hidden');
      }
      if (quitModal && !quitModal.classList.contains('hidden')) {
        quitModal.classList.add('hidden');
      }
      if (state.chatOpen) {
        state.chatOpen = false;
        renderChatWidget();
      }
    }
  });

  // PWA Install Prompt & Service Worker
  let deferredInstallPrompt = null;
  const installPwaBtn = document.getElementById('installPwaBtn');
  if (!window.__INLINE_DATA__) {
    if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      if (installPwaBtn) installPwaBtn.classList.remove('hidden');
    });
    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      if (installPwaBtn) installPwaBtn.classList.add('hidden');
      showToast('IPL26 Auction Arena installed on your device!', 'success');
    });
    if (installPwaBtn) {
      installPwaBtn.addEventListener('click', async () => {
        if (!deferredInstallPrompt) return;
        deferredInstallPrompt.prompt();
        try { await deferredInstallPrompt.userChoice; } catch (_) {}
        deferredInstallPrompt = null;
        installPwaBtn.classList.add('hidden');
      });
    }
  }

  // Smart AI Franchises Toggle + Difficulty Mode (Lobby)
  const aiBotsToggle = document.getElementById('aiBotsToggle');
  if (aiBotsToggle) {
    aiBotsToggle.addEventListener('change', (e) => {
      const enabled = Boolean(e.target.checked);
      state.aiEnabled = enabled;
      if (isConnected()) {
        sendAction({ type: 'CONFIGURE_LOBBY', aiEnabled: enabled, aiDifficulty: state.aiDifficulty || 'medium' });
      }
      showToast(enabled ? `🤖 Smart AI enabled (${(state.aiDifficulty || 'medium').toUpperCase()} mode)!` : 'AI Franchise Managers turned OFF.', 'info');
      render();
    });
  }

  const aiDiffWrap = document.getElementById('aiDifficultyWrap');
  if (aiDiffWrap) {
    aiDiffWrap.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ai-diff]');
      if (!btn || btn.disabled) return;
      const diff = btn.dataset.aiDiff;
      if (!['easy', 'medium', 'hard'].includes(diff)) return;
      state.aiDifficulty = diff;
      if (isConnected()) {
        sendAction({ type: 'CONFIGURE_LOBBY', aiEnabled: Boolean(state.aiEnabled), aiDifficulty: diff });
      }
      showToast(`🤖 AI Difficulty set to ${diff.toUpperCase()}!`, 'info');
      render();
    });
  }

  // End My Auction Button (Live Floor — unlocks at 18+ min squad)
  const endMyAuctionBtn = document.getElementById('endMyAuctionBtn');
  if (endMyAuctionBtn) {
    endMyAuctionBtn.addEventListener('click', () => {
      if (endMyAuctionBtn.disabled) return;
      if (isConnected()) {
        sendAction({ type: 'END_MY_AUCTION' });
      } else {
        endMyAuctionLocal();
      }
    });
  }

  // Header Utilities: Voice Announcer & Sound
  const syncAnnouncerBtn = () => {
    const btn = document.getElementById('announcerToggleBtn');
    if (!btn) return;
    const on = isAnnouncerEnabled();
    btn.textContent = `Voice: ${on ? 'ON' : 'OFF'}`;
    btn.className = on
      ? 'px-2 sm:px-2.5 py-1.5 text-[10px] sm:text-[11px] font-mono-num font-bold uppercase bg-[#071d12] hover:bg-[#0d3320] border border-[#22c55e]/70 text-[#86efac] transition'
      : 'px-2 sm:px-2.5 py-1.5 text-[10px] sm:text-[11px] font-mono-num font-semibold uppercase bg-[#101522] hover:bg-[#182034] border border-[#253047] text-neutral-300 transition';
  };
  syncAnnouncerBtn();

  const announcerBtn = document.getElementById('announcerToggleBtn');
  if (announcerBtn) {
    announcerBtn.addEventListener('click', () => {
      const res = toggleAnnouncer();
      if (!res.supported) {
        showToast('Speech synthesis is not supported on this browser.', 'warn');
        return;
      }
      syncAnnouncerBtn();
      if (!res.enabled) {
        showToast('Auctioneer Voice turned OFF.', 'info');
      } else if (res.voiceCount > 0) {
        showToast('🔊 Live Auctioneer Voice ON (auto-mutes if your Mic is ON).', 'info');
      }
    });
  }

  document.getElementById('soundToggleBtn').addEventListener('click', () => {
    soundEnabled = !soundEnabled;
    document.getElementById('soundToggleBtn').textContent = `Sound: ${soundEnabled ? 'ON' : 'OFF'}`;
  });
}

window.addEventListener('DOMContentLoaded', async () => {
  // Capture initial invite URL hash/search BEFORE initState() runs syncRouteHash()
  const initialHash = window.location.hash || '';
  const initialSearch = window.location.search || '';
  registerCallbacks({ renderFn: render, toastFn: showToast, soundFn: playTone });
  initVoice({ sendFn: sendAction, toastFn: showToast, uiChangeFn: () => renderVoiceControls(getVoiceState()) });
  initAnnouncer({ isMicOnFn: () => Boolean(getVoiceState().micOn), toastFn: showToast, soundFn: playTone });
  try {
    const data = await loadInitialData();
    loadedFranchises = data.franchises;
    loadedPlayers = data.players;
    attachListeners();
    initState(loadedFranchises, loadedPlayers);
    const handleHashRoute = (overrideHash, overrideSearch) => {
      try {
        const hash = typeof overrideHash === 'string' ? overrideHash : (window.location.hash || '#/');
        const search = typeof overrideSearch === 'string' ? overrideSearch : (window.location.search || '');
        const roomMatch = hash.match(/^#\/room\/([A-Za-z0-9_-]{3,16})(?:\/([a-z]+))?$/i);
        const params = new URLSearchParams(search);
        const urlRoom = (roomMatch ? roomMatch[1] : (params.get('room') || '')).trim().toUpperCase();
        const urlTab = roomMatch?.[2]?.toLowerCase() || '';
        const validTabs = ['floor', 'retained', 'pool', 'sold', 'unsold', 'ratings'];

        if (urlTab && validTabs.includes(urlTab) && state.phase !== 'home' && state.phase !== 'lobby') {
          state.activeTab = urlTab;
          render();
          return;
        }
        if (urlRoom && (!isConnected() || state.roomCode !== urlRoom)) {
          state.roomCode = urlRoom;
          showToast(`Joining live room ${urlRoom}...`, 'info');
          connectToLiveServer(urlRoom, 'join');
        }
      } catch (_) {}
    };
    window.addEventListener('hashchange', () => handleHashRoute());
    handleHashRoute(initialHash, initialSearch);
  } catch (err) {
    showToast(`Failed loading data: ${err.message}`, 'warn');
  }
});
