import { getCookie, setCookie } from './cookies.js';

// =========================================================
// WebSocket Client for Cloudflare Workers + Durable Objects
// =========================================================

let socket = null;
let pingTimer = null;

export function isConnected() {
  return Boolean(socket && socket.readyState === WebSocket.OPEN);
}

export function disconnectRoom() {
  if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
  if (socket) {
    try {
      socket.close(1000, 'Client left room');
    } catch (_) {}
    socket = null;
  }
}

export function connectRoom({ workerBaseUrl, roomCode, action = 'create', onWelcome, onTeamAssigned, onRoomNotFound, onRoomAlreadyStarted, onQuitBlocked, onQuitConfirmed, onRoomEnded, onBidTick, onState, onChatMessage, onFloorReaction, onTradeCompleted, onVoiceConfig, onVoicePeers, onVoiceSignal, onError, onClose }) {
  disconnectRoom();

  const cleanedBase = String(workerBaseUrl || '').trim().replace(/\/+$/, '');
  if (!/^wss:\/\/[a-zA-Z0-9.-]+/.test(cleanedBase)) {
    onError('Enter a valid public wss:// Cloudflare Worker URL (e.g. wss://ipl-auction.yourname.workers.dev).');
    return false;
  }

  const code = String(roomCode || '').trim().toUpperCase();
  if (!/^[A-Z0-9_-]{3,16}$/.test(code)) {
    onError('Room code must be 3–16 letters or numbers.');
    return false;
  }

  const storedClientId = getCookie(`ipl_client_${code}`);
  const qs = new URLSearchParams({ action });
  if (storedClientId) qs.set('clientId', storedClientId);
  const wsUrl = `${cleanedBase}/ws/${code}?${qs.toString()}`;
  try {
    socket = new WebSocket(wsUrl);
  } catch (err) {
    onError(`Could not open WebSocket: ${err.message}`);
    return false;
  }

  socket.addEventListener('message', (event) => {
    if (event.data === 'PONG') return;
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === 'WELCOME') {
        if (msg.clientId) setCookie(`ipl_client_${code}`, msg.clientId, 12);
        onWelcome?.(msg);
      }
      else if (msg.type === 'TEAM_ASSIGNED') onTeamAssigned?.(msg.teamId);
      else if (msg.type === 'BID_TICK') onBidTick?.(msg.tick);
      else if (msg.type === 'STATE') onState?.(msg.state);
      else if (msg.type === 'CHAT_MESSAGE') onChatMessage?.(msg.message);
      else if (msg.type === 'FLOOR_REACTION') onFloorReaction?.(msg);
      else if (msg.type === 'TRADE_COMPLETED') onTradeCompleted?.(msg.trade);
      else if (msg.type === 'VOICE_CONFIG') onVoiceConfig?.(msg.iceServers);
      else if (msg.type === 'VOICE_PEERS') onVoicePeers?.(msg.peers);
      else if (msg.type === 'VOICE_SIGNAL') onVoiceSignal?.(msg);
      else if (msg.type === 'ROOM_NOT_FOUND') onRoomNotFound?.(msg.message || 'Room not found.');
      else if (msg.type === 'ROOM_ALREADY_STARTED') onRoomAlreadyStarted?.(msg.message || 'This room has already started and cannot be joined.');
      else if (msg.type === 'QUIT_BLOCKED') onQuitBlocked?.(msg.message || 'You permanently quit this room and cannot rejoin.');
      else if (msg.type === 'QUIT_CONFIRMED') onQuitConfirmed?.(msg.roomCode);
      else if (msg.type === 'ROOM_ENDED') onRoomEnded?.(msg.message || 'All players left — room has ended.');
      else if (msg.type === 'ERROR') onError?.(msg.message || 'Server rejected action.');
    } catch (_) {}
  });

  socket.addEventListener('error', () => {
    onError?.('Connection error. Check that your Cloudflare Worker is deployed and reachable.');
  });

  socket.addEventListener('open', () => {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = setInterval(() => { if (isConnected()) socket.send('PING'); }, 45000);
  });

  socket.addEventListener('close', () => {
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    socket = null;
    onClose?.();
  });

  return true;
}

export function sendAction(payload) {
  if (!isConnected()) return false;
  socket.send(JSON.stringify(payload));
  return true;
}
