// Dip-buying mean reversion on established pump.fun mints (paper only).
//
// Idea: most fresh mints die, but a mint that has already attracted real
// reserve and many trades, then sells off hard while buyers step back in,
// often snaps part-way back toward its recent reference price. We buy only
// that confirmed dip (never the falling knife itself), size small, take a
// modest profit, and cut fast when the snap-back fails. Every mint is bought
// at most once, so distinct-mint count grows with every round trip.
//
// Deterministic: no clock, no randomness, no network, no environment reads.
// All decisions derive from the batches the harness sends, in order.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- entry parameters (v1) -------------------------------------------------
const MIN_TRADES = 60; // established: this many trades already seen
const MIN_AGE_SLOTS = 400; // ~2.7 min of chain time since first seen
const MIN_REAL_SOL = 6; // real SOL reserve: real money already in the curve
const DIP_MIN = 0.26; // price at least 26% below reference
const DIP_MAX = 0.62; // ...but not more than 62% below (that is a corpse)
const BOUNCE_MIN = 0.035; // price already 3.5% off the dip trough
const BUY_FLOW_RATIO = 0.8; // decayed buy vs sell volume (the bounce itself
// is the primary confirmation; a dip is by construction sell-heavy, so
// demanding buy dominance on top of a 3.5% bounce filters out real entries)
const BUY_FLOW_MIN_SOL = 0.4; // decayed recent buy volume floor
const TARGET_SOL = 0.55; // desired ticket, capped by the 1%-of-reserve rule
const MIN_TICKET_SOL = 0.04;
const MAX_BUYS_PER_BATCH = 3;

// ---- exit parameters -------------------------------------------------------
const TAKE_PROFIT = 0.14;
const STOP_LOSS = -0.13;
const TRAIL_ARM = 0.1; // trailing exit arms after +10%
const TRAIL_GIVEBACK = 0.06; // ...and fires on a 6% fall from the peak price
const TIME_STOP_SLOTS = 1800; // ~12 min: a snap-back that has not come, won't
const STALE_SLOTS = 700; // no trade on the mint for this long: leave

interface MintStats {
  firstSlot: number;
  lastSlot: number;
  trades: number;
  price: number; // lamports per token unit (virtual reserves ratio)
  refPrice: number; // slow reference: decayed peak blended with slow EWMA
  ewma: number;
  peak: number;
  trough: number; // lowest price since price fell below 85% of reference
  buyFlow: number; // decayed buy volume, SOL
  sellFlow: number; // decayed sell volume, SOL
  flowSlot: number; // slot the flow decay was last applied at
  realSol: number;
  complete: boolean;
}

interface HeldInfo {
  entrySlot: number;
  peakPrice: number;
}

export class DipReversion {
  private mints = new Map<string, MintStats>();
  private held = new Map<string, HeldInfo>();
  private everBought = new Set<string>();
  private firstBatchSlot: number | null = null;

  /** Fold one batch's events into the per-mint statistics. */
  private observe(batch: Batch): void {
    for (const e of batch.events ?? []) {
      if (!e || typeof e.mint !== 'string' || e.mint.length === 0) continue;
      if (e.event === 'CompleteEvent') {
        const s = this.mints.get(e.mint);
        if (s) s.complete = true;
        continue;
      }
      const vq = Number((e as { virtual_quote_reserves?: string }).virtual_quote_reserves);
      const vt = Number((e as { virtual_token_reserves?: string }).virtual_token_reserves);
      if (!Number.isFinite(vq) || !Number.isFinite(vt) || vq <= 0 || vt <= 0) continue;
      const price = vq / vt;
      if (!Number.isFinite(price) || price <= 0) continue;
      const slot = typeof e.slot === 'number' && Number.isFinite(e.slot) ? e.slot : batch.slot;

      let s = this.mints.get(e.mint);
      if (!s) {
        s = {
          firstSlot: slot, lastSlot: slot, trades: 0, price, refPrice: price,
          ewma: price, peak: price, trough: price, buyFlow: 0, sellFlow: 0,
          flowSlot: slot, realSol: 0, complete: false,
        };
        this.mints.set(e.mint, s);
      }
      if (e.event === 'CreateEvent') {
        s.price = price;
        s.lastSlot = slot;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;

      // Decay the volume-flow gauges toward this slot (half-life ~250 slots).
      const gap = Math.max(0, slot - s.flowSlot);
      if (gap > 0) {
        const decay = Math.pow(0.5, gap / 250);
        s.buyFlow *= decay;
        s.sellFlow *= decay;
        s.flowSlot = slot;
        // The reference peak also forgets slowly (half-life ~6000 slots) so a
        // mint that permanently repriced is not "on sale" forever.
        s.peak *= Math.pow(0.5, gap / 6000);
        if (s.peak < price) s.peak = price;
      }
      const quote = Number((e as { quote_amount?: string }).quote_amount) / SOL;
      if (Number.isFinite(quote) && quote > 0) {
        if ((e as { is_buy?: boolean }).is_buy) s.buyFlow += quote;
        else s.sellFlow += quote;
      }
      s.trades += 1;
      s.lastSlot = slot;
      s.price = price;
      s.ewma = s.ewma * 0.985 + price * 0.015;
      if (price > s.peak) s.peak = price;
      s.refPrice = Math.max(s.ewma, s.peak * 0.92);
      if (price < s.refPrice * 0.85) {
        if (price < s.trough || s.trough > s.refPrice * 0.85) s.trough = price;
      } else {
        s.trough = price;
      }
      const real = Number((e as { real_quote_reserves?: string }).real_quote_reserves) / SOL;
      if (Number.isFinite(real) && real >= 0) s.realSol = real;
    }
  }

  /** How far entry standards relax so the 20-distinct-mint guardrail is met. */
  private urgency(batch: Batch): number {
    if (this.firstBatchSlot === null) this.firstBatchSlot = batch.slot;
    const elapsed = Math.max(0, batch.slot - this.firstBatchSlot);
    const distinct = this.everBought.size;
    // Pace: aim for 20 distinct mints well inside a 6h window (~54k slots);
    // relax in steps only when clearly behind that pace.
    if (distinct >= 24) return 0;
    if (elapsed > 30000 && distinct < 20) return 3;
    if (elapsed > 18000 && distinct < 14) return 2;
    if (elapsed > 9000 && distinct < 8) return 1;
    return 0;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.observe(batch);
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // Track held positions; forget ones the account no longer reports.
    for (const mint of [...this.held.keys()]) {
      if (!state.positions.has(mint)) this.held.delete(mint);
    }
    for (const mint of state.positions.keys()) {
      if (!this.held.has(mint)) {
        const s = this.mints.get(mint);
        this.held.set(mint, { entrySlot: slot, peakPrice: s ? s.price : 0 });
      }
    }

    // ---- exits first: freeing a slot matters more than a new idea ----------
    const selling = new Set<string>();
    for (const [mint, holding] of state.positions) {
      const s = this.mints.get(mint);
      const info = this.held.get(mint);
      if (!s || !info || holding.token_amount <= 0n) continue;
      if (s.price > info.peakPrice) info.peakPrice = s.price;
      const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (!Number.isFinite(entryPrice) || entryPrice <= 0) continue;
      const gain = s.price / entryPrice - 1;
      const peakGain = info.peakPrice / entryPrice - 1;
      const giveback = info.peakPrice > 0 ? 1 - s.price / info.peakPrice : 0;
      const heldSlots = slot - info.entrySlot;
      const quietSlots = slot - s.lastSlot;
      const exit =
        s.complete ||
        gain >= TAKE_PROFIT ||
        gain <= STOP_LOSS ||
        (peakGain >= TRAIL_ARM && giveback >= TRAIL_GIVEBACK) ||
        heldSlots >= TIME_STOP_SLOTS ||
        (quietSlots >= STALE_SLOTS && heldSlots >= 300);
      if (exit && !state.pending.size) {
        orders.push({
          side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 1500,
        });
        selling.add(mint);
      } else if (exit) {
        // A pending order exists somewhere; still sell unless this mint has one.
        let mintPending = false;
        for (const p of state.pending.values()) if (p.order.mint === mint) mintPending = true;
        if (!mintPending) {
          orders.push({
            side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 1500,
          });
          selling.add(mint);
        }
      }
    }

    // ---- entries -------------------------------------------------------------
    const relax = this.urgency(batch);
    const minTrades = [MIN_TRADES, 40, 25, 15][relax];
    const minAge = [MIN_AGE_SLOTS, 300, 200, 120][relax];
    const minReal = [MIN_REAL_SOL, 4, 2.5, 1.5][relax];
    const dipMin = [DIP_MIN, 0.2, 0.15, 0.1][relax];
    const bounceMin = [BOUNCE_MIN, 0.025, 0.015, 0.008][relax];
    const flowRatio = [BUY_FLOW_RATIO, 0.72, 0.62, 0.5][relax];

    const maxOpen = state.hello.caps.max_open_positions;
    let freeSlots = maxOpen - state.committedPositionCount() + selling.size;
    let freeCash = state.freeCashLamports();
    if (freeSlots <= 0 || freeCash <= 0n) return orders.slice(0, state.hello.caps.max_orders_per_batch);

    interface Candidate { mint: string; score: number; ticket: bigint }
    const candidates: Candidate[] = [];
    for (const [mint, s] of this.mints) {
      if (s.complete || this.everBought.has(mint) || state.positions.has(mint)) continue;
      if (s.trades < minTrades || slot - s.firstSlot < minAge) continue;
      if (s.realSol < minReal || s.refPrice <= 0 || s.price <= 0) continue;
      if (slot - s.lastSlot > 120) continue; // must be trading right now
      // Dip depth is measured at the trough: by the time the bounce confirms,
      // the current price has already recovered part of the dip.
      const dip = 1 - s.trough / s.refPrice;
      if (dip < dipMin || dip > DIP_MAX) continue;
      if (s.price > s.refPrice * 0.85) continue; // snap-back already spent
      const bounce = s.trough > 0 ? s.price / s.trough - 1 : 0;
      if (bounce < bounceMin) continue;
      if (s.buyFlow < BUY_FLOW_MIN_SOL * (relax >= 2 ? 0.5 : 1)) continue;
      if (s.buyFlow < s.sellFlow * flowRatio) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap <= 0n) continue;
      let ticket = BigInt(Math.floor(TARGET_SOL * SOL));
      const capTicket = (cap * 95n) / 100n;
      if (ticket > capTicket) ticket = capTicket;
      if (ticket < BigInt(Math.floor(MIN_TICKET_SOL * SOL))) continue;
      // Rank: deeper confirmed dip, stronger buy flow, deeper reserve.
      const score = dip * 2 + Math.min(bounce, 0.3) + Math.min(s.buyFlow, 3) * 0.15
        + Math.min(s.realSol, 60) * 0.004;
      candidates.push({ mint, score, ticket });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let buys = 0;
    for (const c of candidates) {
      if (buys >= MAX_BUYS_PER_BATCH || freeSlots <= 0) break;
      const txFee = state.txFeeLamports();
      let ticket = c.ticket;
      if (ticket + txFee > freeCash) ticket = freeCash - txFee;
      if (ticket < BigInt(Math.floor(MIN_TICKET_SOL * SOL))) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: ticket, max_slippage_bps: 800 });
      this.everBought.add(c.mint);
      freeCash -= ticket + txFee;
      freeSlots -= 1;
      buys += 1;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }
}
