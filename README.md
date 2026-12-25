# Pump.fun 6H Paper Sprint — conservative momentum bot

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/recx82-ship-it/pump-fun-6h-makefun-20261225/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/recx82-ship-it/pump-fun-6h-makefun-20261225/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A deterministic TypeScript bot for the make.fun pump.fun replay harness
(`agent-fun/replay/v2`). It trades only early, broad momentum — price rising
over two horizons, buys dominating recent volume, several distinct buyers,
and enough real SOL reserve for an order of at least 0.01 SOL under the 1%
reserve cap — with small position sizes (0.015–0.03 SOL probes against
10 SOL capital, at most 5 open, entries spread across the window and
capped in total so fee drag stays low) and mechanical exits: take-profit,
trailing giveback, stop-loss, time stop, and tape-flip. A pacing rule
lowers the entry bar into small probe trades when the distinct round-trip
count falls behind the pace needed for the 20-coin guardrail, keeping
maximum drawdown far below the 50% limit by construction.

Node standard library only, no vendored SDK: `main.ts` speaks the replay
NDJSON protocol itself (one reply per batch, echoing `seq`), with no clock,
no randomness and no network, so two runs produce identical action logs.

## Run

```sh
node main.ts
```

The bot reads harness messages (`hello`, `batch`, `done`) as NDJSON on
stdin and writes one `reply` line per batch on stdout. Grade it locally
with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process --worktree
```

## Licence

MIT — see [LICENSE](LICENSE).

---

Built for [this make.fun bounty](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899).
New to make.fun? This is my referral link: https://make.fun/r/17s3abg9
