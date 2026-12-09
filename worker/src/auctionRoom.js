// =========================================================
// AuctionRoom Durable Object (WebSocket Hibernation API + Alarms)
// - Compact DO storage (< 10 KiB; stays far under Cloudflare's 128 KiB per-key limit)
// - Loads 530-player catalog once in memory from Supabase Postgres
// - Enforces create vs join (?action=create | ?action=join) so invalid codes never create ghost rooms
// - Zero host powers once auction starts (automated alarm countdown + Skip consensus)
// =========================================================

import {
  MAX_OVERSEAS,
  MAX_PRE_AUCTION_RETENTIONS,
  MIN_SQUAD_SIZE,
  getOverseasCount,
  clampCustomPurseLakhs,
  computeMiniAuctionBasePrice,
  getAuctionSetId,
  getEffectiveRetentionCost,
  getEffectiveSquadSize,
  getNextBidAmount,
  getRemainingRtmCards,
  sortPoolByAuctionSets,
  validateBid
} from './rules.js';
import { rateTeamServer } from './rating.js';
import { getAiDifficultyProfileServer, pickNextAiBidderServer, shouldAiUseRtmServer } from './ai.js';

export class AuctionRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.state = null;
    this.catalog = null; // In-memory only: { franchises, players, playersById }
    this.rateMap = new Map(); // clientId -> { count, resetAt }
    this.chatRateMap = new Map(); // clientId -> lastChatMs
    this.reactionRateMap = new Map(); // clientId -> lastReactionMs
    this.chatHistory = []; // In-memory ring buffer (max 50 messages, zero DO storage cost)
    this.voicePeers = new Map(); // teamId -> { teamId, ownerName, micOn, speakerOn } (never exposes private clientId)
    this.voiceRateMap = new Map(); // Separate burst bucket for WebRTC ICE/SDP signaling
    this.cachedIceServers = null;
    this.cachedIceExpiresAt = 0;
    // Zero-wake hibernation keepalive: Cloudflare edge replies PONG without waking this DO!
    if (typeof this.ctx.setWebSocketAutoResponse === 'function' && typeof WebSocketRequestResponsePair !== 'undefined') {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('PING', 'PONG'));
    }
  }

  async loadCatalogFromSupabase() {
    if (this.catalog) return this.catalog;
    const cacheKey = new Request('https://ipl2026-catalog.internal/v1/catalog');
    const edgeCache = typeof caches !== 'undefined' ? caches.default : null;
    if (edgeCache) {
      try {
        const cachedRes = await edgeCache.match(cacheKey);
        if (cachedRes) {
          const cached = await cachedRes.json();
          if (cached?.franchises?.length > 0 && cached?.players?.length > 0) {
            this.catalog = {
              franchises: cached.franchises,
              players: cached.players,
              playersById: Object.fromEntries(cached.players.map((p) => [p.id, p]))
            };
            return this.catalog;
          }
        }
      } catch (_) {}
    }

    if (!this.env.SUPABASE_URL || !this.env.SUPABASE_SERVICE_ROLE_KEY) {
      this.catalog = { franchises: [], players: [], playersById: {} };
      return this.catalog;
    }

    const key = this.env.SUPABASE_SERVICE_ROLE_KEY;
    const headers = key.startsWith('eyJ')
      ? { apikey: key, Authorization: `Bearer ${key}` }
      : { apikey: key };

    const [fRes, pRes] = await Promise.all([
      fetch(`${this.env.SUPABASE_URL}/rest/v1/franchises?select=*`, { headers }),
      fetch(`${this.env.SUPABASE_URL}/rest/v1/players?select=*&limit=1000`, { headers })
    ]);

    const fRows = fRes.ok ? await fRes.json() : [];
    const pRows = pRes.ok ? await pRes.json() : [];

    const franchises = fRows.map((f) => ({
      id: f.id,
      name: f.name,
      color: f.color,
      text: f.text_color,
      freshPurseLakhs: f.fresh_purse_lakhs,
      miniRemainingPurseLakhs: f.mini_remaining_purse_lakhs,
      miniSpentLakhs: f.mini_spent_lakhs,
      officialRetainedCount: f.official_retained_count,
      officialOverseasRetained: f.official_overseas_retained
    }));

    const players = pRows.map((p) => ({
      id: p.id,
      name: p.name,
      country: p.country,
      overseas: p.overseas,
      role: p.role,
      capped: p.capped,
      poolType: p.pool_type,
      retainedBy: p.retained_by,
      retentionCostLakhs: p.retention_cost_lakhs,
      previousSalaryLakhs: p.previous_salary_lakhs,
      officialBasePriceLakhs: p.official_base_price_lakhs,
      t20Stats: {
        mat: p.t20_matches,
        runs: p.t20_runs,
        avg: p.t20_bat_avg,
        sr: p.t20_strike_rate,
        wkts: p.t20_wickets,
        econ: p.t20_economy,
        rating: p.t20_rating,
        statsSynced: p.stats_synced
      }
    }));

    const playersById = Object.fromEntries(players.map((p) => [p.id, p]));
    const result = { franchises, players, playersById };
    if (franchises.length > 0 && players.length > 0) {
      this.catalog = result;
      if (edgeCache) {
        try {
          await edgeCache.put(
            cacheKey,
            new Response(JSON.stringify({ franchises, players }), {
              headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' }
            })
          );
        } catch (_) {}
      }
    }
    return result;
  }

  async ensureLoaded(roomCode = 'ROOM') {
    const catalog = await this.loadCatalogFromSupabase();
    if (this.state) return;

    const saved = await this.ctx.storage.get('roomState');
    if (saved) {
      this.state = saved;
      return;
    }

    this.state = {
      created: false,
      roomCode,
      phase: 'lobby',
      mode: 'mini_2026',
      freshPurseLakhs: 12500,
      miniPursesLakhs: Object.fromEntries(catalog.franchises.map((f) => [f.id, f.miniRemainingPurseLakhs])),
      bidTimerSeconds: 10,
      aiEnabled: false,
      aiDifficulty: 'medium',
      endedTeamIds: [],
      aiNextBidAt: null,
      aiNextTeamId: null,
      aiRtmAt: null,
      deadlineMs: null,
      creatorClientId: null,
      acceleratedRoundStarted: false,
      claimedTeams: {},
      quitClientIds: [],
      quitTeamIds: [],
      preRetentionPicks: Object.fromEntries(catalog.franchises.map((f) => [f.id, []])),
      // Compact team state: squad stores { playerId, price, acquisition } only!
      teams: catalog.franchises.map((f) => ({
        id: f.id,
        ownerName: '',
        purse: f.miniRemainingPurseLakhs,
        squad: [],
        preAuctionRetentions: 0,
        rtmsUsed: 0,
        baseSquadOffset: 0,
        baseOverseasOffset: 0
      })),
      // Compact pool/sold/unsold store IDs + activeBasePrice/formerFranchise only!
      poolEntries: [],     // { id, activeBasePrice, formerFranchise, auctionSet }
      soldEntries: [],     // { id, teamId, price, viaRtm, activeBasePrice }
      unsoldEntries: [],   // { id, activeBasePrice, formerFranchise, auctionSet }
      currentEntry: null,  // { id, activeBasePrice, formerFranchise, auctionSet }
      currentBid: 0,
      highestBidderId: null,
      bidHistory: [],
      skippedTeamIds: [],
      rtmOffer: null,      // { playerId, winningTeamId, rtmTeamId, price }
      lastOutcome: null,
      tradeProposals: [],  // { id, fromTeamId, toTeamId, offerPlayerId, requestPlayerId, ts }
      tradeHistory: []     // { id, fromTeamId, toTeamId, offerPlayerId, offerPlayerName, requestPlayerId, requestPlayerName, ts }
    };
  }

  async saveState() {
    await this.ctx.storage.put('roomState', this.state);
  }

  // Hydrate compact IDs into full objects for rule checks & client snapshots
  hydrateTeam(compactTeam) {
    const f = this.catalog.franchises.find((x) => x.id === compactTeam.id) || { id: compactTeam.id, name: compactTeam.id, color: '#eab308', text: '#111' };
    return {
      ...f,
      ...compactTeam,
      squad: (compactTeam.squad || [])
        .map((s) => ({
          player: this.catalog.playersById[s.playerId],
          price: s.price,
          acquisition: s.acquisition
        }))
        .filter((s) => Boolean(s.player))
    };
  }

  hydratePlayerEntry(entry) {
    if (!entry) return null;
    const base = this.catalog.playersById[entry.id];
    if (!base) return null;
    return {
      ...base,
      activeBasePrice: entry.activeBasePrice,
      formerFranchise: entry.formerFranchise || null,
      auctionSet: entry.auctionSet || getAuctionSetId(base)
    };
  }

  publicSnapshot() {
    // Ultra-compact wire snapshot (< 12 KB): sends player IDs so clients hydrate from local players_master.json instantly!
    return {
      compact: true,
      roomCode: this.state.roomCode,
      phase: this.state.phase,
      mode: this.state.mode,
      freshPurseLakhs: this.state.freshPurseLakhs,
      miniPursesLakhs: this.state.miniPursesLakhs,
      bidTimerSeconds: this.state.bidTimerSeconds,
      aiEnabled: Boolean(this.state.aiEnabled),
      aiDifficulty: this.state.aiDifficulty || 'medium',
      endedTeamIds: this.state.endedTeamIds || [],
      deadlineMs: this.state.deadlineMs,
      serverNowMs: Date.now(),
      claimedTeams: Object.fromEntries(
        Object.entries(this.state.claimedTeams || {}).map(([tid, c]) => [
          tid,
          { ownerName: c?.ownerName || '', taken: true }
        ])
      ),
      preRetentionPicks: this.state.preRetentionPicks,
      acceleratedRoundStarted: this.state.acceleratedRoundStarted,
      compactTeams: this.state.teams,
      poolEntries: this.state.poolEntries,
      soldEntries: this.state.soldEntries,
      unsoldEntries: this.state.unsoldEntries,
      currentEntry: this.state.currentEntry,
      currentBid: this.state.currentBid,
      highestBidderId: this.state.highestBidderId,
      bidHistory: this.state.bidHistory,
      skippedTeamIds: this.state.skippedTeamIds,
      rtmOfferCompact: this.state.rtmOffer,
      lastOutcome: this.state.lastOutcome,
      tradeProposals: this.state.tradeProposals || [],
      tradeHistory: this.state.tradeHistory || []
    };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const roomCode = (url.pathname.split('/').pop() || 'ROOM').toUpperCase();
    const action = url.searchParams.get('action') || 'create';
    await this.ensureLoaded(roomCode);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);

    // Only explicit ?action=create may initialize a new room; any other action rejects if room doesn't exist
    if (action !== 'create' && !this.state.created) {
      server.send(JSON.stringify({
        type: 'ROOM_NOT_FOUND',
        message: `Room ${roomCode} does not exist. Double-check the code or create a new room.`
      }));
      server.close(4004, 'Room not found');
      return new Response(null, { status: 101, webSocket: client });
    }

    // Block anyone who permanently quit this room from rejoining
    const requestedClientId = url.searchParams.get('clientId') || '';
    if (requestedClientId && (this.state.quitClientIds || []).includes(requestedClientId)) {
      server.send(JSON.stringify({
        type: 'QUIT_BLOCKED',
        message: 'You permanently quit this room and cannot join again.'
      }));
      server.close(4003, 'Permanently quit room');
      return new Response(null, { status: 101, webSocket: client });
    }
    const isValidExistingClient =
      /^[0-9a-f-]{36}$/i.test(requestedClientId) &&
      (this.state.creatorClientId === requestedClientId ||
        Object.values(this.state.claimedTeams || {}).some((c) => c.clientId === requestedClientId));
    const clientId = isValidExistingClient ? requestedClientId : crypto.randomUUID();

    // Deduplicate stale sockets for the same reconnecting clientId so reconnects never exhaust room slots
    const activeSockets = this.ctx.getWebSockets().filter((ws) => ws !== server);
    if (isValidExistingClient) {
      for (const existingWs of activeSockets) {
        const existingMeta = existingWs.deserializeAttachment?.() || {};
        if (existingMeta.clientId === clientId) {
          try { existingWs.close(1000, 'Replaced by newer connection'); } catch {}
        }
      }
    } else {
      // Strictly block new players from joining via code or invite link once the room has started
      if (this.state.created && this.state.phase !== 'lobby') {
        server.send(JSON.stringify({
          type: 'ROOM_ALREADY_STARTED',
          message: `Room ${roomCode} has already started and is locked for new players.`
        }));
        server.close(4003, 'Room already started');
        return new Response(null, { status: 101, webSocket: client });
      }
      if (activeSockets.length >= 12) {
        server.send(JSON.stringify({ type: 'ERROR', message: 'Room is full. Existing owners can still reconnect.' }));
        server.close(4009, 'Room full');
        return new Response(null, { status: 101, webSocket: client });
      }
    }

    if (!this.state.created) {
      this.state.created = true;
      this.state.roomCode = roomCode;
      this.state.creatorClientId = clientId;
      await this.saveState();
      // Auto-clean abandoned lobbies after 2 hours if nobody is connected
      await this.ctx.storage.setAlarm(Date.now() + 2 * 60 * 60 * 1000);
    }

    let reclaimedTeamId = null;
    for (const [tid, claim] of Object.entries(this.state.claimedTeams || {})) {
      if (claim.clientId === clientId) {
        reclaimedTeamId = tid;
        break;
      }
    }

    server.serializeAttachment({ clientId, teamId: reclaimedTeamId });

    server.send(JSON.stringify({
      type: 'WELCOME',
      clientId,
      reclaimedTeamId,
      isCreator: this.state.creatorClientId === clientId,
      chatHistory: reclaimedTeamId ? this.chatHistory : [],
      voicePeers: reclaimedTeamId ? Array.from(this.voicePeers.values()) : [],
      state: this.publicSnapshot()
    }));

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, rawMessage) {
    await this.ensureLoaded();
    const meta = ws.deserializeAttachment() || { clientId: null, teamId: null };
    let msg;
    const rawStr = String(rawMessage || '');
    if (rawStr.length > 16384) return;
    try {
      msg = JSON.parse(rawStr);
    } catch {
      return;
    }
    const isVoiceSignal = msg && msg.type === 'VOICE_SIGNAL';
    if (!isVoiceSignal && rawStr.length > 2048) return;

    if (meta.clientId) {
      const now = Date.now();
      if (isVoiceSignal) {
        // WebRTC mesh handshakes burst SDP + ICE candidates across up to 9 peers
        const vBucket = this.voiceRateMap.get(meta.clientId) || { count: 0, resetAt: now + 5000 };
        if (now > vBucket.resetAt) {
          vBucket.count = 0;
          vBucket.resetAt = now + 5000;
        }
        vBucket.count += 1;
        this.voiceRateMap.set(meta.clientId, vBucket);
        if (vBucket.count > 250) return;
      } else {
        if (this.rateMap.size > 50) {
          for (const [k, v] of this.rateMap.entries()) {
            if (now > v.resetAt) this.rateMap.delete(k);
          }
        }
        const bucket = this.rateMap.get(meta.clientId) || { count: 0, resetAt: now + 5000 };
        if (now > bucket.resetAt) {
          bucket.count = 0;
          bucket.resetAt = now + 5000;
        }
        bucket.count += 1;
        this.rateMap.set(meta.clientId, bucket);
        if (bucket.count > 40) {
          try { ws.close(4029, 'Rate limit exceeded'); } catch {}
          return;
        }
        if (bucket.count > 20) return;
      }
    }

    if (msg.type === 'PING') { try { ws.send(JSON.stringify({ type: 'PONG' })); } catch {} return; }
    switch (msg.type) {
      case 'CLAIM_TEAM':
        return this.handleClaimTeam(ws, meta, msg);
      case 'CONFIGURE_LOBBY':
        return this.handleConfigureLobby(ws, meta, msg);
      case 'TOGGLE_RETENTION':
        return this.handleToggleRetention(ws, meta, msg);
      case 'START_AUCTION':
        return this.handleStartAuction(ws, meta);
      case 'PLACE_BID':
        return this.handlePlaceBid(ws, meta);
      case 'SKIP_PLAYER':
        return this.handleSkipPlayer(ws, meta);
      case 'END_MY_AUCTION':
        return this.handleEndMyAuction(ws, meta);
      case 'DECIDE_RTM':
        return this.handleDecideRtm(ws, meta, Boolean(msg.useRtm));
      case 'CHAT_SEND':
        return this.handleChatSend(ws, meta, msg);
      case 'REACTION_SEND':
        return this.handleReactionSend(ws, meta, msg);
      case 'VOICE_STATE':
        return this.handleVoiceState(ws, meta, msg);
      case 'VOICE_SIGNAL':
        return this.handleVoiceSignal(ws, meta, msg);
      case 'TRADE_PROPOSE':
        return this.handleTradePropose(ws, meta, msg);
      case 'TRADE_RESPOND':
        return this.handleTradeRespond(ws, meta, msg);
      case 'TRADE_CANCEL':
        return this.handleTradeCancel(ws, meta, msg);
      case 'QUIT_ROOM':
        return this.handleQuitRoom(ws, meta);
      default:
        return;
    }
  }

  async webSocketClose(ws) {
    const meta = ws.deserializeAttachment?.() || {};
    try { ws.close(1000, 'Client disconnected'); } catch {}
    if (meta.teamId && this.voicePeers.has(meta.teamId)) {
      const stillConnected = this.ctx.getWebSockets().some((s) => s !== ws && s.deserializeAttachment?.()?.teamId === meta.teamId);
      if (!stillConnected) {
        this.voicePeers.delete(meta.teamId);
        this.broadcastVoicePeers();
      }
    }
    // If zero sockets remain connected in the room, schedule auto-end cleanup (2 min grace for quick refreshes)
    const remainingSockets = this.ctx.getWebSockets().filter((s) => s !== ws);
    if (remainingSockets.length === 0 && this.state && this.state.created) {
      if (Object.keys(this.state.claimedTeams || {}).length === 0) {
        await this.destroyRoomNow();
      } else {
        await this.ctx.storage.setAlarm(Date.now() + 2 * 60 * 1000);
      }
    }
  }

  async destroyRoomNow() {
    for (const sock of this.ctx.getWebSockets()) {
      try {
        sock.send(JSON.stringify({ type: 'ROOM_ENDED', message: 'All players left — room has ended.' }));
        sock.close(1000, 'Room ended');
      } catch {}
    }
    await this.ctx.storage.deleteAll();
    this.state = null;
    this.chatHistory = [];
    this.chatRateMap.clear();
    this.reactionRateMap.clear();
    this.voicePeers.clear();
    this.voiceRateMap.clear();
    this.rateMap.clear();
  }

  async handleQuitRoom(ws, meta) {
    if (!this.state || !this.state.created) {
      try { ws.close(1000, 'Left room'); } catch {}
      return;
    }
    if (!Array.isArray(this.state.quitClientIds)) this.state.quitClientIds = [];
    if (!Array.isArray(this.state.quitTeamIds)) this.state.quitTeamIds = [];

    const quittingTeamId = meta.teamId || null;
    const claim = quittingTeamId ? this.state.claimedTeams?.[quittingTeamId] : null;
    const ownerName = claim?.ownerName || quittingTeamId || 'A player';

    if (meta.clientId && !this.state.quitClientIds.includes(meta.clientId)) {
      this.state.quitClientIds.push(meta.clientId);
    }
    if (quittingTeamId) {
      if (!this.state.quitTeamIds.includes(quittingTeamId)) {
        this.state.quitTeamIds.push(quittingTeamId);
      }
      if (this.state.claimedTeams?.[quittingTeamId]) {
        delete this.state.claimedTeams[quittingTeamId];
      }
      if (this.voicePeers.has(quittingTeamId)) {
        this.voicePeers.delete(quittingTeamId);
      }
    }

    // If room creator quit during lobby, hand host role to the next remaining player
    if (meta.clientId && this.state.creatorClientId === meta.clientId) {
      const nextClaim = Object.values(this.state.claimedTeams || {})[0];
      if (nextClaim?.clientId) {
        this.state.creatorClientId = nextClaim.clientId;
      }
    }

    try {
      ws.send(JSON.stringify({ type: 'QUIT_CONFIRMED', roomCode: this.state.roomCode }));
      ws.close(1000, 'Player quit permanently');
    } catch {}

    // If NO active players remain in the room, end and wipe the room immediately
    const remainingClaimed = Object.keys(this.state.claimedTeams || {});
    if (remainingClaimed.length === 0) {
      await this.destroyRoomNow();
      return;
    }

    // Notify remaining players in chat if auction has started
    if (this.state.phase !== 'lobby' && quittingTeamId) {
      const sysMsg = {
        id: `${Date.now()}-quit`,
        teamId: quittingTeamId,
        teamColor: '#ef4444',
        ownerName: 'ROOM',
        text: `${quittingTeamId}${ownerName !== quittingTeamId ? ` (${ownerName})` : ''} permanently quit the room.`,
        ts: Date.now()
      };
      this.chatHistory.push(sysMsg);
      if (this.chatHistory.length > 50) this.chatHistory.splice(0, this.chatHistory.length - 50);
      const chatPayload = JSON.stringify({ type: 'CHAT_MESSAGE', message: sysMsg });
      for (const sock of this.ctx.getWebSockets()) {
        if (!sock.deserializeAttachment?.()?.teamId) continue;
        try { sock.send(chatPayload); } catch {}
      }
    }

    if (['live', 'between', 'rtm'].includes(this.state.phase) && this.areAllHumansEnded()) {
      this.broadcastVoicePeers();
      await this.finishAuctionEliminatingAi('🏁 All remaining players have ended their auction — moving to Final Ratings!');
      return;
    }
    await this.saveState();
    this.broadcastVoicePeers();
    this.broadcastState();
  }

  async handleClaimTeam(ws, meta, { teamId, ownerName, autoAssign }) {
    if (this.state.phase !== 'lobby' && this.state.phase !== 'retention') {
      ws.send(JSON.stringify({ type: 'STATE', state: this.publicSnapshot() }));
      return;
    }
    let targetTeam = typeof teamId === 'string' ? teamId : null;
    const allIds = this.catalog.franchises.map((f) => f.id);
    if (targetTeam && !allIds.includes(targetTeam)) {
      if (autoAssign) {
        targetTeam = null;
      } else {
        ws.send(JSON.stringify({ type: 'ERROR', message: 'Invalid franchise selected.' }));
        return;
      }
    }
    if (targetTeam && (this.state.quitTeamIds || []).includes(targetTeam)) {
      if (autoAssign) targetTeam = null;
      else {
        ws.send(JSON.stringify({ type: 'ERROR', message: `${targetTeam} has permanently left this room.` }));
        return;
      }
    }
    const existing = targetTeam ? this.state.claimedTeams[targetTeam] : null;

    if (!targetTeam || (existing && existing.clientId !== meta.clientId)) {
      if (autoAssign) {
        targetTeam = allIds.find((id) => !this.state.claimedTeams[id] && !(this.state.quitTeamIds || []).includes(id)) || null;
        if (!targetTeam) {
          ws.send(JSON.stringify({ type: 'ERROR', message: 'All 10 franchises are already claimed.' }));
          return;
        }
      } else {
        ws.send(JSON.stringify({ type: 'ERROR', message: `${targetTeam} is already claimed. Pick another franchise.` }));
        return;
      }
    }

    for (const [tid, claim] of Object.entries(this.state.claimedTeams)) {
      if (claim.clientId === meta.clientId) delete this.state.claimedTeams[tid];
    }
    this.state.claimedTeams[targetTeam] = {
      clientId: meta.clientId,
      ownerName: String(ownerName || '').replace(/[<>&"']/g, '').trim().slice(0, 24)
    };
    ws.serializeAttachment({ ...meta, teamId: targetTeam });
    await this.saveState();
    ws.send(JSON.stringify({ type: 'TEAM_ASSIGNED', teamId: targetTeam }));
    this.broadcastState();
  }

  async handleConfigureLobby(ws, meta, { mode, freshPurseCr, bidTimerSeconds, miniPursesLakhs, aiEnabled, aiDifficulty }) {
    if (this.state.phase !== 'lobby') return;
    if (meta.clientId !== this.state.creatorClientId) return;

    if (['fresh', 'retention_rtm', 'mini_2026'].includes(mode)) {
      this.state.mode = mode;
    }
    if (freshPurseCr != null) {
      this.state.freshPurseLakhs = clampCustomPurseLakhs(freshPurseCr);
    }
    if (bidTimerSeconds != null) {
      this.state.bidTimerSeconds = Math.min(20, Math.max(5, Number(bidTimerSeconds) || 10));
    }
    if (typeof aiEnabled === 'boolean') {
      this.state.aiEnabled = aiEnabled;
    }
    if (['easy', 'medium', 'hard'].includes(aiDifficulty)) {
      this.state.aiDifficulty = aiDifficulty;
    }
    if (miniPursesLakhs && typeof miniPursesLakhs === 'object') {
      const validIds = new Set(this.catalog.franchises.map((f) => f.id));
      for (const [tid, val] of Object.entries(miniPursesLakhs)) {
        if (!validIds.has(tid)) continue;
        const num = Number(val);
        if (Number.isFinite(num)) {
          this.state.miniPursesLakhs[tid] = Math.min(20000, Math.max(50, Math.round(num)));
        }
      }
    }
    await this.saveState();
    this.broadcastState();
  }

  async handleToggleRetention(ws, meta, { playerId }) {
    if (this.state.phase !== 'retention' || !meta.teamId) return;
    if (typeof playerId !== 'string') return;
    const player = this.catalog.playersById[playerId];
    if (!player || player.poolType !== 'retained' || player.retainedBy !== meta.teamId) return;
    const picks = this.state.preRetentionPicks[meta.teamId] || [];
    if (picks.includes(playerId)) {
      this.state.preRetentionPicks[meta.teamId] = picks.filter((id) => id !== playerId);
    } else if (picks.length < MAX_PRE_AUCTION_RETENTIONS) {
      this.state.preRetentionPicks[meta.teamId] = [...picks, playerId];
    }
    await this.saveState();
    this.broadcastState();
  }

  async handleStartAuction(ws, meta) {
    if (meta.clientId !== this.state.creatorClientId) return;
    if (this.state.phase === 'lobby' && this.state.mode === 'retention_rtm') {
      this.state.phase = 'retention';
      await this.saveState();
      this.broadcastState();
      return;
    }
    if (this.state.phase !== 'lobby' && this.state.phase !== 'retention') return;

    const mode = this.state.mode;
    this.state.teams = this.catalog.franchises.map((f) => ({
      id: f.id,
      ownerName: this.state.claimedTeams[f.id]?.ownerName || '',
      purse: mode === 'mini_2026'
        ? (this.state.miniPursesLakhs?.[f.id] ?? f.miniRemainingPurseLakhs)
        : this.state.freshPurseLakhs,
      squad: [],
      preAuctionRetentions: 0,
      rtmsUsed: 0,
      baseSquadOffset: 0,
      baseOverseasOffset: 0
    }));

    const rawPool = [];
    this.state.soldEntries = [];
    this.state.unsoldEntries = [];
    this.state.acceleratedRoundStarted = false;
    this.state.endedTeamIds = [];

    for (const p of this.catalog.players) {
      if (mode === 'fresh') {
        rawPool.push({ ...p, activeBasePrice: p.officialBasePriceLakhs, formerFranchise: null, auctionSet: getAuctionSetId(p) });
      } else if (mode === 'retention_rtm') {
        const picks = p.retainedBy ? (this.state.preRetentionPicks[p.retainedBy] || []) : [];
        if (p.retainedBy && picks.includes(p.id)) {
          const team = this.state.teams.find((t) => t.id === p.retainedBy);
          const { amount } = getEffectiveRetentionCost(p);
          if (team && team.purse >= amount) {
            team.purse -= amount;
            team.squad.push({ playerId: p.id, price: amount, acquisition: 'RETAINED' });
            team.preAuctionRetentions += 1;
            continue;
          }
        }
        rawPool.push({ ...p, activeBasePrice: p.officialBasePriceLakhs, formerFranchise: p.retainedBy || null, auctionSet: getAuctionSetId(p) });
      } else {
        if (p.poolType === 'retained' && p.retainedBy) {
          const team = this.state.teams.find((t) => t.id === p.retainedBy);
          const { amount } = getEffectiveRetentionCost(p);
          if (team) team.squad.push({ playerId: p.id, price: amount, acquisition: 'RETAINED' });
        } else {
          rawPool.push({ ...p, activeBasePrice: computeMiniAuctionBasePrice(p), formerFranchise: null, auctionSet: getAuctionSetId(p) });
        }
      }
    }

    if (mode === 'mini_2026') {
      for (const t of this.state.teams) {
        const f = this.catalog.franchises.find((x) => x.id === t.id);
        const loadedOs = t.squad.filter((s) => this.catalog.playersById[s.playerId]?.overseas).length;
        t.baseSquadOffset = Math.max(0, (f?.officialRetainedCount || 0) - t.squad.length);
        t.baseOverseasOffset = Math.max(0, (f?.officialOverseasRetained || 0) - loadedOs);
      }
    }

    const sortedPool = sortPoolByAuctionSets(rawPool);
    this.state.poolEntries = sortedPool.map((p) => ({
      id: p.id,
      activeBasePrice: p.activeBasePrice,
      formerFranchise: p.formerFranchise,
      auctionSet: p.auctionSet
    }));

    await this.loadNextPlayer();
  }

  async handlePlaceBid(ws, meta) {
    if (this.state.phase !== 'live' || !this.state.currentEntry || !meta.teamId) return;
    const compactTeam = this.state.teams.find((t) => t.id === meta.teamId);
    if (!compactTeam || this.state.highestBidderId === compactTeam.id) return;
    if ((this.state.endedTeamIds || []).includes(compactTeam.id)) return;
    if ((this.state.skippedTeamIds || []).includes(compactTeam.id)) return;

    const hydratedTeam = this.hydrateTeam(compactTeam);
    const hydratedPlayer = this.hydratePlayerEntry(this.state.currentEntry);
    const nextAmount = getNextBidAmount(
      this.state.currentBid,
      hydratedPlayer.activeBasePrice,
      this.state.highestBidderId !== null
    );
    const check = validateBid(hydratedTeam, hydratedPlayer, nextAmount);
    if (!check.allowed) {
      ws.send(JSON.stringify({ type: 'ERROR', message: check.reason }));
      return;
    }

    this.state.currentBid = nextAmount;
    this.state.highestBidderId = compactTeam.id;
    this.state.bidHistory.unshift({ teamId: compactTeam.id, amount: nextAmount });
    if (this.state.bidHistory.length > 30) this.state.bidHistory.length = 30;
    this.state.deadlineMs = Date.now() + this.state.bidTimerSeconds * 1000;
    this.broadcastBidTick();
    this.scheduleNextAiBid();
    await Promise.all([this.setNextLiveAlarm(), this.saveState()]);
  }

  async handleSkipPlayer(ws, meta) {
    if (this.state.phase !== 'live' || !this.state.currentEntry || !meta.teamId) return;
    if (this.state.highestBidderId === meta.teamId) return;
    if (!this.state.skippedTeamIds) this.state.skippedTeamIds = [];
    if (this.state.skippedTeamIds.includes(meta.teamId)) return;

    this.state.skippedTeamIds.push(meta.teamId);

    if ((this.state.endedTeamIds || []).includes(meta.teamId)) return;
    const endedSet = new Set(this.state.endedTeamIds || []);
    const participating = Object.keys(this.state.claimedTeams).filter((id) => !endedSet.has(id));
    const eligibleToSkip = participating.filter((id) => id !== this.state.highestBidderId);
    const allSkipped = eligibleToSkip.length > 0 && eligibleToSkip.every((id) => this.state.skippedTeamIds.includes(id));

    if (allSkipped) {
      // Every real player skipped: stop all further AI bidding & immediately assign to current leader (or UNSOLD)
      this.state.aiNextBidAt = null;
      this.state.aiNextTeamId = null;
      await this.resolveLivePlayer();
    } else {
      this.broadcastBidTick();
      await this.saveState();
    }
  }


  areAllHumansEnded() {
    const claimedIds = Object.keys(this.state?.claimedTeams || {});
    if (claimedIds.length === 0) return false;
    const endedSet = new Set(this.state?.endedTeamIds || []);
    return claimedIds.every((id) => endedSet.has(id));
  }

  async finishAuctionEliminatingAi(reasonText) {
    this.state.phase = 'finished';
    this.state.currentEntry = null;
    this.state.rtmOffer = null;
    this.state.highestBidderId = null;
    this.state.bidHistory = [];
    this.state.skippedTeamIds = [];
    this.state.deadlineMs = null;
    this.state.aiNextBidAt = null;
    this.state.aiNextTeamId = null;
    this.state.aiRtmAt = null;
    if (reasonText) {
      const sysMsg = {
        id: `${Date.now()}-allend`,
        teamId: 'AUCTION',
        teamColor: '#22c55e',
        ownerName: 'ROOM',
        text: reasonText,
        ts: Date.now()
      };
      this.chatHistory.push(sysMsg);
      if (this.chatHistory.length > 50) this.chatHistory.splice(0, this.chatHistory.length - 50);
      const chatPayload = JSON.stringify({ type: 'CHAT_MESSAGE', message: sysMsg });
      for (const sock of this.ctx.getWebSockets()) {
        if (!sock.deserializeAttachment?.()?.teamId) continue;
        try { sock.send(chatPayload); } catch {}
      }
    }
    await this.saveState();
    await this.persistFinalResultsToSupabase();
    this.broadcastState();
    await this.ctx.storage.setAlarm(Date.now() + 30 * 60 * 1000);
  }

  async handleEndMyAuction(ws, meta) {
    if (!this.state || !meta.teamId || !meta.clientId) return;
    if (!['live', 'between', 'rtm'].includes(this.state.phase)) return;
    if (!Array.isArray(this.state.endedTeamIds)) this.state.endedTeamIds = [];
    if (this.state.endedTeamIds.includes(meta.teamId)) return;

    if (this.state.phase === 'live' && this.state.highestBidderId === meta.teamId) {
      ws.send(JSON.stringify({ type: 'ERROR', message: 'You are currently the highest bidder — finish this lot first!' }));
      return;
    }
    const compactTeam = this.state.teams.find((t) => t.id === meta.teamId);
    if (!compactTeam) return;
    const effSize = getEffectiveSquadSize(this.hydrateTeam(compactTeam));
    if (effSize < MIN_SQUAD_SIZE) {
      ws.send(JSON.stringify({ type: 'ERROR', message: `Need at least ${MIN_SQUAD_SIZE} players to end your auction (you have ${effSize}).` }));
      return;
    }

    this.state.endedTeamIds.push(meta.teamId);

    const sysMsg = {
      id: `${Date.now()}-end-${meta.teamId}`,
      teamId: meta.teamId,
      teamColor: '#facc15',
      ownerName: 'DONE',
      text: `✓ ${meta.teamId} ended their auction (${effSize} players) and is sitting out until finish.`,
      ts: Date.now()
    };
    this.chatHistory.push(sysMsg);
    if (this.chatHistory.length > 50) this.chatHistory.splice(0, this.chatHistory.length - 50);
    const chatPayload = JSON.stringify({ type: 'CHAT_MESSAGE', message: sysMsg });
    for (const sock of this.ctx.getWebSockets()) {
      if (!sock.deserializeAttachment?.()?.teamId) continue;
      try { sock.send(chatPayload); } catch {}
    }

    // If ALL human franchise owners have ended their auction, eliminate AI & jump to finished screens!
    if (this.areAllHumansEnded()) {
      await this.finishAuctionEliminatingAi('🏁 All players ended their auction — AI eliminated! Moving to Ratings, Trade Window & Season Simulator.');
      return;
    }

    // Otherwise auto-skip current lot for this ended team; if all remaining active humans already skipped, hammer immediately!
    if (this.state.phase === 'live' && this.state.currentEntry) {
      if (!this.state.skippedTeamIds) this.state.skippedTeamIds = [];
      if (!this.state.skippedTeamIds.includes(meta.teamId)) {
        this.state.skippedTeamIds.push(meta.teamId);
      }
      const endedSet = new Set(this.state.endedTeamIds || []);
      const activeHumans = Object.keys(this.state.claimedTeams).filter((id) => !endedSet.has(id) && id !== this.state.highestBidderId);
      if (activeHumans.length > 0 && activeHumans.every((id) => this.state.skippedTeamIds.includes(id))) {
        this.state.aiNextBidAt = null;
        this.state.aiNextTeamId = null;
        await this.resolveLivePlayer();
        return;
      }
    }
    await this.saveState();
    this.broadcastState();
  }

  async handleDecideRtm(ws, meta, useRtm) {
    if (this.state.phase !== 'rtm' || !this.state.rtmOffer) return;
    if (meta.teamId !== this.state.rtmOffer.rtmTeamId) return;
    await this.resolveRtm(useRtm);
  }

  async handleReactionSend(ws, meta, { emoji }) {
    if (!this.state || this.state.phase === 'lobby') return;
    if (!meta.teamId || !meta.clientId) return;
    const ALLOWED_REACTIONS = ['🔥', '💰', '😱', '🔨'];
    if (!ALLOWED_REACTIONS.includes(emoji)) return;

    const now = Date.now();
    const lastMs = this.reactionRateMap.get(meta.clientId) || 0;
    if (now - lastMs < 600) return;
    this.reactionRateMap.set(meta.clientId, now);

    const payload = JSON.stringify({
      type: 'FLOOR_REACTION',
      teamId: meta.teamId,
      emoji
    });
    for (const sock of this.ctx.getWebSockets()) {
      if (!sock.deserializeAttachment?.()?.teamId) continue;
      try { sock.send(payload); } catch {}
    }
  }

  async handleChatSend(ws, meta, { text }) {
    // Chat is only available once the room has started (not in lobby)
    if (!this.state || this.state.phase === 'lobby') return;
    if (!meta.teamId || !meta.clientId) {
      ws.send(JSON.stringify({ type: 'ERROR', message: 'Only franchise owners in this room can chat.' }));
      return;
    }

    const now = Date.now();
    const lastSent = this.chatRateMap.get(meta.clientId) || 0;
    if (now - lastSent < 800) return; // Anti-spam cooldown (800ms)
    this.chatRateMap.set(meta.clientId, now);

    const cleaned = String(text ?? '')
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180);
    if (!cleaned) return;

    const franchise = this.catalog?.franchises?.find((f) => f.id === meta.teamId);
    const claim = this.state.claimedTeams?.[meta.teamId];
    const message = {
      id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
      teamId: meta.teamId,
      teamColor: franchise?.color || '#facc15',
      ownerName: claim?.ownerName || meta.teamId,
      text: cleaned,
      ts: now
    };

    this.chatHistory.push(message);
    if (this.chatHistory.length > 50) {
      this.chatHistory.splice(0, this.chatHistory.length - 50);
    }

    const payload = JSON.stringify({ type: 'CHAT_MESSAGE', message });
    for (const sock of this.ctx.getWebSockets()) {
      if (!sock.deserializeAttachment?.()?.teamId) continue; // Franchise owners only
      try { sock.send(payload); } catch {}
    }
  }

  broadcastVoicePeers() {
    const payload = JSON.stringify({
      type: 'VOICE_PEERS',
      peers: Array.from(this.voicePeers.values())
    });
    for (const sock of this.ctx.getWebSockets()) {
      if (!sock.deserializeAttachment?.()?.teamId) continue; // Franchise owners only
      try { sock.send(payload); } catch {}
    }
  }

  async getTurnIceServers() {
    const fallback = [
      { urls: 'stun:stun.cloudflare.com:3478' },
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' }
    ];
    // Option A: Card-free ExpressTURN (1,000 GB/mo free, no credit card required)
    if (this.env.EXPRESSTURN_USERNAME && this.env.EXPRESSTURN_PASSWORD) {
      return [
        ...fallback,
        {
          urls: [
            'turn:free.expressturn.com:3478?transport=udp',
            'turn:free.expressturn.com:3478?transport=tcp'
          ],
          username: this.env.EXPRESSTURN_USERNAME,
          credential: this.env.EXPRESSTURN_PASSWORD
        }
      ];
    }
    // Option B: Cloudflare Realtime TURN
    if (!this.env.TURN_KEY_ID || !this.env.TURN_KEY_API_TOKEN) return fallback;
    const now = Date.now();
    if (this.cachedIceServers && now < this.cachedIceExpiresAt) {
      return this.cachedIceServers;
    }
    try {
      const res = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${this.env.TURN_KEY_ID}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.env.TURN_KEY_API_TOKEN}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ ttl: 14400 })
        }
      );
      if (res.ok) {
        const data = await res.json();
        const servers = Array.isArray(data?.iceServers)
          ? data.iceServers
          : (data?.iceServers ? [data.iceServers] : null);
        if (servers && servers.length > 0) {
          this.cachedIceServers = servers;
          this.cachedIceExpiresAt = now + 2 * 60 * 60 * 1000;
          return servers;
        }
      }
    } catch (_) {}
    return fallback;
  }

  async handleVoiceState(ws, meta, { micOn, speakerOn }) {
    if (!this.state || this.state.phase === 'lobby') return;
    if (!meta.teamId || !meta.clientId) return;

    const mic = Boolean(micOn);
    const speaker = Boolean(speakerOn);
    if (!mic && !speaker) {
      this.voicePeers.delete(meta.teamId);
    } else {
      const claim = this.state.claimedTeams?.[meta.teamId];
      this.voicePeers.set(meta.teamId, {
        teamId: meta.teamId,
        ownerName: claim?.ownerName || meta.teamId,
        micOn: mic,
        speakerOn: speaker
      });
      const iceServers = await this.getTurnIceServers();
      try { ws.send(JSON.stringify({ type: 'VOICE_CONFIG', iceServers })); } catch {}
    }
    this.broadcastVoicePeers();
  }

  async handleVoiceSignal(ws, meta, { targetTeamId, signal }) {
    if (!this.state || this.state.phase === 'lobby') return;
    if (!meta.teamId || !meta.clientId) return;
    if (typeof targetTeamId !== 'string' || targetTeamId === meta.teamId) return;
    if (!this.voicePeers.has(meta.teamId) || !this.voicePeers.has(targetTeamId)) return;
    if (!signal || typeof signal !== 'object') return;
    // Allow strictly WebRTC SDP description or ICE candidate payloads only
    const safeSignal = signal.description
      ? { description: signal.description }
      : signal.candidate
        ? { candidate: signal.candidate }
        : null;
    if (!safeSignal) return;

    const payload = JSON.stringify({
      type: 'VOICE_SIGNAL',
      fromTeamId: meta.teamId,
      signal: safeSignal
    });
    for (const sock of this.ctx.getWebSockets()) {
      const sMeta = sock.deserializeAttachment?.() || {};
      if (sMeta.teamId === targetTeamId) {
        try { sock.send(payload); } catch {}
        break;
      }
    }
  }

  async handleTradePropose(ws, meta, { targetTeamId, offerPlayerId, requestPlayerId }) {
    if (!this.state || this.state.phase !== 'finished') {
      ws.send(JSON.stringify({ type: 'ERROR', message: 'Trade Window opens once the auction finishes.' }));
      return;
    }
    if (!meta.teamId || !meta.clientId) {
      ws.send(JSON.stringify({ type: 'ERROR', message: 'Only franchise owners can propose trades.' }));
      return;
    }
    const fromId = meta.teamId;
    const toId = typeof targetTeamId === 'string' ? targetTeamId.toUpperCase() : '';
    if (!toId || toId === fromId) {
      ws.send(JSON.stringify({ type: 'ERROR', message: 'Select another franchise to trade with.' }));
      return;
    }
    const fromTeam = this.state.teams.find((t) => t.id === fromId);
    const toTeam = this.state.teams.find((t) => t.id === toId);
    if (!fromTeam || !toTeam) {
      ws.send(JSON.stringify({ type: 'ERROR', message: 'Invalid franchise selected.' }));
      return;
    }
    const offerItem = (fromTeam.squad || []).find((s) => s.playerId === offerPlayerId);
    const requestItem = (toTeam.squad || []).find((s) => s.playerId === requestPlayerId);
    if (!offerItem || !requestItem) {
      ws.send(JSON.stringify({ type: 'ERROR', message: 'Selected players are no longer on those rosters.' }));
      return;
    }
    const offerPlayer = this.catalog.playersById[offerPlayerId];
    const requestPlayer = this.catalog.playersById[requestPlayerId];
    if (!offerPlayer || !requestPlayer) {
      ws.send(JSON.stringify({ type: 'ERROR', message: 'Player metadata unavailable.' }));
      return;
    }

    // Validate Max 8 Overseas limit for BOTH teams after the swap
    const fromOs = getOverseasCount(this.hydrateTeam(fromTeam));
    const toOs = getOverseasCount(this.hydrateTeam(toTeam));
    const newFromOs = fromOs - (offerPlayer.overseas ? 1 : 0) + (requestPlayer.overseas ? 1 : 0);
    const newToOs = toOs - (requestPlayer.overseas ? 1 : 0) + (offerPlayer.overseas ? 1 : 0);
    if (newFromOs > MAX_OVERSEAS) {
      ws.send(JSON.stringify({ type: 'ERROR', message: `Trade blocked: ${fromId} would exceed max ${MAX_OVERSEAS} overseas players.` }));
      return;
    }
    if (newToOs > MAX_OVERSEAS) {
      ws.send(JSON.stringify({ type: 'ERROR', message: `Trade blocked: ${toId} would exceed max ${MAX_OVERSEAS} overseas players.` }));
      return;
    }

    if (!Array.isArray(this.state.tradeProposals)) this.state.tradeProposals = [];
    const duplicate = this.state.tradeProposals.some(
      (p) => p.fromTeamId === fromId && p.toTeamId === toId && p.offerPlayerId === offerPlayerId && p.requestPlayerId === requestPlayerId
    );
    if (duplicate) {
      ws.send(JSON.stringify({ type: 'ERROR', message: 'You already sent this exact trade offer.' }));
      return;
    }
    const outgoingCount = this.state.tradeProposals.filter((p) => p.fromTeamId === fromId).length;
    if (outgoingCount >= 5) {
      ws.send(JSON.stringify({ type: 'ERROR', message: 'Max 5 active outgoing trade offers at a time.' }));
      return;
    }

    const proposal = {
      id: `tr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      fromTeamId: fromId,
      toTeamId: toId,
      offerPlayerId,
      requestPlayerId,
      ts: Date.now()
    };
    this.state.tradeProposals.unshift(proposal);
    await this.saveState();
    await this.ctx.storage.setAlarm(Date.now() + 30 * 60 * 1000);
    this.broadcastState();
  }

  async handleTradeRespond(ws, meta, { tradeId, accept }) {
    if (!this.state || this.state.phase !== 'finished') return;
    if (!meta.teamId || !meta.clientId) {
      ws.send(JSON.stringify({ type: 'ERROR', message: 'Only franchise owners can respond to trades.' }));
      return;
    }
    if (!Array.isArray(this.state.tradeProposals)) this.state.tradeProposals = [];
    const idx = this.state.tradeProposals.findIndex((p) => p.id === tradeId);
    if (idx === -1) {
      ws.send(JSON.stringify({ type: 'ERROR', message: 'Trade offer no longer exists.' }));
      return;
    }
    const prop = this.state.tradeProposals[idx];
    if (prop.toTeamId !== meta.teamId) {
      ws.send(JSON.stringify({ type: 'ERROR', message: `Only ${prop.toTeamId} can respond to this offer.` }));
      return;
    }

    if (!accept) {
      this.state.tradeProposals.splice(idx, 1);
      await this.saveState();
      this.broadcastState();
      return;
    }

    const fromTeam = this.state.teams.find((t) => t.id === prop.fromTeamId);
    const toTeam = this.state.teams.find((t) => t.id === prop.toTeamId);
    const offerIdx = fromTeam ? fromTeam.squad.findIndex((s) => s.playerId === prop.offerPlayerId) : -1;
    const reqIdx = toTeam ? toTeam.squad.findIndex((s) => s.playerId === prop.requestPlayerId) : -1;
    if (offerIdx === -1 || reqIdx === -1) {
      this.state.tradeProposals.splice(idx, 1);
      await this.saveState();
      this.broadcastState();
      ws.send(JSON.stringify({ type: 'ERROR', message: 'One of the players is no longer available.' }));
      return;
    }

    const offerPlayer = this.catalog.playersById[prop.offerPlayerId];
    const requestPlayer = this.catalog.playersById[prop.requestPlayerId];
    const fromOs = getOverseasCount(this.hydrateTeam(fromTeam));
    const toOs = getOverseasCount(this.hydrateTeam(toTeam));
    const newFromOs = fromOs - (offerPlayer?.overseas ? 1 : 0) + (requestPlayer?.overseas ? 1 : 0);
    const newToOs = toOs - (requestPlayer?.overseas ? 1 : 0) + (offerPlayer?.overseas ? 1 : 0);
    if (newFromOs > MAX_OVERSEAS || newToOs > MAX_OVERSEAS) {
      this.state.tradeProposals.splice(idx, 1);
      await this.saveState();
      this.broadcastState();
      ws.send(JSON.stringify({ type: 'ERROR', message: `Swap rejected: would exceed max ${MAX_OVERSEAS} overseas limit.` }));
      return;
    }

    // Execute atomic 1-for-1 swap
    const [fromEntry] = fromTeam.squad.splice(offerIdx, 1);
    const [toEntry] = toTeam.squad.splice(reqIdx, 1);
    fromTeam.squad.push({ ...toEntry, acquisition: 'TRADED' });
    toTeam.squad.push({ ...fromEntry, acquisition: 'TRADED' });

    // Remove this proposal & any stale proposals referencing either swapped player
    this.state.tradeProposals = this.state.tradeProposals.filter(
      (p) =>
        p.id !== prop.id &&
        p.offerPlayerId !== prop.offerPlayerId &&
        p.requestPlayerId !== prop.offerPlayerId &&
        p.offerPlayerId !== prop.requestPlayerId &&
        p.requestPlayerId !== prop.requestPlayerId
    );

    if (!Array.isArray(this.state.tradeHistory)) this.state.tradeHistory = [];
    const completedTrade = {
      id: prop.id,
      fromTeamId: prop.fromTeamId,
      toTeamId: prop.toTeamId,
      offerPlayerId: prop.offerPlayerId,
      offerPlayerName: offerPlayer?.name || prop.offerPlayerId,
      requestPlayerId: prop.requestPlayerId,
      requestPlayerName: requestPlayer?.name || prop.requestPlayerId,
      ts: Date.now()
    };
    this.state.tradeHistory.unshift(completedTrade);
    if (this.state.tradeHistory.length > 30) this.state.tradeHistory.length = 30;

    // Announce trade to franchise owners in chat + broadcast TRADE_COMPLETED event
    const sysMsg = {
      id: `${Date.now()}-trade`,
      teamId: 'TRADE',
      teamColor: '#22c55e',
      ownerName: 'WINDOW',
      text: `🔄 ${completedTrade.fromTeamId} swapped ${completedTrade.offerPlayerName} ↔ ${completedTrade.toTeamId}'s ${completedTrade.requestPlayerName}!`,
      ts: Date.now()
    };
    this.chatHistory.push(sysMsg);
    if (this.chatHistory.length > 50) this.chatHistory.splice(0, this.chatHistory.length - 50);

    await this.saveState();
    await this.persistFinalResultsToSupabase();
    await this.ctx.storage.setAlarm(Date.now() + 30 * 60 * 1000);
    this.broadcastState();

    const tradePayload = JSON.stringify({ type: 'TRADE_COMPLETED', trade: completedTrade });
    const chatPayload = JSON.stringify({ type: 'CHAT_MESSAGE', message: sysMsg });
    for (const sock of this.ctx.getWebSockets()) {
      try { sock.send(tradePayload); } catch {}
      if (sock.deserializeAttachment?.()?.teamId) {
        try { sock.send(chatPayload); } catch {}
      }
    }
  }

  async handleTradeCancel(ws, meta, { tradeId }) {
    if (!this.state || this.state.phase !== 'finished') return;
    if (!meta.teamId || !meta.clientId) return;
    if (!Array.isArray(this.state.tradeProposals)) return;
    const idx = this.state.tradeProposals.findIndex((p) => p.id === tradeId && p.fromTeamId === meta.teamId);
    if (idx === -1) return;
    this.state.tradeProposals.splice(idx, 1);
    await this.saveState();
    this.broadcastState();
  }

  getAiTeamIds() {
    if (!this.state?.aiEnabled) return new Set();
    const claimed = this.state.claimedTeams || {};
    return new Set((this.state.teams || []).map((t) => t.id).filter((id) => !claimed[id]));
  }

  scheduleNextAiBid() {
    this.state.aiNextBidAt = null;
    this.state.aiNextTeamId = null;
    if (!this.state.aiEnabled || this.state.phase !== 'live' || !this.state.currentEntry) return false;
    const aiTeamIds = this.getAiTeamIds();
    if (aiTeamIds.size === 0) return false;

    const hydratedPlayer = this.hydratePlayerEntry(this.state.currentEntry);
    if (!hydratedPlayer) return false;
    const hydratedTeams = this.state.teams.map((t) => this.hydrateTeam(t));
    const nextAmt = getNextBidAmount(
      this.state.currentBid,
      hydratedPlayer.activeBasePrice,
      this.state.highestBidderId !== null
    );
    const diff = this.state.aiDifficulty || 'medium';
    const chosenId = pickNextAiBidderServer({
      hydratedTeams,
      aiTeamIds,
      player: hydratedPlayer,
      nextBid: nextAmt,
      highestBidderId: this.state.highestBidderId,
      skippedTeamIds: this.state.skippedTeamIds,
      bidHistory: this.state.bidHistory || [],
      difficulty: diff
    });
    if (!chosenId) return false;

    const prof = getAiDifficultyProfileServer(diff);
    const delayMs = prof.delayMin + Math.floor(Math.random() * (prof.delayMax - prof.delayMin));
    const fireAt = Date.now() + delayMs;
    if (this.state.deadlineMs && fireAt < this.state.deadlineMs - 250) {
      this.state.aiNextBidAt = fireAt;
      this.state.aiNextTeamId = chosenId;
      return true;
    }
    return false;
  }

  async setNextLiveAlarm() {
    const candidates = [this.state.deadlineMs, this.state.aiNextBidAt].filter((t) => Number.isFinite(t));
    if (candidates.length === 0) return;
    await this.ctx.storage.setAlarm(Math.min(...candidates));
  }

  async executeScheduledAiBid() {
    const teamId = this.state.aiNextTeamId;
    this.state.aiNextBidAt = null;
    this.state.aiNextTeamId = null;
    if (!teamId || this.state.phase !== 'live' || !this.state.currentEntry) return;

    const compactTeam = this.state.teams.find((t) => t.id === teamId);
    if (!compactTeam || this.state.highestBidderId === teamId) {
      await this.setNextLiveAlarm();
      return;
    }
    const hydratedTeam = this.hydrateTeam(compactTeam);
    const hydratedPlayer = this.hydratePlayerEntry(this.state.currentEntry);
    const nextAmount = getNextBidAmount(
      this.state.currentBid,
      hydratedPlayer.activeBasePrice,
      this.state.highestBidderId !== null
    );
    const check = validateBid(hydratedTeam, hydratedPlayer, nextAmount);
    if (!check.allowed) {
      this.scheduleNextAiBid();
      await this.setNextLiveAlarm();
      await this.saveState();
      return;
    }

    this.state.currentBid = nextAmount;
    this.state.highestBidderId = teamId;
    this.state.bidHistory.unshift({ teamId, amount: nextAmount });
    if (this.state.bidHistory.length > 30) this.state.bidHistory.length = 30;
    this.state.deadlineMs = Date.now() + this.state.bidTimerSeconds * 1000;
    this.broadcastBidTick();
    this.scheduleNextAiBid();
    await Promise.all([this.setNextLiveAlarm(), this.saveState()]);
  }

  async alarm() {
    await this.ensureLoaded();
    if (this.ctx.getWebSockets().length === 0) {
      await this.destroyRoomNow();
      return;
    }
    const now = Date.now();
    if (this.state.phase === 'live') {
      if (this.state.deadlineMs && now >= this.state.deadlineMs - 150) {
        await this.resolveLivePlayer();
      } else if (this.state.aiNextBidAt && now >= this.state.aiNextBidAt - 150) {
        await this.executeScheduledAiBid();
      } else {
        await this.setNextLiveAlarm();
      }
    } else if (this.state.phase === 'rtm') {
      if (this.state.aiRtmAt && now >= this.state.aiRtmAt - 150 && this.state.rtmOffer) {
        this.state.aiRtmAt = null;
        const rtmCompact = this.state.teams.find((t) => t.id === this.state.rtmOffer.rtmTeamId);
        const player = this.hydratePlayerEntry(this.state.currentEntry);
        const useRtm = rtmCompact && player
          ? shouldAiUseRtmServer(this.hydrateTeam(rtmCompact), player, this.state.rtmOffer.price, this.state.aiDifficulty || 'medium')
          : false;
        await this.resolveRtm(useRtm);
      } else {
        await this.resolveRtm(false);
      }
    } else if (this.state.phase === 'between') {
      await this.loadNextPlayer();
    } else if (this.state.phase === 'lobby' || this.state.phase === 'retention' || this.state.phase === 'finished') {
      if (this.state.phase !== 'finished') {
        await this.ctx.storage.setAlarm(Date.now() + 60 * 60 * 1000);
      }
    }
  }

  async loadNextPlayer() {
    if (this.state.poolEntries.length === 0) {
      const anyUnderMin = this.state.teams.some((t) => getEffectiveSquadSize(this.hydrateTeam(t)) < MIN_SQUAD_SIZE);
      if (!this.state.acceleratedRoundStarted && this.state.unsoldEntries.length > 0 && anyUnderMin) {
        this.state.acceleratedRoundStarted = true;
        this.state.poolEntries = [...this.state.unsoldEntries];
        this.state.unsoldEntries = [];
      }
    }

    if (this.state.poolEntries.length === 0) {
      this.state.phase = 'finished';
      this.state.currentEntry = null;
      this.state.deadlineMs = null;
      await this.saveState();
      await this.persistFinalResultsToSupabase();
      this.broadcastState();
      // Auto-clean DO storage 30 minutes after finish so storage stays near 0 GB at scale
      await this.ctx.storage.setAlarm(Date.now() + 30 * 60 * 1000);
      return;
    }

    this.state.phase = 'live';
    this.state.currentEntry = this.state.poolEntries.shift();
    this.state.currentBid = this.state.currentEntry.activeBasePrice;
    this.state.highestBidderId = null;
    this.state.bidHistory = [];
    this.state.skippedTeamIds = [];
    this.state.rtmOffer = null;
    this.state.lastOutcome = null;
    this.state.deadlineMs = Date.now() + this.state.bidTimerSeconds * 1000;
    this.state.aiRtmAt = null;
    this.broadcastState();
    this.scheduleNextAiBid();
    await Promise.all([this.setNextLiveAlarm(), this.saveState()]);
  }

  async resolveLivePlayer() {
    const entry = this.state.currentEntry;
    if (!entry) return;
    const player = this.hydratePlayerEntry(entry);

    if (
      this.state.mode === 'retention_rtm' &&
      this.state.highestBidderId &&
      entry.formerFranchise &&
      entry.formerFranchise !== this.state.highestBidderId
    ) {
      const rtmCompact = this.state.teams.find((t) => t.id === entry.formerFranchise);
      const rtmEnded = (this.state.endedTeamIds || []).includes(entry.formerFranchise);
      if (rtmCompact && !rtmEnded && getRemainingRtmCards(rtmCompact) > 0) {
        const check = validateBid(this.hydrateTeam(rtmCompact), player, this.state.currentBid);
        if (check.allowed) {
          this.state.phase = 'rtm';
          this.state.rtmOffer = {
            playerId: entry.id,
            winningTeamId: this.state.highestBidderId,
            rtmTeamId: rtmCompact.id,
            price: this.state.currentBid
          };
          this.state.deadlineMs = Date.now() + 8000;
          this.state.aiNextBidAt = null;
          this.state.aiNextTeamId = null;
          if (this.getAiTeamIds().has(rtmCompact.id)) {
            this.state.aiRtmAt = Date.now() + 1600;
            await this.ctx.storage.setAlarm(this.state.aiRtmAt);
          } else {
            this.state.aiRtmAt = null;
            await this.ctx.storage.setAlarm(this.state.deadlineMs);
          }
          await this.saveState();
          this.broadcastState();
          return;
        }
      }
    }

    await this.finalizeSale(this.state.highestBidderId, this.state.currentBid, false);
  }

  async resolveRtm(useRtm) {
    if (!this.state.rtmOffer) return;
    const { winningTeamId, rtmTeamId, price } = this.state.rtmOffer;
    if (useRtm) {
      const rtmTeam = this.state.teams.find((t) => t.id === rtmTeamId);
      if (rtmTeam) rtmTeam.rtmsUsed += 1;
      await this.finalizeSale(rtmTeamId, price, true);
    } else {
      await this.finalizeSale(winningTeamId, price, false);
    }
  }

  async finalizeSale(winnerTeamId, price, viaRtm) {
    const entry = this.state.currentEntry;
    const player = this.hydratePlayerEntry(entry);
    if (winnerTeamId) {
      const team = this.state.teams.find((t) => t.id === winnerTeamId);
      team.purse -= price;
      team.squad.push({ playerId: entry.id, price, acquisition: viaRtm ? 'RTM' : 'BOUGHT' });
      this.state.soldEntries.unshift({
        id: entry.id,
        teamId: team.id,
        price,
        viaRtm,
        activeBasePrice: entry.activeBasePrice
      });
      this.state.lastOutcome = {
        type: viaRtm ? 'RTM' : 'SOLD',
        playerName: player?.name || entry.id,
        teamId: team.id,
        price
      };
    } else {
      this.state.unsoldEntries.push(entry);
      this.state.lastOutcome = { type: 'UNSOLD', playerName: player?.name || entry.id };
    }

    this.state.phase = 'between';
    this.state.currentEntry = null;
    this.state.rtmOffer = null;
    this.state.highestBidderId = null;
    this.state.bidHistory = [];
    this.state.skippedTeamIds = [];
    this.state.deadlineMs = Date.now() + 2200;
    this.broadcastState();
    await Promise.all([this.ctx.storage.setAlarm(this.state.deadlineMs), this.saveState()]);
  }

  async persistFinalResultsToSupabase() {
    if (!this.env.SUPABASE_URL || !this.env.SUPABASE_SERVICE_ROLE_KEY) return;
    const key = this.env.SUPABASE_SERVICE_ROLE_KEY;
    const headers = {
      apikey: key,
      ...(key.startsWith('eyJ') ? { Authorization: `Bearer ${key}` } : {}),
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates'
    };
    try {
      await fetch(`${this.env.SUPABASE_URL}/rest/v1/rooms`, {
        method: 'POST',
        headers,
        body: JSON.stringify([{
          room_code: this.state.roomCode,
          mode: this.state.mode,
          bid_timer_seconds: this.state.bidTimerSeconds,
          status: 'finished'
        }])
      });
      const resultRows = this.state.teams.map((t) => {
        const hydrated = this.hydrateTeam(t);
        return {
          room_code: this.state.roomCode,
          franchise_id: t.id,
          owner_name: t.ownerName || null,
          remaining_purse_lakhs: t.purse,
          squad_json: hydrated.squad,
          team_rating: rateTeamServer(hydrated)
        };
      });
      await fetch(`${this.env.SUPABASE_URL}/rest/v1/auction_results`, {
        method: 'POST',
        headers,
        body: JSON.stringify(resultRows)
      });
    } catch (_) {}
  }

  broadcastBidTick() {
    const payload = JSON.stringify({
      type: 'BID_TICK',
      tick: {
        currentBid: this.state.currentBid,
        highestBidderId: this.state.highestBidderId,
        bidHistory: this.state.bidHistory.slice(0, 25),
        skippedTeamIds: this.state.skippedTeamIds,
        deadlineMs: this.state.deadlineMs,
        serverNowMs: Date.now()
      }
    });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(payload); } catch {}
    }
  }

  broadcastState() {
    const payload = JSON.stringify({ type: 'STATE', state: this.publicSnapshot() });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(payload); } catch {}
    }
  }
}
