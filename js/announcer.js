// =========================================================
// Live IPL Auctioneer Voice Announcer (Web Speech API — ₹0 Free)
// - Natural Indian currency pronunciation ("2 crore", "50 lakh")
// - Automatic Mic Echo-Guard (stays silent while user's Voice Mic is ON)
// - Chromium/Linux/Mobile safe: debounced cancel->speak, local-voice fallback,
//   silence watchdog + clear diagnostic if OS/browser has 0 TTS voices installed
// =========================================================

const STORAGE_KEY = 'ipl26_announcer_enabled';

let announcerEnabled = true;
let micActiveChecker = () => false;
let toastNotifier = null;
let tonePlayer = null;
let preferredVoice = null;
let badVoiceURIs = new Set();
let lastSpokenGoingKey = '';
let lastBidSpokenAt = 0;
let speakTimer = null;
let startWatchdogTimer = null;
let activeUtterance = null; // Pin reference to prevent Chrome GC cutoff
let gestureUnlocked = false;
let warnedNoVoices = false;

const TEAM_SPOKEN_NAMES = {
  CSK: 'Chennai Super Kings',
  MI: 'Mumbai Indians',
  RCB: 'Royal Challengers Bengaluru',
  KKR: 'Kolkata Knight Riders',
  SRH: 'Sunrisers Hyderabad',
  RR: 'Rajasthan Royals',
  DC: 'Delhi Capitals',
  PBKS: 'Punjab Kings',
  GT: 'Gujarat Titans',
  LSG: 'Lucknow Super Giants'
};

function isSpeechSupported() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
}

function getAvailableVoices() {
  if (!isSpeechSupported()) return [];
  try {
    return window.speechSynthesis.getVoices() || [];
  } catch (_) {
    return [];
  }
}

function loadPreferredVoice(preferLocalOnly = false) {
  const all = getAvailableVoices().filter((v) => !badVoiceURIs.has(v.voiceURI));
  if (all.length === 0) return null;
  const pool = preferLocalOnly ? all.filter((v) => v.localService) : all;
  const list = pool.length > 0 ? pool : all;
  preferredVoice =
    list.find((v) => /^en-IN/i.test(v.lang)) ||
    list.find((v) => /^en-GB/i.test(v.lang)) ||
    list.find((v) => /^en-US/i.test(v.lang)) ||
    list.find((v) => /^en/i.test(v.lang)) ||
    list[0];
  return preferredVoice;
}

function notifyMissingVoicesOnce(explicitToggle = false) {
  if (warnedNoVoices && !explicitToggle) return;
  warnedNoVoices = true;
  if (typeof toastNotifier === 'function') {
    const isLinux = typeof navigator !== 'undefined' && /linux/i.test(navigator.userAgent || '') && !/android/i.test(navigator.userAgent || '');
    const msg = isLinux
      ? '🔇 Browser has 0 Linux TTS voices! Install: sudo apt install speech-dispatcher espeak-ng & restart Chrome (or use Edge/Android).'
      : '🔇 No speech voices found in this browser. Check OS/browser text-to-speech settings.';
    toastNotifier(msg, 'warn');
  }
}

function unlockSpeechOnFirstGesture() {
  if (gestureUnlocked || !isSpeechSupported()) return;
  gestureUnlocked = true;
  try {
    loadPreferredVoice();
    window.speechSynthesis.resume();
  } catch (_) {}
}

export function initAnnouncer({ isMicOnFn, toastFn, soundFn } = {}) {
  if (typeof isMicOnFn === 'function') micActiveChecker = isMicOnFn;
  if (typeof toastFn === 'function') toastNotifier = toastFn;
  if (typeof soundFn === 'function') tonePlayer = soundFn;
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    // Default ON unless user explicitly turned it OFF ('0')
    announcerEnabled = saved !== '0';
  } catch (_) {
    announcerEnabled = true;
  }
  if (isSpeechSupported()) {
    loadPreferredVoice();
    window.speechSynthesis.onvoiceschanged = () => {
      const v = loadPreferredVoice();
      if (v) warnedNoVoices = false;
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('pointerdown', unlockSpeechOnFirstGesture, { once: true, passive: true });
      document.addEventListener('keydown', unlockSpeechOnFirstGesture, { once: true, passive: true });
    }
  }
}

export function isAnnouncerEnabled() {
  return announcerEnabled;
}

export function getVoiceDiagnostics() {
  const voices = getAvailableVoices();
  return {
    supported: isSpeechSupported(),
    voiceCount: voices.length,
    selectedVoice: preferredVoice?.name || null
  };
}

export function toggleAnnouncer() {
  if (!isSpeechSupported()) return { enabled: false, supported: false, voiceCount: 0 };
  announcerEnabled = !announcerEnabled;
  try {
    localStorage.setItem(STORAGE_KEY, announcerEnabled ? '1' : '0');
  } catch (_) {}
  const voices = getAvailableVoices();
  if (announcerEnabled) {
    gestureUnlocked = true;
    badVoiceURIs.clear();
    loadPreferredVoice();
    if (voices.length === 0) {
      notifyMissingVoicesOnce(true);
    }
    speakNow('Auctioneer voice live!', true, { verifyStart: true });
  } else {
    stopAnnouncer();
  }
  return { enabled: announcerEnabled, supported: true, voiceCount: voices.length };
}

export function stopAnnouncer() {
  if (speakTimer) {
    clearTimeout(speakTimer);
    speakTimer = null;
  }
  if (startWatchdogTimer) {
    clearTimeout(startWatchdogTimer);
    startWatchdogTimer = null;
  }
  activeUtterance = null;
  if (!isSpeechSupported()) return;
  try {
    window.speechSynthesis.cancel();
  } catch (_) {}
}

export function formatSpokenPrice(lakhs) {
  if (lakhs == null || Number.isNaN(lakhs)) return '';
  if (lakhs >= 100) {
    const cr = Number((lakhs / 100).toFixed(2));
    return `${cr} crore`;
  }
  return `${Math.round(lakhs)} lakh`;
}

function teamSpeech(teamId) {
  return TEAM_SPOKEN_NAMES[teamId] || teamId || 'a franchise';
}

export function speakNow(text, force = false, { verifyStart = false, retryLocal = false, fallbackTone = null } = {}) {
  if (!text || !isSpeechSupported()) return;
  if (!announcerEnabled && !force) return;
  // Echo-guard: never speak out loud when user's voice-chat microphone is live
  if (!force && micActiveChecker()) return;

  const voices = getAvailableVoices();
  if (voices.length === 0) {
    if (fallbackTone && typeof tonePlayer === 'function') {
      tonePlayer(fallbackTone.freq, fallbackTone.dur || 0.08, fallbackTone.type || 'sine');
    }
    if (verifyStart) notifyMissingVoicesOnce(true);
    return;
  }

  const synth = window.speechSynthesis;
  if (speakTimer) {
    clearTimeout(speakTimer);
    speakTimer = null;
  }
  if (startWatchdogTimer) {
    clearTimeout(startWatchdogTimer);
    startWatchdogTimer = null;
  }

  const doSpeak = () => {
    try {
      if (synth.paused) synth.resume();
      const utter = new SpeechSynthesisUtterance(text);
      const voice = retryLocal ? loadPreferredVoice(true) : (preferredVoice || loadPreferredVoice(false));
      if (voice) utter.voice = voice;
      utter.lang = voice?.lang || 'en-IN';
      utter.rate = 1.06;
      utter.pitch = 1.02;
      utter.volume = 1.0;

      let started = false;
      utter.onstart = () => {
        started = true;
        if (startWatchdogTimer) {
          clearTimeout(startWatchdogTimer);
          startWatchdogTimer = null;
        }
      };
      utter.onend = () => {
        if (activeUtterance === utter) activeUtterance = null;
      };
      utter.onerror = (ev) => {
        if (activeUtterance === utter) activeUtterance = null;
        if (startWatchdogTimer) {
          clearTimeout(startWatchdogTimer);
          startWatchdogTimer = null;
        }
        // Ignore expected 'interrupted'/'canceled' when a newer announcement preempts
        if (ev?.error === 'interrupted' || ev?.error === 'canceled') return;
        if (voice?.voiceURI) badVoiceURIs.add(voice.voiceURI);
        if (!retryLocal) {
          preferredVoice = null;
          speakNow(text, force, { verifyStart: false, retryLocal: true, fallbackTone });
        } else if (verifyStart) {
          notifyMissingVoicesOnce(true);
        }
      };

      activeUtterance = utter;
      synth.speak(utter);

      // Watchdog: if Chromium silently drops speech on Linux without firing onstart/onerror
      if (verifyStart) {
        startWatchdogTimer = setTimeout(() => {
          startWatchdogTimer = null;
          if (!started && activeUtterance === utter) {
            if (voice?.voiceURI) badVoiceURIs.add(voice.voiceURI);
            preferredVoice = null;
            if (!retryLocal && getAvailableVoices().some((v) => v.localService && !badVoiceURIs.has(v.voiceURI))) {
              speakNow(text, force, { verifyStart: true, retryLocal: true, fallbackTone });
            } else {
              notifyMissingVoicesOnce(true);
            }
          }
        }, 900);
      }
    } catch (_) {}
  };

  try {
    if (synth.speaking || synth.pending) {
      synth.cancel();
      // Small delay prevents Chromium/Linux bug where speak() right after cancel() is dropped
      speakTimer = setTimeout(() => {
        speakTimer = null;
        doSpeak();
      }, 35);
    } else {
      doSpeak();
    }
  } catch (_) {}
}

export function announceNewLot(player) {
  if (!player) return;
  lastSpokenGoingKey = '';
  lastBidSpokenAt = 0;
  speakNow(`Next up, ${player.name}. Base price ${formatSpokenPrice(player.activeBasePrice)}.`, false, {
    fallbackTone: { freq: 520, dur: 0.08, type: 'triangle' }
  });
}

export function announceBid({ player, teamId, amount, bidHistory = [] }) {
  if (!player || !teamId) return;
  const priceStr = formatSpokenPrice(amount);
  const count = bidHistory.length;
  const prevAmt = bidHistory[1]?.amount || 0;
  const now = Date.now();

  if (count === 1) {
    lastBidSpokenAt = now;
    speakNow(`${teamSpeech(teamId)} opens at ${priceStr}.`);
  } else if (amount >= 2000 && prevAmt < 2000) {
    lastBidSpokenAt = now;
    speakNow(`Massive! Twenty crore crossed! ${teamSpeech(teamId)} at ${priceStr}!`);
  } else if (amount >= 1500 && prevAmt < 1500) {
    lastBidSpokenAt = now;
    speakNow(`Blockbuster! Fifteen crore crossed! ${teamSpeech(teamId)} leads at ${priceStr}!`);
  } else if (amount >= 1000 && prevAmt < 1000) {
    lastBidSpokenAt = now;
    speakNow(`Ten crore crossed! ${teamSpeech(teamId)} at ${priceStr}!`);
  } else if (amount >= 500 && prevAmt < 500) {
    lastBidSpokenAt = now;
    speakNow(`Five crore reached by ${teamSpeech(teamId)}!`);
  } else if (now - lastBidSpokenAt >= 2400) {
    lastBidSpokenAt = now;
    speakNow(`${teamSpeech(teamId)}, ${priceStr}.`);
  }
}

export function announceCountdown({ phase, playerId, currentBid, highestBidderId, secondsLeft }) {
  if (phase !== 'live' || !playerId || !highestBidderId) return;
  if (secondsLeft !== 3 && secondsLeft !== 1) return;
  const key = `${playerId}:${currentBid}:${secondsLeft}`;
  if (lastSpokenGoingKey === key) return;
  lastSpokenGoingKey = key;
  speakNow(secondsLeft === 3 ? 'Going once!' : 'Going twice!', false, {
    fallbackTone: { freq: secondsLeft === 3 ? 660 : 780, dur: 0.06, type: 'sine' }
  });
}

export function announceRtmOffer(rtmOffer) {
  if (!rtmOffer || !rtmOffer.player) return;
  speakNow(`Right to Match alert for ${teamSpeech(rtmOffer.rtmTeamId)} at ${formatSpokenPrice(rtmOffer.price)}!`, false, {
    fallbackTone: { freq: 740, dur: 0.12, type: 'triangle' }
  });
}

export function announceOutcome(outcome) {
  if (!outcome) return;
  lastSpokenGoingKey = '';
  lastBidSpokenAt = 0;
  if (outcome.type === 'RTM') {
    speakNow(`RTM executed! ${teamSpeech(outcome.teamId)} reclaims ${outcome.playerName} for ${formatSpokenPrice(outcome.price)}!`);
  } else if (outcome.type === 'SOLD') {
    speakNow(`Sold! ${outcome.playerName} goes to ${teamSpeech(outcome.teamId)} for ${formatSpokenPrice(outcome.price)}!`);
  } else if (outcome.type === 'UNSOLD') {
    speakNow(`${outcome.playerName} goes unsold.`);
  }
}

export function announceTrade(trade) {
  if (!trade) return;
  speakNow(`Trade complete! ${teamSpeech(trade.fromTeamId)} swaps ${trade.offerPlayerName} with ${teamSpeech(trade.toTeamId)} for ${trade.requestPlayerName}.`);
}
