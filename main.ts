// Clean Hourly Solana paper bot: regime-switching trend + mean-reversion, long only.
// Paper only: speaks agent-fun/bars-replay/v1 on stdin/stdout via the vendored SDK.
// No network, no keys, no randomness, no clock: orders are a pure function of bars seen
// so far (no lookahead; a decision on bar t fills at t+1 open per harness latency).
//
// Regime per symbol, from its own closes only:
//   trend        EMA(5) > EMA(17), close > EMA(17), 6h momentum > +0.7%
//   mean-revert  18h z-score < -1.75 with a green bounce bar, unless the whole
//                universe is falling hard (median 6h momentum < -1.0%: knife guard)
// Entries are ranked by signal strength; at most 4 open (3 in weak breadth), sized inverse to 12h
// realised volatility and scaled by market breadth (6%-19% of equity each).
// Exits: -3.1% stop, +6.5% take-profit, 2.7% trailing stop once up >1%, trend
// break after 5 bars, mean-reversion target z > -0.15, 30-bar time stop if flat.
// A 7-bar cooldown follows every exit. If nothing has traded by bar 14, two
// half-size probe entries in the strongest names keep the >=8-trade guardrail
// reachable on a quiet 72h window without committing full size to a flat tape.

import { BPS, runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST = 5;
const SLOW = 17;
const MOM_BARS = 6;
const Z_BARS = 18;
const VOL_BARS = 12;
const MAX_POSITIONS = 4;
const STOP = 0.969; // -3.1% vs cost (fees included in cost)
const TAKE_PROFIT = 1.065;
const TRAIL_ARM = 1.01;
const TRAIL_GIVEBACK = 0.973; // exit 2.7% below peak value ratio
const COOLDOWN_BARS = 7;
const TIME_STOP_BARS = 30;
const MAX_SLIPPAGE_BPS = 80;

interface Series {
  closes: number[];
  entrySeq: number; // trading seq when position first seen, -1 if flat
  peak: number; // peak value/cost ratio while held
  kind: 'trend' | 'revert' | 'probe';
  cooldownUntil: number;
}

const series = new Map<string, Series>();
let ordersSent = 0;

function get(symbol: string): Series {
  let s = series.get(symbol);
  if (!s) {
    s = { closes: [], entrySeq: -1, peak: 1, kind: 'trend', cooldownUntil: -1 };
    series.set(symbol, s);
  }
  return s;
}

function ema(closes: number[], span: number): number | null {
  if (closes.length < span) return null;
  let v = 0;
  for (let i = 0; i < span; i++) v += closes[i];
  v /= span;
  const k = 2 / (span + 1);
  for (let i = span; i < closes.length; i++) v += k * (closes[i] - v);
  return v;
}

function momentum(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const prev = closes[closes.length - 1 - bars];
  return prev > 0 ? closes[closes.length - 1] / prev - 1 : null;
}

function zscore(closes: number[], bars: number): number | null {
  if (closes.length < bars) return null;
  const w = closes.slice(-bars);
  const mean = w.reduce((a, x) => a + x, 0) / bars;
  const sd = Math.sqrt(w.reduce((a, x) => a + (x - mean) * (x - mean), 0) / bars);
  return sd > 0 ? (w[bars - 1] - mean) / sd : null;
}

function volatility(closes: number[], bars: number): number {
  if (closes.length <= bars) return 0.01;
  const rets: number[] = [];
  for (let i = closes.length - bars; i < closes.length; i++) {
    if (closes[i - 1] > 0) rets.push(closes[i] / closes[i - 1] - 1);
  }
  if (rets.length === 0) return 0.01;
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, x) => a + (x - mean) * (x - mean), 0) / rets.length);
  return sd > 0 ? sd : 0.01;
}

interface Signal {
  symbol: string;
  kind: 'trend' | 'revert' | 'probe';
  strength: number;
  vol: number;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      get(bar.symbol).closes.push(Number(bar.c));
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];
    const seq = state.seq - state.warmupBars;
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);

    // Market breadth: median 6h momentum across priced symbols.
    const moms: number[] = [];
    for (const { symbol } of state.hello.symbols) {
      const m = momentum(get(symbol).closes, MOM_BARS);
      if (m !== null) moms.push(m);
    }
    moms.sort((a, b) => a - b);
    const medianMom = moms.length ? moms[Math.floor(moms.length / 2)] : 0;
    // Breadth regime: how many symbols trend up. Strong breadth earns full
    // exposure (needed to beat buy-and-hold in a rally); weak breadth halves it.
    let breadth = 0;
    for (const { symbol } of state.hello.symbols) {
      const c = get(symbol).closes;
      const f = ema(c, FAST); const sl = ema(c, SLOW);
      if (f !== null && sl !== null && f > sl) breadth++;
    }
    const exposureScale = breadth >= 5 ? 1.15 : breadth <= 2 ? 0.6 : 0.85;
    const maxPositions = breadth >= 4 ? MAX_POSITIONS : 3;

    // ---- exits first ----
    const sells: SellInput[] = [];
    for (const { symbol } of state.hello.symbols) {
      const s = get(symbol);
      const held = state.positions.get(symbol);
      if (!held) {
        if (s.entrySeq !== -1) { s.entrySeq = -1; s.peak = 1; }
        continue;
      }
      if (s.entrySeq === -1) { s.entrySeq = seq; s.peak = 1; }
      if (!fresh.has(symbol)) continue;
      const ratio = held.cost > 0n ? Number(state.value(symbol, held.qty)) / Number(held.cost) : 1;
      if (ratio > s.peak) s.peak = ratio;
      const heldBars = seq - s.entrySeq;
      const fast = ema(s.closes, FAST);
      const slow = ema(s.closes, SLOW);
      const z = zscore(s.closes, Z_BARS);
      const exit =
        ratio <= STOP ||
        ratio >= TAKE_PROFIT ||
        (s.peak >= TRAIL_ARM && ratio <= s.peak * TRAIL_GIVEBACK) ||
        (s.kind === 'trend' && heldBars >= 5 && fast !== null && slow !== null && fast < slow && (momentum(s.closes, MOM_BARS) ?? 0) < -0.002) ||
        (s.kind === 'revert' && z !== null && z > -0.15) ||
        (heldBars >= TIME_STOP_BARS && ratio < 1.005);
      if (exit) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        s.cooldownUntil = seq + COOLDOWN_BARS;
        s.entrySeq = -1;
        s.peak = 1;
      }
    }

    // ---- entries, ranked ----
    const signals: Signal[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol) || state.positions.has(symbol)) continue;
      const s = get(symbol);
      if (seq <= s.cooldownUntil || s.closes.length < SLOW) continue;
      const close = s.closes[s.closes.length - 1];
      const prev = s.closes[s.closes.length - 2];
      const fast = ema(s.closes, FAST);
      const slow = ema(s.closes, SLOW);
      const mom = momentum(s.closes, MOM_BARS);
      const z = zscore(s.closes, Z_BARS);
      if (fast === null || slow === null || mom === null) continue;
      const vol = volatility(s.closes, VOL_BARS);
      if (fast > slow * 1.0015 && close > slow && mom > 0.007) {
        // Trend strength: momentum in vol units, capped so one rocket cannot hog rank.
        signals.push({ symbol, kind: 'trend', strength: Math.min(mom / vol, 4) + (fast / slow - 1) * 40, vol });
      } else if (z !== null && z < -1.75 && close > prev && close > s.closes[s.closes.length - 4] && medianMom > -0.01) {
        signals.push({ symbol, kind: 'revert', strength: -z, vol });
      }
    }
    // Quiet-tape probe: guarantee activity early enough for the trade guardrail.
    if (signals.length === 0 && ordersSent === 0 && seq >= 14 && state.positions.size === 0) {
      const ranked = state.hello.symbols
        .map(({ symbol }) => ({ symbol, mom: momentum(get(symbol).closes, MOM_BARS) ?? -9 }))
        .filter((x) => fresh.has(x.symbol) && x.mom > -0.004)
        .sort((a, b) => b.mom - a.mom || (a.symbol < b.symbol ? -1 : 1))
        .slice(0, 2);
      for (const r of ranked) {
        signals.push({ symbol: r.symbol, kind: 'probe', strength: 0, vol: volatility(get(r.symbol).closes, VOL_BARS) });
      }
    }
    signals.sort((a, b) => b.strength - a.strength || (a.symbol < b.symbol ? -1 : 1));

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let room = Math.min(maxPositions, caps.max_open_positions) - state.positions.size;
    let cash = state.cash;
    for (const sig of signals) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      // Inverse-vol sizing: 0.55% hourly vol -> ~19% of equity, 1.1% -> ~10%.
      let weightBps = Math.round((105 / Math.max(sig.vol, 0.003)) * exposureScale);
      weightBps = Math.max(600, Math.min(1900, weightBps));
      if (sig.kind === 'probe') weightBps = Math.floor(weightBps / 2);
      if (sig.kind === 'revert') weightBps = Math.floor(weightBps * 0.8);
      let slice = (BigInt(weightBps) * state.equity) / BPS;
      if (slice > byWeight) slice = byWeight;
      if (slice > cash) slice = cash;
      if (slice < minNotional) continue;
      orders.push({ side: 'buy', symbol: sig.symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      get(sig.symbol).kind = sig.kind;
      cash -= slice;
      room--;
    }
    ordersSent += orders.length;
    return orders;
  },
});
