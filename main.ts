// Pump.fun 6H Paper Sprint — launch sniper with a rise cap.
//
// Entrypoint, run by the grader as `node /bot/main.ts` (Node 22, type
// stripping, no build step, no network). The wire protocol
// (agent-fun/replay/v2) is owned by the vendored shim in
// vendor/makefun-bot.ts; this file only hands it the strategy.
//
// One reply per batch goes out on stdout; nothing is written to stderr
// unless the shim itself throws.

import { runBot } from './vendor/makefun-bot.ts';
import { LaunchSniper } from './strategy.ts';

// One strategy instance per run: all of its state (which launches it has
// seen, what it holds, where it entered) lives here and nowhere else, so a
// fresh process always starts from a clean slate.
async function main(): Promise<void> {
  const sniper = new LaunchSniper();
  await runBot({
    onBatch(state, batch) {
      return sniper.decide(state, batch);
    },
  });
}

await main();
