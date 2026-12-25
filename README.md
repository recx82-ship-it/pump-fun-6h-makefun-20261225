# Pump.fun 6H Paper Sprint (Dec 25) — make.fun entry

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![entry rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/recx82-ship-it/pump-fun-6h-makefun-20261225/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![entry reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/recx82-ship-it/pump-fun-6h-makefun-20261225/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Built for the make.fun bounty linked by the badges above.

A deterministic momentum bot for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`, newline-delimited JSON on stdin/stdout; the
wire handling is written in `main.ts` itself, Node standard library
only, no vendored SDK).

- Entries: only mature curves (past the fresh-launch window) whose
  recent tape shows accelerating buy pressure — net SOL inflow,
  several distinct buyers, price rising near its window high
  without having already run too far.
- Sizing: a small fixed fraction of starting capital per position,
  always inside the per-order share of the curve's real SOL reserve,
  with caps on open main positions and total exposure.
- Exits: stop loss against cost, trailing stop from peak marked
  value, take-profit, and a maximum hold; completed curves are
  closed by the replay.
- Guardrail: small probe round trips on liquid curves, paced
  through the window, keep the run above the minimum bar (a round
  trip of at least 0.01 SOL on at least 20 coins).
- No clock, no randomness, no network: two executions over the same
  batches reply byte for byte alike.

Join make.fun with referral code 17s3abg9 if you fancy entering too.

MIT licensed; see `LICENSE`.
