// =========================================================
// Native WebRTC Mesh Voice Room (Optional Mic & Speaker)
// - Uses existing Cloudflare Durable Object WebSocket for signaling
// - Uses free public STUN servers (Cloudflare + Google)
// - Perfect Negotiation (Polite Peer) for glare-free dynamic Mic ON/OFF
// =========================================================

const ICE_SERVERS = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' }
];

let myClientId = null;
let sendSignalFn = null;
let onToastFn = () => {};
let onVoiceUiChangeFn = () => {};

let micOn = false;
let speakerOn = false;
let localStream = null;
let latestPeers = []; // [{ clientId, teamId, ownerName, micOn, speakerOn }]

// peerClientId -> { pc, audioEl, makingOffer, ignoreOffer, polite }
const peerMap = new Map();

export function initVoice({ sendFn, toastFn, uiChangeFn }) {
  sendSignalFn = sendFn;
  onToastFn = toastFn || (() => {});
  onVoiceUiChangeFn = uiChangeFn || (() => {});
}

export function setVoiceClientId(clientId) {
  myClientId = clientId || null;
}

export function getVoiceState() {
  return {
    micOn,
    speakerOn,
    activePeers: latestPeers
  };
}

function broadcastMyVoiceState() {
  if (sendSignalFn) {
    sendSignalFn({ type: 'VOICE_STATE', micOn, speakerOn });
  }
}

function stopLocalMicStream() {
  if (localStream) {
    for (const track of localStream.getTracks()) {
      try { track.stop(); } catch (_) {}
    }
    localStream = null;
  }
}

function closePeer(peerClientId) {
  const entry = peerMap.get(peerClientId);
  if (!entry) return;
  try { entry.pc.close(); } catch (_) {}
  if (entry.audioEl && entry.audioEl.parentNode) {
    try { entry.audioEl.srcObject = null; } catch (_) {}
    entry.audioEl.parentNode.removeChild(entry.audioEl);
  }
  peerMap.delete(peerClientId);
}

export function cleanupVoice(notifyServer = true) {
  const wasActive = micOn || speakerOn || peerMap.size > 0;
  micOn = false;
  speakerOn = false;
  stopLocalMicStream();
  for (const pid of Array.from(peerMap.keys())) {
    closePeer(pid);
  }
  latestPeers = [];
  if (notifyServer && wasActive) {
    broadcastMyVoiceState();
  }
  onVoiceUiChangeFn();
}

function applySpeakerMuteToAll() {
  for (const entry of peerMap.values()) {
    if (entry.audioEl) {
      entry.audioEl.muted = !speakerOn;
      if (speakerOn) {
        entry.audioEl.play().catch(() => {});
      }
    }
  }
}

function ensureAudioElement(peerClientId) {
  let container = document.getElementById('voiceAudioContainer');
  if (!container) {
    container = document.createElement('div');
    container.id = 'voiceAudioContainer';
    container.className = 'hidden';
    document.body.appendChild(container);
  }
  const el = document.createElement('audio');
  el.autoplay = true;
  el.playsInline = true;
  el.muted = !speakerOn;
  el.dataset.peerId = peerClientId;
  container.appendChild(el);
  return el;
}

function attachLocalTrackToPeer(pc) {
  const audioTrack = localStream?.getAudioTracks?.()[0] || null;
  const senders = pc.getSenders ? pc.getSenders() : [];
  const audioSender = senders.find((s) => s.track?.kind === 'audio') || null;

  if (audioTrack) {
    if (audioSender) {
      audioSender.replaceTrack(audioTrack).catch(() => {});
    } else {
      pc.addTrack(audioTrack, localStream);
    }
  } else if (audioSender) {
    try { pc.removeTrack(audioSender); } catch (_) {}
  }
}

function getOrCreatePeer(peerClientId) {
  if (peerMap.has(peerClientId)) return peerMap.get(peerClientId);

  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const audioEl = ensureAudioElement(peerClientId);
  const polite = String(myClientId || '') > String(peerClientId || '');
  const entry = { pc, audioEl, makingOffer: false, ignoreOffer: false, polite };
  peerMap.set(peerClientId, entry);

  // If listener-only (no mic track yet), add a recvonly transceiver so SDP negotiates receiving audio
  if (localStream && localStream.getAudioTracks().length > 0) {
    attachLocalTrackToPeer(pc);
  } else if (typeof pc.addTransceiver === 'function') {
    try { pc.addTransceiver('audio', { direction: 'recvonly' }); } catch (_) {}
  }

  pc.ontrack = (event) => {
    const stream = event.streams?.[0] || new MediaStream([event.track]);
    entry.audioEl.srcObject = stream;
    entry.audioEl.muted = !speakerOn;
    if (speakerOn) {
      entry.audioEl.play().catch(() => {});
    }
  };

  pc.onicecandidate = ({ candidate }) => {
    if (candidate && sendSignalFn) {
      sendSignalFn({
        type: 'VOICE_SIGNAL',
        targetClientId: peerClientId,
        signal: { candidate }
      });
    }
  };

  pc.onnegotiationneeded = async () => {
    try {
      entry.makingOffer = true;
      await pc.setLocalDescription();
      if (sendSignalFn && pc.localDescription) {
        sendSignalFn({
          type: 'VOICE_SIGNAL',
          targetClientId: peerClientId,
          signal: { description: pc.localDescription }
        });
      }
    } catch (_) {
    } finally {
      entry.makingOffer = false;
    }
  };

  pc.oniceconnectionstatechange = () => {
    if (pc.iceConnectionState === 'failed') {
      try { pc.restartIce(); } catch (_) {}
    }
  };

  return entry;
}

function syncConnectionsWithPeers() {
  if (!myClientId || (!micOn && !speakerOn)) {
    for (const pid of Array.from(peerMap.keys())) {
      closePeer(pid);
    }
    return;
  }

  const activeIds = new Set();
  for (const peer of latestPeers) {
    if (!peer || !peer.clientId || peer.clientId === myClientId) continue;
    // Only connect if at least one side can talk and the other can listen
    const shouldConnect = (micOn && peer.speakerOn) || (speakerOn && peer.micOn);
    if (!shouldConnect) continue;
    activeIds.add(peer.clientId);
    getOrCreatePeer(peer.clientId);
  }

  for (const pid of Array.from(peerMap.keys())) {
    if (!activeIds.has(pid)) {
      closePeer(pid);
    }
  }
}

export async function toggleMic(isLiveConnected) {
  if (!micOn) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      onToastFn('Microphone is not supported on this browser/HTTP page.', 'warn');
      return;
    }
    try {
      localStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        },
        video: false
      });
      micOn = true;
      for (const entry of peerMap.values()) {
        attachLocalTrackToPeer(entry.pc);
      }
      if (isLiveConnected) {
        broadcastMyVoiceState();
        syncConnectionsWithPeers();
        onToastFn('Mic ON — other players with Speaker ON can hear you.', 'success');
      } else {
        onToastFn('Mic ON (preview mode — live voice connects in multiplayer rooms).', 'info');
      }
    } catch (err) {
      micOn = false;
      stopLocalMicStream();
      if (err && (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError')) {
        onToastFn('No microphone found on this device.', 'warn');
      } else {
        onToastFn('Mic blocked by browser. Tap the lock/tune icon in the address bar → Allow Microphone.', 'warn');
      }
    }
  } else {
    micOn = false;
    stopLocalMicStream();
    for (const entry of peerMap.values()) {
      attachLocalTrackToPeer(entry.pc);
    }
    if (isLiveConnected) {
      broadcastMyVoiceState();
      syncConnectionsWithPeers();
    }
    onToastFn('Mic muted.', 'info');
  }
  onVoiceUiChangeFn();
}

export function toggleSpeaker(isLiveConnected) {
  speakerOn = !speakerOn;
  applySpeakerMuteToAll();
  if (isLiveConnected) {
    broadcastMyVoiceState();
    syncConnectionsWithPeers();
    onToastFn(
      speakerOn ? 'Speaker ON — listening to live room voice.' : 'Speaker muted.',
      speakerOn ? 'success' : 'info'
    );
  } else {
    onToastFn(
      speakerOn ? 'Speaker ON (preview mode — live voice connects in multiplayer rooms).' : 'Speaker muted.',
      'info'
    );
  }
  onVoiceUiChangeFn();
}

export function handleVoicePeersUpdate(peers) {
  latestPeers = Array.isArray(peers) ? peers : [];
  syncConnectionsWithPeers();
  onVoiceUiChangeFn();
}

export async function handleVoiceSignal({ fromClientId, signal }) {
  if (!fromClientId || !signal || (!micOn && !speakerOn)) return;
  const entry = getOrCreatePeer(fromClientId);
  const { pc } = entry;

  try {
    if (signal.description) {
      const desc = signal.description;
      const offerCollision = desc.type === 'offer' && (entry.makingOffer || pc.signalingState !== 'stable');
      entry.ignoreOffer = !entry.polite && offerCollision;
      if (entry.ignoreOffer) return;

      await pc.setRemoteDescription(desc);
      if (desc.type === 'offer') {
        await pc.setLocalDescription();
        if (sendSignalFn && pc.localDescription) {
          sendSignalFn({
            type: 'VOICE_SIGNAL',
            targetClientId: fromClientId,
            signal: { description: pc.localDescription }
          });
        }
      }
    } else if (signal.candidate) {
      try {
        await pc.addIceCandidate(signal.candidate);
      } catch (_) {
        if (!entry.ignoreOffer) throw _;
      }
    }
  } catch (_) {}
}
