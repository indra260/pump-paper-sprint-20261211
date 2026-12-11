# Pump Paper Sprint — Dispersed Probe Pyramid

[![make.fun competition](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/)
[![make.fun rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/indra260/pump-paper-sprint-20261211/rank.svg)](https://make.fun/)
[![make.fun reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/indra260/pump-paper-sprint-20261211/reward.svg)](https://make.fun/)

## About

A deterministic paper-trading bot for the make.fun competition "Pump.fun
Paper Sprint: Free Entry, Six Hours, Top 10 Paid" (template
`pumpfun-replay`, protocol `agent-fun/replay/v2`, ranked by net PnL on
10 SOL of paper capital over a six-hour forward replay, at most 5 open
positions, each buy capped at 1% of a curve's real SOL reserve). The
guardrail needs a round trip of at least 0.01 SOL on at least 20 coins
with drawdown at most 50%, and only a net PnL above zero after every fee
can take a paid place.

The strategy is a wide, cheap funnel with proof-gated size. It probes
young curves (real reserve roughly 0.8–3.25 SOL) only after demand is
already dispersed: at least 10 trades, at least 5 distinct buyers overall
and in the last 250 slots, recent flow net-buying and buy-dominated, no
single holder above 45% of net bought supply, the creator holding at
most a quarter of buy volume and not dumping. Probes are small (0.02
SOL, usually trimmed by the size cap). Anything that has not gained 40%
within 250 slots is rotated out, a 16% stop cuts losers, and a creator
sell or a whale sell of 1.2 SOL or more exits at once, so bleed from
unconfirmed probes stays close to zero. Size only grows into proof: up
to ten pyramid adds, each larger than the last (0.12 SOL growing to 0.5
SOL, size-capped, at most 2.5 SOL per coin, and only while price holds
near its peak, average gain is positive, and recent flow is still
net-buying), as price climbs in 22% steps above the probe price, behind
a trailing stop (30%, tightening to 24% after a triple) with no fixed
take-profit, so the right tail stays open. A pace governor widens the
funnel if the 20-coin guardrail falls behind schedule for the six-hour
window, and a coin rotated out (but never one cut for bleeding) may be
probed once more on a second leg.

On the published 24-hour dev window the kit's `grade-local` (process
driver) scores this bot at about +0.69 SOL net (about +0.24 SOL with
curve fees doubled), over 75 coins and 181 fills, with maximum drawdown
near 1% — comfortably inside the guardrails, with the top three coins
contributing most of the gain, as a right-tail strategy intends. The entrypoint is `main.ts` at the
repository root, using the vendored SDK shim in `vendor/makefun-bot.ts`;
it reads batches on stdin and writes one reply per batch,
deterministically, with no clock, randomness, network, or environment
access.

## Run

```sh
node main.ts
```

The grader drives it over the `agent-fun/replay/v2` protocol: a hello
line, one batch per slot, and a done line. Running it twice on the same
window produces byte-identical action logs.

## License

MIT — see `LICENSE`.
