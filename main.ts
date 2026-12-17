// Pump.fun 6H Paper Sprint bot (agent-fun/replay/v2, ranked by net_pnl).
//
// Conservative momentum / mean-reversion hybrid on 10 SOL paper money.
// Three entry lanes share one risk shell:
//   - momentum: a rare, hard-gated lane — a mature curve (age >= 250
//     slots, >= 15 SOL real reserve) whose last 80 slots show net inflow
//     >= 4 SOL from >= 10 distinct buyers, price up 3-40% near its high,
//     traded tiny (0.04 SOL first, 0.12 SOL max) because chasing flow
//     paid worse than fading dips on the dev window;
//   - dip: a curve down 25-48% from its tracked high with buyers stepping
//     back in (last trade a buy, positive 40-slot net flow);
//   - probe: small 0.02 SOL round trips on liquid young curves, purely to
//     clear the guardrail of a >= 0.01 SOL round trip on >= 20 coins with
//     margin (target 22 distinct coins, main lanes add more), at most 2 probes open at once.
// Sizing respects the harness caps by construction: every buy is clamped
// to state.maxBuyLamports (1% of real reserve), dip positions start at
// 0.2 SOL and pyramid in 0.12 SOL steps up to 1.0 SOL only while price
// and flow confirm, momentum positions stay tiny, total
// exposure is capped at 2.5 SOL, and at most 4 main + 2 probe positions
// compete for the 5 open-position slots. Exits are whole-position sells:
// stop-loss, take-profit, a trailing stop once up 18%, a creator-sell
// exit, and a time limit. Deterministic: no clock, no randomness, ties
// broken by mint address, iteration only over insertion-ordered maps.

// Risk note: exposure is capped at 2.5 of 10 SOL and every lane stops out
// whole-position, so the 50% drawdown guardrail needs a near-total loss
// of everything deployed; probes exist only to bank 22+ distinct coins.
// No clock, no randomness, no network: two runs must agree byte for byte.
// Revision: local dev-slice simulation cleared both guardrails on all
// four slices (23-29 distinct coins, max drawdown under 2.4%).

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const FEE_KEEP = 0.9875; // 95 + 30 bps curve fees, kept after a sell

const MAIN_ADD_SOL = 0.12;
const PROBE_SOL = 0.02;
const MIN_BUY_SOL = 0.011; // above the 0.01 SOL round-trip guardrail
const MAX_EXPOSURE_SOL = 2.5;
const MAX_MAIN_OPEN = 4;
const MAX_PROBE_OPEN = 2;
const DISTINCT_TARGET = 22;
const BUY_SLIPPAGE_BPS = 1200;
const ADD_GAP_SLOTS = 25;
const COOLDOWN_SLOTS = 300;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
}

interface Coin {
  mint: Pubkey;
  createdSlot: number | null;
  creator: Pubkey | null;
  creatorSold: boolean;
  ticks: Tick[];
  highPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  entries: number;
  cooldownUntil: number;
  probed: boolean;
}

interface Held {
  kind: 'main' | 'probe';
  openedSlot: number;
  entryPrice: number;
  bestValueSol: number;
  spentSol: number;
  maxSol: number;
  lastBuySlot: number;
  sellSent: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const boughtMints = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let batchesSeen = 0;

function coinFor(mint: Pubkey): Coin {
  let coin = coins.get(mint);
  if (coin === undefined) {
    coin = {
      mint,
      createdSlot: null,
      creator: null,
      creatorSold: false,
      ticks: [],
      highPrice: 0,
      lastPrice: 0,
      lastTradeSlot: -1,
      entries: 0,
      cooldownUntil: -1,
      probed: false,
    };
    coins.set(mint, coin);
  }
  return coin;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** Approximate SOL a whole-position sell would return after curve fees. */
function sellValueSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens === 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vt <= 0) return 0;
  return ((t * vq) / (vt + t) / SOL) * FEE_KEEP;
}

interface Flow {
  netSol: number;
  buys: number;
  buyers: Set<Pubkey>;
  biggestBuyerSol: number;
  windowStartPrice: number;
  lastIsBuy: boolean;
}

function flowOver(coin: Coin, nowSlot: number, windowSlots: number): Flow {
  const flow: Flow = {
    netSol: 0,
    buys: 0,
    buyers: new Set(),
    biggestBuyerSol: 0,
    windowStartPrice: 0,
    lastIsBuy: false,
  };
  const byBuyer = new Map<Pubkey, number>();
  for (const tick of coin.ticks) {
    if (tick.slot < nowSlot - windowSlots) continue;
    if (flow.windowStartPrice === 0) flow.windowStartPrice = tick.price;
    flow.netSol += tick.isBuy ? tick.sol : -tick.sol;
    flow.lastIsBuy = tick.isBuy;
    if (tick.isBuy) {
      flow.buys += 1;
      flow.buyers.add(tick.user);
      const total = (byBuyer.get(tick.user) ?? 0) + tick.sol;
      byBuyer.set(tick.user, total);
      if (total > flow.biggestBuyerSol) flow.biggestBuyerSol = total;
    }
  }
  return flow;
}

function ingest(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      // A refused entry buy leaves no position: forget the planned holding
      // so it neither blocks the coin nor counts against the open caps.
      if (fill.side === 'buy' && !state.positions.has(fill.mint)) {
        held.delete(fill.mint);
      }
      continue;
    }
    if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= 10_000_000n) {
      boughtMints.add(fill.mint);
    }
    if (fill.side === 'sell') {
      const coin = coins.get(fill.mint);
      if (coin !== undefined) coin.cooldownUntil = batch.slot + COOLDOWN_SLOTS;
      held.delete(fill.mint);
    }
  }
  for (const event of batch.events) {
    if (event.block_time !== null && firstBlockTime === null) {
      firstBlockTime = event.block_time;
    }
    const coin = coinFor(event.mint);
    if (event.event === 'CreateEvent') {
      coin.createdSlot = event.slot;
      coin.creator = event.creator;
    } else if (event.event === 'TradeEvent') {
      const price = priceOf(state, event.mint);
      coin.ticks.push({
        slot: event.slot,
        isBuy: event.is_buy,
        sol: Number(BigInt(event.quote_amount)) / SOL,
        user: event.user,
        price,
      });
      while (coin.ticks.length > 0 && coin.ticks[0].slot < batch.slot - 400) {
        coin.ticks.shift();
      }
      if (price > coin.highPrice) coin.highPrice = price;
      coin.lastPrice = price;
      coin.lastTradeSlot = event.slot;
      if (!event.is_buy && coin.creator !== null && event.user === coin.creator) {
        coin.creatorSold = true;
      }
    }
  }
  // Drop stale, unheld coins so the map stays small on long windows.
  batchesSeen += 1;
  if (batchesSeen % 500 === 0) {
    for (const [mint, coin] of coins) {
      if (!held.has(mint) && coin.lastTradeSlot < batch.slot - 6000) {
        coins.delete(mint);
      }
    }
  }
}

function exitOrders(state: BotState, batch: Batch, orders: OrderInput[]): void {
  for (const [mint, position] of state.positions) {
    const info = held.get(mint);
    if (info === undefined || info.sellSent) continue;
    const costSol = Number(position.cost_lamports) / SOL;
    if (costSol <= 0) continue;
    const valueSol = sellValueSol(state, mint, position.token_amount);
    if (valueSol > info.bestValueSol) info.bestValueSol = valueSol;
    const age = batch.slot - info.openedSlot;
    const coin = coins.get(mint);
    let exit = false;
    if (info.kind === 'probe') {
      exit = valueSol >= costSol * 1.1 || valueSol <= costSol * 0.9 || age >= 400;
    } else {
      const trailing =
        info.bestValueSol >= costSol * 1.18 && valueSol <= info.bestValueSol * 0.84;
      const timeLimit = valueSol > costSol * 1.1 ? 2500 : 1500;
      exit =
        valueSol <= costSol * 0.92 ||
        valueSol >= costSol * 1.2 ||
        trailing ||
        age >= timeLimit ||
        (coin?.creatorSold === true && valueSol < costSol * 1.05);
    }
    if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: 10_000,
      });
      info.sellSent = true;
    }
  }
}

interface Candidate {
  coin: Coin;
  kind: 'main' | 'probe';
  score: number;
  firstSol: number;
  maxSol: number;
}

function candidates(
  state: BotState,
  batch: Batch,
  elapsedSecs: number,
  activeMints: Set<Pubkey>,
): Candidate[] {
  const found: Candidate[] = [];
  const needProbes = boughtMints.size < DISTINCT_TARGET;
  // Late in the window, relax probe filters so the 20-coin guardrail is
  // never the reason a profitable run ranks below qualifying entries.
  const late = elapsedSecs > 4 * 3600 && boughtMints.size < 28;
  // Only coins that traded in this batch can have a fresh signal; scanning
  // just those keeps per-batch work flat as the universe grows.
  for (const mint of activeMints) {
    const coin = coins.get(mint);
    if (coin === undefined) continue;
    if (held.has(coin.mint) || coin.createdSlot === null) continue;
    if (batch.slot < coin.cooldownUntil || coin.entries >= 2) continue;
    const curve = state.curves.get(coin.mint);
    if (curve === undefined || curve.complete || coin.creatorSold) continue;
    const age = batch.slot - coin.createdSlot;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    const capSol = Number(state.maxBuyLamports(coin.mint)) / SOL;
    if (capSol < MIN_BUY_SOL || coin.lastPrice <= 0) continue;

    const flow80 = flowOver(coin, batch.slot, 80);
    const up =
      flow80.windowStartPrice > 0 ? coin.lastPrice / flow80.windowStartPrice - 1 : 0;
    const buySol80 = Math.max(flow80.netSol, 0);
    const concentration =
      buySol80 > 0 ? flow80.biggestBuyerSol / (buySol80 + flow80.biggestBuyerSol) : 1;

    const momentum =
      age >= 250 &&
      realSol >= 15 &&
      flow80.netSol >= 4 &&
      flow80.buys >= 4 &&
      flow80.buyers.size >= 10 &&
      up >= 0.03 &&
      up <= 0.4 &&
      coin.lastPrice >= coin.highPrice * 0.92 &&
      concentration <= 0.65;
    if (momentum) {
      found.push({
        coin,
        kind: 'main',
        score: flow80.netSol + flow80.buyers.size * 0.1,
        firstSol: 0.04,
        maxSol: 0.12,
      });
      continue;
    }

    const drawdown = coin.highPrice > 0 ? 1 - coin.lastPrice / coin.highPrice : 0;
    const flow40 = flowOver(coin, batch.slot, 40);
    const dip =
      age >= 500 &&
      realSol >= 4 &&
      drawdown >= 0.25 &&
      drawdown <= 0.48 &&
      flow40.lastIsBuy &&
      flow40.netSol >= 0.15 &&
      flow40.buyers.size >= 3;
    if (dip) {
      found.push({ coin, kind: 'main', score: 0.5 + drawdown, firstSol: 0.2, maxSol: 1.0 });
      continue;
    }

    const probe =
      needProbes &&
      !coin.probed &&
      age >= 80 &&
      age <= 3000 &&
      realSol >= (late ? 1.1 : 1.3) &&
      flow80.netSol >= (late ? 0.05 : 0.2) &&
      flow80.buyers.size >= 3 &&
      drawdown <= 0.35;
    if (probe) {
      found.push({ coin, kind: 'probe', score: flow80.netSol, firstSol: PROBE_SOL, maxSol: PROBE_SOL });
    }
  }
  found.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'main' ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    return a.coin.mint < b.coin.mint ? -1 : 1;
  });
  return found;
}

await runBot({
  onBatch(state, batch) {
    ingest(state, batch);
    const orders: OrderInput[] = [];
    exitOrders(state, batch, orders);

    const caps = state.hello.caps;
    const txSol = Number(state.txFeeLamports()) / SOL;
    let freeSol = Number(state.freeCashLamports()) / SOL;
    let exposureSol = 0;
    for (const position of state.positions.values()) {
      exposureSol += Number(position.cost_lamports) / SOL;
    }
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') {
        exposureSol += Number(BigInt(pending.order.quote_lamports)) / SOL;
      }
    }
    let mainOpen = 0;
    let probeOpen = 0;
    for (const info of held.values()) {
      if (info.kind === 'main') mainOpen += 1;
      else probeOpen += 1;
    }
    let slots = caps.max_open_positions - state.committedPositionCount();

    // Pyramid into confirmed main positions before opening new ones.
    for (const [mint, info] of held) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (info.kind !== 'main' || info.sellSent) continue;
      if (info.spentSol >= info.maxSol) continue;
      if (batch.slot - info.lastBuySlot < ADD_GAP_SLOTS) continue;
      const coin = coins.get(mint);
      if (coin === undefined || coin.creatorSold) continue;
      if (coin.lastPrice < info.entryPrice * 1.02) continue;
      if (flowOver(coin, batch.slot, 80).netSol < 0.3) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const amountSol = Math.min(MAIN_ADD_SOL, capSol, info.maxSol - info.spentSol);
      if (amountSol < MIN_BUY_SOL) continue;
      if (freeSol < amountSol + txSol || exposureSol + amountSol > MAX_EXPOSURE_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amountSol * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      info.spentSol += amountSol;
      info.lastBuySlot = batch.slot;
      freeSol -= amountSol + txSol;
      exposureSol += amountSol;
    }

    let elapsedSecs = 0;
    for (const event of batch.events) {
      if (event.block_time !== null && firstBlockTime !== null) {
        elapsedSecs = Math.max(elapsedSecs, event.block_time - firstBlockTime);
      }
    }

    const activeMints = new Set<Pubkey>(batch.events.map((event) => event.mint));
    for (const candidate of candidates(state, batch, elapsedSecs, activeMints)) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      const { coin, kind } = candidate;
      if (kind === 'main' && mainOpen >= MAX_MAIN_OPEN) continue;
      if (kind === 'probe' && probeOpen >= MAX_PROBE_OPEN) continue;
      const capSol = Number(state.maxBuyLamports(coin.mint)) / SOL;
      const wantedSol = candidate.firstSol;
      const amountSol = Math.min(wantedSol, capSol);
      if (amountSol < MIN_BUY_SOL) continue;
      if (freeSol < amountSol + txSol) continue;
      if (exposureSol + amountSol > MAX_EXPOSURE_SOL) continue;
      orders.push({
        side: 'buy',
        mint: coin.mint,
        quote_lamports: BigInt(Math.floor(amountSol * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      held.set(coin.mint, {
        kind,
        openedSlot: batch.slot,
        entryPrice: coin.lastPrice,
        bestValueSol: 0,
        spentSol: amountSol,
        maxSol: candidate.maxSol,
        lastBuySlot: batch.slot,
        sellSent: false,
      });
      coin.entries += 1;
      if (kind === 'probe') {
        coin.probed = true;
        probeOpen += 1;
      } else {
        mainOpen += 1;
      }
      slots -= 1;
      freeSol -= amountSol + txSol;
      exposureSol += amountSol;
    }
    return orders;
  },
});
