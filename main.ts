// BTC 24h race bot (btc-race-24h-20261201-1800): TWAP long, bank gains in
// two stages, TWAP out. No scalp legs, no re-entry, no DP schedule.
//
// What the two dev windows actually show (measured with the offline
// simulator in ~/workspace/makefun/btc-race-sim/, which reproduces the
// 30 Nov edition's grade-local v2 score +$21.50 to the cent):
// - This window (1 Dec 18:00 UTC, 1,440 bars): drift +266.4 bps, 1-minute
//   log-return sd 7.25 bps, autocorrelation ~0 at every lag except +0.123
//   at lag 1. Dip reversion is too weak to pay for itself (after a -12 bps
//   1-minute dip the mean 10-bar forward return is +6.6 bps, after -20 bps
//   it is -2.2 bps) and a full round trip costs ~7-16 bps depending on
//   size. The pool is deep here (median open depth ~$958k), so a $50 piece
//   pays ~1 bp of impact.
// - 30 Nov window: drift only +15.4 bps, same near-random-walk shape.
// - The 4h core+legs design (core 75% + $125 momentum legs) FAILS the dev
//   gate on the 30 Nov window (-$10.07 in sim) and lost -$11.64 in the
//   4h race (rank 2,632). Legs are rejected by evidence, not by taste.
// - The DP-schedule bots on top of this edition's dev board (+$141) only
//   buy a dev-board rank: the dev window never decides a prize, and the
//   gate already passes with a wide margin. Not worth the identical-
//   behaviour risk or the complexity.
//
// Why this shape:
// - Buy the full $1,000 as 20 x $50 pieces over the first 20 tradable
//   bars, then hold. Splitting restarts the pool each bar, so impact falls
//   from ~$1.04 (one $1,000 fill at this depth) to ~$0.02 in total;
//   fee + slippage is a flat 6 bps a side either way.
// - The replay flattens any open position at the last close, so the exit
//   is split too: 20 x $50-equivalent sells over the last 20 bars.
// - Banking moves mass into the +$10..+$25 band where the top-50 cutoff
//   plausibly sits. Bank HALF at the first print >= +250 bps from bar 600,
//   then bank the REST at the first print >= +100 bps from bar 1000.
//   The banked half can never be given back; the riding half keeps the
//   upside when the walk keeps rising.
// - Sim (both windows): this rule +$37.38 here, +$21.51 on 30 Nov.
//   No-bank TWAP: +$33.27 here but only +$1.26 on 30 Nov. Buy-and-hold:
//   +$25.26 here, -$2.77 on 30 Nov (fails the gate).
// - 900-window circular block bootstrap (60-bar blocks, drift 0/+15/-15
//   bps, both source windows): this rule beats no-bank and buy-and-hold
//   in every regime on mean PnL, P(PnL > $10) and P(PnL > $20).
//   A 1/3 first-bank fraction looked +$2.09 better on this window alone
//   but lost to the half-bank in every bootstrap regime, so it was
//   rejected as in-sample noise. Neighbouring thresholds behave the same,
//   so the rule is not a knife-edge fit.
// - A 15% equity drawdown guard flattens everything (dev max drawdown is
//   1.36% here, so it never triggers on dev; on the race it protects the
//   25% guardrail). One open position max, long only, fully deterministic:
//   every decision is a pure function of the bars and fills seen so far,
//   no clock, no randomness, no environment.
//
// Honest limit: no rule manufactures profit from a random walk. On a
// driftless fresh window this bot's expected PnL is about +$1-3 (the bank
// rule's bootstrap mean); what the rule buys is a fatter +$10..+$25 band
// and a much safer dev gate. If the race window drifts down hard, it loses
// roughly the drift like every long-only bot.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, Fill, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

const TWAP_PIECES = 20; // $50 pieces over the first 20 tradable bars
const PIECE_USD = 50; // each TWAP piece, USDC
const EXIT_PIECES = 20; // $50-equivalent sells over the last 20 bars
const EXIT_START_BAR = 1420; // first batch of the planned exit (seq-based)
const L1_BAR = 600; // first bank may fire from this batch on
const L1_BPS = 250; // bank half the position once up this far on average fill
const L1_NUM = 1; // bank half: numerator
const L1_DEN = 2; // bank half: denominator
const L2_BAR = 1000; // second bank may fire from this batch on
const L2_BPS = 100; // bank the rest at the first print this far up
const BANK_PIECES = 10; // sells over 10 bars once a bank fires
const MAX_DD = 0.15; // equity drawdown guard: flatten above this
const MAX_SLIPPAGE_BPS = 100; // generous vs typical 1-minute moves (~7 bps sd)

const MICRO = 1_000_000n; // micro-USDC per USDC
const PRICE_SCALE = 100_000; // price units per USDC (price_scale 5)
const QTY_SCALE = 100_000_000; // base units per BTC (qty_scale 8)

interface BotState {
  twapIndex: number; // next TWAP piece to send (0..19)
  twapInFlight: boolean; // a TWAP buy is awaiting its fill
  twapTries: number; // retry counter, keeps client ids unique
  heldQty: bigint; // BTC held now, base units
  boughtQty: bigint; // BTC bought in total, base units (never decreases)
  boughtSpendUsd: number; // USDC actually spent on buys (fill price x qty)
  exitMode: 'none' | 'bank' | 'end' | 'flat';
  exitPieceQty: bigint; // qty per exit sell
  exitRemaining: bigint; // qty left to sell in the current bank/exit
  exitSent: number; // exit sells sent so far
  exitTotal: number; // exit sells planned
  exitCounter: number; // unique exit client ids
  bankStage: number; // 0 = no bank fired yet, 1 = first bank done, 2 = fully banked
  peakEquityUsd: number;
}

function newBotState(): BotState {
  return {
    twapIndex: 0,
    twapInFlight: false,
    twapTries: 0,
    heldQty: 0n,
    boughtQty: 0n,
    boughtSpendUsd: 0,
    exitMode: 'none',
    exitPieceQty: 0n,
    exitRemaining: 0n,
    exitSent: 0,
    exitTotal: 0,
    exitCounter: 0,
    bankStage: 0,
    peakEquityUsd: 1000,
  };
}

const s: BotState = newBotState();

function applyFills(fills: readonly Fill[]): void {
  for (const fill of fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.side === 'buy') {
      if (fill.status !== 'filled') {
        if (s.twapInFlight) s.twapInFlight = false;
        continue;
      }
      const qty = BigInt(fill.qty);
      const priceUsd = Number(fill.price) / PRICE_SCALE;
      s.heldQty += qty;
      s.boughtQty += qty;
      s.boughtSpendUsd += (Number(qty) / QTY_SCALE) * priceUsd;
      if (s.twapInFlight) {
        s.twapIndex += 1;
        s.twapInFlight = false;
      }
    } else {
      // Every sell this bot sends is an exit or flatten sell.
      if (fill.status === 'filled') {
        s.heldQty -= BigInt(fill.qty);
        s.exitRemaining -= BigInt(fill.qty);
      }
      if (fill.client_id === 'flatten') s.exitMode = 'none';
      else if (fill.status !== 'filled' && s.exitMode !== 'none') {
        // Rejected exit piece: send it again next batch.
        s.exitSent = Math.max(0, s.exitSent - 1);
      }
    }
  }
}

function startExit(qtyToBank: bigint, pieces: number, mode: 'bank' | 'end'): void {
  s.exitMode = mode;
  s.exitTotal = pieces;
  s.exitSent = 0;
  s.exitRemaining = qtyToBank;
  s.exitPieceQty = qtyToBank / BigInt(pieces);
}

function nextExitPiece(): OrderInput | null {
  if (s.exitSent >= s.exitTotal || s.exitRemaining <= 0n || s.heldQty <= 0n) return null;
  s.exitSent += 1;
  const isLast = s.exitSent >= s.exitTotal;
  const qty = isLast
    ? (s.exitRemaining < s.heldQty ? s.exitRemaining : s.heldQty)
    : (s.exitPieceQty < s.heldQty ? s.exitPieceQty : s.heldQty);
  s.exitCounter += 1;
  return {
    side: 'sell',
    symbol: SYMBOL,
    qty,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: `x${s.exitCounter}`,
  };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  if (state.warmingUp) return [];
  applyFills(batch.fills);

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return []; // CBBTC absent this minute: decide nothing.

  const closeUsd = Number(bar.c) / PRICE_SCALE;
  const equityUsd = Number(state.equity) / Number(MICRO);
  if (equityUsd > s.peakEquityUsd) s.peakEquityUsd = equityUsd;
  const drawdown = (s.peakEquityUsd - equityUsd) / s.peakEquityUsd;

  // Drawdown guard: flatten everything at once, interrupting any bank/end
  // exit already in progress (its remaining pieces are discarded).
  if (drawdown > MAX_DD && s.heldQty > 0n && s.exitMode !== 'flat') {
    s.exitMode = 'flat';
    s.exitRemaining = 0n;
    s.exitSent = 0;
    s.exitTotal = 0;
    s.twapIndex = TWAP_PIECES;
    return [
      {
        side: 'sell',
        symbol: SYMBOL,
        qty: s.heldQty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: 'flatten',
      },
    ];
  }
  if (s.exitMode === 'flat') return [];

  // An exit in progress: one sell per batch.
  if (s.exitMode === 'bank' || s.exitMode === 'end') {
    const order = nextExitPiece();
    if (order !== null) return [order];
    if (s.exitRemaining <= 0n || s.heldQty <= 0n) s.exitMode = 'none';
    return [];
  }

  // Bank triggers, only once TWAP is complete and something is held.
  if (s.twapIndex >= TWAP_PIECES && s.heldQty > 0n) {
    const avgEntryUsd =
      s.boughtQty > 0n ? s.boughtSpendUsd / (Number(s.boughtQty) / QTY_SCALE) : 0;
    const gainBps = avgEntryUsd > 0 ? (closeUsd / avgEntryUsd - 1) * 10_000 : 0;
    if (s.bankStage === 0 && batch.seq >= L1_BAR && gainBps >= L1_BPS) {
      // First bank: half the position, keep the rest riding.
      s.bankStage = 1;
      startExit((s.heldQty * BigInt(L1_NUM)) / BigInt(L1_DEN), BANK_PIECES, 'bank');
    } else if (s.bankStage === 1 && batch.seq >= L2_BAR && gainBps >= L2_BPS) {
      // Second bank: everything still held, at the first print this far up.
      s.bankStage = 2;
      startExit(s.heldQty, BANK_PIECES, 'bank');
    } else if (batch.seq >= EXIT_START_BAR) {
      startExit(s.heldQty, EXIT_PIECES, 'end');
    }
    if (s.exitMode === 'bank' || s.exitMode === 'end') {
      const order = nextExitPiece();
      if (order !== null) return [order];
    }
  }

  // TWAP entry: one $50 piece per batch until all twenty are sent.
  if (
    s.twapIndex < TWAP_PIECES &&
    !s.twapInFlight &&
    state.cash >= BigInt(PIECE_USD) * MICRO
  ) {
    s.twapInFlight = true;
    const clientId =
      s.twapTries === 0 ? `twap${s.twapIndex}` : `twap${s.twapIndex}r${s.twapTries}`;
    s.twapTries += 1;
    return [
      {
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: BigInt(PIECE_USD) * MICRO,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: clientId,
      },
    ];
  }

  return [];
}

await runBars({ onBatch });
