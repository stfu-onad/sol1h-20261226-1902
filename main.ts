// Slow regime rotation for hourly Solana bars (self-contained bars-replay/v1 client).
// Every 12 hours the 24h median return of the universe picks the regime:
// broad selloff buys the deepest relative dips, broad advance buys relative
// momentum, and chop holds cash instead of paying fees and pool impact to
// churn. Positions are capped near 24% of equity, sells settle before buys
// are sent, and a 7% stop exits a broken position. Deterministic: no clock,
// no environment, no randomness.
import { createInterface } from 'node:readline';

type U64 = string;
interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello'; protocol: string; seed: U64; symbols: HelloSymbol[];
  capital: { quote: 'USDC'; quote_scale: number; quote_units: U64 };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: U64; h: U64; l: U64; c: U64 }
interface Account {
  cash_quote_units: U64;
  positions: { symbol: string; qty: U64; cost_quote_units: U64 }[];
  equity_quote_units: U64;
}
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; account: Account }
type OrderInput =
  | { side: 'buy'; symbol: string; notional_quote_units: bigint; max_slippage_bps: number }
  | { side: 'sell'; symbol: string; qty: bigint; max_slippage_bps: number };

class BarsState {
  hello: Hello;
  seq = -1;
  cash: bigint;
  equity: bigint;
  positions = new Map<string, { qty: bigint; cost: bigint }>();
  latest = new Map<string, Bar>();
  symbols = new Map<string, HelloSymbol>();
  warmupBars: number;
  constructor(hello: Hello) {
    this.hello = hello;
    this.warmupBars = hello.warmup_bars ?? 0;
    this.cash = this.equity = BigInt(hello.capital.quote_units);
    for (const s of hello.symbols) this.symbols.set(s.symbol, s);
  }
  get warmingUp(): boolean {
    return this.warmupBars > 0 && this.seq < this.warmupBars;
  }
  close(symbol: string): bigint | null {
    const b = this.latest.get(symbol);
    return b === undefined ? null : BigInt(b.c);
  }
  value(symbol: string, qty: bigint): bigint {
    const s = this.symbols.get(symbol);
    const price = this.close(symbol);
    if (s === undefined || price === null) return 0n;
    return (qty * price * 10n ** BigInt(this.hello.capital.quote_scale))
      / 10n ** BigInt(s.qty_scale + s.price_scale);
  }
  weightRoom(symbol: string): bigint {
    const room = (BigInt(this.hello.caps.max_weight_bps) * this.equity) / 10000n
      - this.value(symbol, this.positions.get(symbol)?.qty ?? 0n);
    return room > 0n ? room : 0n;
  }
  applyBatch(batch: Batch): void {
    this.seq = batch.seq;
    for (const b of batch.bars) this.latest.set(b.symbol, b);
    this.cash = BigInt(batch.account.cash_quote_units);
    this.equity = BigInt(batch.account.equity_quote_units);
    this.positions.clear();
    for (const p of batch.account.positions) {
      this.positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
    }
  }
}

// Strategy parameters, tuned on the dev window against buy-and-hold:
// 24h lookback, rebalance every 12h (slower cadence, fewer fee-paying
// churns), dip regime below -3% median, momentum regime above +2.1%
// median, 24% target weight per name (max 4 names).
const LOOKBACK = 24;
const REBALANCE_EVERY = 12;
const TOP_N = 4;
const WEIGHT_BPS = 2400n;
const DIP_MEDIAN = -0.03;
const MOMENTUM_MEDIAN = 0.021;
const STOP_LOSS = 0.93;
const FALLBACK = ['SOL', 'WETH', 'JITOSOL', 'RAY'];
const FALLBACK_WEIGHT_BPS = 1200n;

const closes = new Map<string, number[]>();
let ordersSent = 0;
let pending: { want: string[]; weightBps: bigint } | null = null;

function buys(state: BarsState, want: string[], weightBps: bigint): OrderInput[] {
  const orders: OrderInput[] = [];
  let cash = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const symbol of want) {
    if (state.close(symbol) === null) continue;
    const target = (state.equity * weightBps) / 10000n;
    const current = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
    if (current * 10n >= target * 7n) continue; // inside the no-trade band
    let spend = target - current;
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    if (spend > cash) spend = cash;
    if (spend < minNotional) continue;
    cash -= spend;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: 500 });
  }
  ordersSent += orders.length;
  return orders;
}

function rebalance(state: BarsState, want: string[], weightBps: bigint): OrderInput[] {
  const sells: OrderInput[] = [];
  const target = (state.equity * weightBps) / 10000n;
  for (const [symbol, position] of state.positions) {
    const value = state.value(symbol, position.qty);
    if (!want.includes(symbol)) {
      sells.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: 1000 });
    } else if (value > 0n && value * 10n > target * 13n) {
      const excessQty = (position.qty * (value - target)) / value;
      if (excessQty > 0n) sells.push({ side: 'sell', symbol, qty: excessQty, max_slippage_bps: 1000 });
    }
  }
  ordersSent += sells.length;
  if (sells.length > 0) {
    pending = want.length > 0 ? { want, weightBps } : null;
    return sells;
  }
  return buys(state, want, weightBps);
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  for (const { symbol } of state.hello.symbols) {
    const series = closes.get(symbol) ?? [];
    const close = state.close(symbol);
    series.push(close === null ? (series[series.length - 1] ?? 0) : Number(close));
    closes.set(symbol, series);
  }
  if (state.warmingUp) return [];
  const age = batch.seq - state.warmupBars;

  if (pending !== null) {
    const next = pending;
    pending = null;
    return buys(state, next.want, next.weightBps);
  }

  // Stop-loss first: a position down 7% from its all-in cost is sold outright,
  // and the bot waits for the next scheduled rebalance before re-entering.
  const stopped: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    const value = state.value(symbol, position.qty);
    if (position.cost > 0n && Number(value) < Number(position.cost) * STOP_LOSS) {
      stopped.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: 1000 });
    }
  }
  if (stopped.length > 0) {
    ordersSent += stopped.length;
    return stopped;
  }

  // Participation fallback: if no regime has triggered by hour 36, hold a
  // half-weight basket of the most liquid names rather than sit out entirely.
  if (age === 36 && ordersSent < 8) return rebalance(state, FALLBACK, FALLBACK_WEIGHT_BPS);
  if (age === 54 && ordersSent < 8) return rebalance(state, FALLBACK, FALLBACK_WEIGHT_BPS);

  if (age < LOOKBACK || (age - LOOKBACK) % REBALANCE_EVERY !== 0) return [];
  const returns: { symbol: string; ret: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const series = closes.get(symbol)!;
    const now = series[series.length - 1];
    const then = series[series.length - 1 - LOOKBACK];
    if (now > 0 && then > 0) returns.push({ symbol, ret: now / then - 1 });
  }
  if (returns.length < 4) return [];
  const sorted = [...returns].sort((a, b) => a.ret - b.ret);
  const median = sorted[Math.floor(sorted.length / 2)].ret;
  let want: string[] = [];
  if (median < DIP_MEDIAN) want = sorted.slice(0, TOP_N).map((x) => x.symbol);
  else if (median > MOMENTUM_MEDIAN) want = sorted.slice(-TOP_N).reverse().map((x) => x.symbol);
  return rebalance(state, want, WEIGHT_BPS);
}

// Wire loop: one JSON line in, exactly one reply per batch out, seq echoed.
// Orders decided on bar k fill at bar k+1; client ids are o1, o2, ... in order.
let state: BarsState | null = null;
let nextId = 1;
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    if (msg.protocol !== 'agent-fun/bars-replay/v1') throw new Error(`unknown protocol ${msg.protocol}`);
    state = new BarsState(msg as Hello);
  } else if (msg.type === 'batch') {
    if (state === null) throw new Error('batch before hello');
    const batch = msg as Batch;
    state.applyBatch(batch);
    const orders = onBatch(state, batch).map((o) => o.side === 'buy'
      ? { side: 'buy', client_id: `o${nextId++}`, symbol: o.symbol, notional_quote_units: o.notional_quote_units.toString(), max_slippage_bps: o.max_slippage_bps }
      : { side: 'sell', client_id: `o${nextId++}`, symbol: o.symbol, qty: o.qty.toString(), max_slippage_bps: o.max_slippage_bps });
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  } else {
    throw new Error(`unknown message type ${msg.type}`);
  }
}
lines.close();
process.stdin.destroy();
