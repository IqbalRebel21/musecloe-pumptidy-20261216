// Tidy Momentum -- entrypoint for the pump.fun 6H paper-trading sprint.
//
// The harness (agent-fun/replay/v2) sends one hello, then a batch of chain
// events per slot, and expects exactly one reply of orders per batch. This
// file only wires the vendored protocol shim to the strategy in strategy.ts:
// hello carries the caps and fees, each batch carries events, marks, fills
// and the account, and our reply is the orders list for that slot. All
// trading logic -- which mints to buy, sizing under the per-batch reserve
// cap, and when to sell -- lives in strategy.ts. Paper money only: orders
// are simulated by the replay harness, nothing here touches a real wallet,
// the network, the clock, or a random source, so two runs of the same batch
// stream produce byte-identical order logs.

import { runBot } from './vendor/makefun-bot.ts';
import { TidyMomentum } from './strategy.ts';

const strategy = new TidyMomentum();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
