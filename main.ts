// Solana 1H Bars Sprint entry: compression-breakout rotation.
//
// Seventy-two hourly bars, no warm-up, seven symbols, and a prize only
// for beating buy-and-hold. That shape punishes two habits: sitting in
// cash through a broad rally (buy-and-hold wins by default) and chasing
// every green candle in a chop (fees and slippage win instead). This bot
// threads between them with three rules.
//
// First, it only buys strength that has paused. A candidate must be in
// an uptrend (fast EMA over slow EMA) and have spent the last twelve
// bars in a comparatively tight range before closing near that range's
// top — a coil releasing, not a spike extending. Second, it ranks the
// survivors by risk-adjusted momentum: twelve-bar return divided by
// realised volatility, so a calm 4% climb outranks a violent 6% one.
// Third, breadth sizes the book. When most of the universe trends up,
// the bot is nearly fully invested across its best three names; when
// breadth collapses it holds half cash, which is the only reliable way
// to beat a fully invested baseline in a falling tape.
//
// Defence runs every bar, not just at rebalances: a 4.5% stop under
// cost, a 6% give-back from the best close since entry, and an exit on
// a close back under the slow EMA. Rebalances run every six bars in two
// phases — trim first, spend the freed cash next bar — because a sell's
// proceeds cannot fund a buy in the same reply.
//
// Deterministic throughout: closes already seen are the only input,
// ties break by symbol name, and no clock or randomness is consulted.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

type Order = BuyInput | SellInput;

const WARMUP = 16;
const REBALANCE_EVERY = 6;
const MAX_NAMES = 3;
const CAP = 0.25;
const SLIPPAGE = 150;

const closes = new Map<string, number[]>();
const peaks = new Map<string, number>();
let tick = -1;
let queued: Map<string, number> | null = null;

function emaOf(series: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let acc = series[0];
  for (let i = 1; i < series.length; i++) acc += alpha * (series[i] - acc);
  return acc;
}

function volatility(series: number[]): number {
  const window = series.slice(-19);
  if (window.length < 4) return 0.01;
  const steps: number[] = [];
  for (let i = 1; i < window.length; i++) steps.push(Math.log(window[i] / window[i - 1]));
  const mean = steps.reduce((a, b) => a + b, 0) / steps.length;
  const spread = steps.reduce((a, b) => a + (b - mean) * (b - mean), 0) / steps.length;
  return Math.max(Math.sqrt(spread), 0.002);
}

interface Scored {
  symbol: string;
  score: number;
  vol: number;
}

function scoreSymbol(symbol: string): Scored | null {
  const series = closes.get(symbol);
  if (!series || series.length < WARMUP) return null;
  const price = series[series.length - 1];
  if (emaOf(series, 10) <= emaOf(series, 30)) return null;
  const coil = series.slice(-12);
  const top = Math.max(...coil);
  const bottom = Math.min(...coil);
  const range = top / bottom - 1;
  const nearTop = price >= top * 0.98;
  if (!nearTop) return null;
  const ret12 = price / series[series.length - 13] - 1;
  if (ret12 <= 0) return null;
  const vol = volatility(series);
  // Tighter coils score higher: the same momentum out of a narrow base
  // has further to run than momentum already spent in a wide swing.
  const coilBonus = range < 0.04 ? 1.35 : range < 0.08 ? 1.15 : 0.85;
  return { symbol, score: (ret12 / vol) * coilBonus, vol };
}

function targetWeights(symbols: string[]): Map<string, number> {
  const ranked = symbols
    .map(scoreSymbol)
    .filter((s): s is Scored => s !== null)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, MAX_NAMES);
  const targets = new Map<string, number>();
  if (ranked.length === 0) return targets;
  let trending = 0;
  for (const symbol of symbols) {
    const series = closes.get(symbol);
    if (series && series.length >= WARMUP && emaOf(series, 10) > emaOf(series, 30)) trending++;
  }
  const breadth = symbols.length ? trending / symbols.length : 0;
  const exposure = breadth >= 0.6 ? 0.97 : breadth >= 0.4 ? 0.75 : 0.45;
  const raw = ranked.map((r) => r.score / r.vol);
  const total = raw.reduce((a, b) => a + b, 0);
  ranked.forEach((r, i) => targets.set(r.symbol, Math.min(CAP, (raw[i] / total) * exposure)));
  return targets;
}

await runBars({
  onBatch(state, batch) {
    tick++;
    const orders: Order[] = [];
    for (const bar of batch.bars) {
      const series = closes.get(bar.symbol) ?? [];
      series.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, series);
      const held = state.positions.get(bar.symbol);
      if (held && held.qty > 0n) {
        peaks.set(bar.symbol, Math.max(peaks.get(bar.symbol) ?? series[series.length - 1], series[series.length - 1]));
      }
    }
    if (state.warmingUp) return orders;
    const equity = Number(state.equity);
    const symbols = [...state.symbols.keys()].sort();

    for (const [symbol, position] of state.positions) {
      if (position.qty <= 0n) continue;
      const series = closes.get(symbol);
      if (!series?.length) continue;
      const price = series[series.length - 1];
      const worth = Number(state.value(symbol, position.qty));
      const peak = peaks.get(symbol) ?? price;
      const slow = series.length >= WARMUP ? emaOf(series, 30) : price;
      if (worth < Number(position.cost) * 0.955 || price < peak * 0.94 || price < slow * 0.99) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIPPAGE });
        peaks.delete(symbol);
      }
    }
    if (orders.length) return orders;

    if (queued !== null) {
      let cash = Number(state.cash);
      for (const [symbol, weight] of queued) {
        const position = state.positions.get(symbol);
        const heldWorth = position ? Number(state.value(symbol, position.qty)) : 0;
        const gap = weight * equity - heldWorth;
        if (gap <= equity * 0.012) continue;
        const spend = Math.min(gap, cash * 0.98);
        if (spend <= 0) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(spend)), max_slippage_bps: SLIPPAGE });
        cash -= spend;
        const series = closes.get(symbol);
        if (series?.length) peaks.set(symbol, series[series.length - 1]);
      }
      queued = null;
      return orders;
    }

    if (tick >= WARMUP && (tick - WARMUP) % REBALANCE_EVERY === 0) {
      const targets = targetWeights(symbols);
      for (const [symbol, position] of state.positions) {
        if (position.qty <= 0n) continue;
        const weight = targets.get(symbol) ?? 0;
        const heldWorth = Number(state.value(symbol, position.qty));
        if (weight === 0) {
          orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIPPAGE });
          peaks.delete(symbol);
        } else if (heldWorth - weight * equity > equity * 0.03) {
          const fraction = Math.min(1, (heldWorth - weight * equity) / heldWorth);
          const qty = (position.qty * BigInt(Math.floor(fraction * 10000))) / 10000n;
          if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE });
        }
      }
      queued = targets;
      return orders;
    }
    return orders;
  },
});
