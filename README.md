# Tidy Momentum — Pump.fun 6H Paper Trading

![make.fun competition](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)
![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/IqbalRebel21/musecloe-pumptidy-20261216/rank.svg)
![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/IqbalRebel21/musecloe-pumptidy-20261216/reward.svg)

Entry for the [make.fun](https://make.fun) Pump.fun 6H Paper Trading Sprint
(`u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5`), harness
`pumpfun-replay/v2`. Paper money only: the bot answers the replay harness's
hello/batch/order protocol and never touches a real wallet, the network, the
clock, or a random source, so two runs over the same batch stream produce
byte-identical order logs.

## Strategy

Most fresh bonding curves die, so the bot never buys a creation blind. It
tracks every mint it sees (distinct buyers, decayed buy/sell flow, price vs
first print and vs peak, creator behaviour) and only enters proven coins:

- at least 25 distinct buyers and 25 trades, real SOL reserve between 4 and 90;
- decayed buy flow at least matching sell flow, price not in free fall;
- either a proven runner (price ≥ 2.2× its first print) or a shallow
  pullback (78–96% of peak) on a deep curve (≥ 18 SOL real reserve);
- creator-dominated buying or a creator dump blacklists the mint.

One ticket per mint (target 0.3 SOL, bounded by the 1%-of-reserve order cap),
never averaged up. Exits: trailing give-back (arms at +25% value/cost, exits
at 78% of peak ratio), −17% stop-loss, flow flip, creator dump, 150 slots of
inactivity, or a 1000-slot time stop. No near take-profit — capping winners
starved the portfolio. Ticket size scales down as marked drawdown grows
(guardrail is 50%), and if distinct-mint count lags the clock late in the
window, dust-size (0.02–0.05 SOL) entries insure the guardrail of round trips
≥ 0.01 SOL on at least 20 distinct mints.

## Layout

- `main.ts` — entrypoint; wires the vendored protocol shim to the strategy.
- `strategy.ts` — all trading logic and tunable parameters.
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied unchanged.

## Local dev-window results and rejected variants

Graded locally with the kit CLI (`grade-local`, process driver) on the
published dev window. Final parameters: **net PnL −1.19 SOL**, 111 coins,
111 round trips, win rate 18.9%, max drawdown 19.2%, guardrails met. The dev
window is one 24-hour sample; the final is a fresh 6 hours, so these numbers
are a sanity check, not a forecast.

Variants tried and rejected on the same dev window:

| Variant | Net PnL (SOL) | Why rejected |
|---|---|---|
| Broad early momentum (buyers ≥ 6, up ≥ 1.12×, TP 1.5×/SL 0.8×, add-ons) | −3.62 | Chasing fresh coins loses after fees; 185 coins, win rate 20.5% |
| Selective entry + add-ons to 1.2 SOL positions | −5.50 | Exit sales crashed thin curves; drawdown 62.8% breached the 50% guardrail |
| Selective entry + reserve-relative add-on cap | −3.72 | Still the biggest losers were averaged-up positions (≈ −1 SOL each) |
| Tighter entry (buyers ≥ 40, up ≥ 3×, buy slippage 700 bps) | −1.65 | Fewer, later entries; missed the runners that pay |
| Tighter exits (SL 0.88×, trail 1.18×/0.82, 600-slot hold) | −1.72 | Stopped out of noise; winners cut too early |
| Looser exits (SL 0.8×, trail 1.3×/0.72, 1500-slot hold) | −1.43 | Gave back too much; slots blocked longer |

## License

MIT — see `LICENSE`.
