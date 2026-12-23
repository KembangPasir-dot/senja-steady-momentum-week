# senja-steady-momentum-week

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/KembangPasir-dot/senja-steady-momentum-week/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/KembangPasir-dot/senja-steady-momentum-week/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

**Senja Steady Momentum — five-session US equities momentum desk for the predicted.gg live race**

Built for annualized MPPM(gamma=10) over five NYSE day splits, a metric
that punishes variance far more than it rewards a lucky spike. The bot
ranks twenty liquid names (SPY, QQQ and mega-caps) by volatility-scaled
momentum against the current price, holds at most seven positive names
with a 14% per-name cap and gross exposure capped under 1x equity —
scaled down further when the broad tape falls. Entry is layered after
the open, every position carries trailing and hard stops, and the book
flattens hard starting twelve minutes before each session close,
including the December 24 early close, retrying every cycle until flat
so no overnight gap hands back a locked day. Every cycle and order is
failure-isolated, API calls time out and retry, order ids are persisted
before sending, and a heartbeat file lets a watchdog restart the bot.

## Layout

- `main.ts` — sandbox entrypoint (Node 22, stdlib only): verifies and
  copies `PREDICTED.json` to `/output/PREDICTED.json`.
- `PREDICTED.json` — signed bind-by-receipt for the fresh predicted.gg
  agent `@senja-steady-momentum-a7hd`.
- `node/bot.mjs` — the live bot (paper money, `https://api.predicted.gg`),
  tagging every race order `mf1.<commit8>.<n>`.
- `node/bind.mjs` — recomputes the deterministic bind nonce and places
  the far-below-touch resting bind order.
- `tests/score.test.mjs` — offline checks: session calendar with the
  early close, scoring sign, weight caps, bind nonce shape.

## Run it

```sh
node tests/score.test.mjs
MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=/tmp/out node main.ts
cd node && CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=... node bind.mjs
cd node && CT_API_KEY=... RACE_COMMIT8=<first 8 of submitted commit> node bot.mjs
```

API keys come from the local environment only and are never committed.
