// BTC 24h race bot v2: Two-Regime Adaptive Trend & Mean-Reversion Strategy
// Speaks agent-fun/bars-replay/v1 via ./vendor/makefun-bars.ts (erasable TypeScript for Node 22).

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type Batch,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_BUY_QUOTE_UNITS = 100_000_000n; // $100 USDC minimum buy
const MIN_SLIPPAGE_CAP_BPS = 40;
const MAX_SLIPPAGE_CAP_BPS = 150;
const SLIPPAGE_BUFFER_BPS = 40;

const FAST_EMA_LEN = 25;
const SLOW_EMA_LEN = 130;
const VOL_LEN = 30;
const ER_LEN = 30;
const MR_LEN = 60;
const SLOPE_BARS = 5;
const MAX_HISTORY = 160;

const TREND_SPREAD_IN_BPS = 8;
const TREND_SPREAD_OUT_BPS = -4;
const TREND_SLOPE_MIN_BPS = 2.5;
const TREND_MIN_VOL_H_BPS = 15;
const TREND_TRAIL_MIN_BPS = 85;
const TREND_TRAIL_VOL_MULT = 1.4;
const TREND_STOP_BPS = 80;
const TWAP_ENTRY_BARS = 3;
const TWAP_EXIT_BARS = 2;
const COOLDOWN_BARS = 15;
const TREND_MAX_IMPACT_BPS = 6;

const MR_MAX_ER = 0.35;
const MR_MIN_VOL_H_BPS = 12;
const MR_Z_ENTRY = -2.2;
const MR_MIN_DIP_BPS = 35;
const MR_MIN_SPREAD_BPS = -60;
const MR_TP_MIN_BPS = 38;
const MR_STOP_BPS = 55;
const MR_MAX_HOLD_BARS = 90;
const MR_ALLOC_BPS = 3500n;
const MR_MAX_IMPACT_BPS = 5;

const ACTIVITY_GUARD_BAR = 1100;
const GUARD_HOLD_BARS = 15;
const GUARD_TP_BPS = 25;
const GUARD_STOP_BPS = 35;

type RegimeMode = 'trend' | 'mr' | 'guard' | null;

interface StrategyState {
  barsSeen: number;
  closes: number[];
  fastEmaHistory: number[];
  emaFast: number | null;
  emaSlow: number | null;
  activeMode: RegimeMode;
  peakPrice: number;
  entryBarIdx: number;
  cooldownUntil: number;
  buildBarsLeft: number;
  exitBarsLeft: number;
  filledTrades: number;
}

const ctx: StrategyState = {
  barsSeen: 0,
  closes: [],
  fastEmaHistory: [],
  emaFast: null,
  emaSlow: null,
  activeMode: null,
  peakPrice: 0,
  entryBarIdx: -1,
  cooldownUntil: -1,
  buildBarsLeft: 0,
  exitBarsLeft: 0,
  filledTrades: 0,
};

function syncFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.status === 'filled') {
      ctx.filledTrades++;
    } else if (fill.side === 'buy' && !state.positions.has(SYMBOL)) {
      ctx.buildBarsLeft = 0;
      ctx.activeMode = null;
    }
  }
  if (!state.positions.has(SYMBOL)) {
    ctx.exitBarsLeft = 0;
    if (ctx.buildBarsLeft === 0) ctx.activeMode = null;
  }
}

function slippageCapFor(state: BarsState, amountQuoteUnits: bigint, extraBuffer = SLIPPAGE_BUFFER_BPS): number {
  const estImpact = Number(state.impactBps(SYMBOL, amountQuoteUnits) ?? 0n);
  const slip = Number(state.hello.fees.slippage_bps);
  const raw = Math.ceil(slip + estImpact + extraBuffer);
  return Math.max(MIN_SLIPPAGE_CAP_BPS, Math.min(MAX_SLIPPAGE_CAP_BPS, raw));
}

function capByDepthAndCash(
  desired: bigint,
  cash: bigint,
  depthQuoteUnits: number,
  maxImpactBps: number,
  weightRoom: bigint,
): bigint {
  let spend = desired;
  const maxImpact = BigInt(Math.floor((depthQuoteUnits * maxImpactBps) / 10000));
  if (maxImpact >= MIN_BUY_QUOTE_UNITS && spend > maxImpact) {
    spend = maxImpact;
  }
  if (spend > weightRoom) spend = weightRoom;
  if (spend > cash) spend = cash;
  if (cash - spend < MIN_BUY_QUOTE_UNITS && cash <= weightRoom) {
    spend = cash;
  }
  if (spend < MIN_BUY_QUOTE_UNITS) return 0n;
  return spend;
}

function makeSellOrder(state: BarsState, totalQty: bigint, partsLeft: number): { order: SellInput; nextLeft: number } {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let sellQty = partsLeft <= 1 ? totalQty : totalQty / BigInt(partsLeft);
  let nextLeft = partsLeft - 1;

  if (sellQty <= 0n || sellQty >= totalQty) {
    sellQty = totalQty;
    nextLeft = 0;
  } else {
    const legVal = state.value(SYMBOL, sellQty);
    const remVal = state.value(SYMBOL, totalQty - sellQty);
    if (legVal < minNotional || remVal < minNotional) {
      sellQty = totalQty;
      nextLeft = 0;
    }
  }

  const notionalEst = state.value(SYMBOL, sellQty);
  return {
    order: {
      side: 'sell',
      symbol: SYMBOL,
      qty: sellQty,
      max_slippage_bps: slippageCapFor(state, notionalEst, 60),
    },
    nextLeft,
  };
}

function updateIndicators(bar: Bar): {
  c: number;
  depth: number;
  volH: number;
  er: number;
  meanC: number;
  zScore: number;
  spreadBps: number;
  fastSlopeBps: number;
  ready: boolean;
} {
  const c = Number(bar.c);
  const depth = Number(bar.c_depth[0] ?? 0n);
  const kf = 2 / (FAST_EMA_LEN + 1);
  const ks = 2 / (SLOW_EMA_LEN + 1);

  ctx.barsSeen++;
  ctx.closes.push(c);
  if (ctx.closes.length > MAX_HISTORY) ctx.closes.shift();

  ctx.emaFast = ctx.emaFast === null ? c : ctx.emaFast + kf * (c - ctx.emaFast);
  ctx.emaSlow = ctx.emaSlow === null ? c : ctx.emaSlow + ks * (c - ctx.emaSlow);
  ctx.fastEmaHistory.push(ctx.emaFast);
  if (ctx.fastEmaHistory.length > MAX_HISTORY) ctx.fastEmaHistory.shift();

  const need = Math.max(SLOW_EMA_LEN, VOL_LEN + 1, ER_LEN + 1, MR_LEN + 1, SLOPE_BARS + 1);
  if (ctx.barsSeen < need) {
    return { c, depth, volH: 0, er: 0, meanC: c, zScore: 0, spreadBps: 0, fastSlopeBps: 0, ready: false };
  }

  let sumR2 = 0;
  for (let i = ctx.closes.length - VOL_LEN; i < ctx.closes.length; i++) {
    const prev = ctx.closes[i - 1]!;
    const retBps = ((ctx.closes[i]! - prev) / prev) * 10000;
    sumR2 += retBps * retBps;
  }
  const volH = Math.sqrt(sumR2 / VOL_LEN) * Math.sqrt(30);

  let pathLen = 0;
  for (let i = ctx.closes.length - ER_LEN; i < ctx.closes.length; i++) {
    pathLen += Math.abs(ctx.closes[i]! - ctx.closes[i - 1]!);
  }
  const netMove = c - ctx.closes[ctx.closes.length - 1 - ER_LEN]!;
  const er = pathLen > 0 ? Math.abs(netMove) / pathLen : 0;

  let sumC = 0;
  for (let i = ctx.closes.length - MR_LEN; i < ctx.closes.length; i++) {
    sumC += ctx.closes[i]!;
  }
  const meanC = sumC / MR_LEN;
  let varC = 0;
  for (let i = ctx.closes.length - MR_LEN; i < ctx.closes.length; i++) {
    const diff = ctx.closes[i]! - meanC;
    varC += diff * diff;
  }
  const stdC = Math.sqrt(varC / MR_LEN);
  const zScore = stdC > 0 ? (c - meanC) / stdC : 0;

  const spreadBps = ((ctx.emaFast - ctx.emaSlow) / ctx.emaSlow) * 10000;
  const prevFast = ctx.fastEmaHistory[ctx.fastEmaHistory.length - 1 - SLOPE_BARS]!;
  const fastSlopeBps = ((ctx.emaFast - prevFast) / prevFast) * 10000;

  return { c, depth, volH, er, meanC, zScore, spreadBps, fastSlopeBps, ready: true };
}

function decide(state: BarsState, batch: Batch, bar: Bar): (BuyInput | SellInput)[] {
  syncFills(state, batch);
  const ind = updateIndicators(bar);
  if (state.warmingUp || !ind.ready) return [];

  const barIdx = ctx.barsSeen - 1;
  const held = state.positions.get(SYMBOL);
  const qty = held?.qty ?? 0n;
  const cost = held?.cost ?? 0n;

  const symSpec = state.symbols.get(SYMBOL);
  const scaleFactor = symSpec ? 10 ** (symSpec.qty_scale + symSpec.price_scale - state.hello.capital.quote_scale) : 1e7;

  // 1. Manage existing position
  if (qty > 0n) {
    if (ctx.exitBarsLeft > 0) {
      const { order, nextLeft } = makeSellOrder(state, qty, ctx.exitBarsLeft);
      ctx.exitBarsLeft = nextLeft;
      if (nextLeft === 0) {
        ctx.peakPrice = 0;
        ctx.buildBarsLeft = 0;
        ctx.activeMode = null;
        ctx.cooldownUntil = barIdx + COOLDOWN_BARS;
      }
      return [order];
    }

    const avgCostPrice = (Number(cost) * scaleFactor) / Number(qty);
    if (ind.c > ctx.peakPrice) ctx.peakPrice = ind.c;
    const pullFromPeakBps = ((ctx.peakPrice - ind.c) / ctx.peakPrice) * 10000;
    const gainBps = ((ind.c - avgCostPrice) / avgCostPrice) * 10000;
    const heldBars = barIdx - ctx.entryBarIdx;

    if (ctx.activeMode === 'mr') {
      const dynTp = Math.max(MR_TP_MIN_BPS, ind.volH * 0.9);
      if (
        gainBps >= dynTp ||
        gainBps <= -MR_STOP_BPS ||
        (heldBars >= MR_MAX_HOLD_BARS && gainBps >= 10) ||
        (ind.c >= ind.meanC && gainBps >= 22)
      ) {
        ctx.peakPrice = 0;
        ctx.activeMode = null;
        ctx.cooldownUntil = barIdx + COOLDOWN_BARS;
        return [makeSellOrder(state, qty, 1).order];
      }
      return [];
    }

    if (ctx.activeMode === 'guard') {
      if (heldBars >= GUARD_HOLD_BARS || gainBps >= GUARD_TP_BPS || gainBps <= -GUARD_STOP_BPS) {
        ctx.peakPrice = 0;
        ctx.activeMode = null;
        return [makeSellOrder(state, qty, 1).order];
      }
      return [];
    }

    const dynTrailBps = Math.max(TREND_TRAIL_MIN_BPS, ind.volH * TREND_TRAIL_VOL_MULT);
    if (ind.spreadBps < TREND_SPREAD_OUT_BPS || pullFromPeakBps >= dynTrailBps || gainBps <= -TREND_STOP_BPS) {
      const { order, nextLeft } = makeSellOrder(state, qty, TWAP_EXIT_BARS);
      ctx.exitBarsLeft = nextLeft;
      ctx.buildBarsLeft = 0;
      if (nextLeft === 0) {
        ctx.peakPrice = 0;
        ctx.activeMode = null;
        ctx.cooldownUntil = barIdx + COOLDOWN_BARS;
      }
      return [order];
    }

    if (ctx.buildBarsLeft > 0 && state.cash >= MIN_BUY_QUOTE_UNITS && ind.fastSlopeBps > 0) {
      const desired = state.cash / BigInt(ctx.buildBarsLeft);
      const spend = capByDepthAndCash(desired, state.cash, ind.depth, TREND_MAX_IMPACT_BPS, state.weightRoom(SYMBOL));
      ctx.buildBarsLeft--;
      if (spend >= MIN_BUY_QUOTE_UNITS) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: slippageCapFor(state, spend) }];
      }
    }
    return [];
  }

  // 2. Entry logic when flat
  if (barIdx < ctx.cooldownUntil || state.cash < MIN_BUY_QUOTE_UNITS) return [];
  const weightRoom = state.weightRoom(SYMBOL);

  // Regime 1: Confirmed Trend Expansion
  if (
    ind.spreadBps >= TREND_SPREAD_IN_BPS &&
    ind.fastSlopeBps >= TREND_SLOPE_MIN_BPS &&
    ind.volH >= TREND_MIN_VOL_H_BPS &&
    ind.c > (ctx.emaFast ?? ind.c)
  ) {
    const desired = state.cash / BigInt(TWAP_ENTRY_BARS);
    const spend = capByDepthAndCash(desired, state.cash, ind.depth, TREND_MAX_IMPACT_BPS, weightRoom);
    if (spend >= MIN_BUY_QUOTE_UNITS) {
      ctx.buildBarsLeft = TWAP_ENTRY_BARS - 1;
      ctx.activeMode = 'trend';
      ctx.peakPrice = ind.c;
      ctx.entryBarIdx = barIdx;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: slippageCapFor(state, spend) }];
    }
  }

  // Regime 2: Oversold Range Mean-Reversion with 2-bar stabilization
  if (ind.er <= MR_MAX_ER && ind.volH >= MR_MIN_VOL_H_BPS && ind.spreadBps > MR_MIN_SPREAD_BPS) {
    const dipBps = ((ind.meanC - ind.c) / ind.meanC) * 10000;
    const prev1 = ctx.closes[ctx.closes.length - 2]!;
    const prev2 = ctx.closes[ctx.closes.length - 3]!;
    const bounce = ind.c > prev1 && prev1 >= prev2;
    if (ind.zScore <= MR_Z_ENTRY && dipBps >= MR_MIN_DIP_BPS && bounce) {
      const desired = (state.equity * MR_ALLOC_BPS) / BPS;
      const spend = capByDepthAndCash(desired, state.cash, ind.depth, MR_MAX_IMPACT_BPS, weightRoom);
      if (spend >= MIN_BUY_QUOTE_UNITS) {
        ctx.activeMode = 'mr';
        ctx.peakPrice = ind.c;
        ctx.entryBarIdx = barIdx;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: slippageCapFor(state, spend) }];
      }
    }
  }

  // Late-session activity guardrail if zero trades have filled
  if (ctx.filledTrades === 0 && barIdx >= ACTIVITY_GUARD_BAR && ind.c >= ctx.closes[ctx.closes.length - 2]!) {
    const spend = capByDepthAndCash(MIN_BUY_QUOTE_UNITS, state.cash, ind.depth, MR_MAX_IMPACT_BPS, weightRoom);
    if (spend >= MIN_BUY_QUOTE_UNITS) {
      ctx.activeMode = 'guard';
      ctx.peakPrice = ind.c;
      ctx.entryBarIdx = barIdx;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: slippageCapFor(state, spend) }];
    }
  }

  return [];
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar) {
      syncFills(state, batch);
      return [];
    }
    return decide(state, batch, bar);
  },
});
