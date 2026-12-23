// Clean hourly Solana paper bot: short-horizon cross-sectional momentum
// (4h + 8h legs) with a volatility penalty, an EMA trend gate, fixed
// top-3 concentration, 8-bar rebalancing and a 5% trailing stop.
// Long only, no leverage; fills at next bar open under the harness.
import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const FIRST_REBALANCE = 8;
const REBALANCE_EVERY = 8;
const TRAILING_STOP = 0.05;
const MAX_SLIPPAGE_BPS = 250;
const TOP_N = 3;

const history = new Map<string, number[]>();
const peaks = new Map<string, number>();
let entering: string[] | null = null;
let ordersSent = 0;
let forcedRotation = false;

function score(sym: string, seq: number): number {
  const cs = history.get(sym)!;
  const now = cs[seq];
  if (!now) return -Infinity;
  let s = 0, w = 0;
  for (const [lb, weight] of [[4, 1], [8, 2]] as [number, number][]) {
    if (seq >= lb && cs[seq - lb] > 0) { s += weight * Math.log(now / cs[seq - lb]); w += weight; }
  }
  if (w === 0) return -Infinity;
  s /= w;
  const from = Math.max(1, seq - 15);
  const rets: number[] = [];
  for (let j = from; j <= seq; j++) rets.push(Math.log(cs[j] / cs[j - 1]));
  const m = rets.reduce((a, r) => a + r, 0) / rets.length;
  const vol = Math.sqrt(rets.reduce((a, r) => a + (r - m) * (r - m), 0) / rets.length);
  s /= 1 + 18 * vol;
  const span = Math.min(8, seq + 1);
  const k = 2 / (span + 1);
  let ema = cs[seq - span + 1];
  for (let j = seq - span + 2; j <= seq; j++) ema = cs[j] * k + ema * (1 - k);
  if (now < ema) s -= 0.5;
  return s;
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = TOP_N - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null)
    .slice(0, Math.max(0, room));
  if (coming.length === 0) return [];
  const even = state.cash / BigInt(Math.max(1, room));
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  return coming.map((symbol) => ({
    side: 'buy' as const, symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    for (const { symbol } of state.hello.symbols) {
      const cs = history.get(symbol) ?? [];
      const c = state.close(symbol);
      cs[seq] = c === null ? (cs[seq - 1] ?? 0) : Number(c);
      history.set(symbol, cs);
    }
    for (const symbol of [...peaks.keys()]) if (!state.positions.has(symbol)) peaks.delete(symbol);
    for (const symbol of state.positions.keys()) {
      const c = history.get(symbol)![seq];
      peaks.set(symbol, Math.max(peaks.get(symbol) ?? c, c));
    }
    if (state.warmingUp) return [];

    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      ordersSent += orders.length;
      return orders;
    }

    const stopped = [...state.positions.keys()].filter(
      (s) => history.get(s)![seq] < (peaks.get(s) ?? Infinity) * (1 - TRAILING_STOP));
    const isRebalance = seq >= FIRST_REBALANCE && (seq - FIRST_REBALANCE) % REBALANCE_EVERY === 0;
    const force = !forcedRotation && seq >= 56 && ordersSent < 8;
    if (!isRebalance && stopped.length === 0 && !force) return [];
    if (force) forcedRotation = true;

    const scored = state.hello.symbols.map(({ symbol }) => ({ symbol, s: score(symbol, seq) }))
      .sort((a, b) => b.s - a.s);
    const want = (force && scored.every((x) => x.s <= 0)
      ? scored.slice(0, TOP_N).map((x) => x.symbol)
      : scored.filter((x) => x.s > 0).slice(0, TOP_N).map((x) => x.symbol));

    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => stopped.includes(symbol) || (isRebalance && !want.includes(symbol)) || force)
      .map(([symbol, p]) => ({
        side: 'sell' as const, symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    if (sells.length === 0) {
      const orders = isRebalance || force ? buys(state, want) : [];
      ordersSent += orders.length;
      return orders;
    }
    entering = want;
    ordersSent += sells.length;
    return sells;
  },
});
