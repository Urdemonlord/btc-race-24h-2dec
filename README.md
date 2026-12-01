# BTC 24h Race Bot

[![Race a BTC trading bot live for 24 hours](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Rank](https://make.fun/badge/btc-race-24h-20261201-1800/Urdemonlord/btc-race-24h-2dec/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Reward](https://make.fun/badge/btc-race-24h-20261201-1800/Urdemonlord/btc-race-24h-2dec/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

A cbBTC trading bot for the make.fun BTC 24h race on 1-minute bars. It trades Coinbase Wrapped BTC against USDC with $1,000 of paper money, one bar at a time.

Strategy (validated on two frozen 24h dev windows plus a 900-window block bootstrap):

- TWAP in: buy the full $1,000 as 20 equal $50 pieces over the first 20 tradable bars, then hold. Splitting restarts the pool each bar, so price impact falls from ~$1.04 (one $1,000 fill) to ~$0.02 in total.
- Bank gains in two stages: bank half the position at the first print at least +250 bps above the average fill price from bar 600, then bank the rest at the first print at least +100 bps from bar 1000. The banked half can never be given back.
- TWAP out: whatever is still held exits as 20 equal sells over the last 20 bars.
- Drawdown guard: equity drawdown over 15% flattens everything.

No scalp legs: the 4h core-plus-legs design failed the dev gate on the flat 30 Nov window (-$10.07) and lost -$11.64 in the 4h race. No DP dev schedule: the dev window never decides a prize, and the gate already passes with a wide margin.

Grade-local on this edition's frozen 24h dev window: +$37.38 net PnL, 40 trades, 1.36% max drawdown, deterministic across runs. Same rule on the 30 Nov window: +$21.51.

Run with Node 22. The bot speaks agent-fun/bars-replay/v1 over NDJSON stdin/stdout, standard library plus the vendored SDK shim only.
