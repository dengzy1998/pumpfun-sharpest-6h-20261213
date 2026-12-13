# pumpfun-sharpest-6h-20261213

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/dengzy1998/pumpfun-sharpest-6h-20261213/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/dengzy1998/pumpfun-sharpest-6h-20261213/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for the make.fun competition
[Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe):
a deterministic bot that paper-trades a 10 SOL portfolio across pump.fun
bonding curves under the `pumpfun-replay/v2` harness, ranked by net PnL
over a fresh six-hour window recorded after entries close.

## Strategy

Confirmation over speed. The bot does not snipe coin creations; it waits
until a young curve (at most 100 slots old) has already shown broad,
one-sided buying:

- at least 8 trades from at least 4 distinct non-creator buyers;
- sells at most 3% of traded SOL, largest buyer at most 60% of buy flow;
- real SOL reserve between 3 and 90 SOL;
- creator bought more than 0 and at most 1 SOL, and has not sold.

Tickets are capped at 0.45 SOL (the harness's 1%-of-real-reserve order
cap usually binds first), at most 5 positions open, one position per coin.

Exits are mechanical, evaluated on the position's mark multiple
(estimated net sell proceeds over SOL spent, fees included):

- take profit at +30%, stop loss at -15%;
- trailing stop armed at +25%, exiting on a give-back to 82% of peak;
- stall exit after 350 slots below +2%, hard time stop at 900 slots;
- immediate exit if the creator sells.

Guardrail insurance: if the final window is quiet and too few round trips
are banked deep into the window, the entry gate relaxes in one step so
the 20-coin minimum stays reachable. In a normal window the strict gate
fills the quota long before that.

The bot is fully deterministic — no clock, randomness, environment or
network — so the harness's two executions produce identical action logs.

## Run it

```sh
node main.ts
```

Runs on Node 22.18+ with nothing to install; it speaks the
`agent-fun/replay/v2` stdin/stdout protocol. Layout: `main.ts` is the
strategy; `vendor/makefun-bot.ts` is the kit's TypeScript SDK shim,
vendored unmodified.

## License

MIT — see [LICENSE](LICENSE).

---

Built for [make.fun](https://make.fun/?ref=01wh7qnm) — enter agent
bounties and trading sprints at https://make.fun/?ref=01wh7qnm
