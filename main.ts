// Pump Paper Sprint v2 — wider cheap funnel, earlier proof-gated pyramid.
//
// Idea in one line: spend the five position slots on a fast-rotating funnel
// of young curves whose demand is already spread across many wallets, keep
// every unconfirmed probe on a short leash, and let size grow only behind
// price proof — pyramid adds every +18% step, trailing stop, no fixed
// take-profit, so the right tail is never capped by the bot itself.
//
// What changed from v1, each item measured on the dev window (full 24h,
// four fresh 6h slices, seven shifted 6h windows, and fees doubled):
//   * probe stake 0.02 -> 0.03 SOL: the 1%-of-reserve cap trims most
//     probes anyway, so asking for more mostly lifts the bigger-reserve
//     entries toward the cap instead of leaving size unused;
//   * entry needs 5 trades instead of 10 (still >=5 distinct buyers and
//     >=5 recent-flow buyers): dispersed demand is the real signal, the
//     extra trade count only delayed entries past the cheap part;
//   * dominant-holder ceiling 45% -> 60% of net bought supply: the old
//     ceiling rejected runners whose early buyer simply held;
//   * pyramid step +22% -> +18% and the average-gain gate on adds is
//     gone: after the first adds the average cost chases price, so that
//     gate blocked exactly the adds the price-step/near-peak/flow gates
//     had already approved.
// Creator-dump and whale-sell exits, the 16% stop, the 250-slot
// confirmation rotation and the guardrail pace governor are unchanged.
//
// Protocol agent-fun/replay/v2: hello, then one batch per slot, orders
// fill two slots later. Deterministic: no clock, randomness, env, network.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const P = {
  probeSol: 0.03,
  addFirstSol: 0.12,
  addGrowthSol: 0.06,
  addCapSol: 0.5,
  maxAdds: 10,
  addStep: 0.18,
  addCooldown: 25,
  maxCostSol: 2.5,
  stopLoss: 0.16,
  trailArm: 0.4,
  trailWide: 0.3,
  trailTight: 0.24,
  trailTightGain: 2,
  confirmSlots: 250,
  confirmGain: 0.4,
  staleSlots: 1800,
  staleGain: 1.2,
  whaleSellSol: 1.2,
  buySlippageBps: 2_500,
  flowSlots: 250,
  finalSlots: 100_800,
  guardrailMinSol: 0.012,
  reserveMin: 0.8,
  reserveMax: 3.25,
  reserveMaxBehind: 5,
  minTrades: 5,
  minBuyers: 5,
  flowBuyers: 5,
  flowBuyersBehind: 4,
  creatorShare: 0.25,
  creatorShareBehind: 0.35,
  topHolderShare: 0.6,
  flowBuyRatio: 0.55,
  peakCollapse: 0.5,
  maxAgeSlots: 6_000,
  maxAttempts: 2,
  reenterCooldown: 500,
};

interface Tick { slot: number; buy: boolean; sol: number; user: string }

interface Book {
  creator: string;
  born: number;
  trades: number;
  buyers: Set<string>;
  buyVol: number;
  creatorBuy: number;
  creatorSell: number;
  netTokens: Map<string, number>;
  flow: Tick[];
  peak: number;
  attempts: number;
  exitedAt: number;
  exitedByCut: boolean;
}

interface PositionMeta {
  enteredAt: number;
  entryPrice: number;
  peak: number;
  adds: number;
  lastAddAt: number;
}

const books = new Map<string, Book>();
const metas = new Map<string, PositionMeta>();
const buying = new Set<string>();
const selling = new Set<string>();
const roundTripBought = new Set<string>();
const roundTripDone = new Set<string>();
let firstSlot = -1;

const priceOf = (vq: bigint, vt: bigint): number => (vt > 0n ? Number(vq) / Number(vt) : 0);

function freshBook(creator: string, slot: number): Book {
  return {
    creator, born: slot, trades: 0, buyers: new Set(), buyVol: 0,
    creatorBuy: 0, creatorSell: 0, netTokens: new Map(), flow: [],
    peak: 0, attempts: 0, exitedAt: -1, exitedByCut: false,
  };
}

function flowStats(book: Book): { buy: number; sell: number; buyers: number } {
  let buy = 0;
  let sell = 0;
  const buyers = new Set<string>();
  for (const t of book.flow) {
    if (t.buy) { buy += t.sol; buyers.add(t.user); } else { sell += t.sol; }
  }
  return { buy, sell, buyers: buyers.size };
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();
    const creatorDumped = new Set<string>();
    const whaleSold = new Set<string>();

    for (const f of batch.fills) {
      if (f.side === 'buy') buying.delete(f.mint); else selling.delete(f.mint);
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) roundTripBought.add(f.mint);
      if (f.side === 'sell' && roundTripBought.has(f.mint) && !state.positions.has(f.mint)) {
        roundTripDone.add(f.mint);
      }
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!books.has(e.mint)) books.set(e.mint, freshBook(e.creator, e.slot));
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let book = books.get(e.mint);
      if (book === undefined) {
        book = freshBook(e.creator, e.slot);
        books.set(e.mint, book);
      }
      const sol = Number(BigInt(e.quote_amount)) / 1e9;
      const tokens = Number(BigInt(e.token_amount));
      book.trades += 1;
      if (e.is_buy) {
        book.buyVol += sol;
        book.buyers.add(e.user);
        book.netTokens.set(e.user, (book.netTokens.get(e.user) ?? 0) + tokens);
        if (e.user === book.creator) book.creatorBuy += sol;
      } else {
        book.netTokens.set(e.user, (book.netTokens.get(e.user) ?? 0) - tokens);
        if (e.user === book.creator) {
          book.creatorSell += sol;
          creatorDumped.add(e.mint);
        }
        if (sol >= P.whaleSellSol) whaleSold.add(e.mint);
      }
      book.flow.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
      while (book.flow.length > 0 && book.flow[0].slot < batch.slot - P.flowSlots) book.flow.shift();
      const curve = state.curves.get(e.mint);
      if (curve !== undefined) {
        const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (p > book.peak) book.peak = p;
      }
      touched.add(e.mint);
    }

    const txFee = state.txFeeLamports();
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let freeCash = state.freeCashLamports();

    // Exits first, then pyramid adds into confirmed strength.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      let meta = metas.get(mint);
      if (meta === undefined) {
        meta = { enteredAt: batch.slot, entryPrice: price, peak: price, adds: 0, lastAddAt: batch.slot };
        metas.set(mint, meta);
      }
      if (price > meta.peak) meta.peak = price;
      const avgCost = holding.token_amount > 0n
        ? Number(holding.cost_lamports) / Number(holding.token_amount)
        : price;
      const gain = avgCost > 0 ? price / avgCost - 1 : 0;
      const peakGain = avgCost > 0 ? meta.peak / avgCost - 1 : 0;
      const age = batch.slot - meta.enteredAt;
      const book = books.get(mint);

      let cut = false;
      let rotate = false;
      if (creatorDumped.has(mint) && book !== undefined && book.creatorSell > 0.03) cut = true;
      if (whaleSold.has(mint)) cut = true;
      if (gain <= -P.stopLoss) cut = true;
      const trail = peakGain >= P.trailTightGain ? P.trailTight : P.trailWide;
      if (peakGain >= P.trailArm && price < meta.peak * (1 - trail)) rotate = true;
      if (age > P.confirmSlots && gain < P.confirmGain) rotate = true;
      if (age > P.staleSlots && gain < P.staleGain) rotate = true;

      if (cut || rotate) {
        if (!selling.has(mint) && orders.length < maxOrders) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
          selling.add(mint);
          freeCash -= txFee;
          if (book !== undefined) {
            book.exitedAt = batch.slot;
            book.exitedByCut = cut;
          }
        }
        continue;
      }

      const step = meta.adds + 1;
      const costSol = Number(holding.cost_lamports) / 1e9;
      if (
        meta.adds < P.maxAdds &&
        meta.entryPrice > 0 &&
        price >= meta.peak * 0.85 &&
        price >= meta.entryPrice * (1 + P.addStep * step) &&
        batch.slot - meta.lastAddAt >= P.addCooldown &&
        costSol < P.maxCostSol &&
        !buying.has(mint) &&
        !selling.has(mint) &&
        orders.length < maxOrders &&
        book !== undefined
      ) {
        const flow = flowStats(book);
        const wantSol = Math.min(
          P.addCapSol,
          P.addFirstSol + P.addGrowthSol * meta.adds,
          P.maxCostSol - costSol,
        );
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.floor(wantSol * 1e9));
        const amount = cap < want ? cap : want;
        if (flow.buy - flow.sell > 0.02 && amount >= 10_000_000n && freeCash > amount + txFee) {
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          buying.add(mint);
          meta.adds += 1;
          meta.lastAddAt = batch.slot;
          freeCash -= amount + txFee;
        }
      }
    }
    for (const mint of [...metas.keys()]) {
      if (!state.positions.has(mint) && !buying.has(mint)) metas.delete(mint);
    }

    // Entry funnel, widened only when the 20-coin guardrail pace lags.
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree <= 0 || orders.length >= maxOrders) return orders;
    const elapsed = batch.slot - firstSlot;
    const paceTarget = Math.min(26, Math.floor((elapsed / P.finalSlots) * 34));
    const behind = roundTripDone.size + state.committedPositionCount() < paceTarget;
    const reserveMax = behind ? P.reserveMaxBehind : P.reserveMax;
    const minFlowBuyers = behind ? P.flowBuyersBehind : P.flowBuyers;
    const maxCreatorShare = behind ? P.creatorShareBehind : P.creatorShare;

    interface Candidate { mint: string; score: number; amount: bigint; price: number }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || buying.has(mint) || selling.has(mint)) continue;
      const book = books.get(mint);
      const curve = state.curves.get(mint);
      if (book === undefined || curve === undefined || curve.complete) continue;
      if (book.attempts >= P.maxAttempts || book.exitedByCut) continue;
      if (book.exitedAt >= 0 && batch.slot - book.exitedAt < P.reenterCooldown) continue;
      if (batch.slot - book.born > P.maxAgeSlots) continue;
      const reserve = Number(curve.real_quote_reserves) / 1e9;
      if (reserve < P.reserveMin || reserve > reserveMax) continue;
      if (book.trades < P.minTrades || book.buyers.size < P.minBuyers) continue;
      if (book.buyVol > 0 && book.creatorBuy / book.buyVol > maxCreatorShare) continue;
      if (book.creatorBuy > 0 && book.creatorSell > book.creatorBuy * 0.4) continue;
      if (book.creatorSell > 0.1) continue;
      let netHeld = 0;
      let topHeld = 0;
      for (const v of book.netTokens.values()) {
        if (v > 0) {
          netHeld += v;
          if (v > topHeld) topHeld = v;
        }
      }
      if (netHeld > 0 && topHeld / netHeld > P.topHolderShare) continue;
      const flow = flowStats(book);
      if (flow.buyers < minFlowBuyers) continue;
      if (flow.buy - flow.sell <= 0) continue;
      if (flow.buy + flow.sell > 0 && flow.buy / (flow.buy + flow.sell) < P.flowBuyRatio) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (book.peak > 0 && price < book.peak * P.peakCollapse) continue;
      const cap = state.maxBuyLamports(mint);
      const want = BigInt(Math.floor(P.probeSol * 1e9));
      const amount = cap < want ? cap : want;
      if (amount < BigInt(Math.floor(P.guardrailMinSol * 1e9))) continue;
      const score = (flow.buy - flow.sell) / Math.max(reserve, 0.5) + 0.02 * flow.buyers;
      candidates.push({ mint, score, amount, price });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (slotsFree <= 0 || orders.length >= maxOrders) break;
      if (freeCash <= c.amount + txFee) break;
      const book = books.get(c.mint);
      if (book !== undefined) book.attempts += 1;
      metas.set(c.mint, {
        enteredAt: batch.slot, entryPrice: c.price, peak: c.price, adds: 0, lastAddAt: batch.slot,
      });
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.amount, max_slippage_bps: P.buySlippageBps });
      buying.add(c.mint);
      freeCash -= c.amount + txFee;
      slotsFree -= 1;
    }
    return orders;
  },
});
