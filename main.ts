// Sharpest 6h Sprint bot — confirmation-flow paper trader for pumpfun-replay/v2.
//
// Idea: do not snipe creations. Most fresh pump.fun curves die within
// minutes; the ones worth a paper ticket are the young curves that have
// already attracted broad, one-sided buying from several distinct wallets
// while the creator still holds. We wait for that confirmation, take one
// capped ticket per coin, and leave by mechanical rules (take-profit,
// stop-loss, trailing give-back, stall, time stop, creator exit).
//
// Guardrail insurance: the final is a fresh 6h window. If the window turns
// out quiet and we are deep into it with too few round trips banked, the
// entry gate relaxes in steps so the 20-coin minimum stays reachable.
// In a normal window the strict gate fills the quota long before that.
//
// Fully deterministic: no clock, no randomness, no environment, no network.
// The harness runs the bot twice and the action logs must match byte for
// byte, so every decision is a pure function of the batches received.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry gate (strict tier) -------------------------------------------
const MAX_AGE_SLOTS = 80; // only young curves: confirmation must be fresh
const MIN_TRADES = 8; // enough prints to call it flow, not a single buy
const MIN_BUYERS = 4; // distinct non-creator buyers
const MAX_SELL_SHARE = 0.03; // sells at most 3% of traded SOL
const MAX_TOP_BUYER_SHARE = 0.6; // no single wallet dominating buy flow
const MIN_RESERVE_SOL = 5; // real SOL reserve floor (ticket cap needs room)
const MAX_RESERVE_SOL = 90; // past this the easy curve move is mostly gone
const MAX_CREATOR_BUY_SOL = 1; // creator in, but not loaded
const TICKET_CAP_SOL = 0.45; // per-coin ticket; 1%-of-reserve cap binds first

// ---- exits ---------------------------------------------------------------
const TAKE_PROFIT = 1.2; // mark multiple over cost, fees included; bank the
// first solid leg — dev sweeps showed curves that reach +30% usually dump
// through it, while +20% exits kept most of the gain with a third of the
// drawdown
const STOP_LOSS = 0.85;
const TRAIL_ARM = 1.25; // trailing stop arms once up 25%
const TRAIL_GIVEBACK = 0.82; // exit if mark falls to 82% of its peak
const STALL_SLOTS = 350; // held this long and still ~flat: leave
const STALL_MULTIPLE = 1.02;
const TIME_STOP_SLOTS = 900; // hard cap on holding period

// ---- guardrail fallback ---------------------------------------------------
// ~6h at 400ms slots is ~54k slots. Past FALLBACK_SLOT elapsed slots, if
// banked round trips plus open positions cannot reach the 20-coin floor
// comfortably, relax the gate so quiet windows still clear the minimum.
const FALLBACK_SLOT = 36_000;
const FALLBACK_TARGET_COINS = 26;
const RELAXED_MAX_AGE_SLOTS = 400;
const RELAXED_MIN_TRADES = 5;
const RELAXED_MIN_BUYERS = 3;
const RELAXED_MAX_SELL_SHARE = 0.1;
const RELAXED_MIN_RESERVE_SOL = 1.2;

const BUY_SLIPPAGE_BPS = 5_000;
const SELL_SLIPPAGE_BPS = 10_000; // exits must fill; price already decided

interface CoinFlow {
  createdSlot: number;
  creator: string;
  trades: number;
  buyers: Map<string, number>; // non-creator buyer -> SOL bought
  buySol: number; // non-creator buy flow
  sellSol: number; // all sell flow
  creatorBuySol: number;
  creatorSold: boolean;
  attempts: number; // buy orders sent for this coin
  done: boolean; // position closed or coin written off: never re-enter
}

interface OpenTrade {
  entrySlot: number;
  peakMultiple: number;
  sellSent: boolean;
}

const coins = new Map<string, CoinFlow>();
const openTrades = new Map<string, OpenTrade>();
let firstSlot: number | null = null;
let closedCoins = 0;

function flowFor(mint: string, slot: number, creator: string): CoinFlow {
  let flow = coins.get(mint);
  if (flow === undefined) {
    flow = {
      createdSlot: slot,
      creator,
      trades: 0,
      buyers: new Map(),
      buySol: 0,
      sellSol: 0,
      creatorBuySol: 0,
      creatorSold: false,
      attempts: 0,
      done: false,
    };
    coins.set(mint, flow);
  }
  return flow;
}

/** Approximate SOL a full sell would return at the curve's latest reserves. */
function markValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens <= 0n) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const held = Number(tokens);
  if (vt <= 0 || vq <= 0) return 0;
  // Constant-product sell: quote out = vq * t / (vt + t). Haircut ~1.3%
  // for protocol + creator fees so the multiple tracks net proceeds.
  return (vq * held) / (vt + held) * 0.987;
}

interface Gate {
  maxAge: number;
  minTrades: number;
  minBuyers: number;
  maxSellShare: number;
  minReserve: number;
}

function passesGate(flow: CoinFlow, slot: number, reserveSol: number, gate: Gate): boolean {
  if (flow.done || flow.creatorSold) return false;
  if (slot - flow.createdSlot > gate.maxAge) return false;
  if (flow.trades < gate.minTrades) return false;
  if (flow.buyers.size < gate.minBuyers) return false;
  const traded = flow.buySol + flow.creatorBuySol + flow.sellSol;
  if (traded <= 0 || flow.sellSol / traded > gate.maxSellShare) return false;
  if (flow.buySol <= 0) return false;
  let topBuyer = 0;
  for (const bought of flow.buyers.values()) if (bought > topBuyer) topBuyer = bought;
  if (topBuyer / flow.buySol > MAX_TOP_BUYER_SHARE) return false;
  if (reserveSol < gate.minReserve || reserveSol > MAX_RESERVE_SOL) return false;
  if (flow.creatorBuySol <= 0 || flow.creatorBuySol > MAX_CREATOR_BUY_SOL) return false;
  return true;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold this batch's events into per-coin flow bookkeeping. The shim has
    // already applied reserves/account; we only add who-traded-what.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        flowFor(e.mint, e.slot, e.creator);
        touched.add(e.mint);
      } else if (e.event === 'TradeEvent') {
        const flow = flowFor(e.mint, e.slot, e.creator);
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        flow.trades += 1;
        if (e.is_buy) {
          if (e.user === flow.creator) {
            flow.creatorBuySol += sol;
          } else {
            flow.buySol += sol;
            flow.buyers.set(e.user, (flow.buyers.get(e.user) ?? 0) + sol);
          }
        } else {
          flow.sellSol += sol;
          if (e.user === flow.creator) flow.creatorSold = true;
        }
        touched.add(e.mint);
      } else {
        const flow = coins.get(e.mint);
        if (flow !== undefined) flow.done = true;
      }
    }

    // Reconcile fills: a filled buy opens a trade, a filled sell closes
    // one, a rejected/failed buy frees the coin for one retry.
    for (const fill of batch.fills) {
      const flow = coins.get(fill.mint);
      if (fill.side === 'buy') {
        if (fill.status === 'filled') {
          if (!openTrades.has(fill.mint)) {
            openTrades.set(fill.mint, {
              entrySlot: batch.slot,
              peakMultiple: 1,
              sellSent: false,
            });
          }
        } else if (flow !== undefined && flow.attempts >= 2) {
          flow.done = true;
        }
      } else if (fill.status === 'filled') {
        if (openTrades.delete(fill.mint)) closedCoins += 1;
        if (flow !== undefined) flow.done = true;
      } else {
        const trade = openTrades.get(fill.mint);
        if (trade !== undefined) trade.sellSent = false; // retry the exit
      }
    }

    // Exits first: freeing a slot matters more than a new entry this batch.
    for (const [mint, trade] of openTrades) {
      if (trade.sellSent) continue;
      const holding = state.positions.get(mint);
      if (holding === undefined) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (costSol <= 0) continue;
      const multiple = markValueSol(state, mint, holding.token_amount) / costSol;
      if (multiple > trade.peakMultiple) trade.peakMultiple = multiple;
      const heldSlots = batch.slot - trade.entrySlot;
      const flow = coins.get(mint);
      const creatorGone = flow !== undefined && flow.creatorSold;
      const trailingOut =
        trade.peakMultiple >= TRAIL_ARM && multiple <= trade.peakMultiple * TRAIL_GIVEBACK;
      const stalled = heldSlots >= STALL_SLOTS && multiple < STALL_MULTIPLE;
      const timedOut = heldSlots >= TIME_STOP_SLOTS;
      if (
        creatorGone ||
        multiple >= TAKE_PROFIT ||
        multiple <= STOP_LOSS ||
        trailingOut ||
        stalled ||
        timedOut
      ) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        trade.sellSent = true;
      }
    }

    // Entries: strict gate normally, relaxed gate only as guardrail cover.
    const elapsed = batch.slot - firstSlot;
    const banked = closedCoins + openTrades.size;
    const relaxed = elapsed >= FALLBACK_SLOT && banked < FALLBACK_TARGET_COINS;
    const gate: Gate = relaxed
      ? {
          maxAge: RELAXED_MAX_AGE_SLOTS,
          minTrades: RELAXED_MIN_TRADES,
          minBuyers: RELAXED_MIN_BUYERS,
          maxSellShare: RELAXED_MAX_SELL_SHARE,
          minReserve: RELAXED_MIN_RESERVE_SOL,
        }
      : {
          maxAge: MAX_AGE_SLOTS,
          minTrades: MIN_TRADES,
          minBuyers: MIN_BUYERS,
          maxSellShare: MAX_SELL_SHARE,
          minReserve: MIN_RESERVE_SOL,
        };

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    const ticketCap = BigInt(Math.round(TICKET_CAP_SOL * SOL));

    for (const mint of touched) {
      if (slotsFree <= 0) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (openTrades.has(mint) || state.positions.has(mint)) continue;
      const flow = coins.get(mint);
      const curve = state.curves.get(mint);
      if (flow === undefined || curve === undefined || curve.complete) continue;
      if (flow.attempts >= 2) continue;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      if (!passesGate(flow, batch.slot, reserveSol, gate)) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < ticketCap ? cap : ticketCap;
      // Round trips under 0.01 SOL do not count toward the guardrail.
      if (amount < LAMPORTS_PER_SOL / 100n) continue;
      if (freeCash < amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      flow.attempts += 1;
      slotsFree -= 1;
      freeCash -= amount + txFee;
    }

    return orders;
  },
});
