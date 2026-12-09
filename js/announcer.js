// =========================================================
// Live IPL Auctioneer Voice Announcer (Web Speech API — ₹0 Free)
// - Natural Indian currency pronunciation ("2 crore", "50 lakh")
// - Automatic Mic Echo-Guard (stays silent while user's Voice Mic is ON)
// - Chromium/Linux/Mobile safe: debounced cancel->speak + resume() + GC pin
// =========================================================

const STORAGE_KEY = 'ipl26_announcer_enabled';

let announcerEnabled = true;
let micActiveChecker = () => false;
let preferredVoice = null;
let lastSpokenGoingKey = '';
let speakTimer = null;
let activeUtterance = null; // Pin reference to prevent Chrome GC cutoff
let gestureUnlocked = false;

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

function loadPreferredVoice() {
  if (!isSpeechSupported()) return null;
  const voices = window.speechSynthesis.getVoices() || [];
  if (voices.length === 0) return null;
  preferredVoice =
    voices.find((v) => /^en-IN/i.test(v.lang)) ||
    voices.find((v) => /^en-GB/i.test(v.lang)) ||
    voices.find((v) => /^en/i.test(v.lang)) ||
    voices[0];
  return preferredVoice;
}

function unlockSpeechOnFirstGesture() {
  if (gestureUnlocked || !isSpeechSupported()) return;
  gestureUnlocked = true;
  try {
    loadPreferredVoice();
    window.speechSynthesis.resume();
  } catch (_) {}
}

export function initAnnouncer({ isMicOnFn } = {}) {
  if (typeof isMicOnFn === 'function') micActiveChecker = isMicOnFn;
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    // Default ON unless user explicitly turned it OFF ('0')
    announcerEnabled = saved !== '0';
  } catch (_) {
    announcerEnabled = true;
  }
  if (isSpeechSupported()) {
    loadPreferredVoice();
    window.speechSynthesis.onvoiceschanged = () => loadPreferredVoice();
    if (typeof document !== 'undefined') {
      document.addEventListener('pointerdown', unlockSpeechOnFirstGesture, { once: true, passive: true });
      document.addEventListener('keydown', unlockSpeechOnFirstGesture, { once: true, passive: true });
    }
  }
}

export function isAnnouncerEnabled() {
  return announcerEnabled;
}

export function toggleAnnouncer() {
  if (!isSpeechSupported()) return { enabled: false, supported: false };
  announcerEnabled = !announcerEnabled;
  try {
    localStorage.setItem(STORAGE_KEY, announcerEnabled ? '1' : '0');
  } catch (_) {}
  if (announcerEnabled) {
    gestureUnlocked = true;
    loadPreferredVoice();
    speakNow('Auctioneer voice live!', true);
  } else {
    stopAnnouncer();
  }
  return { enabled: announcerEnabled, supported: true };
}

export function stopAnnouncer() {
  if (speakTimer) {
    clearTimeout(speakTimer);
    speakTimer = null;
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

export function speakNow(text, force = false) {
  if (!text || !isSpeechSupported()) return;
  if (!announcerEnabled && !force) return;
  // Echo-guard: never speak out loud when user's voice-chat microphone is live
  if (!force && micActiveChecker()) return;

  const synth = window.speechSynthesis;
  if (speakTimer) {
    clearTimeout(speakTimer);
    speakTimer = null;
  }

  const doSpeak = () => {
    try {
      if (synth.paused) synth.resume();
      const utter = new SpeechSynthesisUtterance(text);
      const voice = preferredVoice || loadPreferredVoice();
      if (voice) utter.voice = voice;
      utter.lang = voice?.lang || 'en-IN';
      utter.rate = 1.06;
      utter.pitch = 1.02;
      utter.volume = 0.94;
      utter.onend = () => {
        if (activeUtterance === utter) activeUtterance = null;
      };
      utter.onerror = () => {
        if (activeUtterance === utter) activeUtterance = null;
      };
      activeUtterance = utter;
      synth.speak(utter);
    } catch (_) {}
  };

  try {
    if (synth.speaking || synth.pending) {
      synth.cancel();
      // Small delay prevents Chromium/Linux bug where speak() right after cancel() is dropped
      speakTimer = setTimeout(() => {
        speakTimer = null;
        doSpeak();
      }, 45);
    } else {
      doSpeak();
    }
  } catch (_) {}
}

export function announceNewLot(player) {
  if (!player) return;
  lastSpokenGoingKey = '';
  speakNow(`Next up, ${player.name}. Base price ${formatSpokenPrice(player.activeBasePrice)}.`);
}

export function announceBid({ player, teamId, amount, bidHistory = [] }) {
  if (!player || !teamId) return;
  const priceStr = formatSpokenPrice(amount);
  const count = bidHistory.length;
  if (count === 1) {
    speakNow(`${teamSpeech(teamId)} opens at ${priceStr}.`);
  } else if (amount === 1500 || (amount > 1500 && bidHistory[1] && bidHistory[1].amount < 1500)) {
    speakNow(`Blockbuster! Fifteen crore crossed! ${teamSpeech(teamId)} leads at ${priceStr}!`);
  } else if (amount === 1000 || (amount > 1000 && bidHistory[1] && bidHistory[1].amount < 1000)) {
    speakNow(`Ten crore crossed! ${teamSpeech(teamId)} at ${priceStr}!`);
  } else if (amount === 500 || (amount > 500 && bidHistory[1] && bidHistory[1].amount < 500)) {
    speakNow(`Five crore reached by ${teamSpeech(teamId)}!`);
  }
}

export function announceCountdown({ phase, playerId, currentBid, highestBidderId, secondsLeft }) {
  if (phase !== 'live' || !playerId || !highestBidderId) return;
  if (secondsLeft !== 3 && secondsLeft !== 1) return;
  const key = `${playerId}:${currentBid}:${secondsLeft}`;
  if (lastSpokenGoingKey === key) return;
  lastSpokenGoingKey = key;
  speakNow(secondsLeft === 3 ? 'Going once!' : 'Going twice!');
}

export function announceRtmOffer(rtmOffer) {
  if (!rtmOffer || !rtmOffer.player) return;
  speakNow(`Right to Match alert for ${teamSpeech(rtmOffer.rtmTeamId)} at ${formatSpokenPrice(rtmOffer.price)}!`);
}

export function announceOutcome(outcome) {
  if (!outcome) return;
  lastSpokenGoingKey = '';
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
