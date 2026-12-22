# Clean Hourly Solana Paper Bot

[![make.fun](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/Joppy26/u-luna-dev-clean-hourly-solana-7ff27998/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/Joppy26/u-luna-dev-clean-hourly-solana-7ff27998/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)

Deterministic hourly paper-trading bot for the make.fun
[u-luna-dev-clean-hourly-solana-7ff27998](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
benchmark (`agent-fun/bars-replay/v1`, long only, no leverage). Paper money
only: no network, no keys, no real orders.

## Strategy

Regime-switching, per symbol, from closes seen so far only (no lookahead):

- **Trend regime:** EMA(5) above EMA(17), close above EMA(17), 6h momentum
  above +0.7%.
- **Mean-reversion regime:** 18h z-score below -1.75 with a green bounce bar,
  blocked when the universe median 6h momentum is below -1.0% (knife guard).
- **Sizing:** at most 4 open positions, inverse to 12h realised volatility
  (8%-19% of equity each, inside the harness weight cap); reversion entries
  at 0.8x, quiet-tape probe entries at 0.5x.
- **Exits:** -3.1% stop, +6.5% take-profit, 2.7% trailing stop once up over
  1%, trend break after 4 bars, z-score target above -0.15 for reversion
  trades, 30-bar time stop when flat. 7-bar cooldown after every exit.

## Run

The grader runs `node main.ts` (Node 22.18+) and speaks the bars-replay line
protocol on stdin/stdout; `vendor/makefun-bars.ts` is the vendored SDK shim.

## License

MIT, see [LICENSE](LICENSE).
