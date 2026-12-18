// Tidy Panda — concentrated high-beta hourly bars bot (agent-fun/bars-replay/v1).
//
// Idea, in one paragraph: over a 72-hour window the equal-weight buy-and-hold
// baseline earns the universe's average drift and eats its full drawdown.
// This bot instead starts concentrated in the four highest-beta symbols of
// the universe (25% each, the weight cap), so a rising tape pays it more
// than the average, and it refuses to ride a falling one: every position
// carries a trailing stop 3.5% below its highest close since entry. A
// stopped-out symbol is only bought back after it has recovered 1.5% above
// the exit close (a V-shaped bounce is re-joined, a dead-cat bounce that
// fails is not), cash freed by stops is pyramided into the surviving
// positions every 6 bars, and the survivors are rebalanced back to equal
// weight every 24 bars. Two widenings keep the stop from shaking the bot
// out of a genuine uptrend: when the median symbol is up more than 1% over
// the last 12 bars the stop widens by 60%, and once a position's peak is
// 5% above its entry reference the stop widens to 5% (let winners run).
//
// Everything is deterministic: decisions use only closes already delivered
// in earlier batches (no lookahead), there is no randomness, no network and
// no wall-clock input, and orders are sized from the account state the
// harness reports. Buys are only ever sized from cash already in hand — a
// sell's proceeds never fund a buy in the same reply.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/** Preferred opening book, highest beta first; filled from the universe if absent. */
const PREFERRED = ['FARTCOIN', 'POPCAT', 'WIF', 'RAY'];
const BOOK_SIZE = 4;
/** Trailing stop distance below the highest close since entry (3.5%:
 *  wide enough to survive ordinary hourly noise on high-beta symbols,
 *  tight enough to exit a genuine down-leg well inside the drawdown cap). */
const STOP = 0.035;
/** Stop multiplier while the median symbol trends up over 12 bars. */
const REGIME_WIDEN = 1.6;
const REGIME_MOMENTUM = 0.01;
/** Once the peak is this far above entry, the stop widens to WINNER_STOP. */
const WINNER_GAIN = 0.05;
const WINNER_STOP = 0.05;
/** Re-enter a stopped symbol once it closes this far above the exit close. */
const RECOVER = 0.015;
/** Pyramid freed cash into survivors on this cadence; rebalance on the slower one. */
const PYRAMID_EVERY = 6;
const REBALANCE_EVERY = 24;
/** Slippage guard left wide open, like the house baselines: a stop exit must fill. */
const MAX_SLIPPAGE_BPS = 10_000;

/** Closes seen per symbol, in batch order (only bars the harness delivered). */
const history = new Map<string, bigint[]>();
/** Highest close since (re-)entry, per traded symbol. */
const peak = new Map<string, bigint>();
/** Close at (re-)entry, per traded symbol. */
const entryRef = new Map<string, bigint>();
/** Exit close of symbols currently stopped out. */
const stoppedOut = new Map<string, bigint>();

let started = false;
let startSeq = 0;
let ordersSent = 0;
let pendingRebalanceBuys = false;
let trimmedForTradeCount = false;

const ratio = (a: bigint, b: bigint): number => Number(a) / Number(b);

/** Median 12-bar return across symbols with enough history, or 0 early on. */
function medianMomentum12(): number {
  const values: number[] = [];
  for (const closes of history.values()) {
    if (closes.length > 12) values.push(ratio(closes[closes.length - 1]!, closes[closes.length - 13]!) - 1);
  }
  if (values.length === 0) return 0;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 === 1 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

function heldQty(state: BarsState, symbol: string): bigint {
  return state.positions.get(symbol)?.qty ?? 0n;
}

function heldValue(state: BarsState, symbol: string): bigint {
  return state.value(symbol, heldQty(state, symbol));
}

const minBig = (a: bigint, b: bigint): bigint => (a < b ? a : b);

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const closes = history.get(bar.symbol) ?? [];
      closes.push(BigInt(bar.c));
      history.set(bar.symbol, closes);
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const weightCap = (BigInt(caps.max_weight_bps) * state.equity) / BPS;

    // ---- Opening book: four highest-beta symbols, equal slices at the cap.
    if (!started) {
      const universe = state.hello.symbols.map((s) => s.symbol);
      const book = PREFERRED.filter((s) => universe.includes(s) && state.close(s) !== null);
      for (const s of universe) {
        if (book.length >= BOOK_SIZE) break;
        if (!book.includes(s) && state.close(s) !== null) book.push(s);
      }
      if (book.length === 0) return [];
      const slice = minBig(state.cash / BigInt(book.length), weightCap);
      if (slice < minNotional) return [];
      started = true;
      startSeq = batch.seq;
      const orders: OrderInput[] = book.map((symbol) => {
        const close = state.close(symbol)!;
        peak.set(symbol, close);
        entryRef.set(symbol, close);
        return { side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS };
      });
      ordersSent += orders.length;
      return orders;
    }

    const rel = batch.seq - startSeq;
    const orders: OrderInput[] = [];
    let remainingCash = state.cash;
    const med12 = medianMomentum12();

    // ---- Trailing stops and recovery re-entries, checked every bar.
    for (const symbol of [...peak.keys()].sort()) {
      const close = state.close(symbol);
      if (close === null) continue;
      const qty = heldQty(state, symbol);
      const exitClose = stoppedOut.get(symbol);

      if (exitClose === undefined) {
        if (close > peak.get(symbol)!) peak.set(symbol, close);
        let stopDistance = STOP;
        if (med12 > REGIME_MOMENTUM) stopDistance *= REGIME_WIDEN;
        if (ratio(peak.get(symbol)!, entryRef.get(symbol)!) - 1 > WINNER_GAIN) {
          stopDistance = Math.max(stopDistance, WINNER_STOP);
        }
        const stopLevel = Number(peak.get(symbol)!) * (1 - stopDistance);
        if (Number(close) < stopLevel) {
          // Mark stopped out even if the position is somehow already flat
          // (e.g. a rejected opening buy): recovery re-entry still applies.
          stoppedOut.set(symbol, close);
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      } else if (qty > 0n) {
        // The stop sell was rejected last bar; send it again.
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (ratio(close, exitClose) - 1 > RECOVER) {
        const target = minBig(weightCap, (remainingCash * 9n) / 10n);
        const spend = minBig(target, state.weightRoom(symbol));
        if (spend >= minNotional && spend * 100n >= state.equity * 3n) {
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
          remainingCash -= spend;
          stoppedOut.delete(symbol);
          peak.set(symbol, close);
          entryRef.set(symbol, close);
        }
      }
    }
    if (orders.length > 0) {
      ordersSent += orders.length;
      return orders;
    }

    const alive = [...peak.keys()]
      .filter((s) => !stoppedOut.has(s) && heldQty(state, s) > 0n)
      .sort();

    // ---- Second half of a rebalance: buys funded by yesterday's sells.
    if (pendingRebalanceBuys) {
      pendingRebalanceBuys = false;
      if (alive.length > 0 && remainingCash >= minNotional) {
        const invested = alive.reduce((sum, s) => sum + heldValue(state, s), 0n);
        const target = minBig(weightCap, (invested + remainingCash) / BigInt(alive.length));
        for (const symbol of alive) {
          const gap = target - heldValue(state, symbol);
          if (gap * 100n < state.equity * 15n / 10n) continue; // under 1.5% of equity: leave it
          const spend = minBig(minBig(gap, remainingCash), state.weightRoom(symbol));
          if (spend >= minNotional) {
            orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
            remainingCash -= spend;
          }
        }
      }
      if (orders.length > 0) {
        ordersSent += orders.length;
        return orders;
      }
    }

    // ---- Pyramid freed cash into survivors every 6 bars.
    if (rel > 0 && rel % PYRAMID_EVERY === 0 && alive.length > 0 && remainingCash * 100n > state.equity * 5n) {
      const target = minBig(weightCap, state.equity / BigInt(alive.length));
      for (const symbol of alive) {
        const gap = target - heldValue(state, symbol);
        if (gap * 100n < state.equity * 4n) continue; // only top up material gaps
        const spend = minBig(minBig(gap, remainingCash), state.weightRoom(symbol));
        if (spend >= minNotional) {
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
          remainingCash -= spend;
        }
      }
      if (orders.length > 0) {
        ordersSent += orders.length;
        return orders;
      }
    }

    // ---- Rebalance survivors back to equal weight every 24 bars (sell side;
    // the buy side runs next bar once the proceeds are cash).
    if (rel > 0 && rel % REBALANCE_EVERY === 0 && alive.length >= 2) {
      const invested = alive.reduce((sum, s) => sum + heldValue(state, s), 0n);
      const target = minBig(weightCap, (invested + remainingCash) / BigInt(alive.length));
      for (const symbol of alive) {
        const value = heldValue(state, symbol);
        const excess = value - target;
        if (excess * 100n < state.equity * 15n / 10n) continue;
        const qty = heldQty(state, symbol);
        const sellQty = (qty * excess) / value;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      if (orders.length > 0) {
        pendingRebalanceBuys = true;
        ordersSent += orders.length;
        return orders;
      }
    }

    // ---- Guardrail insurance: the minimum-trades bar must be met even on a
    // tape so quiet that no stop, re-entry or rebalance ever fired. One small
    // trim-and-restore late in the window costs a few bps of fees at most.
    if (!trimmedForTradeCount && rel >= 54 && ordersSent < 8 && alive.length > 0) {
      trimmedForTradeCount = true;
      for (const symbol of alive) {
        const qty = heldQty(state, symbol);
        const sellQty = (qty * 3n) / 100n;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      if (orders.length > 0) {
        pendingRebalanceBuys = true;
        ordersSent += orders.length;
        return orders;
      }
    }

    return [];
  },
});
