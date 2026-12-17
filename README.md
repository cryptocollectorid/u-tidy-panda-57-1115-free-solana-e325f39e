# Tidy Panda — Concentrated High-Beta Bars Bot

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/cryptocollectorid/u-tidy-panda-57-1115-free-solana-e325f39e/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/cryptocollectorid/u-tidy-panda-57-1115-free-solana-e325f39e/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

An offline, deterministic hourly Solana trading bot for make.fun's
`solana-bars-1h` replay template (`agent-fun/bars-replay/v1`), built for the
"Free Solana Hourly Bars Sprint: 72h Net PnL (Top 10 Paid)" bounty. It must
finish strictly above the house equal-weight buy-and-hold baseline on a
72-hour forward window, net of the harness's 10 bps fee and 5 bps slippage
per side, with at least 8 trades and at most 25% drawdown.

## Strategy

Buy-and-hold earns the universe's average drift and eats its full drawdown.
This bot attacks both halves of that:

1. **Concentrated high-beta opening book.** It opens in the four highest-beta
   symbols of the universe (FARTCOIN, POPCAT, WIF, RAY) at 25% of equity
   each — the harness weight cap — instead of spreading evenly over all
   seven. A rising tape therefore pays it more than the average symbol.
2. **Trailing stop on every position.** Each position is sold in full if its
   close falls 3.5% below the highest close since entry, so a falling tape
   is ridden for a few percent, not for the whole window.
3. **Recovery re-entry.** A stopped-out symbol is bought back (up to the 25%
   cap, from cash in hand) only after it closes 1.5% above the exit close:
   V-shaped bounces are re-joined, failed bounces are not.
4. **Pyramiding survivors.** Every 6 bars, cash freed by stops is topped
   into the surviving positions toward equal weight at the cap, so the book
   re-concentrates into whatever is still working.
5. **Equal-weight rebalance.** Every 24 bars the survivors are trimmed back
   to equal weight (sells one bar, buys the next once proceeds are cash),
   which also keeps the trade count comfortably above the minimum.
6. **Stop widenings against shakeouts.** When the median symbol is up more
   than 1% over the last 12 bars the stop widens by 60%, and once a
   position's peak is 5% above its entry reference the stop widens to 5% —
   winners are allowed to run through normal hourly noise.

A small trim-and-restore late in the window guarantees the minimum-trades
guardrail even on a tape so quiet that nothing else ever fires.

## Determinism and safety

- Decisions use only closes already delivered in earlier batches — no
  lookahead, no randomness, no network, no wall-clock input — so both
  sandbox executions produce byte-identical action logs.
- Buys are only ever sized from cash already in hand; a sell's proceeds
  never fund a buy in the same reply. Order sizes respect the harness
  weight cap, minimum notional, and per-bar order cap.
- Long only, no leverage, matching the harness caps.

## How it was tested

The design was evaluated before coding on (a) rolling 72-hour windows over
the kit's published dev dataset and (b) synthetic correlated paths
(down-drift, flat, up-drift, persistent-trend, and mean-reverting regimes),
always net of the 15 bps per-side cost and always against buy-and-hold on
the same window. Concentration plus the trailing stop was the family that
beat buy-and-hold in down and trending regimes while keeping up-drift
capture close to the baseline; plain momentum rotation and mean-reversion
rotation both lost to fees and whipsaw at this horizon. The shipped bot was
then graded on the dev kit with the kit's own `grade-local` command.

## Running it

The grader runs `node main.ts` (Node 22.18+, TypeScript as-is) with this
repository mounted at `/bot`; the bot speaks the bars-replay line protocol
on stdin/stdout through the vendored SDK in `vendor/makefun-bars.ts`
(byte-identical to the kit's `sdk/makefun-bars.ts`, as in the house
baselines). To grade it locally against the dev kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process
```

## Layout

- `main.ts` — the strategy (entrypoint).
- `vendor/makefun-bars.ts` — the kit SDK, vendored unmodified.
- `LICENSE` — MIT.
