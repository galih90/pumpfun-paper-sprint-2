// Launch sniper with a rise cap for the Pump.fun 6H Paper Sprint.
//
// Idea: only buy a coin in the first minutes of its life, while it still looks
// like an honest fresh launch — a handful of early buyers, a creator who has
// not sold, a modest creator buy at creation, a real SOL reserve in a sane
// band, and a marginal price that has not already run away. Every position is
// then managed the same way: take profit, cut the loss, or get out when the
// clock runs out or the creator heads for the exit.
//
// Everything here is deterministic: no clock, no randomness, no environment,
// no network, no I/O. All decisions come from the batches the harness sends.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// --- entry filters -------------------------------------------------------

// A launch only counts while it is this fresh (slots after its CreateEvent).
const MAX_AGE_SLOTS = 30;
// How many distinct non-creator buyers a launch may have when we buy in.
const MIN_EARLY_BUYERS = 1;
const MAX_EARLY_BUYERS = 3;
// The creator's own buys in the creation slot must not exceed this.
const MAX_CREATOR_OPENING_BUY = 2_500_000_000n; // 2.5 SOL
// Real SOL sitting in the curve when we buy in.
const MIN_REAL_SOL = 1_000_000_000n; // 1 SOL
const MAX_REAL_SOL = 30_000_000_000n; // 30 SOL
// The marginal price (virtual quote / virtual token) may have risen at most
// this far above the price at creation.
const MAX_RISE_BPS = 1_500; // 15%

// --- sizing --------------------------------------------------------------

// SOL risked on one coin, capped by the harness size limit (1% of the real
// reserve) and floored so every round trip still counts toward the guardrail.
const STAKE_LAMPORTS = 100_000_000n; // 0.1 SOL
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL
const BUY_SLIPPAGE_BPS = 1_500;

// --- exits ----------------------------------------------------------------

const TAKE_PROFIT_BPS = 1_500; // +15% on the marginal price
const STOP_LOSS_BPS = 1_000; // -10% on the marginal price
const MAX_HOLD_SLOTS = 20;
const SELL_SLIPPAGE_BPS = 1_500;

// --- bookkeeping -----------------------------------------------------------

/** What we remember about one launch, from its CreateEvent onward. */
interface LaunchNote {
  mint: string;
  creator: string;
  createdSlot: number;
  /** Marginal price at creation, as a virtual-quote / virtual-token pair. */
  openQuote: bigint;
  openTokens: bigint;
  /** Distinct non-creator wallets that have bought so far. */
  earlyBuyers: Set<string>;
  /** SOL the creator bought in the creation slot. */
  creatorOpeningBuy: bigint;
  /** True once any sell by the creator is seen. */
  creatorSold: boolean;
  /** True once we have sent our one buy for this coin. */
  entered: boolean;
  /** Marginal price when we decided to buy, as a quote / token pair. */
  entryQuote: bigint;
  entryTokens: bigint;
  /** Slot of the batch on which we decided to buy. */
  entrySlot: number;
  /** True once the curve completed. */
  complete: boolean;
}

function freshNote(
  mint: string,
  creator: string,
  createdSlot: number,
  openQuote: bigint,
  openTokens: bigint,
): LaunchNote {
  return {
    mint,
    creator,
    createdSlot,
    openQuote,
    openTokens,
    earlyBuyers: new Set<string>(),
    creatorOpeningBuy: 0n,
    creatorSold: false,
    entered: false,
    entryQuote: 0n,
    entryTokens: 0n,
    entrySlot: -1,
    complete: false,
  };
}

/** True when price a/b has risen at least `bps` above price c/d. */
function priceUpAtLeast(
  quoteNow: bigint,
  tokensNow: bigint,
  quoteThen: bigint,
  tokensThen: bigint,
  bps: number,
): boolean {
  // quoteNow/tokensNow >= quoteThen/tokensThen * (10000 + bps)/10000
  return quoteNow * tokensThen * 10_000n >= quoteThen * tokensNow * BigInt(10_000 + bps);
}

/** True when price a/b has fallen at least `bps` below price c/d. */
function priceDownAtLeast(
  quoteNow: bigint,
  tokensNow: bigint,
  quoteThen: bigint,
  tokensThen: bigint,
  bps: number,
): boolean {
  return quoteNow * tokensThen * 10_000n <= quoteThen * tokensNow * BigInt(10_000 - bps);
}

/** True when the current marginal price has risen at most `bps` above the opening price. */
function riseWithinCap(
  quoteNow: bigint,
  tokensNow: bigint,
  quoteThen: bigint,
  tokensThen: bigint,
  bps: number,
): boolean {
  return quoteNow * tokensThen * 10_000n <= quoteThen * tokensNow * BigInt(10_000 + bps);
}

export class LaunchSniper {
  /** Launches seen so far, in first-seen order (insertion order is deterministic). */
  private readonly notes = new Map<string, LaunchNote>();

  /** Decide this batch's orders: exits first, then fresh entries. */
  decide(state: BotState, batch: Batch): OrderInput[] {
    this.absorb(batch);
    const orders: OrderInput[] = [];
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();

    // A sell takes two slots to fill, and the position still shows as held
    // until it does: never send a second sell for a coin that already has
    // one in flight, or the duplicate comes back rejected.
    const selling = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell') selling.add(pending.order.mint);
    }

    // 1. Manage what we hold: one full exit per position that trips a rule.
    for (const [mint, holding] of state.positions) {
      if (selling.has(mint)) continue;
      const note = this.notes.get(mint);
      if (note === undefined) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (!this.exitDue(batch, note, curve.virtual_quote_reserves, curve.virtual_token_reserves)) {
        continue;
      }
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      openSlots += 1;
    }

    // 2. Snipe fresh launches while a slot is free.
    if (openSlots > 0) {
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();
      const perBatchCap = state.hello.caps.max_orders_per_batch;
      for (const note of this.notes.values()) {
        if (orders.length >= perBatchCap || openSlots <= 0) break;
        if (!this.entryOpen(state, batch, note)) continue;
        const sizeCap = state.maxBuyLamports(note.mint);
        const stake = sizeCap < STAKE_LAMPORTS ? sizeCap : STAKE_LAMPORTS;
        if (stake < MIN_BUY_LAMPORTS) continue;
        if (freeCash < stake + txFee) continue;
        const curve = state.curves.get(note.mint);
        if (curve === undefined) continue;
        note.entered = true;
        note.entrySlot = batch.slot;
        note.entryQuote = curve.virtual_quote_reserves;
        note.entryTokens = curve.virtual_token_reserves;
        orders.push({
          side: 'buy',
          mint: note.mint,
          quote_lamports: stake,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        freeCash -= stake + txFee;
        openSlots -= 1;
      }
    }

    return orders;
  }

  /** Fold this batch's events into the launch notes. */
  private absorb(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        if (!this.notes.has(event.mint)) {
          this.notes.set(
            event.mint,
            freshNote(
              event.mint,
              event.creator,
              event.slot,
              BigInt(event.virtual_quote_reserves),
              BigInt(event.virtual_token_reserves),
            ),
          );
        }
        continue;
      }
      if (event.event === 'CompleteEvent') {
        const note = this.notes.get(event.mint);
        if (note !== undefined) note.complete = true;
        continue;
      }
      // TradeEvent.
      const note = this.notes.get(event.mint);
      if (note === undefined || note.complete) continue;
      if (event.user === note.creator) {
        if (event.is_buy) {
          if (event.slot === note.createdSlot) {
            note.creatorOpeningBuy += BigInt(event.sol_amount);
          }
        } else {
          note.creatorSold = true;
        }
      } else if (event.is_buy) {
        note.earlyBuyers.add(event.user);
      }
    }
  }

  /** Is this launch still buyable on this batch? */
  private entryOpen(state: BotState, batch: Batch, note: LaunchNote): boolean {
    if (note.entered || note.complete) return false;
    const age = batch.slot - note.createdSlot;
    if (age < 0 || age > MAX_AGE_SLOTS) return false;
    if (note.creatorSold) return false;
    if (note.creatorOpeningBuy > MAX_CREATOR_OPENING_BUY) return false;
    if (note.earlyBuyers.size < MIN_EARLY_BUYERS || note.earlyBuyers.size > MAX_EARLY_BUYERS) {
      return false;
    }
    const curve = state.curves.get(note.mint);
    if (curve === undefined || curve.complete) return false;
    if (curve.real_quote_reserves < MIN_REAL_SOL || curve.real_quote_reserves > MAX_REAL_SOL) {
      return false;
    }
    if (curve.virtual_token_reserves === 0n || note.openTokens === 0n) return false;
    return riseWithinCap(
      curve.virtual_quote_reserves,
      curve.virtual_token_reserves,
      note.openQuote,
      note.openTokens,
      MAX_RISE_BPS,
    );
  }

  /** Has this held position tripped any exit rule on this batch? */
  private exitDue(batch: Batch, note: LaunchNote, quoteNow: bigint, tokensNow: bigint): boolean {
    // The creator selling is the loudest warning: leave at once.
    if (note.creatorSold) return true;
    // Never hold past the holding window.
    if (note.entrySlot >= 0 && batch.slot - note.entrySlot >= MAX_HOLD_SLOTS) return true;
    if (tokensNow === 0n || note.entryTokens === 0n) return false;
    // Take profit.
    if (priceUpAtLeast(quoteNow, tokensNow, note.entryQuote, note.entryTokens, TAKE_PROFIT_BPS)) {
      return true;
    }
    // Cut the loss.
    if (priceDownAtLeast(quoteNow, tokensNow, note.entryQuote, note.entryTokens, STOP_LOSS_BPS)) {
      return true;
    }
    return false;
  }
}
