# btc-race-4h-20261201-1000-entry

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/c/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Mastomy2/btc-race-4h-20261201-1000-entry/rank.svg)](https://make.fun/c/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Mastomy2/btc-race-4h-20261201-1000-entry/reward.svg)](https://make.fun/c/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A cbBTC 1-minute scalp bot for make.fun's "BTC scalp race" bounty. A Node 22 TypeScript program (stdlib + the kit's vendored bars shim only) that trades Coinbase Wrapped BTC (cbBTC) against USDC minute by minute on the `agent-fun/bars-replay/v1` protocol, long only, starting from $1,000 of paper money.

Method: the single harness position is sliced into virtual $120 units (8 max), so every partial sell stays above the $100 minimum notional. Range units buy near the trailing 120-bar low (within 15 bps, low at least 4 bars old, 20-bar return above -60 bps), after a 90-bar warm-up, and exit at +70 bps take-profit, -120 bps stop, a 30 bps trailing stop once +40 bps is banked, or after 180 bars — with the stop tightened to -50 bps in the last 30 bars of a chunk so late units are not flattened deep underwater. Dip scalps buy 8 bps under EMA-12 while the close is above EMA-60, exiting at +50/-40 bps. A pacer keeps the race guardrail (at least 20 trades per 240-bar window): it paces toward 24 trades a window and buys on a tick-up whenever it trails that pace, exiting at +/-15 bps or after 3 bars. No wall clock, no randomness, no network: two runs on the same bars give byte-identical replies.

Local backtest on the published dev window (1,440 one-minute bars, exact fee/slippage/impact model from the kit's harness source), verified with the kit's own grader (`grade-local`, process driver): **net PnL +$11.72** (142 trades), max drawdown 1.41%, status finished, error null, both runs reproduced byte-identically. On every standalone 240-bar slice of the dev window the bot trades 24-29 times, so the guardrail holds on any 4-hour window; the worst slice is the -140 bps drift block at -$13.83.

## Run it

```sh
node main.ts
```

The bot reads NDJSON `hello` / `batch` messages on stdin and writes one `reply` per batch on stdout. `vendor/makefun-bars.ts` is a byte-for-byte copy of the kit's TypeScript SDK shim.

---

<sub>Entered on [make.fun](https://make.fun/?ref=94ztz8n6&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
