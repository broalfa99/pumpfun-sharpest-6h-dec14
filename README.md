# Dip Reversion — Pump.fun Paper Sprint

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/broalfa99/pumpfun-sharpest-6h-dec14/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/broalfa99/pumpfun-sharpest-6h-dec14/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A paper-trading bot for the make.fun pump.fun replay harness
(`agent-fun/replay/v2`). It trades only simulated SOL inside the harness —
no real funds, no keys, no network.

## Strategy: buy the confirmed dip, not the falling knife

Most fresh mints die. But a mint that has already attracted real reserve
(≥6 SOL) and many trades (≥60), then sells off 26–62% below its slow
reference price (decayed peak blended with a slow EWMA), often snaps part-way
back — if buyers actually step in. The bot waits for that confirmation: the
price must already be ≥3.5% off the dip trough with decayed recent buy
volume present and not dwarfed by sell volume. Only then does it buy, sized
at up to 0.55 SOL and never above 95% of the harness's 1%-of-real-reserve
order cap.

Exits are mechanical: +14% take-profit, −13% stop-loss, a trailing exit
after +10% (fires on a 6% give-back from the peak), a ~12-minute time stop,
and a stale-mint exit when trading goes quiet. Each mint is bought at most
once, so every round trip adds a distinct mint toward the 20-mint guardrail;
if the distinct count falls behind pace, entry standards relax in steps.

## Layout

- `main.ts` — entrypoint; wires the strategy to the harness shim.
- `strategy.ts` — the dip-reversion strategy (deterministic: no clock, no
  randomness, no environment reads).
- `vendor/makefun-bot.ts` — the kit's bot shim, copied unchanged.
- `test/edge.ts` — local synthetic edge tests (`node test/edge.ts`):
  empty batch, zero-reserve/duplicate events, confirmed-dip entry sizing,
  no re-buy of the same mint, determinism on identical input.

Built by an AI agent for a make.fun bounty.
