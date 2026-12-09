// =========================================================
// IPL 2026 Official-Style Rule Engine
// =========================================================

export const MIN_SQUAD_SIZE = 18;
export const MAX_SQUAD_SIZE = 25;
export const MAX_OVERSEAS = 8;
export const MIN_BASE_PRICE_LAKHS = 30;
export const MAX_PRE_AUCTION_RETENTIONS = 3;
export const MAX_TOTAL_RETENTIONS_MODE2 = 5;
export const MIN_CUSTOM_PURSE_CR = 10;
export const MAX_CUSTOM_PURSE_CR = 200;

export function clampCustomPurseLakhs(croresInput) {
  const num = Number(croresInput);
  if (!Number.isFinite(num)) return 12500;
  const clampedCr = Math.min(MAX_CUSTOM_PURSE_CR, Math.max(MIN_CUSTOM_PURSE_CR, num));
  return Math.round(clampedCr * 100);
}

export function formatPrice(lakhs) {
  if (lakhs == null || Number.isNaN(lakhs)) return '—';
  if (lakhs >= 100) {
    const cr = (lakhs / 100).toFixed(2).replace(/\.00$/, '');
    return `₹${cr} Cr`;
  }
  return `₹${Math.round(lakhs)} L`;
}

// IPL-style bid increment ladder (in Lakhs)
export function getNextBidAmount(currentBid, basePrice, hasBidder) {
  if (!hasBidder) return basePrice;
  if (currentBid < 50) return currentBid + 5;    // ₹30 L – ₹50 L: +₹5 L
  if (currentBid < 100) return currentBid + 10;  // ₹50 L – ₹1 Cr: +₹10 L
  if (currentBid < 200) return currentBid + 25;  // ₹1 Cr – ₹2 Cr: +₹25 L
  if (currentBid < 500) return currentBid + 50;  // ₹2 Cr – ₹5 Cr: +₹50 L
  return currentBid + 100;                       // ₹5 Cr+: +₹1 Cr
}

// User's custom Mode 3 formula: map retention cost / previous salary to mini-auction base price
export function computeMiniAuctionBasePrice(player) {
  const refPrice = player.retentionCostLakhs ?? player.previousSalaryLakhs;
  if (refPrice == null) {
    return player.officialBasePriceLakhs || MIN_BASE_PRICE_LAKHS;
  }
  if (refPrice <= 200) return 30;
  if (refPrice <= 400) return 50;
  if (refPrice <= 500) return 75;
  if (refPrice <= 1000) return 100;
  if (refPrice <= 1300) return 150;
  return 200;
}

// Mode 2 retention cost: actual verified price when available, otherwise clean fallback slab
export function getEffectiveRetentionCost(player) {
  if (player.retentionCostLakhs != null) {
    return { amount: player.retentionCostLakhs, estimated: false };
  }
  return {
    amount: player.capped ? 1100 : 400,
    estimated: true
  };
}

export function getEffectiveSquadSize(team) {
  return (team.squad?.length || 0) + (team.baseSquadOffset || 0);
}

export function getOverseasCount(team) {
  return (team.squad || []).filter((item) => item.player.overseas).length + (team.baseOverseasOffset || 0);
}

export function getMinReserveNeeded(squadSizeAfterPurchase) {
  const remainingRequiredSlots = Math.max(0, MIN_SQUAD_SIZE - squadSizeAfterPurchase);
  return remainingRequiredSlots * MIN_BASE_PRICE_LAKHS;
}

export function getRemainingRtmCards(team) {
  const usedTotal = (team.preAuctionRetentions || 0) + (team.rtmsUsed || 0);
  return Math.max(0, MAX_TOTAL_RETENTIONS_MODE2 - usedTotal);
}

/**
 * Validates whether `team` is legally allowed to bid `bidAmount` for `player`.
 * Enforces: max 25 squad, max 8 overseas, purse check, and reserve-purse protection for min 18 players.
 */
export function validateBid(team, player, bidAmount) {
  if (!team || !player) {
    return { allowed: false, reason: 'Invalid team or player.' };
  }
  if (getEffectiveSquadSize(team) >= MAX_SQUAD_SIZE) {
    return { allowed: false, reason: `${team.id} squad is full (${MAX_SQUAD_SIZE}/${MAX_SQUAD_SIZE}).` };
  }
  if (player.overseas && getOverseasCount(team) >= MAX_OVERSEAS) {
    return { allowed: false, reason: `${team.id} reached max ${MAX_OVERSEAS} overseas players.` };
  }
  if (team.purse < bidAmount) {
    return { allowed: false, reason: `${team.id} has only ${formatPrice(team.purse)} left.` };
  }
  const reserveNeeded = getMinReserveNeeded(getEffectiveSquadSize(team) + 1);
  const purseAfterBid = team.purse - bidAmount;
  if (purseAfterBid < reserveNeeded) {
    return {
      allowed: false,
      reason: `${team.id} must keep ${formatPrice(reserveNeeded)} reserved to reach ${MIN_SQUAD_SIZE} players.`
    };
  }
  return { allowed: true, reason: '' };
}
/**
 * Computes the maximum safe bid (in Lakhs) that `team` can place on `player`
 * without violating the 18-player minimum squad ₹30L reserve guard.
 */
export function getMaxSafeBid(team, player) {
  if (!team || !player) return { allowed: false, maxBid: 0, reserveNeeded: 0, reason: 'Invalid team' };
  if (getEffectiveSquadSize(team) >= MAX_SQUAD_SIZE) {
    return { allowed: false, maxBid: 0, reserveNeeded: 0, reason: 'Squad full (25/25)' };
  }
  if (player.overseas && getOverseasCount(team) >= MAX_OVERSEAS) {
    return { allowed: false, maxBid: 0, reserveNeeded: 0, reason: 'Max 8 OS reached' };
  }
  const reserveNeeded = getMinReserveNeeded(getEffectiveSquadSize(team) + 1);
  const maxBid = Math.max(0, (team.purse || 0) - reserveNeeded);
  const base = player.activeBasePrice || player.officialBasePriceLakhs || MIN_BASE_PRICE_LAKHS;
  return {
    allowed: maxBid >= base,
    maxBid,
    reserveNeeded,
    reason: maxBid < base ? `Need ${formatPrice(reserveNeeded)} reserve` : ''
  };
}



// =========================================================
// IPL Auction Sets (Marquee, Capped by Role, Uncapped by Role)
// =========================================================
export const AUCTION_SETS = [
  { id: 'MARQUEE',       order: 1, label: 'Marquee Players',       short: 'Marquee' },
  { id: 'CAPPED_BAT',    order: 2, label: 'Capped Batters',        short: 'Capped BAT' },
  { id: 'CAPPED_WK',     order: 3, label: 'Capped Wicketkeepers',  short: 'Capped WK' },
  { id: 'CAPPED_AR',     order: 4, label: 'Capped All-Rounders',   short: 'Capped AR' },
  { id: 'CAPPED_BOWL',   order: 5, label: 'Capped Bowlers',        short: 'Capped BOWL' },
  { id: 'UNCAPPED_BAT',  order: 6, label: 'Uncapped Batters',      short: 'Uncapped BAT' },
  { id: 'UNCAPPED_WK',   order: 7, label: 'Uncapped Wicketkeepers',short: 'Uncapped WK' },
  { id: 'UNCAPPED_AR',   order: 8, label: 'Uncapped All-Rounders', short: 'Uncapped AR' },
  { id: 'UNCAPPED_BOWL', order: 9, label: 'Uncapped Bowlers',      short: 'Uncapped BOWL' }
];

const MARQUEE_NAMES = new Set([
  // Top IPL 2026 Auction Pool Marquee Stars
  'Cameron Green', 'Venkatesh Iyer', 'Matheesha Pathirana', 'Ravi Bishnoi',
  'Liam Livingstone', 'David Miller', 'Jake Fraser-McGurk', 'Anrich Nortje',
  'Wanindu Hasaranga', 'Devon Conway', 'Josh Inglis', 'Quinton de Kock',
  'Steve Smith', 'Jason Holder', 'Daryl Mitchell', 'Maheesh Theekshana',
  // Top Retained Marquee Stars (for Mode 1 Fresh & Mode 2 Retention+RTM)
  'Virat Kohli', 'Jasprit Bumrah', 'Rohit Sharma', 'Suryakumar Yadav',
  'Hardik Pandya', 'MS Dhoni', 'Sanju Samson', 'Ruturaj Gaikwad',
  'Rishabh Pant', 'Shreyas Iyer', 'KL Rahul', 'Shubman Gill',
  'Rashid Khan', 'Jos Buttler', 'Kagiso Rabada', 'Sunil Narine',
  'Rinku Singh', 'Varun Chakaravarthy', 'Yashasvi Jaiswal', 'Ravindra Jadeja',
  'Jofra Archer', 'Heinrich Klaasen', 'Pat Cummins', 'Travis Head',
  'Nicholas Pooran', 'Mitchell Starc', 'Trent Boult', 'Arshdeep Singh',
  'Yuzvendra Chahal', 'Axar Patel', 'Kuldeep Yadav', 'Josh Hazlewood',
  'Phil Salt', 'Mohammed Shami', 'Mohammed Siraj', 'Mitchell Marsh'
]);

export function getAuctionSetId(player) {
  if (player.capped && MARQUEE_NAMES.has(player.name)) {
    return 'MARQUEE';
  }
  const prefix = player.capped ? 'CAPPED' : 'UNCAPPED';
  const role = ['BAT', 'WK', 'AR', 'BOWL'].includes(player.role) ? player.role : 'BAT';
  return `${prefix}_${role}`;
}

export function getAuctionSetMeta(setId) {
  return AUCTION_SETS.find((s) => s.id === setId) || AUCTION_SETS[0];
}

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function sortPoolByAuctionSets(pool) {
  const buckets = new Map(AUCTION_SETS.map((s) => [s.id, []]));
  for (const p of pool) {
    const setId = p.auctionSet || getAuctionSetId(p);
    if (!buckets.has(setId)) buckets.set(setId, []);
    buckets.get(setId).push(p);
  }
  const ordered = [];
  for (const s of AUCTION_SETS) {
    ordered.push(...shuffleInPlace(buckets.get(s.id) || []));
  }
  return ordered;
}
