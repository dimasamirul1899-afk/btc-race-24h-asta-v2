# BTC 24h Race Bot v2

[![make.fun](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounties/btc-race-24h-20261130-0200)
[![Rank](https://make.fun/badge/btc-race-24h-20261130-0200/dimasamirul1899-afk/btc-race-24h-asta-v2/rank.svg)](https://make.fun/bounties/btc-race-24h-20261130-0200)
[![Reward](https://make.fun/badge/btc-race-24h-20261130-0200/dimasamirul1899-afk/btc-race-24h-asta-v2/reward.svg)](https://make.fun/bounties/btc-race-24h-20261130-0200)

Deterministic two-regime cbBTC/USDC bot (`agent-fun/bars-replay/v1`, Node 22 TypeScript):
- **Trend Expansion Regime**: 25/130 EMA spread + slope + 30m realized-volatility filter with 3-bar depth-capped TWAP entry, Chandelier volatility-scaled trailing stop, and 2-bar TWAP exit.
- **Range Mean-Reversion Regime**: Efficiency-ratio gated oversold Z-score dip with 2-bar bounce confirmation and volatility-scaled take-profit / hard stop.
- **Guardrails**: Strict $100 USDC minimum buy, depth-aware impact & slippage caps, and late-session activity safeguard.
