# Pump.fun 6H Paper Sprint — Launch Sniper + Rise Cap

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/galih90/pumpfun-paper-sprint-2/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/galih90/pumpfun-paper-sprint-2/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) on make.fun. It trades 10 SOL of paper money on a 6-hour replay of Pump.fun bonding-curve events, speaking `agent-fun/replay/v2` over stdin/stdout.

## Strategy: launch sniper + rise cap

Only buy a coin while it is still a fresh, honest-looking launch:

- **Fresh:** at most 30 slots after its `CreateEvent`.
- **Early crowd:** 1–3 distinct non-creator buyers so far.
- **Creator behaving:** the creator has not sold, and bought at most 2.5 SOL in the creation slot.
- **Sane size:** real SOL reserve between 1 and 30 SOL.
- **Not already run away:** the marginal price (virtual quote / virtual token) has risen at most 15% since creation.

**Sizing:** 0.1 SOL per coin, capped at 1% of the coin's real reserve (minimum buy 0.01 SOL, so every round trip counts toward the 20-coin guardrail). Buy slippage 1500 bps.

**Exits — the whole position, whichever trips first:**

- Take profit at +15% on the marginal price.
- Stop loss at −10%.
- Holding limit of 20 slots.
- Immediately if the creator sells.

At most 5 open positions, one entry per coin, no adding or pyramiding. Fully deterministic: no clock, no randomness, no environment, no network, no I/O — every decision comes from the batches the harness sends.

## Layout

- `main.ts` — entrypoint: hands the strategy to the vendored wire shim.
- `strategy.ts` — the launch sniper (`LaunchSniper`): entry filters, sizing, exits.
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` shim, byte-identical, kept out of the authorship counts.

## Run it

Grade locally with the competition kit (Docker is not needed; the process driver runs the bot directly):

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

The grader runs `node /bot/main.ts` on Node 22 with type stripping — no build step, no install.
