// Pump.fun 6H Paper Sprint (Dec 25) — deterministic momentum bot.
// Fresh build for u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.
// Node standard library only; own NDJSON wire for agent-fun/replay/v2.
//
// Idea: pump.fun momentum usually mean-reverts after a vertical move, so
// this bot only chases *early, broad* strength: price rising over two
// horizons, buys dominating recent volume, several distinct buyers, and
// enough real SOL reserve that a >=0.01 SOL order fits under the harness
// cap of 1% of real reserve. Positions are deliberately small (probes
// 0.015 SOL, strong signals 0.03 SOL against 10 SOL capital, at most
// 5 open), exits are mechanical (take-profit / trailing / stop / time),
// and a pacing rule lowers the entry bar into small "probe" trades when
// the count of distinct round trips falls behind the pace needed for the
// >=20-coin guardrail. Everything is a pure function of the event stream:
// no clock, no randomness, no network, sorted tie-breaks everywhere.

type MintState = {
  mint: string;
  firstSlot: number;
  lastSlot: number;
  trades: number;
  price: number; // lamports per raw token unit (virtual quote / virtual token)
  realSol: number;
  completed: boolean;
  samples: Array<{ slot: number; price: number }>;
  recent: Array<{ slot: number; buy: boolean; sol: number; user: string }>;
  entries: number;
  cooldownUntil: number;
};

type HeldMeta = {
  entrySlot: number;
  peakRatio: number;
  sellPendingSince: number; // -1 when no sell is in flight
};

const LAMPORTS = 1_000_000_000;
const MAX_OPEN = 5;
const MAX_ORDERS_PER_BATCH = 8;
const GUARDRAIL_MIN_ROUND_TRIP_SOL = 0.01; // counted round trips must be >= this
const MIN_BUY_SOL = 0.013; // keep margin above the guardrail minimum above
const PROBE_SOL = 0.015;
const MEDIUM_SOL = 0.02;
const STRONG_SOL = 0.03;
const MIN_SLOTS_BETWEEN_BUYS = 5000; // spread entries across the window; 8000 tested worse and thinner on coins
const RESERVE_FRACTION = 0.0075; // under the 100 bps (1%) order cap
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 800;
// Revision after first grade-local: 95 round trips paid ~0.088 SOL in fees
// for a -0.118 SOL result. Turnover is the enemy at ~2.5% round-trip fees,
// so exits bank gains earlier and entries (below) got much pickier.
const TAKE_PROFIT = 0.2;
const TRAIL_ARM = 0.08;
const TRAIL_GIVEBACK = 0.05;
const STOP_LOSS = -0.06;
const SOFT_TIME_SLOTS = 2000;
const HARD_TIME_SLOTS = 5000;
const MAX_TOTAL_ENTRIES = 30; // guardrail is 20 coins; extra turnover only pays fees
const REENTRY_COOLDOWN_SLOTS = 8000;
const PENDING_TIMEOUT_SLOTS = 150;

const mints = new Map<string, MintState>();
const held = new Map<string, HeldMeta>();
const pendingBuys = new Map<string, { mint: string; slot: number }>(); // client_id -> order
const pendingBuyMints = new Set<string>();
const buyQuoteByMint = new Map<string, number>(); // filled buy lamports, latest
const roundTripped = new Set<string>(); // mints with a >=0.01 SOL round trip
let orderCounter = 0;
let totalEntries = 0;
let lastBuySlot = -1_000_000;
let firstSlot = -1;
let cashLamports = 10 * LAMPORTS;

function num(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
}

function stateFor(mint: string, slot: number): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = {
      mint,
      firstSlot: slot,
      lastSlot: slot,
      trades: 0,
      price: 0,
      realSol: 0,
      completed: false,
      samples: [],
      recent: [],
      entries: 0,
      cooldownUntil: 0,
    };
    mints.set(mint, s);
  }
  return s;
}

// Price change versus the sample closest to `slotsAgo` in the past.
// Returns null when history is too short to say anything honest.
function momentum(s: MintState, slot: number, slotsAgo: number): number | null {
  if (s.price <= 0 || s.samples.length < 3) return null;
  const target = slot - slotsAgo;
  let best: { slot: number; price: number } | null = null;
  for (const p of s.samples) {
    if (p.slot <= target && (best === null || p.slot > best.slot)) best = p;
  }
  if (best === null || best.price <= 0) {
    // Fall back to the oldest sample only if it is meaningfully old.
    const oldest = s.samples[0];
    if (slot - oldest.slot < slotsAgo / 2 || oldest.price <= 0) return null;
    best = oldest;
  }
  return s.price / best.price - 1;
}

function recentStats(s: MintState, slot: number, windowSlots: number) {
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  const buyers = new Set<string>();
  for (const r of s.recent) {
    if (slot - r.slot > windowSlots) continue;
    trades++;
    if (r.buy) {
      buySol += r.sol;
      buyers.add(r.user);
    } else {
      sellSol += r.sol;
    }
  }
  const total = buySol + sellSol;
  return {
    trades,
    buySol,
    sellSol,
    buyRatio: total > 0 ? buySol / total : 0,
    distinctBuyers: buyers.size,
  };
}

// How many distinct round trips we want banked by now. The window is
// roughly a day of slots; aim to clear the 20-coin bar with margin well
// before the end, then stop forcing probes.
function desiredRoundTrips(elapsedSlots: number): number {
  return Math.min(24, 3 + Math.floor(elapsedSlots / 11000));
}

function distinctInFlight(positions: Set<string>): number {
  const s = new Set<string>(roundTripped);
  for (const m of positions) if ((buyQuoteByMint.get(m) ?? 0) >= GUARDRAIL_MIN_ROUND_TRIP_SOL * LAMPORTS) s.add(m);
  for (const m of pendingBuyMints) if (!roundTripped.has(m)) s.add(m);
  return s.size;
}

type Candidate = { s: MintState; score: number; sizeSol: number; probe: boolean };

function evaluate(s: MintState, slot: number, behindPace: boolean, urgent: boolean): Candidate | null {
  if (s.completed || s.price <= 0) return null;
  if (slot < s.cooldownUntil) return null;
  if (s.entries >= 2) return null;
  if (slot - s.lastSlot > 400) return null; // stale tape
  if (s.realSol < 1.6 || s.realSol > 84) return null; // order cap + graduation zone
  if (s.trades < 10) return null;

  const momShort = momentum(s, slot, 250);
  const momMed = momentum(s, slot, 1500);
  if (momShort === null || momMed === null) return null;
  const stats = recentStats(s, slot, 1500);
  if (stats.trades < 6) return null;

  // Revision 3: dip-buying was worse (-0.060 SOL, 56 round trips), so back
  // to chasing early strength — but with a hard cap on total entries and
  // winners allowed to run (trailing exit), since per-trade edge is thin
  // and fee drag scales with turnover.
  const strong =
    s.realSol >= 2.5 &&
    stats.buyRatio >= 0.68 &&
    stats.distinctBuyers >= 6 &&
    stats.buySol >= 1.0 &&
    momShort >= 0.04 &&
    momShort <= 0.25 &&
    momMed >= 0.08 &&
    momMed <= 0.6;
  // Medium signals only trade when behind guardrail pace; otherwise the
  // fee drag of marginal entries outweighs their edge.
  const medium =
    behindPace &&
    stats.buyRatio >= 0.62 &&
    stats.distinctBuyers >= 5 &&
    stats.buySol >= 0.6 &&
    momShort >= 0.025 &&
    momShort <= 0.25 &&
    momMed >= 0.05 &&
    momMed <= 0.6;
  const probe =
    behindPace &&
    stats.buyRatio >= 0.54 &&
    stats.distinctBuyers >= 3 &&
    momShort >= -0.01 &&
    momShort <= 0.25 &&
    momMed >= 0.0 &&
    momMed <= 0.7;
  const urgentProbe =
    urgent &&
    stats.buyRatio >= 0.5 &&
    stats.distinctBuyers >= 2 &&
    momShort >= -0.04 &&
    momShort <= 0.3;

  let sizeSol = 0;
  let isProbe = false;
  if (strong) sizeSol = STRONG_SOL;
  else if (medium) sizeSol = MEDIUM_SOL;
  else if (probe || urgentProbe) {
    sizeSol = PROBE_SOL;
    isProbe = true;
  } else return null;

  // Prefer fresh coins until the guardrail is comfortably cleared.
  const freshBonus = roundTripped.has(s.mint) ? 0 : 0.5;
  const score =
    stats.buyRatio * 2 +
    Math.min(momMed, 0.6) +
    Math.min(stats.distinctBuyers, 12) / 24 +
    Math.min(stats.buySol, 4) / 8 +
    freshBonus -
    Math.max(0, momShort - 0.18); // penalise chasing a vertical candle
  return { s, score, sizeSol, probe: isProbe };
}

function nextClientId(kind: string): string {
  orderCounter++;
  return `p25b-${kind}-${orderCounter}`;
}

function handleBatch(msg: any): any {
  const seq = msg.seq;
  const slot = num(msg.slot);
  if (firstSlot < 0) firstSlot = slot;
  const elapsed = slot - firstSlot;
  const orders: any[] = [];
  const touched = new Set<string>();

  // --- ingest events -------------------------------------------------
  for (const e of msg.events ?? []) {
    if (!e || typeof e.mint !== "string") continue;
    const s = stateFor(e.mint, slot);
    s.lastSlot = slot;
    touched.add(e.mint);
    if (e.event === "CompleteEvent") {
      s.completed = true;
      continue;
    }
    if (e.event !== "TradeEvent") continue;
    const vq = num(e.virtual_quote_reserves ?? e.virtual_sol_reserves);
    const vt = num(e.virtual_token_reserves);
    const rq = num(e.real_quote_reserves ?? e.real_sol_reserves);
    if (vt > 0 && vq > 0) s.price = vq / vt;
    s.realSol = rq / LAMPORTS;
    s.trades++;
    if (s.price > 0) {
      const last = s.samples[s.samples.length - 1];
      if (!last || slot - last.slot >= 25 || Math.abs(s.price / last.price - 1) > 0.02) {
        s.samples.push({ slot, price: s.price });
        if (s.samples.length > 120) s.samples.splice(0, s.samples.length - 120);
      }
    }
    s.recent.push({
      slot,
      buy: e.is_buy === true,
      sol: num(e.sol_amount) / LAMPORTS,
      user: typeof e.user === "string" ? e.user : "",
    });
    if (s.recent.length > 80) s.recent.splice(0, s.recent.length - 80);
  }

  // --- marks refresh prices for held / known mints -------------------
  for (const m of msg.marks ?? []) {
    if (!m || typeof m.mint !== "string") continue;
    const s = mints.get(m.mint);
    if (!s) continue;
    const vq = num(m.virtual_quote_reserves);
    const vt = num(m.virtual_token_reserves);
    if (vt > 0 && vq > 0) s.price = vq / vt;
    s.realSol = num(m.real_quote_reserves) / LAMPORTS;
  }

  // --- fills ----------------------------------------------------------
  for (const f of msg.fills ?? []) {
    if (!f) continue;
    const cid = typeof f.client_id === "string" ? f.client_id : "";
    if (pendingBuys.has(cid)) {
      pendingBuyMints.delete(pendingBuys.get(cid)!.mint);
      pendingBuys.delete(cid);
    }
    if (f.status === "filled" && f.side === "buy") {
      buyQuoteByMint.set(f.mint, num(f.quote_lamports));
      if (!held.has(f.mint)) {
        held.set(f.mint, { entrySlot: slot, peakRatio: 0, sellPendingSince: -1 });
      }
    }
    if (f.status === "filled" && f.side === "sell") {
      if ((buyQuoteByMint.get(f.mint) ?? 0) >= GUARDRAIL_MIN_ROUND_TRIP_SOL * LAMPORTS) roundTripped.add(f.mint);
      const s = mints.get(f.mint);
      if (s) s.cooldownUntil = slot + REENTRY_COOLDOWN_SLOTS;
    }
    if ((f.status === "rejected" || f.status === "failed") && f.side === "sell") {
      const h = held.get(f.mint);
      if (h) h.sellPendingSince = -1; // allow a retry on a later batch
    }
  }

  // --- account sync ---------------------------------------------------
  const positions = new Map<string, { token: number; cost: number }>();
  if (msg.account) {
    cashLamports = num(msg.account.cash_lamports) || cashLamports;
    for (const p of msg.account.positions ?? []) {
      positions.set(p.mint, { token: num(p.token_amount), cost: num(p.cost_lamports) });
      if (!held.has(p.mint)) {
        held.set(p.mint, { entrySlot: slot, peakRatio: 0, sellPendingSince: -1 });
      }
    }
  }
  for (const mint of [...held.keys()]) {
    if (!positions.has(mint) && !pendingBuyMints.has(mint)) held.delete(mint);
  }
  // Expire stale pending buys so a lost fill cannot block a slot forever.
  for (const [cid, p] of [...pendingBuys.entries()]) {
    if (slot - p.slot > PENDING_TIMEOUT_SLOTS) {
      pendingBuys.delete(cid);
      pendingBuyMints.delete(p.mint);
    }
  }

  // --- exits first ----------------------------------------------------
  for (const mint of [...positions.keys()].sort()) {
    if (orders.length >= MAX_ORDERS_PER_BATCH) break;
    const pos = positions.get(mint)!;
    const h = held.get(mint)!;
    if (h.sellPendingSince >= 0 && slot - h.sellPendingSince <= PENDING_TIMEOUT_SLOTS) continue;
    h.sellPendingSince = -1;
    const s = mints.get(mint);
    const entryPrice = pos.token > 0 ? pos.cost / pos.token : 0;
    const ratio = s && entryPrice > 0 && s.price > 0 ? s.price / entryPrice - 1 : 0;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const heldSlots = slot - h.entrySlot;
    let sell = false;
    if (s?.completed) sell = true;
    else if (ratio >= TAKE_PROFIT) sell = true;
    else if (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio - TRAIL_GIVEBACK) sell = true;
    else if (ratio <= STOP_LOSS) sell = true;
    else if (heldSlots >= HARD_TIME_SLOTS) sell = true;
    else if (heldSlots >= SOFT_TIME_SLOTS && ratio < 0.04) sell = true;
    else if (s && heldSlots >= 250 && ratio > -0.02) {
      const st = recentStats(s, slot, 600);
      if (st.trades >= 6 && st.buyRatio <= 0.35) sell = true; // tape flipped
    }
    else if (s && s.realSol > 0 && s.realSol < 0.7) sell = true; // liquidity leaving
    if (!sell) continue;
    h.sellPendingSince = slot;
    orders.push({
      side: "sell",
      client_id: nextClientId("s"),
      mint,
      token_amount: String(Math.floor(pos.token)),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  }

  // --- entries ---------------------------------------------------------
  const openCount = positions.size + pendingBuyMints.size;
  const behindPace = distinctInFlight(new Set(positions.keys())) < desiredRoundTrips(elapsed);
  const urgent = elapsed > 160_000 && distinctInFlight(new Set(positions.keys())) < 24;
  const entryCapReached =
    (totalEntries >= MAX_TOTAL_ENTRIES && !(urgent && roundTripped.size < 20)) ||
    (!urgent && slot - lastBuySlot < MIN_SLOTS_BETWEEN_BUYS);
  if (!entryCapReached && openCount < MAX_OPEN && orders.length < MAX_ORDERS_PER_BATCH) {
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (positions.has(mint) || pendingBuyMints.has(mint)) continue;
      const s = mints.get(mint);
      if (!s) continue;
      const c = evaluate(s, slot, behindPace, urgent);
      if (c) candidates.push(c);
    }
    candidates.sort((a, b) => b.score - a.score || (a.s.mint < b.s.mint ? -1 : 1));
    let slotsFree = MAX_OPEN - openCount;
    for (const c of candidates) {
      if (slotsFree <= 0 || orders.length >= MAX_ORDERS_PER_BATCH) break;
      const capSol = c.s.realSol * RESERVE_FRACTION;
      const sizeSol = Math.min(c.sizeSol, capSol, (cashLamports / LAMPORTS) * 0.02);
      if (sizeSol < MIN_BUY_SOL) continue;
      const quote = Math.floor(sizeSol * LAMPORTS);
      const cid = nextClientId("b");
      pendingBuys.set(cid, { mint: c.s.mint, slot });
      pendingBuyMints.add(c.s.mint);
      c.s.entries++;
      totalEntries++;
      lastBuySlot = slot;
      cashLamports -= quote;
      slotsFree--;
      orders.push({
        side: "buy",
        client_id: cid,
        mint: c.s.mint,
        quote_lamports: String(quote),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }

  // Bound memory: drop long-dead mints that we neither hold nor traded.
  if (mints.size > 5000) {
    for (const [mint, s] of mints) {
      if (mints.size <= 4000) break;
      if (slot - s.lastSlot > 60_000 && !positions.has(mint) && !roundTripped.has(mint)) {
        mints.delete(mint);
      }
    }
  }

  return { type: "reply", seq, orders };
}

// --- NDJSON wire: one reply per batch, echoing seq ---------------------
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx: number;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg && msg.type === "batch") {
      process.stdout.write(JSON.stringify(handleBatch(msg)) + "\n");
    }
    // hello / done need no reply.
  }
});
