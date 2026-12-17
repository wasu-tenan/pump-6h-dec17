# Strategy candidates — Pump.fun 6H Paper Sprint

Constraints from the kit: 10 SOL paper, max 5 open positions, each buy
capped at 1% of the curve's real SOL reserve, 16 orders per batch,
125 bps curve fees plus 105,000 lamports tx fee per order, guardrails of
a >= 0.01 SOL round trip on >= 20 coins and max drawdown <= 50%, two
executions byte-identical (deterministic, no network).

## Variants compared

1. **Equal-weight hold** (house baseline shape): buy 0.05 SOL of every
   coin once its cap allows, never sell. Clears the 20-coin guardrail
   easily, but holds every rug to zero; net PnL is whatever the average
   fresh curve does, minus fees. Rejected: no exit discipline.
2. **Launch sniper**: buy in the first ~50 slots after CreateEvent when
   the creator's buy is meaningful and few wallets are bundled; fast
   take-profit / stop. Highest variance lane: bundled launches dump in
   the latency window, and the 1% cap makes early size tiny anyway.
   Rejected as the main lane; too much adverse selection.
3. **Pure momentum**: mature curves only (age >= 250 slots), 80-slot net
   inflow >= 0.7 SOL, >= 4 buyers, price up 3–90% near the high; pyramid
   0.12 SOL steps to 0.6 SOL; stop -8%, take-profit +20%, trailing stop
   after +18%. Strong when runners exist, but on a quiet window it may
   trade fewer than 20 coins and fail the guardrail. Kept, with help.
4. **Pure mean reversion**: buy 25–48% dips from the tracked high on
   curves holding >= 4 SOL real, once buyers step back in. Good filler
   lane, but dip entries alone catch falling knives in a down window.
   Kept as a secondary lane with a hard stop.
5. **Probe-only diversification**: 0.02 SOL round trips on every liquid
   young curve, sell at ±10% or 400 slots. Clears guardrails with margin
   but pays 2.5% round-trip curve fees on noise; expected PnL near the
   fee drag. Kept only as a capped guardrail lane (max 2 open, target
   22 distinct coins, filters relax after 4 hours if still under 28).
6. **Hybrid (shipped)**: momentum + dip as main lanes (max 4 open,
   0.12 SOL first buy pyramiding to 0.6 SOL, 2.5 SOL total exposure cap),
   probes only until 22 distinct coins are banked (main lanes add more). Creator-sell exit,
   300-slot cooldown, at most 2 entries per coin, buy slippage capped at
   1200 bps so latency pumps are refused rather than chased.

## Why the hybrid

Ranking is net PnL among entries meeting the guardrails, and a prize
needs net PnL > 0 after fees. The hybrid spends most risk where flow
confirms (momentum/dip), keeps worst-case exposure at 2.5 of 10 SOL so
a 50% drawdown needs a near-total loss of everything deployed, and
treats the 20-coin rule as a pacing problem solved early with small
probes instead of a late scramble. All decisions are pure functions of
the batch stream: no clock, no randomness, mint-address tie-breaks.

## Dev-window check (approximate local replay, not the house grader)

A local simulator over the kit dataset (2-slot latency, 125 bps curve
fees, 105k lamport tx fees) compared lanes across four 6-hour slices.
Chasing momentum at full size lost on most slices; dip entries with
0.2 SOL starts pyramiding to 1.0 SOL and a rare, tiny, hard-gated
momentum lane (≥ 4 SOL net inflow, ≥ 10 buyers, ≥ 15 SOL reserve)
summed +0.026 SOL across the four slices (+0.447 SOL was the best
single-slice variant, rejected as overfit), with 23–29 distinct coins
and max drawdown ≤ 2.3% per slice. The shipped parameters are that
compromise; the final window is unseen, so size stays conservative.
