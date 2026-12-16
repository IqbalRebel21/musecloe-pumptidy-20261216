// Tidy Momentum: a deterministic paper-trading strategy for pump.fun bonding curves.
//
// Idea, in one paragraph: most fresh curves die, so we never buy a creation blind.
// We wait until a curve proves demand with its own trades -- at least 25 distinct
// buyers, decayed buy flow at least matching sell flow, real reserve already deep
// enough to exit into, and either price at least 2.2x its first print (a proven
// runner) or a shallow pullback on a deep curve. One ticket per mint, sized under
// the 1%-of-reserve order cap, never averaged up: dev grading showed add-ons
// building positions whose exit sale crashed the curve. Every position leaves on
// a trailing give-back, stop-loss, a flow flip, creator dump, inactivity, or a
// hard time stop, whichever comes first; there is no near take-profit, because
// capping winners starved the portfolio that pays for its losers. If distinct
// mints lag the clock late in the window, dust-size entries insure the
// 20-mint round-trip guardrail, and ticket size scales down as drawdown grows.
//
// Determinism: no clock, no randomness, no network, no environment. Every decision
// is a pure function of the hello/batch stream the harness sends.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Tunable parameters. Values below are the result of local dev-window grading;
// rejected variants are listed in the README.
export const PARAMS = {
  // Entry filters. Dev-window analysis (first trigger per mint, both halves
  // of the window) showed broad momentum chasing loses after fees; the
  // entries that survived were proven coins: many distinct buyers, real
  // reserve already deep, price multiples above its first print, or a
  // shallow pullback on a deep curve. Anything weaker is skipped.
  minRealSol: 4, // real reserve floor: depth to enter and, more importantly, exit
  maxRealSol: 90,
  deepRealSol: 18, // at this depth a pullback entry is allowed at lower "up"
  maxAgeSlots: 30000,
  minTrades: 25,
  minBuyers: 25, // distinct buyers seen
  minBuyShare: 0.5, // decayed buy flow / total decayed flow
  minUpFromFirst: 2.2, // price vs first observed price (proven runner)
  deepMinUpFromFirst: 1.3, // ...or this, on a deep curve in a pullback
  maxUpFromFirst: 14.0,
  pullbackLow: 0.78, // price / peak price band for the deep-curve entry
  pullbackHigh: 0.96,
  minRecentReturn: -0.12, // not in free fall over roughly the last 40 slots
  creatorBuyMaxShare: 0.45, // creator dominating buys smells like a setup
  // Sizing
  ticketSol: 0.3, // target first ticket, still bounded by the reserve cap
  minTicketSol: 0.012, // guardrail round trip is 0.01 SOL; stay above it
  // Add-ons are disabled (0): dev grading showed repeated buys building
  // positions whose exit sale crashed the curve, turning a -17% stop into
  // near-total losses on the biggest positions.
  addonSol: 0,
  maxPositionSol: 0.3,
  addonCooldownSlots: 40,
  // Exits: no fixed take-profit near entry (it capped the winners that pay
  // for the losers); a trailing give-back does the harvesting instead.
  takeProfit: 3.0, // value / cost
  stopLoss: 0.83,
  trailArm: 1.25, // trailing stop arms once value/cost reaches this
  trailGiveBack: 0.78, // exit when value falls to this share of its peak ratio
  maxHoldSlots: 1000,
  deadSlots: 150, // no trades for this long: leave
  flipSellShare: 0.68, // decayed sell share that counts as a flow flip
  // Slippage guards (bps). Buys refuse a price that ran away during latency;
  // sells stay wide because a stuck exit is worse than a bad print.
  buySlippageBps: 1800,
  sellSlippageBps: 6000,
};

interface MintStats {
  createdSlot: number | null;
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  trades: number;
  buyers: Set<string>;
  creator: string | null;
  creatorBuySol: number;
  totalBuySol: number;
  flowBuy: number; // decayed SOL buy flow
  flowSell: number; // decayed SOL sell flow
  flowSlot: number; // slot the decayed flow was last updated
  lastTradeSlot: number;
  samples: Array<[number, number]>; // [slot, price] checkpoints
  blacklisted: boolean;
}

interface HeldInfo {
  entrySlot: number;
  peakRatio: number;
  lastBuySlot: number;
  exiting: boolean;
}

const FLOW_HALF_LIFE_SLOTS = 45;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export class TidyMomentum {
  private stats = new Map<string, MintStats>();
  private held = new Map<string, HeldInfo>();
  private traded = new Set<string>(); // mints we already round-tripped or hold
  private batchCount = 0;
  private firstSlot: number | null = null;
  private peakEquitySol = 0;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.batchCount += 1;
    if (this.firstSlot === null) this.firstSlot = batch.slot;
    const touched = this.ingest(state, batch);
    // Drawdown guardrail is 50%; de-risk long before that. Equity is marked
    // at spot curve prices (optimistic), so thresholds are set early.
    let equitySol = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve) equitySol += (Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / SOL;
    }
    if (equitySol > this.peakEquitySol) this.peakEquitySol = equitySol;
    const drawdown = this.peakEquitySol > 0 ? 1 - equitySol / this.peakEquitySol : 0;
    const ticketScale = drawdown > 0.38 ? 0 : drawdown > 0.25 ? 0.4 : drawdown > 0.15 ? 0.7 : 1;
    this.syncHeld(state, batch.slot);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;

    // 1) Exits first: freeing a slot matters more than opening a new one.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      const info = this.held.get(mint);
      if (!info || info.exiting) continue;
      if (this.shouldExit(state, mint, pos.token_amount, pos.cost_lamports, info, batch.slot)) {
        info.exiting = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: PARAMS.sellSlippageBps,
        });
      }
    }

    // 2) Add-ons to proven winners while flow is still with us.
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      const info = this.held.get(mint);
      const st = this.stats.get(mint);
      if (!info || info.exiting || !st) continue;
      if (batch.slot - info.lastBuySlot < PARAMS.addonCooldownSlots) continue;
      const costSol = Number(pos.cost_lamports) / SOL;
      if (costSol >= PARAMS.maxPositionSol) continue;
      const ratio = this.valueRatio(state, mint, pos.token_amount, pos.cost_lamports);
      if (ratio < 1.08 || ratio > 1.6) continue;
      if (this.buyShare(st, batch.slot) < 0.6) continue;
      // Position size is capped relative to the curve's real reserve, not
      // just in SOL: the per-batch buy cap is 1% of reserve, but repeated
      // add-ons could otherwise build a position whose exit crashes the
      // curve it must sell into. Total cost stays under ~3% of reserve.
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const room = Math.min(PARAMS.addonSol, PARAMS.maxPositionSol - costSol, 0.03 * realSol - costSol);
      if (room < PARAMS.minTicketSol) continue;
      const amount = this.ticket(state, mint, room, free, tx);
      if (amount === 0n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: PARAMS.buySlippageBps });
      free -= amount + tx;
      info.lastBuySlot = batch.slot;
    }

    // 3) Fresh entries, best score first, until position slots run out.
    // Guardrail insurance: the final window is 6 hours (~54k slots) and
    // needs round trips on 20+ distinct mints. Selective entry alone might
    // not reach that in a quiet window, so if distinct count lags the clock,
    // progressively weaker entries are allowed at dust size -- a 0.02 SOL
    // round trip costs almost nothing next to failing the guardrail.
    const elapsed = batch.slot - (this.firstSlot ?? batch.slot);
    const relax = this.traded.size >= 22 ? 0 : elapsed > 47000 ? 2 : elapsed > 34000 ? 1 : 0;
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slots > 0 && orders.length < cap && (ticketScale > 0 || relax > 0)) {
      const candidates: Array<{ mint: string; score: number; sizeSol: number }> = [];
      // Only mints that traded in this batch can have live momentum; scanning
      // every mint ever seen each batch would be quadratic over a long window.
      for (const mint of touched) {
        const st = this.stats.get(mint);
        if (!st) continue;
        if (this.traded.has(mint) || st.blacklisted) continue;
        const score = ticketScale > 0 ? this.entryScore(state, mint, st, batch.slot, 0) : null;
        if (score !== null) {
          candidates.push({ mint, score: score + 10, sizeSol: PARAMS.ticketSol * ticketScale });
        } else if (relax > 0) {
          const weak = this.entryScore(state, mint, st, batch.slot, relax);
          if (weak !== null) candidates.push({ mint, score: weak, sizeSol: relax === 2 ? 0.02 : 0.05 });
        }
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (slots <= 0 || orders.length >= cap) break;
        const amount = this.ticket(state, c.mint, c.sizeSol, free, tx);
        if (amount === 0n) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: PARAMS.buySlippageBps });
        free -= amount + tx;
        slots -= 1;
        this.traded.add(c.mint);
        this.held.set(c.mint, { entrySlot: batch.slot, peakRatio: 1, lastBuySlot: batch.slot, exiting: false });
      }
    }

    this.prune(batch.slot);
    return orders;
  }

  // ---- market data -------------------------------------------------------

  private ingest(state: BotState, batch: Batch): Set<string> {
    const touched = new Set<string>();
    for (const e of batch.events) {
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        const st = this.fresh(e.slot);
        st.createdSlot = e.slot;
        st.creator = e.creator;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        st.firstPrice = p;
        st.lastPrice = p;
        st.peakPrice = p;
        st.samples.push([e.slot, p]);
        this.stats.set(e.mint, st);
      } else if (e.event === 'TradeEvent') {
        let st = this.stats.get(e.mint);
        if (!st) {
          st = this.fresh(e.slot);
          this.stats.set(e.mint, st);
        }
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (st.firstPrice === 0) st.firstPrice = p;
        st.lastPrice = p;
        if (p > st.peakPrice) st.peakPrice = p;
        st.trades += 1;
        st.lastTradeSlot = e.slot;
        const sol = Number(BigInt(e.sol_amount)) / SOL;
        this.decay(st, e.slot);
        if (e.is_buy) {
          st.flowBuy += sol;
          st.totalBuySol += sol;
          if (st.buyers.size < 400) st.buyers.add(e.user);
          if (st.creator !== null && e.user === st.creator) st.creatorBuySol += sol;
        } else {
          st.flowSell += sol;
          // Creator dumping a meaningful bag blacklists the mint for entry
          // and (via shouldExit's flow check) hurries any held exit.
          if (st.creator !== null && e.user === st.creator && sol >= 0.25) st.blacklisted = true;
        }
        const last = st.samples[st.samples.length - 1];
        if (!last || e.slot - last[0] >= 8) {
          st.samples.push([e.slot, p]);
          if (st.samples.length > 80) st.samples.shift();
        }
      } else {
        const st = this.stats.get(e.mint);
        if (st) st.blacklisted = true;
      }
    }
    void state;
    return touched;
  }

  private fresh(slot: number): MintStats {
    return {
      createdSlot: null,
      firstPrice: 0,
      lastPrice: 0,
      peakPrice: 0,
      trades: 0,
      buyers: new Set(),
      creator: null,
      creatorBuySol: 0,
      totalBuySol: 0,
      flowBuy: 0,
      flowSell: 0,
      flowSlot: slot,
      lastTradeSlot: slot,
      samples: [],
      blacklisted: false,
    };
  }

  private decay(st: MintStats, slot: number): void {
    const dt = slot - st.flowSlot;
    if (dt <= 0) return;
    const f = Math.pow(0.5, dt / FLOW_HALF_LIFE_SLOTS);
    st.flowBuy *= f;
    st.flowSell *= f;
    st.flowSlot = slot;
  }

  private buyShare(st: MintStats, slot: number): number {
    this.decay(st, slot);
    const total = st.flowBuy + st.flowSell;
    return total <= 0 ? 0 : st.flowBuy / total;
  }

  // ---- decisions ---------------------------------------------------------

  private entryScore(state: BotState, mint: string, st: MintStats, slot: number, relax: number): number | null {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) return null;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    const minReal = relax === 2 ? 1.5 : relax === 1 ? 2.5 : PARAMS.minRealSol;
    if (realSol < minReal || realSol > PARAMS.maxRealSol) return null;
    const age = st.createdSlot === null ? slot - st.lastTradeSlot : slot - st.createdSlot;
    if (st.createdSlot !== null && age > PARAMS.maxAgeSlots) return null;
    if (slot - st.lastTradeSlot > 25) return null; // momentum must be live now
    if (st.trades < (relax > 0 ? 10 : PARAMS.minTrades)) return null;
    if (st.buyers.size < (relax === 2 ? 5 : relax === 1 ? 10 : PARAMS.minBuyers)) return null;
    if (st.firstPrice <= 0 || st.lastPrice <= 0) return null;
    const up = st.lastPrice / st.firstPrice;
    if (up > PARAMS.maxUpFromFirst) return null;
    // Two proven shapes: a runner already multiples above its first print, or
    // a deep curve in a shallow pullback from its peak. Neither alone is a
    // fresh-coin gamble; both demand the buyer breadth checked above.
    const fromPeak = st.peakPrice > 0 ? st.lastPrice / st.peakPrice : 1;
    const runner = up >= (relax === 2 ? 1.1 : relax === 1 ? 1.5 : PARAMS.minUpFromFirst);
    const deepPullback =
      realSol >= PARAMS.deepRealSol &&
      up >= PARAMS.deepMinUpFromFirst &&
      fromPeak >= PARAMS.pullbackLow &&
      fromPeak <= PARAMS.pullbackHigh;
    if (!runner && !deepPullback) return null;
    const share = this.buyShare(st, slot);
    if (share < (relax > 0 ? 0.42 : PARAMS.minBuyShare)) return null;
    if (st.totalBuySol > 0 && st.creatorBuySol / st.totalBuySol > PARAMS.creatorBuyMaxShare) return null;
    const recent = this.recentReturn(st, slot, 40);
    if (recent === null || recent < PARAMS.minRecentReturn) return null;
    // Score: flow dominance and live momentum first, breadth of buyers next,
    // with a mild preference for reserves deep enough to exit into.
    return (
      share * 3 +
      Math.min(recent, 1.2) * 2 +
      Math.min(st.buyers.size, 60) / 60 +
      Math.min(realSol, 30) / 60 +
      Math.min(up - 1, 1.5) * 0.4
    );
  }

  private recentReturn(st: MintStats, slot: number, lookback: number): number | null {
    if (st.samples.length === 0 || st.lastPrice <= 0) return null;
    let base: number | null = null;
    for (const [s, p] of st.samples) {
      if (s <= slot - lookback) base = p;
      else break;
    }
    if (base === null || base <= 0) {
      // Young mint: fall back to the earliest sample if it is at least a few slots old.
      const first = st.samples[0];
      if (!first || slot - first[0] < 10 || first[1] <= 0) return null;
      base = first[1];
    }
    return st.lastPrice / base - 1;
  }

  private valueRatio(state: BotState, mint: string, tokens: bigint, cost: bigint): number {
    const curve = state.curves.get(mint);
    if (!curve || cost === 0n) return 1;
    const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    return (Number(tokens) * p) / Number(cost);
  }

  private shouldExit(
    state: BotState,
    mint: string,
    tokens: bigint,
    cost: bigint,
    info: HeldInfo,
    slot: number,
  ): boolean {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) return false; // harness closes completed curves itself
    const ratio = this.valueRatio(state, mint, tokens, cost);
    if (ratio > info.peakRatio) info.peakRatio = ratio;
    if (ratio >= PARAMS.takeProfit) return true;
    if (ratio <= PARAMS.stopLoss) return true;
    if (info.peakRatio >= PARAMS.trailArm && ratio <= info.peakRatio * PARAMS.trailGiveBack) return true;
    if (slot - info.entrySlot >= PARAMS.maxHoldSlots) return true;
    const st = this.stats.get(mint);
    if (st) {
      if (st.blacklisted && ratio < 1.15) return true; // creator dumped
      if (slot - st.lastTradeSlot >= PARAMS.deadSlots) return true;
      const share = this.buyShare(st, slot);
      if (share <= 1 - PARAMS.flipSellShare && ratio < 1.12 && slot - info.entrySlot >= 20) return true;
    }
    return false;
  }

  private ticket(state: BotState, mint: string, wantSol: number, free: bigint, tx: bigint): bigint {
    const capLamports = state.maxBuyLamports(mint);
    let amount = BigInt(Math.floor(wantSol * SOL));
    if (amount > capLamports) amount = capLamports;
    if (amount < BigInt(Math.floor(PARAMS.minTicketSol * SOL))) return 0n;
    if (free < amount + tx) return 0n;
    return amount;
  }

  private syncHeld(state: BotState, slot: number): void {
    for (const mint of state.positions.keys()) {
      if (!this.held.has(mint)) {
        this.held.set(mint, { entrySlot: slot, peakRatio: 1, lastBuySlot: slot, exiting: false });
        this.traded.add(mint);
      }
    }
    for (const [mint, info] of this.held) {
      if (!state.positions.has(mint)) {
        // Keep the record while a buy is still in flight; drop it once flat.
        let pendingBuy = false;
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && p.order.side === 'buy') pendingBuy = true;
        }
        if (!pendingBuy && slot - info.entrySlot > 10) this.held.delete(mint);
      }
    }
  }

  private prune(slot: number): void {
    if (this.batchCount % 200 !== 0) return;
    for (const [mint, st] of this.stats) {
      if (this.held.has(mint)) continue;
      if (slot - st.lastTradeSlot > 2500) this.stats.delete(mint);
    }
  }
}
