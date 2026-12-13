// Pump.fun Paper Sprint entry: dip-buying mean reversion (paper SOL only).
// The strategy lives in strategy.ts; this file only wires it to the harness
// shim. No network, no clock, no randomness: identical input, identical log.

import { runBot } from './vendor/makefun-bot.ts';
import { DipReversion } from './strategy.ts';

const strategy = new DipReversion();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
