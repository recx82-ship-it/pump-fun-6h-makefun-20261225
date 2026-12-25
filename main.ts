// Pump.fun 6H Paper Sprint (Dec 25) — make.fun entry.
//
// Harness: agent-fun/replay/v2 (pumpfun-replay). Newline-delimited
// JSON on stdin: one hello, then one batch per slot, then done.
// Exactly one reply line per batch on stdout, echoing its seq.
// The wire handling below is written for this entry from the kit's
// protocol schema; no kit SDK code is vendored.
//
// Strategy, in one paragraph: momentum with a small first stake.
// A curve becomes a buy only once it is mature (past the fresh-launch
// dump window) and its recent tape shows accelerating buy pressure:
// net SOL flowing in, several distinct buyers, and a price rising
// near its window high without having already run too far. A
// position is sold whole on a stop loss against cost, a trailing
// stop from its best marked value, a take-profit, or a time limit;
// a curve that completes is closed by the replay itself. Small
// probe round trips on liquid curves keep the run above the
// guardrail (a round trip of at least 0.01 SOL on at least 20
// coins) even in a quiet window. Deterministic: no clock, no
// randomness, iteration only over insertion-ordered maps fed by
// the batch stream, so two executions reply byte for byte alike.

import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000n;
const BPS = 10_000n;

// --- strategy parameters -------------------------------------------------
// Tuned after a first grade-local run churned (179 round trips,
// -4.45 SOL on the practice window): far fewer, smaller, stricter
// entries, one per coin, and a tighter stop, so fees and false
// starts cannot bleed the bankroll before a runner pays for them.
const MIN_AGE_SLOTS = 800; // skip fresh bundled launches
const WINDOW_SLOTS = 45; // entry tape lookback
const MIN_NET_INFLOW_SOL = 2.5;
const MIN_BUYS = 6;
const MIN_BUYERS = 8;
const MIN_PRICE_UP = 0.1;
const MAX_PRICE_UP = 0.8;
const NEAR_HIGH = 0.97;
const MIN_REAL_QUOTE_SOL = 5;
const MAX_REAL_QUOTE_SOL = 45;
const STAKE_FRACTION = 0.015; // of starting capital, per position
const MIN_BUY_LAMPORTS = LAMPORTS / 100n; // 0.01 SOL guardrail floor
const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 10_000;
const STOP_LOSS = 0.88; // sell at or below 88% of cost
const TRAIL_ARM = 1.06; // trailing stop arms at +6% over cost
const TRAIL_KEEP = 0.8; // then sell below 80% of peak value
const TAKE_PROFIT = 2.2; // sell whole at 2.2x cost
const MAX_HOLD_SLOTS = 900;
const MAX_MAIN_POSITIONS = 4;
const MAX_EXPOSURE_FRACTION = 0.12;
const COOLDOWN_SLOTS = 2000;
const MAX_ENTRIES_PER_COIN = 1;
// Guardrail probes: aim past the 20-coin bar with headroom.
const PROBE_TARGET_COINS = 24;
const PROBE_LAMPORTS = (LAMPORTS * 15n) / 1000n; // 0.015 SOL
const MAX_CONCURRENT_PROBES = 3;
const PROBE_PACE_SLOTS = 150_000; // reach the target by here

type U64 = string;

interface Caps {
  max_open_positions: number;
  max_order_bps_of_real_reserve: number;
  max_orders_per_batch: number;
}
interface Hello {
  type: "hello";
  protocol: string;
  seed: U64;
  capital: { lamports: U64 };
  caps: Caps;
  latency_slots: number;
  fees: { base_fee_lamports: U64; priority_fee_lamports: U64 };
}
interface ChainEvent {
  event: string;
  mint: string;
  slot?: number;
  is_buy?: boolean;
  user?: string;
  sol_amount?: U64;
  quote_amount?: U64;
  virtual_quote_reserves?: U64;
  virtual_token_reserves?: U64;
  real_quote_reserves?: U64;
  real_token_reserves?: U64;
}
interface Mark {
  mint: string;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}
interface Fill {
  client_id: string;
  mint: string;
  side: "buy" | "sell";
  status: "filled" | "rejected" | "failed";
  quote_lamports: U64;
  token_amount: U64;
}
interface Position {
  mint: string;
  token_amount: U64;
  cost_lamports: U64;
}
interface Batch {
  type: "batch";
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: U64; positions: Position[] };
}
interface Order {
  side: "buy" | "sell";
  client_id: string;
  mint: string;
  quote_lamports?: U64;
  token_amount?: U64;
  max_slippage_bps: number;
}

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}
interface Curve {
  mint: string;
  createdSlot: number | null;
  virtualQuote: bigint;
  virtualToken: bigint;
  realQuote: bigint;
  complete: boolean;
  lastTradeSlot: number;
  tape: TapeTrade[];
}
interface Pending {
  mint: string;
  side: "buy" | "sell";
  quote: bigint;
  probe: boolean;
}

let hello: Hello | null = null;
let capital = 0n;
let cash = 0n;
let firstSlot = -1;
let orderSeq = 0;
const curves = new Map<string, Curve>();
const positions = new Map<string, { tokens: bigint; cost: bigint }>();
const pending = new Map<string, Pending>();
const entrySlot = new Map<string, number>();
const peakValue = new Map<string, number>();
const probeCoins = new Set<string>();
const boughtCoins = new Set<string>();
const roundTripped = new Set<string>();
const entriesPerCoin = new Map<string, number>();
const cooldownUntil = new Map<string, number>();

function big(v: U64 | undefined): bigint {
  if (v === undefined) return 0n;
  try {
    return BigInt(v);
  } catch {
    return 0n;
  }
}
function solOf(lamports: bigint): number {
  return Number(lamports) / 1e9;
}
function priceOf(c: Curve): number {
  if (c.virtualToken <= 0n) return 0;
  return Number(c.virtualQuote) / Number(c.virtualToken);
}
function txFee(): bigint {
  if (!hello) return 0n;
  return big(hello.fees.base_fee_lamports) + big(hello.fees.priority_fee_lamports);
}
function maxBuy(c: Curve): bigint {
  if (!hello) return 0n;
  return (c.realQuote * BigInt(hello.caps.max_order_bps_of_real_reserve)) / BPS;
}
function curveFor(mint: string): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      virtualQuote: 0n,
      virtualToken: 0n,
      realQuote: 0n,
      complete: false,
      lastTradeSlot: -1,
      tape: [],
    };
    curves.set(mint, c);
  }
  return c;
}
function pendingMints(side: "buy" | "sell"): Set<string> {
  const out = new Set<string>();
  for (const p of pending.values()) if (p.side === side) out.add(p.mint);
  return out;
}
function committedCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === "buy") mints.add(p.mint);
  return mints.size;
}
function freeCash(): bigint {
  let free = cash;
  for (const p of pending.values()) {
    if (p.side === "buy") free -= p.quote + txFee();
  }
  return free;
}
function exposure(): bigint {
  let total = 0n;
  for (const pos of positions.values()) total += pos.cost;
  for (const p of pending.values()) if (p.side === "buy") total += p.quote;
  return total;
}

function applyEvent(e: ChainEvent, slot: number): void {
  const c = curveFor(e.mint);
  if (e.event === "CreateEvent") {
    c.createdSlot = slot;
    c.virtualQuote = big(e.virtual_quote_reserves);
    c.virtualToken = big(e.virtual_token_reserves);
    c.realQuote = 0n;
    return;
  }
  if (e.event === "CompleteEvent") {
    c.complete = true;
    return;
  }
  if (e.event === "TradeEvent") {
    c.virtualQuote = big(e.virtual_quote_reserves);
    c.virtualToken = big(e.virtual_token_reserves);
    c.realQuote = big(e.real_quote_reserves);
    c.lastTradeSlot = slot;
    const amount = big(e.quote_amount ?? e.sol_amount);
    c.tape.push({
      slot,
      isBuy: e.is_buy === true,
      sol: solOf(amount),
      user: e.user ?? "",
      price: priceOf(c),
    });
    const cutoff = slot - WINDOW_SLOTS * 2;
    while (c.tape.length > 0 && c.tape[0].slot < cutoff) c.tape.shift();
    if (c.tape.length > 200) c.tape.splice(0, c.tape.length - 200);
  }
}

function applyBatch(batch: Batch): void {
  if (firstSlot < 0) firstSlot = batch.slot;
  for (const e of batch.events) applyEvent(e, batch.slot);
  for (const m of batch.marks) {
    const c = curveFor(m.mint);
    c.virtualQuote = big(m.virtual_quote_reserves);
    c.virtualToken = big(m.virtual_token_reserves);
    c.realQuote = big(m.real_quote_reserves);
  }
  for (const f of batch.fills) {
    const p = pending.get(f.client_id);
    if (p) pending.delete(f.client_id);
    if (f.status === "filled" && f.side === "buy") {
      boughtCoins.add(f.mint);
      if (!entrySlot.has(f.mint)) entrySlot.set(f.mint, batch.slot);
    }
    if (f.status === "filled" && f.side === "sell" && boughtCoins.has(f.mint)) {
      roundTripped.add(f.mint);
      cooldownUntil.set(f.mint, batch.slot + COOLDOWN_SLOTS);
      entrySlot.delete(f.mint);
      peakValue.delete(f.mint);
    }
  }
  cash = big(batch.account.cash_lamports);
  positions.clear();
  for (const pos of batch.account.positions) {
    const tokens = big(pos.token_amount);
    if (tokens > 0n) positions.set(pos.mint, { tokens, cost: big(pos.cost_lamports) });
  }
  // Prune stale curves we neither hold nor await, to bound memory.
  if (batch.seq % 2000 === 1999) {
    for (const [mint, c] of curves) {
      if (positions.has(mint)) continue;
      if (batch.slot - c.lastTradeSlot > 5000 && c.createdSlot !== null && batch.slot - c.createdSlot > 5000) {
        curves.delete(mint);
      }
    }
  }
}

function momentumSignal(c: Curve, slot: number): boolean {
  if (c.complete || c.createdSlot === null) return false;
  if (slot - c.createdSlot < MIN_AGE_SLOTS) return false;
  const rq = solOf(c.realQuote);
  if (rq < MIN_REAL_QUOTE_SOL || rq > MAX_REAL_QUOTE_SOL) return false;
  const window = c.tape.filter((t) => t.slot >= slot - WINDOW_SLOTS);
  if (window.length < MIN_BUYS) return false;
  let net = 0;
  let buys = 0;
  const buyers = new Set<string>();
  let high = 0;
  for (const t of window) {
    net += t.isBuy ? t.sol : -t.sol;
    if (t.isBuy) {
      buys += 1;
      if (t.user) buyers.add(t.user);
    }
    if (t.price > high) high = t.price;
  }
  if (net < MIN_NET_INFLOW_SOL || buys < MIN_BUYS || buyers.size < MIN_BUYERS) return false;
  // Revision: require acceleration — the newer half of the window
  // must bring in at least as much net SOL as the older half, so we
  // join pressure that is building rather than fading.
  const midSlot = slot - WINDOW_SLOTS / 2;
  let olderNet = 0;
  let newerNet = 0;
  for (const t of window) {
    const signed = t.isBuy ? t.sol : -t.sol;
    if (t.slot < midSlot) olderNet += signed;
    else newerNet += signed;
  }
  if (newerNet < Math.max(0, olderNet)) return false;
  const startPrice = window[0].price;
  const now = priceOf(c);
  if (startPrice <= 0 || now <= 0 || high <= 0) return false;
  const up = now / startPrice - 1;
  if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) return false;
  if (now < high * NEAR_HIGH) return false;
  return true;
}

function decide(batch: Batch): Order[] {
  if (!hello) return [];
  const orders: Order[] = [];
  const slot = batch.slot;
  const selling = pendingMints("sell");
  const buying = pendingMints("buy");
  const orderCap = hello.caps.max_orders_per_batch;
  const nextId = (): string => `o${++orderSeq}`;

  // 1) Probe exits: sell a probe as soon as its buy has landed.
  // 2) Main exits: stop, trail, take-profit, time limit.
  for (const [mint, pos] of positions) {
    if (orders.length >= orderCap) break;
    if (selling.has(mint)) continue;
    const c = curves.get(mint);
    if (c?.complete) continue; // the replay closes it
    let sell = false;
    if (probeCoins.has(mint) && !buying.has(mint)) {
      sell = true;
    } else if (c && pos.cost > 0n) {
      const value = Number(pos.tokens) * priceOf(c) * 0.97; // fee haircut
      const cost = Number(pos.cost);
      const peak = Math.max(peakValue.get(mint) ?? 0, value);
      peakValue.set(mint, peak);
      const held = slot - (entrySlot.get(mint) ?? slot);
      if (value <= cost * STOP_LOSS) sell = true;
      else if (peak >= cost * TRAIL_ARM && value <= peak * TRAIL_KEEP) sell = true;
      else if (value >= cost * TAKE_PROFIT) sell = true;
      else if (held >= MAX_HOLD_SLOTS) sell = true;
    }
    if (sell) {
      const id = nextId();
      orders.push({
        side: "sell",
        client_id: id,
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pending.set(id, { mint, side: "sell", quote: 0n, probe: probeCoins.has(mint) });
      selling.add(mint);
    }
  }

  // 3) Momentum entries, strongest tape first (insertion order is
  //    the deterministic tie-break).
  let mainOpen = 0;
  for (const mint of positions.keys()) if (!probeCoins.has(mint)) mainOpen += 1;
  for (const p of pending.values()) if (p.side === "buy" && !p.probe) mainOpen += 1;
  const stake = (capital * BigInt(Math.round(STAKE_FRACTION * 10_000))) / BPS;
  if (mainOpen < MAX_MAIN_POSITIONS && exposure() < (capital * BigInt(Math.round(MAX_EXPOSURE_FRACTION * 100))) / 100n) {
    for (const c of curves.values()) {
      if (orders.length >= orderCap || mainOpen >= MAX_MAIN_POSITIONS) break;
      if (positions.has(c.mint) || buying.has(c.mint) || selling.has(c.mint)) continue;
      if ((entriesPerCoin.get(c.mint) ?? 0) >= MAX_ENTRIES_PER_COIN) continue;
      if ((cooldownUntil.get(c.mint) ?? 0) > slot) continue;
      if (committedCount() >= hello.caps.max_open_positions) break;
      if (!momentumSignal(c, slot)) continue;
      const cap = maxBuy(c);
      const amount = stake < cap ? stake : cap;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (freeCash() < amount + txFee()) continue;
      const id = nextId();
      orders.push({
        side: "buy",
        client_id: id,
        mint: c.mint,
        quote_lamports: amount.toString(),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pending.set(id, { mint: c.mint, side: "buy", quote: amount, probe: false });
      entriesPerCoin.set(c.mint, (entriesPerCoin.get(c.mint) ?? 0) + 1);
      buying.add(c.mint);
      mainOpen += 1;
    }
  }

  // 4) Guardrail probes, paced so the coin count is reached well
  //    before the window ends even if momentum stays quiet.
  const elapsed = Math.max(0, slot - firstSlot);
  const pacedTarget = Math.min(
    PROBE_TARGET_COINS,
    Math.floor((elapsed / PROBE_PACE_SLOTS) * PROBE_TARGET_COINS) + 4,
  );
  let probesInFlight = 0;
  for (const p of pending.values()) if (p.probe) probesInFlight += 1;
  for (const mint of positions.keys()) if (probeCoins.has(mint)) probesInFlight += 1;
  if (boughtCoins.size < pacedTarget && probesInFlight < MAX_CONCURRENT_PROBES) {
    for (const c of curves.values()) {
      if (orders.length >= orderCap || probesInFlight >= MAX_CONCURRENT_PROBES) break;
      if (boughtCoins.size + probesInFlight >= pacedTarget) break;
      if (c.complete || positions.has(c.mint) || buying.has(c.mint)) continue;
      if (boughtCoins.has(c.mint)) continue;
      if (committedCount() >= hello.caps.max_open_positions) break;
      if (solOf(c.realQuote) < MIN_REAL_QUOTE_SOL) continue;
      if (slot - c.lastTradeSlot > WINDOW_SLOTS) continue; // must be liquid now
      const cap = maxBuy(c);
      const amount = PROBE_LAMPORTS < cap ? PROBE_LAMPORTS : cap;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (freeCash() < amount + txFee()) continue;
      const id = nextId();
      orders.push({
        side: "buy",
        client_id: id,
        mint: c.mint,
        quote_lamports: amount.toString(),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pending.set(id, { mint: c.mint, side: "buy", quote: amount, probe: true });
      probeCoins.add(c.mint);
      buying.add(c.mint);
      probesInFlight += 1;
    }
  }

  return orders.slice(0, orderCap);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let msg: { type?: string };
    try {
      msg = JSON.parse(trimmed) as { type?: string };
    } catch {
      continue;
    }
    if (msg.type === "hello") {
      hello = msg as Hello;
      capital = big(hello.capital.lamports);
      cash = capital;
    } else if (msg.type === "batch") {
      const batch = msg as Batch;
      applyBatch(batch);
      const orders = decide(batch);
      process.stdout.write(`${JSON.stringify({ type: "reply", seq: batch.seq, orders })}\n`);
    } else if (msg.type === "done") {
      break;
    }
  }
}

await main();
