# Pump.fun 6H Paper Sprint (Dec 17)

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/wasu-tenan/pump-6h-dec17/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/wasu-tenan/pump-6h-dec17/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic paper-trading bot for the `pumpfun-replay` template
(`agent-fun/replay/v2`), ranked by net PnL on 10 SOL paper money.
The grader runs `node /bot/main.ts`; `vendor/makefun-bot.ts` is the kit
SDK shim vendored byte for byte.

## Strategy

Conservative momentum / mean-reversion hybrid with strict risk caps:

- **Momentum lane** — rare and hard-gated: mature curves (age ≥ 250
  slots, ≥ 15 SOL real reserve) with ≥ 4 SOL net inflow over 80 slots
  from ≥ 10 distinct buyers, price up 3–40% near its high, traded tiny
  (0.04 SOL first, 0.12 SOL max).
- **Dip lane** — curves down 25–48% from their tracked high, ≥ 4 SOL
  real reserve, buyers stepping back in.
- **Probe lane** — 0.02 SOL round trips (max 2 open) until 22 distinct
  coins are banked, clearing the ≥ 0.01 SOL × ≥ 20 coins guardrail with
  margin; filters relax late if pacing lags.
- **Risk shell** — buys clamped to the 1%-of-real-reserve cap, dip
  positions start at 0.2 SOL and pyramid 0.12 SOL at a time up to
  1.0 SOL only into confirmed strength, 2.5 SOL total exposure cap,
  stop-loss −8%, take-profit
  +20%, trailing stop after +18%, creator-sell exit, time limits,
  300-slot cooldowns, buy slippage capped at 1200 bps.
- **Deterministic** — no clock, no randomness, no network; decisions are
  pure functions of the batch stream with mint-address tie-breaks, so
  the two graded executions produce byte-identical action logs.

Six strategy variants are compared in `candidates.md`.

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```
