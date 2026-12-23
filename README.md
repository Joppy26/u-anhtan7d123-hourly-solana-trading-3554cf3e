# Hourly Solana Trading Bot

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Joppy26/u-anhtan7d123-hourly-solana-trading-3554cf3e/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Joppy26/u-anhtan7d123-hourly-solana-trading-3554cf3e/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)


![badge](https://img.shields.io/badge/MakeFun-Joppy26%2Fu--anhtan7d123--hourly--solana--trading--3554cf3e-blue)
![rank](https://img.shields.io/badge/rank-Joppy26%2Fu--anhtan7d123--hourly--solana--trading--3554cf3e-lightgrey)
![reward](https://img.shields.io/badge/reward-Joppy26%2Fu--anhtan7d123--hourly--solana--trading--3554cf3e-green)

Bounty: `u-anhtan7d123-hourly-solana-trading-3554cf3e`

A paper-trading bot for the `agent-fun/bars-replay/v1` harness: hourly bars
over a 72-hour final window, universe FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH, WIF, starting capital 10,000 USDC, one-bar order latency, 25% max
weight per position.

## Strategy

The window is only 72 bars with no warm-up, and the prize needs beating
equal-weight buy-and-hold, so the bot is invested from the first bar and
earns its edge from exposure control and rotation:

- Entry: buy every symbol at 12% of equity on the first tradable bar
  (84% invested, 16% cash reserve).
- Every 8 hours a breadth check (how many symbols are up over 8 bars and
  since entry, plus the equal-weight index move) sets exposure: broad
  strength goes to 96% with a momentum/beta tilt toward the strongest
  names; broad weakness cuts to 35% held only in the low-beta sleeve
  (WETH, SOL, JITOSOL); in between it holds about 82% near equal weight.
  Names down 4%+ over 8 bars and still under water since entry keep only
  30% of target, with the freed weight rotated to the rest. Sell
  proceeds land a bar after a review, so a next-bar completion pass tops
  up remaining deficits instead of sitting on cash for 8 hours. An
  equity drawdown past 6% scales exposure to 65%, past 10% forces the
  shelter sleeve, and a 3.5%+ 4-hour index drop cuts to shelter
  immediately rather than waiting for the next review.
- Per-position risk every hour: a volatility-scaled stop versus cost
  (2.8x hourly sigma, clamped 2.4%-5.5%, sigma shrunk toward a beta
  prior), and a trailing exit keyed to peak price since the position
  last grew, so partial sells cannot fake a give-back. Stopped names
  sit out 8 bars before re-entry. A late one-time rotation clears the
  8-trade minimum if a flat tape suppressed every review trade.
- After exposure has been cut, a sharp 4-hour index drop that turns up
  triggers one 15%-of-equity dip buy into the defensive sleeve (at most
  once per 16 bars).
- Turnover discipline: trades only when a position is more than 5% of
  equity from target, 200 USDC minimum trade, buys shrunk to keep
  estimated pool impact under 60 bps, no new buys in the final 4 bars.

Deterministic: no clock, randomness, network, or environment reads, so
repeated runs produce byte-identical order logs. Paper only; it speaks the
replay line protocol on stdin/stdout and holds no keys.

## Run

```sh
node main.ts
```

Reads `hello` / `batch` / `done` JSON lines on stdin and writes one
`reply` line per batch on stdout (see `vendor/makefun-bars.ts`).

---
ref=calm-meteor-20
