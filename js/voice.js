// =========================================================
// Native WebRTC Mesh Voice Room (Optional Mic & Speaker)
// - Cloudflare Realtime TURN + STUN (1,000 GB/mo free tier)
// - Public teamId routing (zero private clientId exposure)
// - Mono Opus audio + Echo Cancellation + Auto Network Recovery
// - Live Speaking Indicator Pill
// =========================================================

const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' }
];

let iceServers = DEFAULT_ICE_SERVERS;
let hasTurnServers = false;
let myTeamId = null;
let sendSignalFn = null;
let onToastFn = () => {};
let onVoiceUiChangeFn = () => {};

let micOn = false;
let speakerOn = false;
let localStream = null;
let latestPeers = [];
let voiceAudioCtx = null;
let notifiedConnected = false;
let speakingPollTimer = null;

// peerTeamId -> { pc, audioEl, analyser, dataArr, makingOffer, ignoreOffer, polite, pendingCandidates, iceRestarted, disconnectTimer }
const peerMap = new Map();

export function initVoice({ sendFn, toastFn, uiChangeFn }) {
  sendSignalFn = sendFn;
  onToastFn = toastFn || (() => {});
  onVoiceUiChangeFn = uiChangeFn || (() => {});
}

export function setVoiceIceServers(servers) {
  if (!Array.isArray(servers) || servers.length === 0) return;
  const nowHasTurn = servers.some((s) => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.some((u) => String(u || '').startsWith('turn'));
  });
  const upgradedToTurn = nowHasTurn && !hasTurnServers;
  iceServers = servers;
  hasTurnServers = nowHasTurn;

  // If TURN credentials arrived after a peer was already created with STUN-only, recreate unconnected peers cleanly
  if (upgradedToTurn && (micOn || speakerOn)) {
    for (const [pid, entry] of Array.from(peerMap.entries())) {
      const st = entry.pc.iceConnectionState;
      if (st !== 'connected' && st !== 'completed') {
        closePeer(pid);
      }
    }
    syncConnectionsWithPeers();
  }
}

export function setVoiceTeamId(teamId) {
  myTeamId = teamId || null;
}

export function getVoiceState() {
  return {
    micOn,
    speakerOn,
    activePeers: latestPeers
  };
}

function unlockMobileAudio() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      if (!voiceAudioCtx) voiceAudioCtx = new AudioCtx();
      if (voiceAudioCtx.state === 'suspended') {
        voiceAudioCtx.resume().catch(() => {});
      }
    }
  } catch (_) {}
}

function updateSpeakingPill() {
  const pill = document.getElementById('voiceSpeakingPill');
  const txt = document.getElementById('voiceSpeakingText');
  if (!pill || !txt) return;
  if (!speakerOn || peerMap.size === 0) {
    pill.classList.add('hidden');
    return;
  }
  const activeSpeakers = [];
  for (const [teamId, entry] of peerMap.entries()) {
    if (!entry.analyser || !entry.dataArr) continue;
    try {
      entry.analyser.getByteFrequencyData(entry.dataArr);
      let sum = 0;
      for (let i = 0; i < entry.dataArr.length; i++) sum += entry.dataArr[i];
      const avg = sum / entry.dataArr.length;
      if (avg > 14) activeSpeakers.push(teamId);
    } catch (_) {}
  }
  if (activeSpeakers.length > 0) {
    txt.textContent = `${activeSpeakers.slice(0, 3).join(', ')} SPEAKING`;
    pill.classList.remove('hidden');
  } else {
    pill.classList.add('hidden');
  }
}

function ensureSpeakingPoller() {
  if (speakingPollTimer) return;
  speakingPollTimer = setInterval(updateSpeakingPill, 180);
}

function stopSpeakingPoller() {
  if (speakingPollTimer) {
    clearInterval(speakingPollTimer);
    speakingPollTimer = null;
  }
  const pill = document.getElementById('voiceSpeakingPill');
  if (pill) pill.classList.add('hidden');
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

function closePeer(peerTeamId) {
  const entry = peerMap.get(peerTeamId);
  if (!entry) return;
  if (entry.disconnectTimer) clearTimeout(entry.disconnectTimer);
  try { entry.pc.close(); } catch (_) {}
  if (entry.sourceNode) {
    try { entry.sourceNode.disconnect(); } catch (_) {}
  }
  if (entry.audioEl && entry.audioEl.parentNode) {
    try { entry.audioEl.srcObject = null; } catch (_) {}
    entry.audioEl.parentNode.removeChild(entry.audioEl);
  }
  peerMap.delete(peerTeamId);
  if (peerMap.size === 0) stopSpeakingPoller();
}

export function cleanupVoice(notifyServer = true) {
  const wasActive = micOn || speakerOn || peerMap.size > 0;
  micOn = false;
  speakerOn = false;
  notifiedConnected = false;
  stopSpeakingPoller();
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
      entry.audioEl.volume = speakerOn ? 1.0 : 0.0;
      if (speakerOn) {
        entry.audioEl.play().catch(() => {});
      }
    }
  }
  updateSpeakingPill();
}

function ensureAudioElement(peerTeamId) {
  let container = document.getElementById('voiceAudioContainer');
  if (!container) {
    container = document.createElement('div');
    container.id = 'voiceAudioContainer';
    container.style.cssText = 'position:fixed;width:0;height:0;overflow:hidden;pointer-events:none;opacity:0;';
    document.body.appendChild(container);
  }
  const el = document.createElement('audio');
  el.autoplay = true;
  el.playsInline = true;
  el.setAttribute('playsinline', '');
  el.setAttribute('autoplay', '');
  el.muted = !speakerOn;
  el.volume = speakerOn ? 1.0 : 0.0;
  el.dataset.peerId = peerTeamId;
  container.appendChild(el);
  return el;
}

function attachAnalyser(entry, stream) {
  try {
    unlockMobileAudio();
    if (!voiceAudioCtx) return;
    if (entry.sourceNode) {
      try { entry.sourceNode.disconnect(); } catch (_) {}
    }
    const source = voiceAudioCtx.createMediaStreamSource(stream);
    const analyser = voiceAudioCtx.createAnalyser();
    analyser.fftSize = 64;
    source.connect(analyser);
    entry.sourceNode = source;
    entry.analyser = analyser;
    entry.dataArr = new Uint8Array(analyser.frequencyBinCount);
    ensureSpeakingPoller();
  } catch (_) {}
}

function attachLocalTrackToPeer(pc) {
  const audioTrack = localStream?.getAudioTracks?.()[0] || null;
  const senders = pc.getSenders ? pc.getSenders() : [];
  const audioSender = senders.find((s) => s.track?.kind === 'audio' || s.track === null) || null;

  if (audioTrack) {
    if (audioSender && typeof audioSender.replaceTrack === 'function') {
      audioSender.replaceTrack(audioTrack).catch(() => {
        try { pc.addTrack(audioTrack, localStream); } catch (_) {}
      });
    } else {
      pc.addTrack(audioTrack, localStream);
    }
  } else if (audioSender && audioSender.track) {
    try { audioSender.replaceTrack(null); } catch (_) {}
  }
}

async function flushPendingCandidates(entry) {
  if (!entry.pc.remoteDescription || !entry.pendingCandidates.length) return;
  const list = entry.pendingCandidates.splice(0, entry.pendingCandidates.length);
  for (const cand of list) {
    try {
      await entry.pc.addIceCandidate(cand);
    } catch (_) {}
  }
}

function getOrCreatePeer(peerTeamId) {
  if (peerMap.has(peerTeamId)) return peerMap.get(peerTeamId);

  const pc = new RTCPeerConnection({ iceServers });
  const audioEl = ensureAudioElement(peerTeamId);
  const polite = String(myTeamId || '') > String(peerTeamId || '');
  const entry = {
    pc,
    audioEl,
    sourceNode: null,
    analyser: null,
    dataArr: null,
    makingOffer: false,
    ignoreOffer: false,
    polite,
    pendingCandidates: [],
    iceRestarted: false,
    disconnectTimer: null
  };
  peerMap.set(peerTeamId, entry);

  if (localStream && localStream.getAudioTracks().length > 0) {
    pc.addTrack(localStream.getAudioTracks()[0], localStream);
  } else if (typeof pc.addTransceiver === 'function') {
    try { pc.addTransceiver('audio', { direction: 'recvonly' }); } catch (_) {}
  }

  pc.ontrack = (event) => {
    const stream = event.streams?.[0] || new MediaStream([event.track]);
    entry.audioEl.srcObject = stream;
    entry.audioEl.muted = !speakerOn;
    entry.audioEl.volume = speakerOn ? 1.0 : 0.0;
    attachAnalyser(entry, stream);
    if (speakerOn) {
      unlockMobileAudio();
      entry.audioEl.play().catch(() => {});
    }
  };

  pc.onicecandidate = ({ candidate }) => {
    if (candidate && sendSignalFn) {
      sendSignalFn({
        type: 'VOICE_SIGNAL',
        targetTeamId: peerTeamId,
        signal: { candidate }
      });
    }
  };

  pc.onnegotiationneeded = async () => {
    try {
      entry.makingOffer = true;
      const offer = await pc.createOffer();
      if (pc.signalingState !== 'stable') return;
      await pc.setLocalDescription(offer);
      if (sendSignalFn && pc.localDescription) {
        sendSignalFn({
          type: 'VOICE_SIGNAL',
          targetTeamId: peerTeamId,
          signal: { description: pc.localDescription }
        });
      }
    } catch (_) {
    } finally {
      entry.makingOffer = false;
    }
  };

  pc.oniceconnectionstatechange = () => {
    const st = pc.iceConnectionState;
    if (entry.disconnectTimer) {
      clearTimeout(entry.disconnectTimer);
      entry.disconnectTimer = null;
    }
    if (st === 'connected' || st === 'completed') {
      entry.iceRestarted = false;
      if (speakerOn) {
        entry.audioEl.play().catch(() => {});
      }
      if (!notifiedConnected) {
        notifiedConnected = true;
        onToastFn('Live voice audio connected!', 'success');
      }
    } else if (st === 'disconnected') {
      // Auto-recover if user switches Wi-Fi <-> 4G/5G
      entry.disconnectTimer = setTimeout(() => {
        if (pc.iceConnectionState === 'disconnected') {
          try { pc.restartIce(); } catch (_) {}
        }
      }, 3000);
    } else if (st === 'failed') {
      if (!entry.iceRestarted) {
        entry.iceRestarted = true;
        try { pc.restartIce(); } catch (_) {}
      } else {
        onToastFn('Voice connection blocked by network NAT. Configure Cloudflare TURN secrets to relay.', 'warn');
      }
    }
  };

  return entry;
}

function syncConnectionsWithPeers() {
  if (!myTeamId || (!micOn && !speakerOn)) {
    notifiedConnected = false;
    for (const pid of Array.from(peerMap.keys())) {
      closePeer(pid);
    }
    return;
  }

  const activeIds = new Set();
  for (const peer of latestPeers) {
    if (!peer || !peer.teamId || peer.teamId === myTeamId) continue;
    const shouldConnect = (micOn && peer.speakerOn) || (speakerOn && peer.micOn);
    if (!shouldConnect) continue;
    activeIds.add(peer.teamId);
    getOrCreatePeer(peer.teamId);
  }

  for (const pid of Array.from(peerMap.keys())) {
    if (!activeIds.has(pid)) {
      closePeer(pid);
    }
  }
}

export async function toggleMic(isLiveConnected) {
  unlockMobileAudio();
  if (!micOn) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      onToastFn('Microphone is not supported on this browser/HTTP page.', 'warn');
      return;
    }
    try {
      localStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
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
  unlockMobileAudio();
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

export async function handleVoiceSignal({ fromTeamId, signal }) {
  if (!fromTeamId || !signal || (!micOn && !speakerOn)) return;
  const entry = getOrCreatePeer(fromTeamId);
  const { pc } = entry;

  try {
    if (signal.description) {
      const desc = signal.description;
      const offerCollision = desc.type === 'offer' && (entry.makingOffer || pc.signalingState !== 'stable');
      entry.ignoreOffer = !entry.polite && offerCollision;
      if (entry.ignoreOffer) return;

      if (offerCollision) {
        await Promise.all([
          pc.setLocalDescription({ type: 'rollback' }),
          pc.setRemoteDescription(desc)
        ]);
      } else {
        await pc.setRemoteDescription(desc);
      }

      await flushPendingCandidates(entry);

      if (desc.type === 'offer') {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (sendSignalFn && pc.localDescription) {
          sendSignalFn({
            type: 'VOICE_SIGNAL',
            targetTeamId: fromTeamId,
            signal: { description: pc.localDescription }
          });
        }
      }
    } else if (signal.candidate) {
      if (pc.remoteDescription && pc.remoteDescription.type) {
        try {
          await pc.addIceCandidate(signal.candidate);
        } catch (_) {}
      } else {
        entry.pendingCandidates.push(signal.candidate);
      }
    }
  } catch (_) {}
}
