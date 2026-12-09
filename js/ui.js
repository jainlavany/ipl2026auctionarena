import { getCookie } from './cookies.js';
// =========================================================
// DOM Rendering Module — Stadium Floodlight + Trading Terminal
// =========================================================

import {
  AUCTION_SETS,
  MAX_OVERSEAS,
  getAuctionSetId,
  getAuctionSetMeta,
  MAX_PRE_AUCTION_RETENTIONS,
  MAX_SQUAD_SIZE,
  MIN_SQUAD_SIZE,
  formatPrice,
  getEffectiveRetentionCost,
  getEffectiveSquadSize,
  getMaxSafeBid,
  getMinReserveNeeded,
  getNextBidAmount,
  getOverseasCount,
  getRemainingRtmCards,
  validateBid
} from './rules.js';
import { MODE_META, state } from './state.js';
import { buildBestPlayingXI, compareTwoTeams, rateAllTeams, rateTeam } from './rating.js';

let toastTimer = null;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function syncRouteHash() {
  try {
    let target = '#/';
    if (state.phase === 'lobby' && state.roomCode) {
      target = `#/room/${state.roomCode}`;
    } else if (state.phase === 'retention' && state.roomCode) {
      target = `#/room/${state.roomCode}/retentions`;
    } else if (state.phase !== 'home' && state.roomCode) {
      target = `#/room/${state.roomCode}/${state.activeTab || 'floor'}`;
    }
    if (window.location.hash !== target) {
      window.history.replaceState(null, '', target);
    }
  } catch (_) {}
}

export function showToast(message, tone = 'info') {
  const el = document.getElementById('toast');
  if (!el) return;
  const styles = {
    info: 'bg-[#101522] border-[#2d3850] text-neutral-200',
    success: 'bg-[#071d12] border-[#22c55e]/60 text-[#86efac]',
    warn: 'bg-[#221507] border-[#facc15]/60 text-[#fde047]'
  };
  el.className = `fixed top-16 right-4 z-50 max-w-sm px-4 py-3 shadow-2xl border text-xs font-mono-num font-semibold ${styles[tone] || styles.info}`;
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
}

export function updateTimerUI() {
  const readout = document.getElementById('timerReadout');
  const bar = document.getElementById('timerProgressBar');
  if (!readout || !bar) return;

  if (state.phase === 'live' && state.currentPlayer) {
    const pct = Math.max(0, Math.min(100, (state.secondsLeft / state.bidTimerSeconds) * 100));
    readout.textContent = `${state.secondsLeft < 10 ? '0' : ''}${state.secondsLeft}s`;
    readout.className = `text-xl font-mono-num font-extrabold leading-none mt-0.5 ${
      state.secondsLeft <= 3 ? 'text-rose-400' : 'text-[#facc15]'
    }`;
    bar.style.width = `${pct}%`;
    bar.className = `h-full transition-all duration-200 ${
      state.secondsLeft <= 3 ? 'bg-rose-500' : 'bg-[#facc15]'
    }`;
  } else if (state.phase === 'rtm' && state.rtmOffer) {
    const pct = Math.max(0, Math.min(100, (state.secondsLeft / 8) * 100));
    readout.textContent = `RTM ${state.secondsLeft}s`;
    readout.className = 'text-lg font-mono-num font-extrabold text-purple-300 leading-none mt-0.5';
    bar.style.width = `${pct}%`;
    bar.className = 'h-full bg-purple-400 transition-all duration-200';
  } else if (state.phase === 'between') {
    readout.textContent = 'HAMMER';
    readout.className = 'text-lg font-mono-num font-extrabold text-[#22c55e] leading-none mt-0.5';
    bar.style.width = '100%';
    bar.className = 'h-full bg-[#22c55e] transition-all duration-200';
  } else {
    readout.textContent = 'CLOSED';
    readout.className = 'text-lg font-mono-num font-extrabold text-neutral-500 leading-none mt-0.5';
    bar.style.width = '0%';
  }
}

function renderLiveTicker() {
  const bar = document.getElementById('liveTickerBar');
  const ticker = document.getElementById('liveSoldTicker');
  if (!bar || !ticker) return;
  const isAuctionActive = state.phase !== 'home' && state.phase !== 'lobby' && state.phase !== 'retention';
  bar.classList.toggle('hidden', !isAuctionActive);
  if (!isAuctionActive) return;

  const items = [];
  items.push(`<span class="text-neutral-300">ROOM <strong class="text-[#facc15]">${escapeHtml(state.roomCode)}</strong></span>`);
  items.push(`<span>POOL <strong class="text-white">${state.pool.length}</strong></span>`);
  items.push(`<span>SOLD <strong class="text-[#22c55e]">${state.sold.length}</strong></span>`);
  for (const s of state.sold.slice(0, 6)) {
    items.push(
      `<span>${s.viaRtm ? 'RTM' : 'SOLD'}: <strong class="text-white">${escapeHtml(s.player.name)}</strong> → <strong class="text-[#22c55e]">${escapeHtml(s.teamId)} ${formatPrice(s.price)}</strong></span>`
    );
  }
  if (state.sold.length === 0) {
    items.push(`<span class="text-neutral-500">AWAITING FIRST EXECUTED SALE...</span>`);
  }
  ticker.innerHTML = items.join('');
}

export function render(timerOnly = false) {
  if (timerOnly) {
    updateTimerUI();
    return;
  }

  const isHome = state.phase === 'home';
  const isLobby = state.phase === 'lobby';
  const isRetention = state.phase === 'retention';
  const isAuctionActive = !isHome && !isLobby && !isRetention;

  // Dynamic stadium floodlight glow matches the leading franchise's color
  const leaderTeam = isAuctionActive ? state.teams.find((t) => t.id === state.highestBidderId) : null;
  document.body.style.setProperty('--team-glow', leaderTeam ? leaderTeam.color : '#facc15');

  const homeEl = document.getElementById('viewHome');
  if (homeEl) homeEl.classList.toggle('hidden', !isHome);
  document.getElementById('viewLobby').classList.toggle('hidden', !isLobby);
  document.getElementById('viewRetention').classList.toggle('hidden', !isRetention);
  document.getElementById('mainTabsNav').classList.toggle('hidden', !isAuctionActive);

  const roomBadge = document.getElementById('headerRoomBadge');
  roomBadge.textContent = `${state.roomCode} · ${MODE_META[state.mode].short.toUpperCase()}`;
  roomBadge.classList.toggle('hidden', isHome || isLobby);

  const quitBtn = document.getElementById('quitRoomBtn');
  if (quitBtn) quitBtn.classList.toggle('hidden', isHome);

  renderLiveTicker();
  renderChatWidget();
  syncRouteHash();

  if (isHome) {
    hideAuctionTabs();
    const rejoinBanner = document.getElementById('rejoinRoomBanner');
    const rejoinText = document.getElementById('rejoinRoomText');
    const lastRoom = getCookie('ipl_last_room');
    if (rejoinBanner && rejoinText) {
      if (lastRoom) {
        rejoinText.textContent = `Resume live room: ${lastRoom}`;
        rejoinBanner.classList.remove('hidden');
      } else {
        rejoinBanner.classList.add('hidden');
      }
    }
    return;
  }

  if (isLobby) {
    hideAuctionTabs();
    renderLobby();
    return;
  }

  if (isRetention) {
    hideAuctionTabs();
    renderRetentionPicker();
    return;
  }

  document.getElementById('poolCount').textContent = state.pool.length;
  document.getElementById('soldCount').textContent = state.sold.length;
  document.getElementById('unsoldCount').textContent = state.unsold.length;

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const active = btn.dataset.tab === state.activeTab;
    btn.className = active
      ? 'tab-btn shrink-0 px-3 py-2.5 text-[11px] sm:text-xs font-mono-num font-bold uppercase tracking-wider border-b-2 border-[#facc15] text-[#facc15] inline-flex items-center gap-1.5'
      : 'tab-btn shrink-0 px-3 py-2.5 text-[11px] sm:text-xs font-mono-num font-semibold uppercase tracking-wider border-b-2 border-transparent text-neutral-400 hover:text-white inline-flex items-center gap-1.5';
  });

  const tradeBadge = document.getElementById('tradePendingBadge');
  if (tradeBadge) {
    const incomingCount = (state.tradeProposals || []).filter((p) => p.toTeamId === state.myTeamId).length;
    tradeBadge.textContent = String(incomingCount);
    tradeBadge.classList.toggle('hidden', incomingCount <= 0);
  }

  ['floor', 'retained', 'pool', 'sold', 'unsold', 'ratings'].forEach((t) => {
    const id = 'view' + t.charAt(0).toUpperCase() + t.slice(1);
    document.getElementById(id).classList.toggle('hidden', state.activeTab !== t);
  });

  renderAuctionStatus();
  updateTimerUI();
  if (state.activeTab === 'floor') {
    renderRtmBanner();
    renderWatchlistOnDeckBanner();
    renderPlayerStage();
    renderCommentaryStrip();
    renderBidButtons();
    renderBidLog();
    renderFranchises();
    renderMySquadTab();
  } else if (state.activeTab === 'retained') {
    renderRetainedTab();
  } else if (state.activeTab === 'pool') {
    renderPoolTable();
  } else if (state.activeTab === 'sold') {
    renderSoldTable();
  } else if (state.activeTab === 'unsold') {
    renderUnsoldTable();
  } else if (state.activeTab === 'ratings') {
    renderRatingsTab();
  }
}

// Ultra-fast hot-path updater for BID_TICK: avoids re-rendering hidden tabs (530-row Pool, Ratings, etc.)
export function renderBidTick() {
  if (state.phase !== 'live') {
    render();
    return;
  }
  const leaderTeam = state.teams.find((t) => t.id === state.highestBidderId);
  document.body.style.setProperty('--team-glow', leaderTeam ? leaderTeam.color : '#facc15');
  updateTimerUI();
  if (state.activeTab === 'floor') {
    renderPlayerStage();
    renderCommentaryStrip();
    renderBidButtons();
    renderBidLog();
    renderFranchises();
  }
}

function hideAuctionTabs() {
  ['viewFloor', 'viewRetained', 'viewPool', 'viewSold', 'viewUnsold', 'viewRatings'].forEach((id) => {
    document.getElementById(id).classList.add('hidden');
  });
}

function renderLobby() {
  document.getElementById('lobbyRoomCode').textContent = state.roomCode;
  document.getElementById('selectedTeamLabel').textContent = `SELECTED: ${state.myTeamId}`;
  const joinedEl = document.getElementById('lobbyJoinedCount');
  if (joinedEl) {
    const claimedList = Object.entries(state.claimedTeams || {});
    if (state.myClientId && claimedList.length > 0) {
      joinedEl.textContent = `ONLINE (${claimedList.length}/10): ` + claimedList.map(([tid, c]) => `${tid}${c.ownerName ? ` (${c.ownerName})` : ''}`).join(', ');
      joinedEl.classList.remove('hidden');
    } else {
      joinedEl.classList.add('hidden');
    }
  }

  const modeGrid = document.getElementById('lobbyModeGrid');
  modeGrid.innerHTML = Object.values(MODE_META).map((m) => {
    const selected = state.mode === m.id;
    return `
      <button
        data-pick-mode="${m.id}"
        class="text-left p-3.5 border transition ${
          selected
            ? 'border-[#facc15] bg-[#131a2b] text-white'
            : 'border-[#1d2536] bg-[#07090f] hover:border-[#2d3850] text-neutral-300'
        }"
      >
        <div class="font-mono-num text-xs font-bold uppercase ${selected ? 'text-[#facc15]' : 'text-white'}">${m.label}</div>
        <p class="text-[11px] text-neutral-400 mt-1.5 leading-relaxed">${m.desc}</p>
      </button>
    `;
  }).join('');

  const isGuest = Boolean(state.myClientId && state.isRoomCreator === false);
  const hostModeWrap = document.getElementById('hostModeWrap');
  const hostTimerWrap = document.getElementById('hostTimerWrap');
  const guestSummary = document.getElementById('guestRoomSettingsSummary');
  const guestSummaryText = document.getElementById('guestRoomSettingsText');

  if (hostModeWrap) hostModeWrap.classList.toggle('hidden', isGuest);
  if (hostTimerWrap) hostTimerWrap.classList.toggle('hidden', isGuest);
  const hostAiWrap = document.getElementById('hostAiWrap');
  const aiToggle = document.getElementById('aiBotsToggle');
  const aiLabel = document.getElementById('aiBotsStatusLabel');
  if (hostAiWrap) {
    hostAiWrap.classList.toggle('hidden', isGuest);
    if (aiToggle) {
      aiToggle.checked = Boolean(state.aiEnabled);
      aiToggle.disabled = isGuest;
    }
    if (aiLabel) {
      aiLabel.textContent = state.aiEnabled ? 'AI ON' : 'AI OFF';
      aiLabel.className = state.aiEnabled ? 'text-[#22c55e]' : 'text-neutral-500';
    }
    const diffWrap = document.getElementById('aiDifficultyWrap');
    if (diffWrap) {
      diffWrap.classList.toggle('hidden', !state.aiEnabled);
      const curDiff = state.aiDifficulty || 'medium';
      diffWrap.querySelectorAll('[data-ai-diff]').forEach((btn) => {
        const active = btn.dataset.aiDiff === curDiff;
        btn.disabled = isGuest;
        btn.className = active
          ? 'px-3 py-1 text-[11px] font-extrabold uppercase border border-[#facc15] bg-[#facc15] text-[#07090f] transition'
          : 'px-3 py-1 text-[11px] font-bold uppercase border border-[#253047] bg-[#0c101a] hover:border-neutral-400 text-neutral-300 transition';
      });
    }
  }
  if (guestSummary) {
    guestSummary.classList.toggle('hidden', !isGuest);
    if (isGuest && guestSummaryText) {
      const m = MODE_META[state.mode] || MODE_META.mini_2026;
      const purseNote = state.mode === 'mini_2026'
        ? 'Official / Custom IPL 2026 Purses'
        : `Starting Purse: ${formatPrice(state.freshPurseLakhs)}`;
      guestSummaryText.textContent = `${m.label} · ${purseNote} · Timer: ${state.bidTimerSeconds}s · AI Bots: ${state.aiEnabled ? (state.aiDifficulty || 'medium').toUpperCase() : 'OFF'}`;
    }
  }

  const purseBox = document.getElementById('freshPurseWrap');
  purseBox.classList.toggle('hidden', isGuest || state.mode === 'mini_2026');

  const miniWrap = document.getElementById('miniPurseEditorWrap');
  if (miniWrap) {
    miniWrap.classList.toggle('hidden', isGuest || state.mode !== 'mini_2026');
    const miniGrid = document.getElementById('miniPurseInputsGrid');
    if (miniGrid && state.mode === 'mini_2026' && miniGrid.children.length === 0) {
      miniGrid.innerHTML = state.masterFranchises.map((f) => {
        const cr = ((state.miniPursesLakhs?.[f.id] ?? f.miniRemainingPurseLakhs) / 100).toFixed(2).replace(/\.00$/, '');
        return `
          <label class="bg-[#0c101a] border border-[#1d2536] px-2.5 py-1.5 flex items-center justify-between gap-1.5 font-mono-num text-xs">
            <span class="font-bold text-neutral-200 flex items-center gap-1.5">
              <span class="w-2 h-2" style="background:${f.color}"></span>${f.id}
            </span>
            <input
              type="number"
              min="0.5"
              max="200"
              step="0.25"
              value="${cr}"
              data-mini-purse-team="${f.id}"
              class="w-16 bg-[#07090f] border border-[#253047] focus:border-[#facc15] focus:outline-none px-1.5 py-0.5 text-right text-xs text-[#facc15] font-bold"
            />
          </label>
        `;
      }).join('');
    }
  }

  const teamGrid = document.getElementById('lobbyTeamGrid');
  teamGrid.innerHTML = state.masterFranchises.map((t) => {
    const selected = t.id === state.myTeamId;
    const claim = state.claimedTeams?.[t.id];
    const takenByOther = Boolean(claim && state.myClientId && t.id !== state.myTeamId);
    const pursePreview = state.mode === 'mini_2026'
      ? formatPrice(state.miniPursesLakhs?.[t.id] ?? t.miniRemainingPurseLakhs)
      : formatPrice(state.freshPurseLakhs);
    const subText = takenByOther
      ? `TAKEN · ${escapeHtml(claim.ownerName || 'PLAYER')}`
      : pursePreview;
    return `
      <button
        data-pick-team="${t.id}"
        ${takenByOther ? 'disabled' : ''}
        style="border-left: 3px solid ${t.color}"
        class="px-2.5 py-2.5 text-xs font-mono-num font-bold border transition flex flex-col items-start justify-center gap-0.5 ${
          takenByOther
            ? 'border-[#161d2c] bg-[#07090f] text-neutral-600 opacity-45 cursor-not-allowed'
            : selected
              ? 'border-[#facc15] bg-[#131a2b] text-white'
              : 'border-[#1d2536] bg-[#07090f] hover:bg-[#101522] text-neutral-200'
        }"
      >
        <span class="font-display text-lg tracking-wider leading-none ${selected ? 'text-[#facc15]' : 'text-white'}">${t.id}</span>
        <span class="text-[10px] font-semibold ${takenByOther ? 'text-rose-400' : 'text-neutral-400'} truncate max-w-full">${subText}</span>
      </button>
    `;
  }).join('');

  const startBtn = document.getElementById('startAuctionBtn');
  const waitingForCreator = Boolean(state.myClientId && state.isRoomCreator === false);
  startBtn.disabled = waitingForCreator;
  startBtn.textContent = waitingForCreator
    ? 'WAITING FOR HOST...'
    : state.mode === 'retention_rtm'
      ? 'CONFIGURE RETENTIONS →'
      : 'START AUCTION →';
}

function renderRetentionPicker() {
  const tabsEl = document.getElementById('retentionTeamTabs');
  tabsEl.innerHTML = state.masterFranchises.map((f) => {
    const picks = (state.preRetentionPicks[f.id] || []).length;
    const active = f.id === state.retentionSelectedTeamId;
    return `
      <button
        data-ret-team="${f.id}"
        style="border-left: 3px solid ${f.color}"
        class="px-3 py-1.5 text-xs font-mono-num font-bold border transition ${
          active
            ? 'border-[#facc15] bg-[#131a2b] text-[#facc15]'
            : 'border-[#1d2536] bg-[#07090f] text-neutral-400 hover:text-white'
        }"
      >
        ${f.id} (${picks}/${MAX_PRE_AUCTION_RETENTIONS})
      </button>
    `;
  }).join('');

  const teamId = state.retentionSelectedTeamId;
  const picks = state.preRetentionPicks[teamId] || [];
  const roster = state.masterPlayers.filter((p) => p.poolType === 'retained' && p.retainedBy === teamId);
  const totalCost = picks.reduce((sum, pid) => {
    const p = roster.find((x) => x.id === pid);
    return sum + (p ? getEffectiveRetentionCost(p).amount : 0);
  }, 0);

  document.getElementById('retentionSummaryText').textContent =
    `${teamId}: ${picks.length}/${MAX_PRE_AUCTION_RETENTIONS} RETAINED (${formatPrice(totalCost)}) · ${5 - picks.length} RTM CARDS AVAILABLE`;

  const listEl = document.getElementById('retentionPlayerGrid');
  listEl.innerHTML = roster.map((p) => {
    const checked = picks.includes(p.id);
    const { amount, estimated } = getEffectiveRetentionCost(p);
    return `
      <button
        data-toggle-ret="${p.id}"
        class="text-left p-3 border transition flex items-center justify-between gap-2 ${
          checked
            ? 'border-[#22c55e] bg-[#071d12]'
            : 'border-[#1d2536] bg-[#07090f] hover:border-[#2d3850]'
        }"
      >
        <div>
          <div class="text-xs font-bold text-white">${escapeHtml(p.name)}</div>
          <div class="font-mono-num text-[10px] text-neutral-400">${p.role} · ${p.country}${p.overseas ? ' [OS]' : ''}</div>
        </div>
        <div class="text-right shrink-0 font-mono-num">
          <div class="text-xs font-extrabold ${checked ? 'text-[#22c55e]' : 'text-[#facc15]'}">${formatPrice(amount)}</div>
          <div class="text-[9px] text-neutral-500 uppercase">${estimated ? 'Est.' : 'Exact'}</div>
        </div>
      </button>
    `;
  }).join('');
}

function renderAuctionStatus() {
  const status = document.getElementById('statusText');
  const setBadge = document.getElementById('activeSetBadge');
  if (setBadge) {
    if (state.currentPlayer) {
      const setId = state.currentPlayer.auctionSet || getAuctionSetId(state.currentPlayer);
      const meta = getAuctionSetMeta(setId);
      const remainingInSet = state.pool.filter((p) => (p.auctionSet || getAuctionSetId(p)) === setId).length + 1;
      setBadge.textContent = `SET ${meta.order} · ${meta.label.toUpperCase()} (${remainingInSet} LEFT)`;
      setBadge.classList.remove('hidden');
    } else {
      setBadge.classList.add('hidden');
    }
  }
  if (state.phase === 'finished') {
    status.textContent = `AUCTION CLOSED · ${state.sold.length} SOLD, ${state.unsold.length} UNSOLD.`;
  } else if (state.phase === 'rtm' && state.rtmOffer) {
    status.textContent = `RTM WINDOW · ${state.rtmOffer.rtmTeamId} MAY MATCH ${state.rtmOffer.winningTeamId} AT ${formatPrice(state.rtmOffer.price)}.`;
  } else if (state.phase === 'between' && state.lastOutcome) {
    if (state.lastOutcome.type === 'RTM') {
      status.textContent = `RTM EXECUTED · ${state.lastOutcome.playerName} → ${state.lastOutcome.teamId} (${formatPrice(state.lastOutcome.price)})`;
    } else if (state.lastOutcome.type === 'SOLD') {
      status.textContent = `SOLD · ${state.lastOutcome.playerName} → ${state.lastOutcome.teamId} (${formatPrice(state.lastOutcome.price)})`;
    } else {
      status.textContent = `UNSOLD · ${state.lastOutcome.playerName} — LOADING NEXT LOT...`;
    }
  } else if (state.currentPlayer && !state.highestBidderId) {
    status.textContent = `OPEN LOT · ${state.currentPlayer.name} AT BASE ${formatPrice(state.currentPlayer.activeBasePrice)}`;
  } else if (state.currentPlayer && state.highestBidderId) {
    status.textContent = `${state.highestBidderId} LEADS AT ${formatPrice(state.currentBid)} · TIMER RESETS ON VALID BID`;
  }
}

function renderRtmBanner() {
  const banner = document.getElementById('rtmBanner');
  if (state.phase !== 'rtm' || !state.rtmOffer) {
    banner.classList.add('hidden');
    return;
  }
  const { player, winningTeamId, rtmTeamId, price } = state.rtmOffer;
  banner.classList.remove('hidden');
  document.getElementById('rtmBannerText').textContent =
    `${rtmTeamId} can use a Right to Match (RTM) card to reclaim ${player.name} by matching ${winningTeamId}'s bid of ${formatPrice(price)}.`;
}

function renderPlayerStage() {
  const stage = document.getElementById('playerStage');

  stage.classList.remove('bidding-war-stage');
  if (state.phase === 'between' && state.lastOutcome) {
    const isUnsold = state.lastOutcome.type === 'UNSOLD';
    const tag = state.lastOutcome.type === 'RTM' ? 'RTM EXECUTED' : isUnsold ? 'UNSOLD LOT' : 'HAMMER · SOLD';
    stage.innerHTML = `
      <div class="py-14 text-center">
        <span class="inline-block px-3 py-1 font-mono-num text-[11px] font-extrabold uppercase tracking-widest border ${
          isUnsold ? 'bg-[#101522] text-neutral-400 border-[#253047]' : 'bg-[#071d12] text-[#22c55e] border-[#22c55e]/50'
        }">${tag}</span>
        <h2 class="font-display text-4xl sm:text-5xl text-white uppercase mt-4">${escapeHtml(state.lastOutcome.playerName)}</h2>
        <p class="font-mono-num text-sm mt-2 ${isUnsold ? 'text-neutral-500' : 'text-[#facc15] font-bold'}">
          ${isUnsold ? 'NO BIDS RECEIVED BEFORE HAMMER' : `AWARDED TO ${escapeHtml(state.lastOutcome.teamId)} FOR ${formatPrice(state.lastOutcome.price)}`}
        </p>
        <p class="font-mono-num text-[11px] text-neutral-500 mt-4">LOADING NEXT LOT AUTOMATICALLY...</p>
      </div>
    `;
    return;
  }

  if (state.phase === 'finished' || !state.currentPlayer) {
    stage.innerHTML = `
      <div class="py-14 text-center">
        <div class="font-mono-num text-[11px] uppercase tracking-widest text-[#22c55e] font-bold">SESSION COMPLETE</div>
        <h2 class="font-display text-4xl text-white uppercase mt-2">Auction Floor Closed</h2>
        <p class="text-xs text-neutral-400 mt-2 max-w-md mx-auto">
          All auction pool lots have been processed. Open the Ratings tab to inspect the final franchise leaderboard and best value steals.
        </p>
        <button id="openRatingsFromFinishBtn" class="stadium-bid-btn mt-5 px-7 py-3 text-lg">
          RATINGS · TRADE WINDOW · SEASON SIM →
        </button>
      </div>
    `;
    return;
  }

  const p = state.currentPlayer;
  const s = p.t20Stats || {};
  const leader = state.teams.find((t) => t.id === state.highestBidderId);
  const surname = escapeHtml((p.name || '').trim().split(/\s+/).pop().toUpperCase());
  const glowColor = leader ? leader.color : '#facc15';

  const isBlockbusterWar = state.phase === 'live' && Boolean(leader) && state.currentBid >= 1500;
  const isBiddingWar = state.phase === 'live' && Boolean(leader) && state.currentBid >= 1000;
  stage.classList.toggle('bidding-war-stage', isBiddingWar);

  const warBanner = isBlockbusterWar
    ? `<div class="inline-flex items-center gap-1.5 px-3 py-1 mb-2 font-mono-num text-[10px] font-extrabold uppercase tracking-widest bg-orange-500/20 text-orange-300 border border-orange-400/70 animate-pulse">⚡ BLOCKBUSTER WAR · ₹15 CR+</div>`
    : isBiddingWar
      ? `<div class="inline-flex items-center gap-1.5 px-3 py-1 mb-2 font-mono-num text-[10px] font-extrabold uppercase tracking-widest bg-[#facc15]/20 text-[#facc15] border border-[#facc15]/70 animate-pulse">🔥 BIDDING WAR · ₹10 CR+</div>`
      : '';

  const isTarget = Array.isArray(state.watchlistIds) && state.watchlistIds.includes(p.id);
  const myTeamObj = state.teams.find((t) => t.id === state.myTeamId);
  let targetBanner = '';
  if (isTarget && myTeamObj) {
    const safeInfo = getMaxSafeBid(myTeamObj, p);
    const overSafe = !safeInfo.allowed || state.currentBid > safeInfo.maxBid;
    targetBanner = overSafe
      ? `<div class="inline-flex items-center gap-1.5 px-3 py-1 mb-2 ml-1 font-mono-num text-[10px] font-extrabold uppercase tracking-widest bg-rose-950/70 text-rose-300 border border-rose-500/60">⭐ YOUR TARGET · ${safeInfo.maxBid > 0 ? `MAX SAFE ${formatPrice(safeInfo.maxBid)} EXCEEDED` : escapeHtml(safeInfo.reason || 'CANNOT BID')}</div>`
      : `<div class="inline-flex items-center gap-1.5 px-3 py-1 mb-2 ml-1 font-mono-num text-[10px] font-extrabold uppercase tracking-widest bg-[#221b04] text-[#facc15] border border-[#facc15]/70">⭐ YOUR TARGET · MAX SAFE BID ${formatPrice(safeInfo.maxBid)}</div>`;
  }

  const leaderBlock = leader
    ? `<span class="inline-block px-3.5 py-1 font-display text-xl tracking-wider uppercase" style="background:${leader.color};color:${leader.text}">${leader.id} LEADING</span>`
    : `<span class="inline-block px-3 py-1 font-mono-num text-[11px] font-bold uppercase tracking-widest bg-[#101522] text-neutral-400 border border-[#253047]">OPENING BID</span>`;

  const rtmTag = state.mode === 'retention_rtm' && p.formerFranchise
    ? ` · <span class="text-purple-400 font-bold">RTM: ${p.formerFranchise}</span>`
    : '';

  const formulaNote = state.mode === 'mini_2026' && p.previousSalaryLakhs
    ? ` · PREV ${formatPrice(p.previousSalaryLakhs)}`
    : '';

  const statCell = (label, val) => `
    <div class="bg-[#0c101a] border-r border-b sm:border-b-0 last:border-r-0 border-[#1d2536] py-2.5 px-2 text-center">
      <div class="font-mono-num text-[10px] uppercase tracking-wider text-neutral-500 font-semibold">${label}</div>
      <div class="font-mono-num text-base font-bold text-white mt-0.5">${val ?? '—'}</div>
    </div>
  `;

  stage.innerHTML = `
    <!-- Giant Stadium Surname Watermark -->
    <div class="pointer-events-none select-none absolute -top-2 left-1/2 -translate-x-1/2 font-display text-[72px] sm:text-[140px] leading-none text-white/[0.03] whitespace-nowrap tracking-widest">
      ${surname}
    </div>

    <div class="relative z-10 text-center space-y-1.5 pt-2">
      <div class="flex flex-wrap items-center justify-center gap-1">${warBanner}${targetBanner}</div>
      <div class="font-mono-num text-[11px] uppercase tracking-[0.16em] text-neutral-400 font-semibold">
        ${p.role} · ${p.country}${p.overseas ? ' [OS]' : ''} · ${p.capped ? 'CAPPED' : 'UNCAPPED'}${rtmTag}
      </div>
      <h2 class="font-display text-3xl sm:text-6xl text-white uppercase leading-[0.96] tracking-wide">${escapeHtml(p.name)}</h2>
      <div class="font-mono-num text-[11px] text-neutral-400 pt-1">
        BASE <span class="text-white font-bold">${formatPrice(p.activeBasePrice)}</span>${formulaNote}
        ${s.statsSynced ? ` · <span class="text-[#22c55e] font-bold">T20 RTG ${s.rating ?? '—'}</span>` : ''}
      </div>
    </div>

    <!-- Split Trading-Terminal Order Stage -->
    <div class="relative z-10 mt-4 sm:mt-6 grid grid-cols-2 gap-px bg-[#1d2536] border border-[#1d2536]" style="border-top: 2px solid ${glowColor}">
      <div class="bg-[#0c101a] p-3 sm:p-4 flex flex-col justify-center">
        <div class="font-mono-num text-[10px] uppercase tracking-widest text-neutral-500 font-bold">CURRENT BID PRICE</div>
        <div id="currentBidValue" class="font-display text-3xl sm:text-5xl text-[#22c55e] leading-none mt-1">${formatPrice(state.currentBid)}</div>
      </div>
      <div class="bg-[#0c101a] p-3 sm:p-4 flex flex-col items-end justify-center text-right">
        <div class="font-mono-num text-[10px] uppercase tracking-widest text-neutral-500 font-bold">HIGHEST BIDDER</div>
        <div class="mt-2">${leaderBlock}</div>
      </div>
    </div>

    <!-- Terminal Career T20 Stat Grid -->
    <div class="relative z-10 mt-4">
      <div class="grid grid-cols-3 sm:grid-cols-6 border border-[#1d2536]">
        ${statCell('MAT', s.mat)}
        ${statCell('RUNS', s.runs)}
        ${statCell('AVG', s.avg != null ? Number(s.avg).toFixed(1) : null)}
        ${statCell('SR', s.sr != null ? Number(s.sr).toFixed(1) : null)}
        ${statCell('WKTS', s.wkts)}
        ${statCell('ECON', s.econ != null ? Number(s.econ).toFixed(1) : null)}
      </div>
    </div>
  `;
}

function renderBidButtons() {
  const grid = document.getElementById('bidButtonsGrid');
  const label = document.getElementById('nextBidLabel');
  const myBidBtn = document.getElementById('myBidBtn');
  const skipBtn = document.getElementById('skipPlayerBtn');
  const simWrap = document.getElementById('simBidsWrap');
  const skipped = state.skippedTeamIds || [];

  if (simWrap) simWrap.classList.toggle('hidden', Boolean(state.myClientId));

  if (state.phase !== 'live' || !state.currentPlayer) {
    label.textContent = 'NEXT BID: —';
    if (myBidBtn) {
      myBidBtn.disabled = true;
      myBidBtn.textContent = `BID (${state.myTeamId})`;
    }
    if (skipBtn) skipBtn.disabled = true;
  } else {
    const nextAmt = getNextBidAmount(
      state.currentBid,
      state.currentPlayer.activeBasePrice,
      state.highestBidderId !== null
    );
    label.textContent = `NEXT INCREMENT: ${formatPrice(nextAmt)}`;

    const myTeam = state.teams.find((t) => t.id === state.myTeamId);
    const iEnded = (state.endedTeamIds || []).includes(state.myTeamId);
    const iAlreadySkipped = skipped.includes(state.myTeamId);
    const iAmLeading = state.highestBidderId === state.myTeamId;
    const myCheck = myTeam ? validateBid(myTeam, state.currentPlayer, nextAmt) : { allowed: false, reason: '' };

    if (myBidBtn) {
      myBidBtn.disabled = iEnded || iAmLeading || iAlreadySkipped || !myCheck.allowed;
      if (iEnded) myBidBtn.textContent = `AUCTION ENDED ✓ (${state.myTeamId})`;
      else if (iAmLeading) myBidBtn.textContent = `${state.myTeamId} LEADING · ${formatPrice(state.currentBid)}`;
      else if (iAlreadySkipped) myBidBtn.textContent = `SKIPPED (${state.myTeamId})`;
      else if (!myCheck.allowed) myBidBtn.textContent = myCheck.reason || `CANNOT BID (${state.myTeamId})`;
      else myBidBtn.textContent = `BID ${formatPrice(nextAmt)} AS ${state.myTeamId}`;
    }

    if (skipBtn) {
      skipBtn.disabled = iEnded || iAlreadySkipped || iAmLeading;
      skipBtn.textContent = iEnded ? 'DONE ✓' : iAlreadySkipped ? 'SKIPPED ✓' : 'SKIP LOT';
    }
  }

  // Update End My Auction button & Sitting-Out Banner
  const endBtn = document.getElementById('endMyAuctionBtn');
  const sitBanner = document.getElementById('endedSitOutBanner');
  const endWrap = document.getElementById('endMyAuctionWrap');
  if (endWrap && endBtn && sitBanner) {
    const isFinished = state.phase === 'finished';
    endWrap.classList.toggle('hidden', isFinished);
    if (!isFinished) {
      const myTeam = state.teams.find((t) => t.id === state.myTeamId);
      const mySize = myTeam ? getEffectiveSquadSize(myTeam) : 0;
      const iEnded = (state.endedTeamIds || []).includes(state.myTeamId);
      const iAmLeading = state.phase === 'live' && state.highestBidderId === state.myTeamId;
      sitBanner.classList.toggle('hidden', !iEnded);
      endBtn.classList.toggle('hidden', iEnded);
      if (!iEnded) {
        const canEnd = mySize >= MIN_SQUAD_SIZE && !iAmLeading;
        endBtn.disabled = !canEnd;
        if (mySize < MIN_SQUAD_SIZE) {
          endBtn.textContent = `END MY AUCTION (${mySize}/${MIN_SQUAD_SIZE} MIN SQUAD)`;
          endBtn.className = 'w-full py-2 px-3 text-[11px] font-mono-num font-bold uppercase tracking-wider border border-[#253047] bg-[#07090f] opacity-40 cursor-not-allowed text-neutral-400 transition';
        } else if (iAmLeading) {
          endBtn.textContent = 'FINISH CURRENT LOT TO END AUCTION';
          endBtn.className = 'w-full py-2 px-3 text-[11px] font-mono-num font-bold uppercase tracking-wider border border-[#facc15]/40 bg-[#1a1504] opacity-70 cursor-not-allowed text-[#facc15] transition';
        } else {
          endBtn.textContent = `✓ END MY AUCTION (${mySize}/${MAX_SQUAD_SIZE} SQUAD READY)`;
          endBtn.className = 'w-full py-2 px-3 text-[11px] font-mono-num font-extrabold uppercase tracking-wider border border-[#22c55e] bg-[#071d12] hover:bg-[#0d3320] text-[#86efac] transition';
        }
      }
    }
  }

  grid.innerHTML = state.teams.map((team) => {
    const nextAmt = state.currentPlayer
      ? getNextBidAmount(state.currentBid, state.currentPlayer.activeBasePrice, state.highestBidderId !== null)
      : 0;
    const isLeader = state.highestBidderId === team.id;
    const isSkipped = (state.skippedTeamIds || []).includes(team.id);
    const isMine = state.myTeamId === team.id;
    const check = state.currentPlayer ? validateBid(team, state.currentPlayer, nextAmt) : { allowed: false, reason: '' };
    const disabled = state.phase !== 'live' || !state.currentPlayer || isLeader || isSkipped || !check.allowed;

    let sub = formatPrice(team.purse);
    if (isLeader) sub = 'LEAD';
    else if (isSkipped) sub = 'SKIP';
    else if (state.phase === 'live' && !check.allowed) {
      if (getEffectiveSquadSize(team) >= MAX_SQUAD_SIZE) sub = 'FULL';
      else if (state.currentPlayer?.overseas && getOverseasCount(team) >= MAX_OVERSEAS) sub = '8 OS';
      else if (team.purse < nextAmt) sub = 'LOW ₹';
      else sub = 'RSV';
    }

    return `
      <button
        data-bid-team="${team.id}"
        title="${check.reason || ''}"
        ${disabled ? 'disabled' : ''}
        style="border-left: 3px solid ${team.color}"
        class="px-2 py-2 text-xs font-mono-num font-bold border transition flex flex-col items-start justify-center ${
          isLeader
            ? 'border-[#facc15] bg-[#131a2b] text-[#facc15]'
            : isMine
              ? 'border-[#22c55e]/60 bg-[#071d12] text-white disabled:opacity-35 disabled:cursor-not-allowed'
              : 'border-[#1d2536] bg-[#07090f] hover:bg-[#131a2b] text-neutral-200 disabled:opacity-35 disabled:cursor-not-allowed'
        }"
      >
        <span>${team.id}${isMine ? ' *' : ''}</span>
        <span class="text-[10px] ${!check.allowed && !isLeader && state.phase === 'live' ? 'text-rose-400' : 'text-neutral-400'}">${sub}</span>
      </button>
    `;
  }).join('');
}

function renderBidLog() {
  const list = document.getElementById('bidLogList');
  if (state.bidHistory.length === 0) {
    list.innerHTML = `<li class="py-3 text-center text-neutral-500">NO BIDS YET</li>`;
    return;
  }
  list.innerHTML = state.bidHistory.map((b, idx) => `
    <li class="flex items-center justify-between py-2 px-1 ${idx === 0 ? 'text-[#22c55e] font-bold' : 'text-neutral-400'}">
      <span>${escapeHtml(b.teamId)} BID</span>
      <span>${formatPrice(b.amount)}</span>
    </li>
  `).join('');
}

function renderFranchises() {
  const grid = document.getElementById('franchiseGrid');
  grid.innerHTML = state.teams.map((team) => {
    const overseas = getOverseasCount(team);
    const isLeader = state.highestBidderId === team.id;
    const isMine = state.myTeamId === team.id;
    const rtmTag = state.mode === 'retention_rtm'
      ? ` · RTM ${getRemainingRtmCards(team)}`
      : '';

    return `
      <button
        data-open-team="${team.id}"
        style="border-left: 3px solid ${team.color}"
        class="team-row w-full text-left px-2.5 sm:px-3 py-2.5 flex items-center justify-between gap-1.5 sm:gap-2 font-mono-num ${
          isLeader
            ? 'bg-[#162136]'
            : isMine
              ? 'bg-[#071d12]'
              : 'bg-[#0c101a]'
        }"
      >
        <div class="min-w-0">
          <div class="flex items-center gap-1.5">
            <span class="font-bold text-xs ${isLeader ? 'text-[#facc15]' : 'text-white'}">${team.id}</span>
            ${isMine ? `<span class="text-[9px] px-1 py-0.5 bg-[#22c55e]/20 text-[#22c55e] font-bold truncate">${escapeHtml(team.ownerName || 'YOU')}</span>` : (state.aiEnabled && !(state.claimedTeams && state.claimedTeams[team.id]) ? `<span class="text-[9px] px-1 py-0.5 bg-sky-950/80 border border-sky-500/40 text-sky-300 font-bold">AI</span>` : '')}
            ${(state.endedTeamIds || []).includes(team.id) ? `<span class="text-[9px] px-1 py-0.5 bg-[#facc15]/20 text-[#facc15] font-bold">DONE</span>` : ''}${isLeader ? `<span class="text-[9px] text-[#facc15] font-bold">●</span>` : ''}
          </div>
          <div class="text-[10px] text-neutral-500 mt-0.5">
            SQ ${getEffectiveSquadSize(team)}/${MAX_SQUAD_SIZE} · OS ${overseas}/${MAX_OVERSEAS}${rtmTag}
          </div>
        </div>
        <span class="text-xs font-bold ${isLeader ? 'text-[#facc15]' : 'text-neutral-200'} shrink-0">${formatPrice(team.purse)}</span>
      </button>
    `;
  }).join('');
}

function renderRetainedTab() {
  const container = document.getElementById('retainedByFranchiseGrid');
  if (state.mode === 'fresh') {
    container.innerHTML = `
      <div class="md:col-span-2 bg-[#07090f] border border-[#1d2536] p-8 text-center font-mono-num">
        <div class="text-sm font-bold text-white">NO RETAINED PLAYERS IN FRESH AUCTION MODE</div>
        <p class="text-xs text-neutral-500 mt-1">All franchises start empty and every player enters the live auction pool.</p>
      </div>
    `;
    return;
  }

  const filterTeam = state.retainedFilterTeam;
  const teams = filterTeam === 'ALL'
    ? state.teams
    : state.teams.filter((t) => t.id === filterTeam);

  container.innerHTML = teams.map((team) => {
    const retainedItems = team.squad.filter((item) => item.acquisition === 'RETAINED');
    const headerMeta = state.mode === 'retention_rtm'
      ? `${retainedItems.length}/3 RET · ${getRemainingRtmCards(team)} RTM`
      : `${retainedItems.length} RET · ${formatPrice(team.purse)}`;

    return `
      <div class="bg-[#07090f] border border-[#1d2536] p-4" style="border-top: 2px solid ${team.color}">
        <div class="flex items-center justify-between pb-2.5 mb-2.5 border-b border-[#1d2536]">
          <h3 class="font-display text-lg text-white uppercase tracking-wide">${team.name} (${team.id})</h3>
          <span class="font-mono-num text-[11px] text-[#facc15] font-bold">${headerMeta}</span>
        </div>
        ${retainedItems.length === 0
          ? `<p class="font-mono-num text-xs text-neutral-500 py-3 text-center">NO RETENTIONS</p>`
          : `<div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-xs">
              ${retainedItems.map(({ player: p, price }) => `
                <div class="flex items-center justify-between bg-[#0c101a] border border-[#161d2c] px-2.5 py-1.5">
                  <div class="min-w-0">
                    <div class="font-semibold text-white truncate">${escapeHtml(p.name)}</div>
                    <div class="font-mono-num text-[10px] text-neutral-500">${p.role} · ${p.country}${p.overseas ? ' [OS]' : ''}${p.t20Stats?.statsSynced ? ` · <span class="text-[#22c55e]">RTG ${p.t20Stats.rating}</span>` : ''}</div>
                  </div>
                  <div class="text-right shrink-0 ml-2 font-mono-num">
                    <div class="font-bold text-[#facc15]">${formatPrice(price)}</div>
                  </div>
                </div>
              `).join('')}
            </div>`
        }
      </div>
    `;
  }).join('');
}

function renderPoolTable() {
  const watchSet = new Set(state.watchlistIds || []);
  const watchedInPoolCount = state.pool.filter((p) => watchSet.has(p.id)).length;
  const pillsEl = document.getElementById('poolSetPills');
  if (pillsEl) {
    const counts = {};
    for (const p of state.pool) {
      const sid = p.auctionSet || getAuctionSetId(p);
      counts[sid] = (counts[sid] || 0) + 1;
    }
    const pillItems = [
      { id: 'ALL', short: 'ALL SETS', count: state.pool.length },
      { id: 'WATCHLIST', short: '⭐ WATCHLIST', count: watchedInPoolCount },
      ...AUCTION_SETS.map((s) => ({
        id: s.id,
        short: s.short.toUpperCase(),
        count: counts[s.id] || 0
      }))
    ];
    pillsEl.innerHTML = pillItems.map((item) => {
      const active = state.poolFilterSet === item.id;
      const isWatchPill = item.id === 'WATCHLIST';
      return `
        <button
          data-pool-set="${item.id}"
          class="px-2.5 py-1 font-mono-num text-[10px] font-bold border transition ${
            active
              ? 'border-[#facc15] bg-[#facc15] text-[#07090f]'
              : isWatchPill && item.count > 0
                ? 'border-[#facc15]/60 bg-[#1a1504] text-[#facc15] hover:bg-[#2a2107]'
                : 'border-[#253047] bg-[#07090f] text-neutral-400 hover:text-white'
          }"
        >
          ${item.short} (${item.count})
        </button>
      `;
    }).join('');
  }

  const tbody = document.getElementById('poolTableBody');
  const q = state.poolFilterSearch.trim().toLowerCase();
  const filtered = state.pool.filter((p) => {
    const sid = p.auctionSet || getAuctionSetId(p);
    if (state.poolFilterSet === 'WATCHLIST') {
      if (!watchSet.has(p.id)) return false;
    } else if (state.poolFilterSet !== 'ALL' && sid !== state.poolFilterSet) {
      return false;
    }
    if (state.poolFilterRole !== 'ALL' && p.role !== state.poolFilterRole) return false;
    if (q && !p.name.toLowerCase().includes(q) && !p.country.toLowerCase().includes(q)) return false;
    return true;
  });

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="py-6 text-center text-neutral-500">${state.poolFilterSet === 'WATCHLIST' ? 'NO TARGETS STARRED YET — TAP ☆ ON ANY PLAYER' : 'NO PLAYERS MATCH FILTER'}</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map((p) => {
    const meta = getAuctionSetMeta(p.auctionSet || getAuctionSetId(p));
    const isMarquee = meta.id === 'MARQUEE';
    const isStarred = watchSet.has(p.id);
    return `
      <tr class="hover:bg-[#101522] ${isStarred ? 'bg-[#1a1505]/60' : ''}">
        <td class="py-2 pr-2 text-center">
          <button
            type="button"
            data-toggle-watch="${p.id}"
            title="${isStarred ? 'Remove from Private Watchlist' : 'Add to Private Watchlist'}"
            class="text-base leading-none transition active:scale-90 ${isStarred ? 'text-[#facc15]' : 'text-neutral-600 hover:text-[#facc15]'}"
          >${isStarred ? '★' : '☆'}</button>
        </td>
        <td class="py-2 pr-3 font-sans font-semibold text-white">${escapeHtml(p.name)}</td>
        <td class="py-2 px-2">
          <span class="px-1.5 py-0.5 text-[10px] font-bold ${
            isMarquee ? 'bg-[#facc15]/20 text-[#facc15]' : 'bg-[#131a2b] text-neutral-300'
          }">${meta.short}</span>
        </td>
        <td class="py-2 px-2 text-[#facc15] font-bold">${p.role}</td>
        <td class="py-2 px-2 text-neutral-400">${p.country}${p.overseas ? ' [OS]' : ''}</td>
        <td class="py-2 px-2 font-bold text-white">${formatPrice(p.activeBasePrice)}</td>
        <td class="py-2 pl-2 text-right ${p.t20Stats?.statsSynced ? 'text-[#22c55e]' : 'text-neutral-500'}">${p.t20Stats?.statsSynced ? p.t20Stats.rating : '—'}</td>
      </tr>
    `;
  }).join('');
}

function renderSoldTable() {
  const tbody = document.getElementById('soldTableBody');
  if (state.sold.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="py-6 text-center text-neutral-500">NO PLAYERS SOLD YET</td></tr>`;
    return;
  }
  tbody.innerHTML = state.sold.map((item) => `
    <tr class="hover:bg-[#101522]">
      <td class="py-2 pr-3 font-sans font-semibold text-white">${escapeHtml(item.player.name)}</td>
      <td class="py-2 px-2 text-[#facc15] font-bold">${item.player.role}</td>
      <td class="py-2 px-2 font-bold text-white">${escapeHtml(item.teamId)}${item.viaRtm ? ' (RTM)' : ''}</td>
      <td class="py-2 px-2 text-neutral-400">${formatPrice(item.player.activeBasePrice)}</td>
      <td class="py-2 pl-2 text-right font-bold text-[#22c55e]">${formatPrice(item.price)}</td>
    </tr>
  `).join('');
}

function renderUnsoldTable() {
  const tbody = document.getElementById('unsoldTableBody');
  if (state.unsold.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" class="py-6 text-center text-neutral-500">NO UNSOLD PLAYERS</td></tr>`;
    return;
  }
  tbody.innerHTML = state.unsold.map((p) => `
    <tr class="hover:bg-[#101522]">
      <td class="py-2 pr-3 font-sans font-semibold text-white">${escapeHtml(p.name)}</td>
      <td class="py-2 px-2 text-[#facc15] font-bold">${p.role}</td>
      <td class="py-2 px-2 text-neutral-400">${p.country}</td>
      <td class="py-2 pl-2 text-right font-bold text-neutral-300">${formatPrice(p.activeBasePrice)}</td>
    </tr>
  `).join('');
}

export function openSquadModal(teamId) {
  const team = state.teams.find((t) => t.id === teamId);
  if (!team) return;
  const overseasCount = getOverseasCount(team);
  const reserve = getMinReserveNeeded(getEffectiveSquadSize(team));
  document.getElementById('modalTeamName').textContent = `${team.name} (${team.id})`;
  document.getElementById('modalTeamMeta').textContent =
    `PURSE ${formatPrice(team.purse)} · RSV ${formatPrice(reserve)} · SQ ${getEffectiveSquadSize(team)}/${MAX_SQUAD_SIZE} · OS ${overseasCount}/${MAX_OVERSEAS}`;

  const listEl = document.getElementById('modalSquadList');
  if (team.squad.length === 0) {
    listEl.innerHTML = `<p class="text-neutral-500 py-6 text-center">NO PLAYERS IN SQUAD YET</p>`;
  } else {
    listEl.innerHTML = team.squad.map((item) => `
      <div class="flex items-center justify-between py-2.5 px-1">
        <div>
          <div class="font-sans font-semibold text-white">${escapeHtml(item.player.name)} <span class="font-mono-num text-[9px] px-1.5 py-0.5 bg-[#131a2b] text-neutral-300 ml-1">${item.acquisition}</span></div>
          <div class="text-[10px] text-neutral-500 mt-0.5">${item.player.role} · ${item.player.country}${item.player.overseas ? ' [OS]' : ''}</div>
        </div>
        <div class="font-bold text-[#facc15]">${formatPrice(item.price)}</div>
      </div>
    `).join('');
  }
  document.getElementById('squadModal').classList.remove('hidden');
}

function renderRatingsTab() {
  const ranked = rateAllTeams(state.teams);
  const hero = document.getElementById('ratingsHeroCard');
  const tbody = document.getElementById('ratingsTableBody');
  const breakdown = document.getElementById('ratingsBreakdownGrid');
  const baselineBadge = document.getElementById('ratingsBaselineBadge');

  if (!hero || !tbody || !breakdown) return;

  const anyBaseline = ranked.some((r) => r.usingBaselineRatings);
  baselineBadge.classList.toggle('hidden', !anyBaseline);

  const leader = ranked[0];
  const allPicks = ranked.map((r) => r.bestValuePick ? { ...r.bestValuePick, teamId: r.teamId } : null).filter(Boolean);
  const overallSteal = allPicks.sort((a, b) => b.valueScore - a.valueScore)[0] || null;

  hero.innerHTML = leader ? `
    <div>
      <span class="font-mono-num text-[10px] uppercase tracking-widest font-bold text-[#facc15]">
        ${state.phase === 'finished' ? 'FINAL AUCTION WINNER' : 'CURRENT PROJECTED LEADER'}
      </span>
      <div class="flex items-center gap-2.5 mt-1">
        <span class="w-3 h-3 shrink-0" style="background:${leader.color}"></span>
        <h2 class="font-display text-3xl text-white uppercase">${leader.teamName} (${leader.teamId})</h2>
      </div>
      <p class="font-mono-num text-xs text-neutral-400 mt-1">
        SQ ${leader.squadSize}/25 (${leader.overseasCount} OS) · PURSE ${formatPrice(leader.purseLeft)}
      </p>
    </div>
    <div class="flex flex-wrap items-center gap-3 font-mono-num">
      <div class="bg-[#07090f] border border-[#253047] px-4 py-2.5 text-right">
        <div class="text-[10px] uppercase text-neutral-500">TOP SCORE</div>
        <div class="font-display text-3xl text-[#facc15]">${leader.totalScore}</div>
      </div>
      ${overallSteal ? `
        <div class="bg-[#071d12] border border-[#22c55e]/40 px-4 py-2.5 text-right">
          <div class="text-[10px] uppercase text-[#22c55e]">BEST STEAL</div>
          <div class="font-sans text-sm font-bold text-white">${escapeHtml(overallSteal.player.name)} (${overallSteal.teamId})</div>
          <div class="text-[11px] text-neutral-400">${formatPrice(overallSteal.price)} · VAL ${overallSteal.valueScore.toFixed(1)}</div>
        </div>
      ` : ''}
    </div>
  ` : '';

  tbody.innerHTML = ranked.map((r) => `
    <tr class="hover:bg-[#101522]">
      <td class="py-2.5 pr-2 font-extrabold ${r.rank === 1 ? 'text-[#facc15]' : 'text-neutral-500'}">#${r.rank}</td>
      <td class="py-2.5 px-2">
        <span class="inline-flex items-center gap-1.5 font-bold text-white">
          <span class="w-2 h-2" style="background:${r.color}"></span>
          ${r.teamId}
        </span>
      </td>
      <td class="py-2.5 px-2 text-neutral-300">${r.squadSize} (${r.overseasCount} OS)</td>
      <td class="py-2.5 px-2 text-right text-neutral-200">${r.weightedQualityScore}</td>
      <td class="py-2.5 px-2 text-right text-neutral-300">+${r.squadBalanceBonus + r.overseasBalanceBonus}</td>
      <td class="py-2.5 px-2 text-right text-[#22c55e]">+${r.valueForMoneyBonus}</td>
      <td class="py-2.5 px-2 text-right text-rose-400">${r.weakPositionPenalty > 0 ? '-' + r.weakPositionPenalty : '0'}</td>
      <td class="py-2.5 px-2 text-right font-extrabold text-[#facc15]">${r.totalScore}</td>
      <td class="py-2.5 pl-3 font-sans text-neutral-300">
        ${r.bestValuePick ? `${escapeHtml(r.bestValuePick.player.name)} (${formatPrice(r.bestValuePick.price)})` : '—'}
      </td>
    </tr>
  `).join('');

  breakdown.innerHTML = ranked.map((r) => `
    <div class="term-panel p-4 space-y-2" style="border-left: 3px solid ${r.color}">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2">
          <span class="font-mono-num text-xs font-bold text-neutral-500">#${r.rank}</span>
          <span class="font-display text-lg text-white uppercase tracking-wide">${r.teamName}</span>
        </div>
        <span class="font-mono-num text-sm font-extrabold text-[#facc15]">${r.totalScore} PTS</span>
      </div>
      <div class="flex flex-wrap gap-1.5 font-mono-num text-[10px] text-neutral-300">
        <span class="px-2 py-0.5 bg-[#07090f] border border-[#1d2536]">BAT ${r.counts.BAT}</span>
        <span class="px-2 py-0.5 bg-[#07090f] border border-[#1d2536]">WK ${r.counts.WK}</span>
        <span class="px-2 py-0.5 bg-[#07090f] border border-[#1d2536]">AR ${r.counts.AR}</span>
        <span class="px-2 py-0.5 bg-[#07090f] border border-[#1d2536]">BOWL ${r.counts.BOWL}</span>
      </div>
      <div class="font-mono-num text-[10px] ${r.weaknesses.length > 0 ? 'text-rose-400' : 'text-[#22c55e]'}">
        ${r.weaknesses.length > 0 ? `PENALTIES: ${r.weaknesses.join(' · ')}` : 'BALANCED SQUAD · ZERO PENALTIES'}
      </div>
    </div>
  `).join('');

  renderSeasonSimulator();
  renderTradeWindow();
  renderBestPlayingXI(ranked);
  renderHeadToHead(ranked);
}

function renderBestPlayingXI(ranked) {
  const pillsEl = document.getElementById('xiTeamPills');
  const metaEl = document.getElementById('xiSummaryMeta');
  const gridEl = document.getElementById('xiLineupGrid');
  const impactEl = document.getElementById('xiImpactCard');
  if (!pillsEl || !gridEl) return;

  const selectedId = state.ratingsXiTeamId || state.myTeamId || ranked[0]?.teamId || 'CSK';
  state.ratingsXiTeamId = selectedId;

  pillsEl.innerHTML = state.teams.map((t) => {
    const active = t.id === selectedId;
    return `
      <button
        type="button"
        data-xi-team="${t.id}"
        style="border-left: 3px solid ${t.color}"
        class="px-2.5 py-1 text-[11px] font-mono-num font-bold border transition ${
          active
            ? 'border-[#facc15] bg-[#131a2b] text-[#facc15]'
            : 'border-[#1d2536] bg-[#07090f] text-neutral-400 hover:text-white'
        }"
      >${t.id}</button>
    `;
  }).join('');

  const team = state.teams.find((t) => t.id === selectedId) || state.teams[0];
  if (!team) return;
  const res = buildBestPlayingXI(team);

  if (metaEl) {
    metaEl.textContent = res.xi.length > 0
      ? `XI AVG ${res.xiAvgRating}/100 · OS ${res.overseasCount}/4 · BOWLERS ${res.bowlingOptions}`
      : 'NO PLAYERS IN SQUAD YET';
  }

  if (res.xi.length === 0) {
    gridEl.innerHTML = `<div class="sm:col-span-2 lg:col-span-3 py-6 text-center font-mono-num text-xs text-neutral-500">NO PLAYERS IN ${escapeHtml(team.id)} SQUAD YET</div>`;
    if (impactEl) impactEl.innerHTML = '';
    return;
  }

  gridEl.innerHTML = res.xi.map((item, idx) => `
    <div class="bg-[#07090f] border border-[#1d2536] px-3 py-2.5 flex items-center justify-between gap-2" style="border-left: 3px solid ${res.color}">
      <div class="min-w-0">
        <div class="flex items-center gap-1.5">
          <span class="font-mono-num text-[10px] font-extrabold text-neutral-500">#${idx + 1}</span>
          <span class="text-xs font-bold text-white truncate">${escapeHtml(item.player.name)}</span>
          ${item.overseas ? '<span class="font-mono-num text-[9px] px-1 py-0.5 bg-purple-950 text-purple-300 font-bold">OS</span>' : ''}
        </div>
        <div class="font-mono-num text-[10px] text-neutral-400 mt-0.5">
          <span class="text-[#facc15] font-bold">${item.role}</span> · ${escapeHtml(item.player.country)} · ${formatPrice(item.price)}
        </div>
      </div>
      <div class="text-right shrink-0 font-mono-num">
        <div class="text-xs font-extrabold text-[#22c55e]">${item.rating}</div>
        <div class="text-[9px] text-neutral-500">RTG</div>
      </div>
    </div>
  `).join('');

  if (impactEl) {
    impactEl.innerHTML = res.impactSub
      ? `
        <div class="bg-[#071d12] border border-[#22c55e]/50 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 font-mono-num">
          <div class="flex items-center gap-2 min-w-0">
            <span class="px-2 py-0.5 text-[10px] font-extrabold bg-[#22c55e] text-[#05140a]">⚡ IMPACT SUB</span>
            <span class="font-sans text-xs font-bold text-white truncate">${escapeHtml(res.impactSub.player.name)}</span>
            <span class="text-[10px] text-neutral-400">${res.impactSub.role} · ${escapeHtml(res.impactSub.player.country)}${res.impactSub.overseas ? ' [OS]' : ''}</span>
          </div>
          <div class="text-xs font-extrabold text-[#facc15]">RTG ${res.impactSub.rating} · ${formatPrice(res.impactSub.price)}</div>
        </div>
      `
      : '';
  }
}

function renderHeadToHead(ranked) {
  const selA = document.getElementById('compareSelectA');
  const selB = document.getElementById('compareSelectB');
  const body = document.getElementById('compareResultBody');
  if (!selA || !selB || !body || state.teams.length < 2) return;

  const defaultA = state.compareTeamA || state.myTeamId || ranked[0]?.teamId || state.teams[0].id;
  let defaultB = state.compareTeamB || ranked.find((r) => r.teamId !== defaultA)?.teamId || state.teams[1].id;
  if (defaultB === defaultA) defaultB = state.teams.find((t) => t.id !== defaultA)?.id || defaultA;
  state.compareTeamA = defaultA;
  state.compareTeamB = defaultB;

  const optionsHtml = (selected) =>
    state.teams.map((t) => `<option value="${t.id}" ${t.id === selected ? 'selected' : ''}>${t.id}</option>`).join('');
  selA.innerHTML = optionsHtml(defaultA);
  selB.innerHTML = optionsHtml(defaultB);

  const teamA = state.teams.find((t) => t.id === defaultA);
  const teamB = state.teams.find((t) => t.id === defaultB);
  if (!teamA || !teamB) return;

  const cmp = compareTwoTeams(teamA, teamB);
  const verdict =
    cmp.rateA.totalScore > cmp.rateB.totalScore
      ? `${teamA.id} LEADS OVERALL BY ${(cmp.rateA.totalScore - cmp.rateB.totalScore).toFixed(1)} PTS (${cmp.winsA}-${cmp.winsB} CATEGORIES)`
      : cmp.rateB.totalScore > cmp.rateA.totalScore
        ? `${teamB.id} LEADS OVERALL BY ${(cmp.rateB.totalScore - cmp.rateA.totalScore).toFixed(1)} PTS (${cmp.winsB}-${cmp.winsA} CATEGORIES)`
        : `DEAD EVEN MATCHUP (${cmp.winsA}-${cmp.winsB} CATEGORIES)`;

  body.innerHTML = `
    <div class="grid grid-cols-2 gap-2 font-mono-num text-xs">
      <div class="bg-[#07090f] border border-[#1d2536] p-3" style="border-top: 3px solid ${teamA.color}">
        <div class="font-display text-xl text-white uppercase">${teamA.id}</div>
        <div class="text-[10px] text-neutral-400">SQ ${cmp.rateA.squadSize}/25 · OS ${cmp.rateA.overseasCount} · PURSE ${formatPrice(cmp.rateA.purseLeft)}</div>
      </div>
      <div class="bg-[#07090f] border border-[#1d2536] p-3 text-right" style="border-top: 3px solid ${teamB.color}">
        <div class="font-display text-xl text-white uppercase">${teamB.id}</div>
        <div class="text-[10px] text-neutral-400">SQ ${cmp.rateB.squadSize}/25 · OS ${cmp.rateB.overseasCount} · PURSE ${formatPrice(cmp.rateB.purseLeft)}</div>
      </div>
    </div>

    <div class="divide-y divide-[#161d2c] border border-[#1d2536] bg-[#07090f] font-mono-num text-xs">
      ${cmp.metrics.map((m) => {
        const aWins = m.a > m.b;
        const bWins = m.b > m.a;
        const total = Math.max(1, m.a + m.b);
        const pctA = Math.round((m.a / total) * 100);
        return `
          <div class="px-3 py-2.5 space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <span class="font-extrabold ${aWins ? 'text-[#22c55e]' : 'text-neutral-300'}">${m.a}${m.suffix}</span>
              <span class="text-[10px] text-neutral-500 uppercase tracking-wider text-center">${m.label}</span>
              <span class="font-extrabold ${bWins ? 'text-[#22c55e]' : 'text-neutral-300'}">${m.b}${m.suffix}</span>
            </div>
            <div class="w-full h-1.5 bg-[#161d2c] flex overflow-hidden">
              <div style="width:${pctA}%;background:${teamA.color}" class="h-full"></div>
              <div style="width:${100 - pctA}%;background:${teamB.color}" class="h-full"></div>
            </div>
          </div>
        `;
      }).join('')}
    </div>

    <div class="bg-[#101522] border border-[#facc15]/40 px-3.5 py-2.5 text-center font-mono-num text-[11px] font-extrabold text-[#facc15] uppercase tracking-wider">
      ${verdict}
    </div>
  `;
}

function renderMySquadTab() {
  const team = state.teams.find((t) => t.id === state.myTeamId);
  const headerEl = document.getElementById('mySquadHeaderCard');
  const listEl = document.getElementById('mySquadList');
  const pillsEl = document.getElementById('mySquadFilterPills');
  if (!team || !headerEl || !listEl) return;

  const retained = team.squad.filter((x) => x.acquisition === 'RETAINED');
  const purchased = team.squad.filter((x) => x.acquisition !== 'RETAINED');
  const overseasCount = getOverseasCount(team);
  const ratingInfo = rateTeam(team);

  headerEl.innerHTML = `
    <div class="flex items-center justify-between gap-2 font-mono-num">
      <div class="flex items-center gap-2 min-w-0">
        <span class="w-2.5 h-2.5 shrink-0" style="background:${team.color}"></span>
        <span class="text-xs font-extrabold text-white uppercase truncate">MY SQUAD · ${team.id}</span>
      </div>
      <span class="text-xs font-extrabold text-[#22c55e] shrink-0">${formatPrice(team.purse)}</span>
    </div>
    <div class="flex flex-wrap items-center justify-between gap-1.5 mt-2 font-mono-num text-[10px] text-neutral-400">
      <span>SQ ${getEffectiveSquadSize(team)}/${MAX_SQUAD_SIZE} · OS ${overseasCount}/${MAX_OVERSEAS}</span>
      <span class="text-[#facc15] font-bold">RTG ${ratingInfo.totalScore}</span>
    </div>
  `;

  const filter = state.mySquadFilter || 'ALL';
  if (pillsEl) {
    const items = [
      { id: 'ALL', label: `ALL (${team.squad.length})` },
      { id: 'RETAINED', label: `RET (${retained.length})` },
      { id: 'PURCHASED', label: `BOUGHT (${purchased.length})` }
    ];
    pillsEl.innerHTML = items.map((it) => `
      <button
        data-mysquad-filter="${it.id}"
        class="px-2 py-1 font-mono-num text-[10px] font-bold border transition ${
          filter === it.id
            ? 'border-[#facc15] bg-[#facc15] text-[#07090f]'
            : 'border-[#1d2536] bg-[#07090f] text-neutral-400 hover:text-white'
        }"
      >${it.label}</button>
    `).join('');
  }

  const rows = team.squad.filter((item) => {
    if (filter === 'RETAINED') return item.acquisition === 'RETAINED';
    if (filter === 'PURCHASED') return item.acquisition !== 'RETAINED';
    return true;
  });

  if (rows.length === 0) {
    listEl.innerHTML = `<p class="font-mono-num text-[11px] text-neutral-500 py-6 text-center">NO HOLDINGS YET</p>`;
    return;
  }

  listEl.innerHTML = rows.map(({ player: p, price, acquisition }) => {
    const badgeClass = acquisition === 'RETAINED'
      ? 'bg-[#131a2b] text-neutral-300'
      : acquisition === 'RTM'
        ? 'bg-purple-950 text-purple-300'
        : 'bg-[#071d12] text-[#22c55e]';
    return `
      <div class="flex items-center justify-between gap-2 py-2 text-xs">
        <div class="min-w-0">
          <div class="flex items-center gap-1.5">
            <span class="font-semibold text-white truncate">${escapeHtml(p.name)}</span>
            <span class="font-mono-num px-1 py-0.5 text-[9px] font-bold shrink-0 ${badgeClass}">${acquisition}</span>
          </div>
          <div class="font-mono-num text-[10px] text-neutral-500">${p.role} · ${p.country}${p.overseas ? ' [OS]' : ''}</div>
        </div>
        <div class="font-mono-num font-bold text-[#facc15] shrink-0">${formatPrice(price)}</div>
      </div>
    `;
  }).join('');
}

export function renderChatWidget() {
  const root = document.getElementById('liveChatRoot');
  const drawer = document.getElementById('chatDrawer');
  const list = document.getElementById('chatMessagesList');
  const badge = document.getElementById('chatUnreadBadge');
  if (!root || !drawer || !list) return;

  const chatAvailable = state.phase !== 'home' && state.phase !== 'lobby';
  root.classList.toggle('hidden', !chatAvailable);
  if (!chatAvailable) {
    state.chatOpen = false;
    drawer.classList.add('hidden');
    const popupStack = document.getElementById('chatPopupStack');
    if (popupStack) popupStack.innerHTML = '';
    return;
  }

  drawer.classList.toggle('hidden', !state.chatOpen);

  if (badge) {
    const unread = state.unreadChatCount || 0;
    badge.textContent = unread > 9 ? '9+' : String(unread);
    badge.classList.toggle('hidden', state.chatOpen || unread <= 0);
  }

  const msgs = state.chatMessages || [];
  if (msgs.length === 0) {
    list.innerHTML = `<div class="h-full flex flex-col items-center justify-center text-center font-mono-num text-[11px] text-neutral-500 px-4">
      <div>LIVE ROOM CHAT</div>
      <div class="text-[10px] text-neutral-600 mt-1">Send text or cricket emojis to all 10 franchise owners.</div>
    </div>`;
  } else {
    list.innerHTML = msgs.map((m) => {
      const isMine = m.teamId === state.myTeamId;
      const timeStr = m.ts ? new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
      const senderLabel = m.ownerName && m.ownerName !== m.teamId
        ? `${escapeHtml(m.teamId)} · ${escapeHtml(m.ownerName)}`
        : escapeHtml(m.teamId || 'OWNER');
      return `
        <div class="flex flex-col ${isMine ? 'items-end' : 'items-start'}">
          <div
            style="border-left: 3px solid ${escapeHtml(m.teamColor || '#facc15')}"
            class="max-w-[88%] px-2.5 py-2 border ${
              isMine
                ? 'bg-[#131a2b] border-[#2d3850]'
                : 'bg-[#0c101a] border-[#1d2536]'
            }"
          >
            <div class="flex items-center justify-between gap-3 font-mono-num text-[10px] mb-0.5">
              <span class="font-bold text-[#facc15] truncate">${senderLabel}</span>
              <span class="text-neutral-500 shrink-0">${timeStr}</span>
            </div>
            <div class="text-xs text-white break-words leading-snug">${escapeHtml(m.text)}</div>
          </div>
        </div>
      `;
    }).join('');
    if (state.chatOpen) {
      list.scrollTop = list.scrollHeight;
    }
  }
}

export function showChatPopup(message) {
  const stack = document.getElementById('chatPopupStack');
  if (!stack || !message || state.chatOpen) return;
  if (state.phase === 'home' || state.phase === 'lobby') return;

  const senderLabel = message.ownerName && message.ownerName !== message.teamId
    ? `${escapeHtml(message.teamId)} · ${escapeHtml(message.ownerName)}`
    : escapeHtml(message.teamId || 'OWNER');

  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'chat-popup-card pointer-events-auto w-full text-left bg-[#0c101a]/95 hover:bg-[#131a2b] border border-[#facc15]/60 shadow-2xl px-3 py-2.5 transition';
  card.style.borderLeft = `4px solid ${message.teamColor || '#facc15'}`;
  card.innerHTML = `
    <div class="flex items-center justify-between gap-2 font-mono-num text-[10px]">
      <span class="font-extrabold text-[#facc15] uppercase truncate">${senderLabel}</span>
      <span class="text-neutral-500 shrink-0">NEW MSG</span>
    </div>
    <div class="text-xs text-white mt-0.5 break-words line-clamp-2">${escapeHtml(message.text)}</div>
  `;
  card.addEventListener('click', () => {
    state.chatOpen = true;
    state.unreadChatCount = 0;
    stack.innerHTML = '';
    renderChatWidget();
    document.getElementById('chatInput')?.focus();
  });

  stack.appendChild(card);
  while (stack.children.length > 3) {
    stack.removeChild(stack.firstElementChild);
  }

  setTimeout(() => {
    if (card.parentNode === stack) {
      card.style.opacity = '0';
      card.style.transition = 'opacity 0.25s ease';
      setTimeout(() => {
        if (card.parentNode === stack) stack.removeChild(card);
      }, 260);
    }
  }, 4500);
}

export function renderVoiceControls({ micOn = false, speakerOn = false, activePeers = [] } = {}) {
  const micBtn = document.getElementById('voiceMicBtn');
  const micIcon = document.getElementById('voiceMicIcon');
  const micDot = document.getElementById('voiceMicLiveDot');
  const spkBtn = document.getElementById('voiceSpeakerBtn');
  const spkIcon = document.getElementById('voiceSpeakerIcon');
  const peerBadge = document.getElementById('voicePeerCountBadge');

  if (micBtn && micIcon) {
    micBtn.title = micOn ? 'Mic ON — Click to Mute' : 'Mic OFF — Click to Speak';
    micBtn.className = micOn
      ? 'relative flex items-center justify-center w-11 h-11 bg-[#facc15] hover:bg-[#fde047] active:scale-95 text-[#07090f] border-2 border-[#fef08a] shadow-[0_8px_24px_rgba(250,204,21,0.35)] transition'
      : 'relative flex items-center justify-center w-11 h-11 bg-[#0c101a]/95 hover:bg-[#182034] active:scale-95 text-[#facc15] border-2 border-[#facc15] shadow-[0_8px_20px_rgba(0,0,0,0.45)] transition';
    micIcon.innerHTML = micOn
      ? '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"></path><path d="M19 10v2a7 7 0 0 1-14 0v-2"></path><line x1="12" y1="19" x2="12" y2="22"></line>'
      : '<line x1="2" y1="2" x2="22" y2="22"></line><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2"></path><path d="M5 10v2a7 7 0 0 0 12 5"></path><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33"></path><path d="M9 9v3a3 3 0 0 0 5.12 2.12"></path><line x1="12" y1="19" x2="12" y2="22"></line>';
    if (micDot) micDot.classList.toggle('hidden', !micOn);
  }

  if (spkBtn && spkIcon) {
    const talkingCount = (activePeers || []).filter((p) => p.micOn).length;
    spkBtn.title = speakerOn
      ? `Speaker ON${talkingCount > 0 ? ` (${talkingCount} mic live)` : ''} — Click to Mute`
      : `Speaker OFF${talkingCount > 0 ? ` (${talkingCount} mic live)` : ''} — Click to Listen`;
    spkBtn.className = speakerOn
      ? 'relative flex items-center justify-center w-11 h-11 bg-[#facc15] hover:bg-[#fde047] active:scale-95 text-[#07090f] border-2 border-[#fef08a] shadow-[0_8px_24px_rgba(250,204,21,0.35)] transition'
      : 'relative flex items-center justify-center w-11 h-11 bg-[#0c101a]/95 hover:bg-[#182034] active:scale-95 text-[#facc15] border-2 border-[#facc15] shadow-[0_8px_20px_rgba(0,0,0,0.45)] transition';
    spkIcon.innerHTML = speakerOn
      ? '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>'
      : '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line>';
    if (peerBadge) {
      peerBadge.textContent = String(talkingCount);
      peerBadge.classList.toggle('hidden', talkingCount <= 0);
    }
  }
}

export function spawnFloatingReaction({ teamId, emoji }) {
  const overlay = document.getElementById('reactionOverlay');
  if (!overlay || !emoji) return;
  while (overlay.children.length >= 12) {
    overlay.removeChild(overlay.firstElementChild);
  }
  const el = document.createElement('div');
  const leftPct = 14 + Math.floor(Math.random() * 72);
  el.className = 'floating-reaction-item absolute bottom-0 flex items-center gap-1 px-2.5 py-1 bg-[#0c101a]/90 border border-[#facc15]/60 shadow-xl';
  el.style.left = `${leftPct}%`;
  el.innerHTML = `<span class="text-lg leading-none">${escapeHtml(emoji)}</span>${teamId ? `<span class="font-mono-num text-[10px] font-extrabold text-[#facc15]">${escapeHtml(teamId)}</span>` : ''}`;
  overlay.appendChild(el);
  setTimeout(() => {
    if (el.parentNode === overlay) overlay.removeChild(el);
  }, 1900);
}


// =========================================================
// Feature Renderers: Watchlist On-Deck, Live Commentary,
// IPL 2026 Season Simulator, and Post-Auction Trade Window
// =========================================================

function renderWatchlistOnDeckBanner() {
  const banner = document.getElementById('watchlistOnDeckBanner');
  if (!banner) return;
  const watchSet = new Set(state.watchlistIds || []);
  if (watchSet.size === 0 || (state.phase !== 'live' && state.phase !== 'between')) {
    banner.classList.add('hidden');
    return;
  }
  const upcoming = (state.pool || []).slice(0, 3);
  const idx = upcoming.findIndex((p) => watchSet.has(p.id));
  if (idx === -1) {
    banner.classList.add('hidden');
    return;
  }
  const target = upcoming[idx];
  const myTeam = state.teams.find((t) => t.id === state.myTeamId);
  const safeInfo = myTeam ? getMaxSafeBid(myTeam, target) : null;
  const lotsAway = idx === 0 ? 'NEXT LOT' : `IN ${idx + 1} LOTS`;

  banner.classList.remove('hidden');
  banner.innerHTML = `
    <div class="flex items-center gap-2 min-w-0">
      <span class="px-1.5 py-0.5 bg-[#facc15] text-[#07090f] text-[9px] font-extrabold uppercase shrink-0">⭐ ON DECK (${lotsAway})</span>
      <span class="font-sans font-bold text-white truncate">${escapeHtml(target.name)}</span>
      <span class="text-neutral-400 shrink-0">${target.role} · BASE ${formatPrice(target.activeBasePrice)}</span>
    </div>
    ${safeInfo ? `<span class="${safeInfo.allowed ? 'text-[#22c55e]' : 'text-rose-400'} font-bold shrink-0">MAX SAFE: ${safeInfo.allowed ? formatPrice(safeInfo.maxBid) : escapeHtml(safeInfo.reason)}</span>` : ''}
  `;
}

export function renderCommentaryStrip() {
  const latestEl = document.getElementById('commentaryLatestText');
  const histEl = document.getElementById('commentaryHistoryBox');
  const toggleBtn = document.getElementById('toggleCommentaryBtn');
  if (!latestEl) return;

  const feed = state.commentaryFeed || [];
  if (feed.length === 0) {
    latestEl.textContent = 'Live auctioneer desk ready — commentary updates automatically on every bid & hammer!';
  } else {
    const top = feed[0];
    const toneClass = top.tone === 'war'
      ? 'text-orange-300 font-semibold'
      : top.tone === 'sold' || top.tone === 'steal' || top.tone === 'trade'
        ? 'text-[#86efac] font-semibold'
        : top.tone === 'rtm'
          ? 'text-purple-300 font-semibold'
          : top.tone === 'hype'
            ? 'text-[#fde047] font-semibold'
            : 'text-neutral-200';
    latestEl.className = `text-xs truncate ${toneClass}`;
    latestEl.textContent = top.text;
  }

  if (toggleBtn) {
    toggleBtn.textContent = state.commentaryExpanded ? 'HIDE ▴' : `FEED (${feed.length}) ▾`;
  }
  if (histEl) {
    histEl.classList.toggle('hidden', !state.commentaryExpanded);
    if (state.commentaryExpanded) {
      if (feed.length === 0) {
        histEl.innerHTML = `<div class="text-neutral-500 py-2 text-center">NO COMMENTARY CALLS YET</div>`;
      } else {
        histEl.innerHTML = feed.slice(0, 12).map((item) => `
          <div class="flex items-start gap-2 leading-snug">
            <span class="shrink-0 text-[9px] font-extrabold uppercase px-1.5 py-0.5 bg-[#131a2b] text-[#facc15] border border-[#253047]">${escapeHtml(item.tag)}</span>
            <span class="text-neutral-300">${escapeHtml(item.text)}</span>
          </div>
        `).join('');
      }
    }
  }
}

function renderSeasonSimulator() {
  const body = document.getElementById('seasonSimBody');
  const btn = document.getElementById('runSeasonSimBtn');
  if (!body) return;

  const sim = state.seasonSimulation;
  if (btn) {
    btn.textContent = sim ? 'RE-SIMULATE SEASON ↻' : 'SIMULATE IPL 2026 SEASON 🏆';
  }

  if (!sim) {
    const totalPlayers = state.teams.reduce((s, t) => s + (t.squad?.length || 0), 0);
    body.innerHTML = `
      <div class="bg-[#07090f] border border-[#1d2536] p-6 text-center space-y-2">
        <div class="font-mono-num text-xs font-bold text-white uppercase">
          ${state.phase === 'finished' ? 'AUCTION COMPLETE — READY FOR IPL 2026!' : 'LIVE PREVIEW SIMULATION READY'}
        </div>
        <p class="text-xs text-neutral-400 max-w-lg mx-auto">
          Run a full 70-match IPL 2026 league stage + Playoffs (Qualifier 1, Eliminator, Qualifier 2 &amp; Grand Final) powered by every franchise's Auto Best Playing XI ratings (${totalPlayers} players currently on rosters).
        </p>
      </div>
    `;
    return;
  }

  const playoffCard = (title, m, accent = '#facc15') => `
    <div class="bg-[#07090f] border border-[#1d2536] p-3 space-y-1.5 font-mono-num" style="border-top: 2px solid ${accent}">
      <div class="flex items-center justify-between text-[10px]">
        <span class="font-extrabold uppercase tracking-wider" style="color:${accent}">${title}</span>
        <span class="text-[#22c55e] font-bold">${escapeHtml(m.winner)} WINS</span>
      </div>
      <div class="flex items-center justify-between text-xs">
        <span class="${m.winner === m.teamA ? 'text-white font-extrabold' : 'text-neutral-400'}">${escapeHtml(m.teamA)}</span>
        <span class="text-neutral-200 font-bold">${escapeHtml(m.scoreA)}</span>
      </div>
      <div class="flex items-center justify-between text-xs">
        <span class="${m.winner === m.teamB ? 'text-white font-extrabold' : 'text-neutral-400'}">${escapeHtml(m.teamB)}</span>
        <span class="text-neutral-200 font-bold">${escapeHtml(m.scoreB)}</span>
      </div>
      <div class="text-[10px] text-neutral-400 pt-1 border-t border-[#161d2c]">${escapeHtml(m.margin)}</div>
    </div>
  `;

  body.innerHTML = `
    <!-- Champion & Season Awards Banner -->
    <div class="bg-gradient-to-r from-[#1a1504] via-[#0c101a] to-[#071d12] border border-[#facc15]/60 p-4 flex flex-wrap items-center justify-between gap-4">
      <div>
        <div class="font-mono-num text-[10px] font-extrabold uppercase tracking-widest text-[#facc15]">🏆 IPL 2026 SIMULATED CHAMPION</div>
        <div class="flex items-center gap-2.5 mt-1">
          <span class="w-3.5 h-3.5 shrink-0" style="background:${sim.champion.color}"></span>
          <h3 class="font-display text-3xl sm:text-4xl text-white uppercase">${escapeHtml(sim.champion.teamName)} (${escapeHtml(sim.champion.teamId)})</h3>
        </div>
        <div class="font-mono-num text-[11px] text-neutral-300 mt-1">
          FINAL: ${escapeHtml(sim.playoffs.final.teamA)} (${escapeHtml(sim.playoffs.final.scoreA)}) vs ${escapeHtml(sim.playoffs.final.teamB)} (${escapeHtml(sim.playoffs.final.scoreB)}) · <span class="text-[#22c55e] font-bold">${escapeHtml(sim.playoffs.final.margin)}</span>
        </div>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 font-mono-num text-xs w-full sm:w-auto">
        ${sim.mvp ? `
          <div class="bg-[#07090f]/90 border border-[#facc15]/40 px-3 py-2">
            <div class="text-[9px] text-[#facc15] font-extrabold uppercase">👑 TOURNAMENT MVP</div>
            <div class="font-sans font-bold text-white truncate">${escapeHtml(sim.mvp.player.name)}</div>
            <div class="text-[10px] text-neutral-400">${escapeHtml(sim.mvp.teamId)} · ${sim.mvp.runs}R · ${sim.mvp.wickets}W</div>
          </div>
        ` : ''}
        ${sim.orangeCap ? `
          <div class="bg-[#07090f]/90 border border-orange-500/40 px-3 py-2">
            <div class="text-[9px] text-orange-400 font-extrabold uppercase">🧡 ORANGE CAP</div>
            <div class="font-sans font-bold text-white truncate">${escapeHtml(sim.orangeCap.player.name)}</div>
            <div class="text-[10px] text-neutral-400">${escapeHtml(sim.orangeCap.teamId)} · ${sim.orangeCap.runs} RUNS</div>
          </div>
        ` : ''}
        ${sim.purpleCap ? `
          <div class="bg-[#07090f]/90 border border-purple-500/40 px-3 py-2">
            <div class="text-[9px] text-purple-400 font-extrabold uppercase">💜 PURPLE CAP</div>
            <div class="font-sans font-bold text-white truncate">${escapeHtml(sim.purpleCap.player.name)}</div>
            <div class="text-[10px] text-neutral-400">${escapeHtml(sim.purpleCap.teamId)} · ${sim.purpleCap.wickets} WKTS</div>
          </div>
        ` : ''}
      </div>
    </div>

    <!-- Playoffs Bracket -->
    <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
      ${playoffCard('QUALIFIER 1 (#1 vs #2)', sim.playoffs.q1, '#38bdf8')}
      ${playoffCard('ELIMINATOR (#3 vs #4)', sim.playoffs.elim, '#a855f7')}
      ${playoffCard('QUALIFIER 2', sim.playoffs.q2, '#f97316')}
      ${playoffCard('🏆 GRAND FINAL', sim.playoffs.final, '#facc15')}
    </div>

    <!-- 10-Team League Points Table -->
    <div class="overflow-x-auto border border-[#1d2536] bg-[#07090f]">
      <table class="w-full text-left text-xs font-mono-num">
        <thead class="text-[10px] uppercase tracking-wider text-neutral-500 bg-[#0c101a] border-b border-[#2d3850]">
          <tr>
            <th class="py-2 px-3">#</th>
            <th class="py-2 px-2">Franchise</th>
            <th class="py-2 px-2 text-center">M</th>
            <th class="py-2 px-2 text-center">W</th>
            <th class="py-2 px-2 text-center">L</th>
            <th class="py-2 px-2 text-right">NRR</th>
            <th class="py-2 px-3 text-right">PTS</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-[#161d2c]">
          ${sim.standings.map((r) => `
            <tr class="${r.pos <= 4 ? 'bg-[#071d12]/40' : ''} hover:bg-[#101522]">
              <td class="py-2 px-3 font-extrabold ${r.pos <= 4 ? 'text-[#22c55e]' : 'text-neutral-500'}">${r.pos}${r.pos <= 4 ? ' Q' : ''}</td>
              <td class="py-2 px-2">
                <span class="inline-flex items-center gap-1.5 font-bold text-white">
                  <span class="w-2 h-2" style="background:${r.color}"></span>
                  ${escapeHtml(r.teamId)}
                </span>
              </td>
              <td class="py-2 px-2 text-center text-neutral-300">${r.played}</td>
              <td class="py-2 px-2 text-center text-[#22c55e] font-bold">${r.won}</td>
              <td class="py-2 px-2 text-center text-rose-400">${r.lost}</td>
              <td class="py-2 px-2 text-right ${r.nrr >= 0 ? 'text-[#22c55e]' : 'text-rose-400'}">${r.nrr >= 0 ? '+' : ''}${r.nrr.toFixed(3)}</td>
              <td class="py-2 px-3 text-right font-extrabold text-[#facc15]">${r.pts}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function renderTradeWindow() {
  const body = document.getElementById('tradeWindowBody');
  const badge = document.getElementById('tradeWindowStatusBadge');
  if (!body) return;

  const isOpen = state.phase === 'finished';
  if (badge) {
    badge.textContent = isOpen ? 'WINDOW OPEN · LIVE SWAPS' : 'OPENS AFTER AUCTION';
    badge.className = isOpen
      ? 'font-mono-num px-2.5 py-1 text-[10px] font-extrabold uppercase bg-[#071d12] text-[#22c55e] border border-[#22c55e]/60'
      : 'font-mono-num px-2.5 py-1 text-[10px] font-bold uppercase bg-[#131a2b] text-neutral-400 border border-[#2d3850]';
  }

  if (!isOpen) {
    body.innerHTML = `
      <div class="bg-[#07090f] border border-[#1d2536] p-5 text-center font-mono-num">
        <div class="text-xs font-bold text-neutral-300">POST-AUCTION TRADE WINDOW LOCKED DURING LIVE BIDDING</div>
        <p class="text-[11px] text-neutral-500 mt-1">Once all auction lots finish, franchise owners can propose and accept live 1-for-1 player swaps right here (Max 8 Overseas rule automatically enforced).</p>
      </div>
    `;
    return;
  }

  const myTeam = state.teams.find((t) => t.id === state.myTeamId);
  const otherTeams = state.teams.filter((t) => t.id !== state.myTeamId);
  const targetId = (state.tradeTargetTeamId && otherTeams.some((t) => t.id === state.tradeTargetTeamId))
    ? state.tradeTargetTeamId
    : (otherTeams[0]?.id || '');
  state.tradeTargetTeamId = targetId;
  const targetTeam = state.teams.find((t) => t.id === targetId);

  const mySquad = myTeam?.squad || [];
  const targetSquad = targetTeam?.squad || [];
  const offerId = mySquad.some((s) => s.player.id === state.tradeOfferPlayerId)
    ? state.tradeOfferPlayerId
    : (mySquad[0]?.player?.id || '');
  const reqId = targetSquad.some((s) => s.player.id === state.tradeRequestPlayerId)
    ? state.tradeRequestPlayerId
    : (targetSquad[0]?.player?.id || '');
  state.tradeOfferPlayerId = offerId;
  state.tradeRequestPlayerId = reqId;

  const offerItem = mySquad.find((s) => s.player.id === offerId);
  const reqItem = targetSquad.find((s) => s.player.id === reqId);
  let osValid = true;
  let osNote = '';
  if (myTeam && targetTeam && offerItem && reqItem) {
    const newMyOs = getOverseasCount(myTeam) - (offerItem.player.overseas ? 1 : 0) + (reqItem.player.overseas ? 1 : 0);
    const newTargetOs = getOverseasCount(targetTeam) - (reqItem.player.overseas ? 1 : 0) + (offerItem.player.overseas ? 1 : 0);
    osValid = newMyOs <= MAX_OVERSEAS && newTargetOs <= MAX_OVERSEAS;
    osNote = `${myTeam.id} OS: ${newMyOs}/${MAX_OVERSEAS} · ${targetTeam.id} OS: ${newTargetOs}/${MAX_OVERSEAS}`;
  }

  const playerById = (id) => {
    for (const t of state.teams) {
      const found = t.squad.find((s) => s.player.id === id);
      if (found) return found.player;
    }
    return state.masterPlayers.find((p) => p.id === id) || null;
  };

  const proposals = state.tradeProposals || [];
  const incoming = proposals.filter((p) => p.toTeamId === state.myTeamId);
  const outgoing = proposals.filter((p) => p.fromTeamId === state.myTeamId);
  const history = state.tradeHistory || [];

  body.innerHTML = `
    <!-- Propose 1-for-1 Swap Form -->
    <div class="bg-[#07090f] border border-[#1d2536] p-4 space-y-3 font-mono-num">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-[11px] font-extrabold uppercase tracking-wider text-[#facc15]">PROPOSE 1-FOR-1 PLAYER SWAP (${escapeHtml(state.myTeamId)})</span>
        ${osNote ? `<span class="text-[10px] font-bold ${osValid ? 'text-[#22c55e]' : 'text-rose-400'}">${osValid ? '✓ ' : '✕ '}${escapeHtml(osNote)}</span>` : ''}
      </div>
      <div class="grid grid-cols-1 md:grid-cols-3 gap-2.5 text-xs">
        <div>
          <label class="block text-[10px] text-neutral-500 uppercase mb-1">1. Partner Franchise</label>
          <select id="tradeTargetSelect" class="w-full bg-[#0c101a] border border-[#253047] px-2.5 py-2 text-white font-bold">
            ${otherTeams.map((t) => `<option value="${t.id}" ${t.id === targetId ? 'selected' : ''}>${t.id} — ${escapeHtml(t.name)} (${t.squad.length})</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="block text-[10px] text-neutral-500 uppercase mb-1">2. You Send (${escapeHtml(state.myTeamId)})</label>
          <select id="tradeOfferSelect" class="w-full bg-[#0c101a] border border-[#253047] px-2.5 py-2 text-white">
            ${mySquad.length === 0
              ? '<option value="">No players in squad</option>'
              : mySquad.map((s) => `<option value="${s.player.id}" ${s.player.id === offerId ? 'selected' : ''}>${escapeHtml(s.player.name)} (${s.player.role}${s.player.overseas ? ' OS' : ''})</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="block text-[10px] text-neutral-500 uppercase mb-1">3. You Receive (${escapeHtml(targetId)})</label>
          <select id="tradeRequestSelect" class="w-full bg-[#0c101a] border border-[#253047] px-2.5 py-2 text-white">
            ${targetSquad.length === 0
              ? '<option value="">No players in squad</option>'
              : targetSquad.map((s) => `<option value="${s.player.id}" ${s.player.id === reqId ? 'selected' : ''}>${escapeHtml(s.player.name)} (${s.player.role}${s.player.overseas ? ' OS' : ''})</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="flex justify-end">
        <button
          id="submitTradeBtn"
          type="button"
          ${(!offerId || !reqId || !osValid) ? 'disabled' : ''}
          class="px-5 py-2.5 text-xs font-extrabold uppercase bg-[#22c55e] hover:bg-[#16a34a] disabled:opacity-40 disabled:cursor-not-allowed text-[#05140a] transition"
        >
          ${state.myClientId ? 'SEND TRADE OFFER 🔄' : 'EXECUTE LOCAL SWAP 🔄'}
        </button>
      </div>
    </div>

    ${incoming.length > 0 ? `
      <div class="space-y-2">
        <div class="font-mono-num text-[10px] font-extrabold uppercase tracking-widest text-[#22c55e]">INCOMING OFFERS FOR ${escapeHtml(state.myTeamId)} (${incoming.length})</div>
        ${incoming.map((p) => {
          const offerP = playerById(p.offerPlayerId);
          const reqP = playerById(p.requestPlayerId);
          return `
            <div class="bg-[#071d12]/60 border border-[#22c55e]/50 p-3 flex flex-wrap items-center justify-between gap-3 text-xs font-mono-num">
              <div>
                <span class="font-extrabold text-[#facc15]">${escapeHtml(p.fromTeamId)}</span> offers
                <strong class="text-white">${escapeHtml(offerP?.name || p.offerPlayerId)}</strong>
                for your <strong class="text-white">${escapeHtml(reqP?.name || p.requestPlayerId)}</strong>
              </div>
              <div class="flex items-center gap-2">
                <button type="button" data-trade-accept="${p.id}" class="px-3 py-1.5 text-[11px] font-extrabold uppercase bg-[#22c55e] hover:bg-[#16a34a] text-[#05140a]">ACCEPT</button>
                <button type="button" data-trade-decline="${p.id}" class="px-3 py-1.5 text-[11px] font-bold uppercase bg-rose-950/70 hover:bg-rose-900 border border-rose-500/50 text-rose-200">DECLINE</button>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    ` : ''}

    ${outgoing.length > 0 ? `
      <div class="space-y-2">
        <div class="font-mono-num text-[10px] font-bold uppercase tracking-widest text-neutral-400">YOUR PENDING OFFERS (${outgoing.length})</div>
        ${outgoing.map((p) => {
          const offerP = playerById(p.offerPlayerId);
          const reqP = playerById(p.requestPlayerId);
          return `
            <div class="bg-[#0c101a] border border-[#253047] p-3 flex flex-wrap items-center justify-between gap-3 text-xs font-mono-num">
              <div class="text-neutral-300">
                Waiting on <strong class="text-[#facc15]">${escapeHtml(p.toTeamId)}</strong>:
                ${escapeHtml(offerP?.name || p.offerPlayerId)} ↔ ${escapeHtml(reqP?.name || p.requestPlayerId)}
              </div>
              <button type="button" data-trade-cancel="${p.id}" class="px-2.5 py-1 text-[10px] font-bold uppercase bg-[#101522] hover:bg-rose-950/60 border border-[#253047] text-neutral-300">CANCEL</button>
            </div>
          `;
        }).join('')}
      </div>
    ` : ''}

    ${history.length > 0 ? `
      <div class="space-y-1.5">
        <div class="font-mono-num text-[10px] font-bold uppercase tracking-widest text-neutral-400">COMPLETED TRADES (${history.length})</div>
        <div class="divide-y divide-[#161d2c] border border-[#1d2536] bg-[#07090f] font-mono-num text-xs">
          ${history.map((h) => `
            <div class="px-3 py-2 flex flex-wrap items-center justify-between gap-2">
              <span>🔄 <strong class="text-[#facc15]">${escapeHtml(h.fromTeamId)}</strong> sent <strong class="text-white">${escapeHtml(h.offerPlayerName)}</strong> ↔ <strong class="text-[#22c55e]">${escapeHtml(h.toTeamId)}</strong> sent <strong class="text-white">${escapeHtml(h.requestPlayerName)}</strong></span>
            </div>
          `).join('')}
        </div>
      </div>
    ` : ''}
  `;
}
