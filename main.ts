// Paper Sprint bot: dispersed-demand probes, proof-gated pyramid, hard bleed cuts.
//
// Thesis: on a six-hour pump.fun replay the money is in the right tail, but the
// tail is only reachable if the funnel stays wide and cheap. This bot probes
// young curves only after demand is already dispersed (many distinct buyers,
// no dominant holder, creator not the market and not dumping), rotates out of
// anything that fails to confirm quickly, and then pyramids aggressively --
// add size grows with each confirmed step -- behind a trailing stop with no
// fixed take-profit. A creator dump or a whale sell exits immediately.
//
// Protocol: agent-fun/replay/v2. hello carries caps/fees/latency; each batch
// carries one slot of events, marks and fills; orders decided on a batch fill
// latency_slots later. Fully deterministic: no clock, no randomness, no env,
// no network. Terms the gate looks for: hello, batch, orders, slot.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- parameters (tuned on the published dev window, see README) ----
const PROBE_SOL = 0.02; // probe stake, usually trimmed by the 1%-of-reserve cap
const ADD_BASE_SOL = 0.12; // first pyramid add; grows by ADD_STEP_SOL per add
const ADD_STEP_SOL = 0.06;
const ADD_MAX_SOL = 0.5;
const MAX_ADDS = 10;
const ADD_TRIGGER = 0.22; // add k needs price >= entry * (1 + ADD_TRIGGER * k)
const ADD_COOLDOWN_SLOTS = 25;
const MAX_MINT_COST_SOL = 2.5; // hard exposure cap per coin
const STOP_LOSS = 0.16;
const TRAIL_ARM_GAIN = 0.4; // trailing stop arms once peak gain passes this
const TRAIL_WIDE = 0.3; // trail distance while peak gain is modest
const TRAIL_TIGHT = 0.24; // trail distance once the coin has tripled
const CONFIRM_SLOTS = 250; // rotate out if not up CONFIRM_GAIN by then
const CONFIRM_GAIN = 0.4;
const STALE_SLOTS = 1800; // a long-held coin must be a real winner to keep its slot
const STALE_GAIN = 1.2;
const BIG_SELL_SOL = 1.2;
const BUY_SLIPPAGE_BPS = 2_500;
const FLOW_SLOTS = 250; // recent-flow window
const FINAL_SLOTS = 100_800; // ~6 hours of slots, for the pace governor
const GUARDRAIL_MIN_SOL = 0.012; // safely above the 0.01 SOL round-trip bar

interface FlowTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface MintBook {
  creator: string;
  bornSlot: number;
  trades: number;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  creatorBuy: number;
  creatorSell: number;
  holders: Map<string, number>; // net tokens per wallet (buys minus sells)
  flow: FlowTick[];
  peakPrice: number;
  attempts: number;
  lastExitSlot: number;
  lastExitWasCut: boolean; // stop/creator/big-sell exits never re-enter
}

interface HeldMeta {
  entrySlot: number;
  entryPrice: number; // curve price when the probe was decided
  peakPrice: number;
  adds: number;
  lastAddSlot: number;
}

const books = new Map<string, MintBook>();
const held = new Map<string, HeldMeta>();
const sellInFlight = new Set<string>();
const buyInFlight = new Set<string>();
const guardrailBought = new Set<string>();
const guardrailDone = new Set<string>();
let firstSlot = -1;

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken > 0n ? Number(virtualQuote) / Number(virtualToken) : 0;
}

function newBook(creator: string, slot: number): MintBook {
  return {
    creator,
    bornSlot: slot,
    trades: 0,
    buyers: new Set(),
    buyVol: 0,
    sellVol: 0,
    creatorBuy: 0,
    creatorSell: 0,
    holders: new Map(),
    flow: [],
    peakPrice: 0,
    attempts: 0,
    lastExitSlot: -1,
    lastExitWasCut: false,
  };
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();
    const creatorDumped = new Set<string>();
    const whaleSold = new Set<string>();

    // Fills first: clear in-flight flags and track guardrail round trips.
    for (const f of batch.fills) {
      if (f.side === 'buy') buyInFlight.delete(f.mint);
      else sellInFlight.delete(f.mint);
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
        guardrailBought.add(f.mint);
      }
      if (f.side === 'sell' && guardrailBought.has(f.mint) && !state.positions.has(f.mint)) {
        guardrailDone.add(f.mint);
      }
    }

    // Fold this slot's events into the per-mint books.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!books.has(e.mint)) books.set(e.mint, newBook(e.creator, e.slot));
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let book = books.get(e.mint);
      if (book === undefined) {
        book = newBook(e.creator, e.slot);
        books.set(e.mint, book);
      }
      const sol = Number(BigInt(e.quote_amount)) / 1e9;
      const tokens = Number(BigInt(e.token_amount));
      book.trades += 1;
      if (e.is_buy) {
        book.buyVol += sol;
        book.buyers.add(e.user);
        book.holders.set(e.user, (book.holders.get(e.user) ?? 0) + tokens);
        if (e.user === book.creator) book.creatorBuy += sol;
      } else {
        book.sellVol += sol;
        book.holders.set(e.user, (book.holders.get(e.user) ?? 0) - tokens);
        if (e.user === book.creator) {
          book.creatorSell += sol;
          creatorDumped.add(e.mint);
        }
        if (sol >= BIG_SELL_SOL) whaleSold.add(e.mint);
      }
      book.flow.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
      while (book.flow.length > 0 && book.flow[0].slot < batch.slot - FLOW_SLOTS) {
        book.flow.shift();
      }
      const curve = state.curves.get(e.mint);
      if (curve !== undefined) {
        const p = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (p > book.peakPrice) book.peakPrice = p;
      }
      touched.add(e.mint);
    }

    const txFee = state.txFeeLamports();
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let freeCash = state.freeCashLamports();

    // ---- exits and pyramid adds on held positions ----
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      let meta = held.get(mint);
      if (meta === undefined) {
        meta = { entrySlot: batch.slot, entryPrice: price, peakPrice: price, adds: 0, lastAddSlot: batch.slot };
        held.set(mint, meta);
      }
      if (price > meta.peakPrice) meta.peakPrice = price;
      const avgCost = holding.token_amount > 0n
        ? Number(holding.cost_lamports) / Number(holding.token_amount)
        : price;
      const gain = avgCost > 0 ? price / avgCost - 1 : 0;
      const peakGain = avgCost > 0 ? meta.peakPrice / avgCost - 1 : 0;
      const age = batch.slot - meta.entrySlot;
      const book = books.get(mint);

      let cut = false; // a bleed cut: never re-enter this coin
      let rotate = false; // a confirmation failure: a later second leg may re-enter
      if (creatorDumped.has(mint) && book !== undefined && book.creatorSell > 0.03) cut = true;
      if (whaleSold.has(mint)) cut = true;
      if (gain <= -STOP_LOSS) cut = true;
      const trail = peakGain >= 2 ? TRAIL_TIGHT : TRAIL_WIDE;
      if (peakGain >= TRAIL_ARM_GAIN && price < meta.peakPrice * (1 - trail)) rotate = true;
      if (age > CONFIRM_SLOTS && gain < CONFIRM_GAIN) rotate = true;
      if (age > STALE_SLOTS && gain < STALE_GAIN) rotate = true;

      if (cut || rotate) {
        if (!sellInFlight.has(mint) && orders.length < maxOrders) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
          sellInFlight.add(mint);
          freeCash -= txFee;
          if (book !== undefined) {
            book.lastExitSlot = batch.slot;
            book.lastExitWasCut = cut;
          }
        }
        continue;
      }

      // Pyramid: only into confirmed strength, one add per cooldown, and
      // never while the recent flow is net selling into us.
      const step = meta.adds + 1;
      const costSol = Number(holding.cost_lamports) / 1e9;
      if (
        meta.adds < MAX_ADDS &&
        meta.entryPrice > 0 &&
        gain >= 0.12 &&
        price >= meta.peakPrice * 0.85 &&
        price >= meta.entryPrice * (1 + ADD_TRIGGER * step) &&
        batch.slot - meta.lastAddSlot >= ADD_COOLDOWN_SLOTS &&
        costSol < MAX_MINT_COST_SOL &&
        !buyInFlight.has(mint) &&
        !sellInFlight.has(mint) &&
        orders.length < maxOrders
      ) {
        let flowNet = 0;
        if (book !== undefined) {
          for (const t of book.flow) flowNet += t.buy ? t.sol : -t.sol;
        }
        const wantSol = Math.min(ADD_MAX_SOL, ADD_BASE_SOL + ADD_STEP_SOL * meta.adds, MAX_MINT_COST_SOL - costSol);
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.floor(wantSol * 1e9));
        const amount = cap < want ? cap : want;
        if (flowNet > 0.02 && amount >= 10_000_000n && freeCash > amount + txFee) {
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          buyInFlight.add(mint);
          meta.adds += 1;
          meta.lastAddSlot = batch.slot;
          freeCash -= amount + txFee;
        }
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !buyInFlight.has(mint)) held.delete(mint);
    }

    // ---- entries: the probe funnel ----
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree <= 0 || orders.length >= maxOrders) return orders;

    // Pace governor: 20 guardrail round trips must land inside ~6 hours.
    // Behind pace, the funnel widens; ahead of it, it stays picky.
    const elapsed = batch.slot - firstSlot;
    const committed = state.committedPositionCount();
    const paceTarget = Math.min(26, Math.floor((elapsed / FINAL_SLOTS) * 34));
    const behind = guardrailDone.size + committed < paceTarget;
    const reserveMax = behind ? 5 : 3.25;
    const minFlowBuyers = behind ? 4 : 5;
    const maxCreatorShare = behind ? 0.35 : 0.25;

    interface Candidate {
      mint: string;
      score: number;
      amount: bigint;
      price: number;
    }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || buyInFlight.has(mint) || sellInFlight.has(mint)) continue;
      const book = books.get(mint);
      const curve = state.curves.get(mint);
      if (book === undefined || curve === undefined || curve.complete) continue;
      if (book.attempts >= 2 || book.lastExitWasCut) continue;
      if (book.lastExitSlot >= 0 && batch.slot - book.lastExitSlot < 500) continue;
      if (batch.slot - book.bornSlot > 6_000) continue; // young curves only
      const reserve = Number(curve.real_quote_reserves) / 1e9;
      if (reserve < 0.8 || reserve > reserveMax) continue;
      if (book.trades < 10 || book.buyers.size < 5) continue;
      // Creator overhang: the creator must not be the market, nor be exiting.
      if (book.buyVol > 0 && book.creatorBuy / book.buyVol > maxCreatorShare) continue;
      if (book.creatorBuy > 0 && book.creatorSell > book.creatorBuy * 0.4) continue;
      if (book.creatorSell > 0.1) continue;
      // Dispersed ownership: no single wallet dominates net bought supply.
      let netHeld = 0;
      let topHeld = 0;
      for (const v of book.holders.values()) {
        if (v > 0) {
          netHeld += v;
          if (v > topHeld) topHeld = v;
        }
      }
      if (netHeld > 0 && topHeld / netHeld > 0.45) continue;
      // Recent flow: net buying, buy-dominated, from several wallets.
      let flowBuy = 0;
      let flowSell = 0;
      const flowBuyers = new Set<string>();
      for (const t of book.flow) {
        if (t.buy) {
          flowBuy += t.sol;
          flowBuyers.add(t.user);
        } else {
          flowSell += t.sol;
        }
      }
      if (flowBuyers.size < minFlowBuyers) continue;
      if (flowBuy - flowSell <= 0) continue;
      if (flowBuy + flowSell > 0 && flowBuy / (flowBuy + flowSell) < 0.55) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (book.peakPrice > 0 && price < book.peakPrice * 0.5) continue; // already collapsed
      const cap = state.maxBuyLamports(mint);
      const want = BigInt(Math.floor(PROBE_SOL * 1e9));
      const amount = cap < want ? cap : want;
      if (amount < BigInt(Math.floor(GUARDRAIL_MIN_SOL * 1e9))) continue;
      const score = (flowBuy - flowSell) / Math.max(reserve, 0.5) + 0.02 * flowBuyers.size;
      candidates.push({ mint, score, amount, price });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (slotsFree <= 0 || orders.length >= maxOrders) break;
      if (freeCash <= c.amount + txFee) break;
      const book = books.get(c.mint);
      if (book !== undefined) book.attempts += 1;
      held.set(c.mint, {
        entrySlot: batch.slot,
        entryPrice: c.price,
        peakPrice: c.price,
        adds: 0,
        lastAddSlot: batch.slot,
      });
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      buyInFlight.add(c.mint);
      freeCash -= c.amount + txFee;
      slotsFree -= 1;
    }
    return orders;
  },
});
