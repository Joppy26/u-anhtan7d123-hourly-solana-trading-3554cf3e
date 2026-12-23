// Minimal client for the agent-fun/bars-replay/v1 line protocol.
//
// Wire shape, one JSON object per line:
//   in : hello  (universe, capital, caps, fees, optional warm-up length)
//   in : batch  (seq, bars for this hour, fills of earlier orders, account)
//   out: reply  (same seq, list of buy/sell orders decided on that batch)
//   in : done   (final flattened account; no reply is sent)
// Orders decided on one batch fill at the next batch's open (latency 1), so
// nothing decided here can see the price it will get. Amounts on the wire are
// u64 decimal strings; buys carry a quote-currency notional, sells a quantity
// in the symbol's own units. Only replies go to stdout.

import { createInterface } from 'node:readline';

export const PROTOCOL = 'agent-fun/bars-replay/v1';

export type U64 = string;
export type Side = 'buy' | 'sell';

export interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}
export interface Capital {
  quote: 'USDC';
  quote_scale: number;
  quote_units: U64;
}
export interface Caps {
  max_open_positions: number;
  max_orders_per_bar: number;
  max_weight_bps: number;
  shorts: false;
  leverage: false;
}
export interface Fees {
  fee_bps: number;
  slippage_bps: number;
  min_notional_quote_units: U64;
}
export interface Hello {
  type: 'hello';
  protocol: typeof PROTOCOL;
  seed: U64;
  symbols: HelloSymbol[];
  capital: Capital;
  bar_interval: '1m' | '1h' | '1d';
  first_close_ms: number;
  caps: Caps;
  fees: Fees;
  latency_bars: 1;
  warmup_bars?: number;
}
export interface Bar {
  symbol: string;
  t: number;
  o: U64;
  h: U64;
  l: U64;
  c: U64;
  v: U64 | null;
  o_depth: U64[];
  c_depth: U64[];
}
export interface Position {
  symbol: string;
  qty: U64;
  cost_quote_units: U64;
}
export interface Account {
  cash_quote_units: U64;
  positions: Position[];
  equity_quote_units: U64;
}
export interface Fill {
  client_id: string;
  symbol: string;
  side: Side;
  status: 'filled' | 'rejected';
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: U64;
  qty: U64;
  notional_quote_units: U64;
  fee_quote_units: U64;
}
export interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}
export interface Done {
  type: 'done';
  seq: number;
  reason: 'end_of_data' | 'aborted';
  account: Account;
}
export interface BuyOrder {
  side: 'buy';
  client_id: string;
  symbol: string;
  notional_quote_units: U64;
  max_slippage_bps: number;
}
export interface SellOrder {
  side: 'sell';
  client_id: string;
  symbol: string;
  qty: U64;
  max_slippage_bps: number;
}
export type Order = BuyOrder | SellOrder;
export interface Reply {
  type: 'reply';
  seq: number;
  orders: Order[];
}

export type Amount = bigint | string | number;
export interface BuyInput {
  side: 'buy';
  symbol: string;
  notional_quote_units: Amount;
  max_slippage_bps: number;
  client_id?: string;
}
export interface SellInput {
  side: 'sell';
  symbol: string;
  qty: Amount;
  max_slippage_bps: number;
  client_id?: string;
}
export type OrderInput = BuyInput | SellInput;

export class ProtocolError extends Error {}
export class OrderError extends Error {}

const U64_LIMIT = 18446744073709551615n;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const TICKER = /^[A-Z0-9]{1,20}$/;
const CLIENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function asU64(value: Amount, label: string): string {
  let n: bigint;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) n = BigInt(value);
  else if (typeof value === 'string' && DECIMAL.test(value)) n = BigInt(value);
  else throw new OrderError(label + ' is not a valid u64 amount');
  if (n < 0n || n > U64_LIMIT) throw new OrderError(label + ' is outside the u64 range');
  return n.toString();
}

// Running view of the account plus each symbol's most recent bar.
export class BarsState {
  readonly hello: Hello;
  readonly warmupBars: number;
  readonly symbols = new Map<string, HelloSymbol>();
  readonly latest = new Map<string, Bar>();
  readonly positions = new Map<string, { qty: bigint; cost: bigint }>();
  seq = -1;
  t = -1;
  cash: bigint;
  equity: bigint;
  account: Account;
  #seenIds = new Set<string>();
  #counter = 0;

  constructor(hello: Hello) {
    this.hello = hello;
    this.warmupBars = hello.warmup_bars ?? 0;
    this.cash = BigInt(hello.capital.quote_units);
    this.equity = this.cash;
    this.account = {
      cash_quote_units: hello.capital.quote_units,
      positions: [],
      equity_quote_units: hello.capital.quote_units,
    };
    for (const s of hello.symbols) this.symbols.set(s.symbol, s);
  }

  get warmingUp(): boolean {
    return this.seq >= 0 && this.seq < this.warmupBars;
  }

  close(symbol: string): bigint | null {
    const bar = this.latest.get(symbol);
    return bar === undefined ? null : BigInt(bar.c);
  }

  // Quote-currency value of a quantity at the latest close (truncated).
  value(symbol: string, qty: bigint): bigint {
    const meta = this.symbols.get(symbol);
    const px = this.close(symbol);
    if (meta === undefined || px === null) return 0n;
    const num = qty * px * 10n ** BigInt(this.hello.capital.quote_scale);
    const den = 10n ** BigInt(meta.qty_scale + meta.price_scale);
    return num / den;
  }

  depthAt(symbol: string): bigint[] | null {
    const bar = this.latest.get(symbol);
    return bar === undefined ? null : bar.c_depth.map((d) => BigInt(d));
  }

  // Estimated constant-product impact, in bps, of trading `amount` quote
  // units against the latest close depth. Depths are USDC raw units (1e-6),
  // one entry per pool hop; impact factors add across hops.
  impactBps(symbol: string, amount: bigint): bigint | null {
    const depth = this.depthAt(symbol);
    if (depth === null || depth.length === 0) return null;
    const scale = 10n ** BigInt(this.hello.capital.quote_scale);
    let total = 0n;
    for (const d of depth) {
      if (d <= 0n) return null;
      total += (amount * 1000000n * 10000n) / (scale * d);
    }
    return total;
  }

  // Headroom for one more buy of this symbol under the weight cap.
  weightRoom(symbol: string): bigint {
    const capValue = (BigInt(this.hello.caps.max_weight_bps) * this.equity) / 10000n;
    const held = this.positions.get(symbol);
    const room = capValue - (held === undefined ? 0n : this.value(symbol, held.qty));
    return room > 0n ? room : 0n;
  }

  clientId(): string {
    let id = '';
    do {
      this.#counter += 1;
      id = 'o' + this.#counter;
    } while (this.#seenIds.has(id));
    this.#seenIds.add(id);
    return id;
  }

  applyBatch(batch: Batch): void {
    this.seq = batch.seq;
    this.t = batch.t;
    for (const bar of batch.bars) this.latest.set(bar.symbol, bar);
    this.#adopt(batch.account);
  }

  applyDone(done: Done): void {
    this.seq = done.seq;
    this.#adopt(done.account);
  }

  #adopt(account: Account): void {
    this.account = account;
    this.cash = BigInt(account.cash_quote_units);
    this.equity = BigInt(account.equity_quote_units);
    this.positions.clear();
    for (const p of account.positions) {
      this.positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
    }
  }

  // Validate strategy output and turn it into wire orders.
  toOrders(result: unknown): Order[] {
    if (result === undefined || result === null) return [];
    if (!Array.isArray(result)) throw new OrderError('onBatch must return an array of orders');
    if (result.length > this.hello.caps.max_orders_per_bar) {
      throw new OrderError('too many orders for one bar: ' + result.length);
    }
    const out: Order[] = [];
    for (const raw of result as unknown[]) {
      if (typeof raw !== 'object' || raw === null) throw new OrderError('order is not an object');
      const o = raw as Record<string, unknown>;
      if (o.side !== 'buy' && o.side !== 'sell') throw new OrderError('order side must be buy or sell');
      const allowed =
        o.side === 'buy'
          ? ['side', 'client_id', 'symbol', 'notional_quote_units', 'max_slippage_bps']
          : ['side', 'client_id', 'symbol', 'qty', 'max_slippage_bps'];
      for (const key of Object.keys(o)) {
        if (!allowed.includes(key)) throw new OrderError('unexpected order key: ' + key);
      }
      if (typeof o.symbol !== 'string' || !TICKER.test(o.symbol)) {
        throw new OrderError('bad symbol on order');
      }
      const bps = o.max_slippage_bps;
      if (typeof bps !== 'number' || !Number.isInteger(bps) || bps < 0 || bps > 10000) {
        throw new OrderError('max_slippage_bps must be an integer in 0..10000');
      }
      let id: string;
      if (o.client_id === undefined) id = this.clientId();
      else if (typeof o.client_id === 'string' && CLIENT_ID.test(o.client_id)) {
        id = o.client_id;
        if (this.#seenIds.has(id)) throw new OrderError('duplicate client_id: ' + id);
        this.#seenIds.add(id);
      } else throw new OrderError('bad client_id on order');
      if (o.side === 'buy') {
        out.push({
          side: 'buy',
          client_id: id,
          symbol: o.symbol,
          notional_quote_units: asU64(o.notional_quote_units as Amount, 'notional_quote_units'),
          max_slippage_bps: bps,
        });
      } else {
        out.push({
          side: 'sell',
          client_id: id,
          symbol: o.symbol,
          qty: asU64(o.qty as Amount, 'qty'),
          max_slippage_bps: bps,
        });
      }
    }
    return out;
  }

  recordOrders(orders: readonly Order[]): void {
    for (const o of orders) this.#seenIds.add(o.client_id);
  }
}

export interface Bot {
  onHello?(state: BarsState): void | Promise<void>;
  onBatch(state: BarsState, batch: Batch): readonly OrderInput[] | void | null | Promise<readonly OrderInput[] | void | null>;
  onDone?(state: BarsState, done: Done): void | Promise<void>;
}

// Read hello/batch/done lines, answer each batch with exactly one reply line
// echoing its seq, and resolve when done arrives.
export async function runBars(bot: Bot): Promise<{ state: BarsState; done: Done; batches: number }> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let state: BarsState | null = null;
  try {
    for await (const line of rl) {
      if (line.trim() === '') continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        throw new ProtocolError('input line is not JSON');
      }
      if (msg.type === 'hello') {
        if (state !== null) throw new ProtocolError('second hello');
        if (msg.protocol !== PROTOCOL) throw new ProtocolError('unexpected protocol: ' + String(msg.protocol));
        state = new BarsState(msg as unknown as Hello);
        if (bot.onHello) await bot.onHello(state);
      } else if (msg.type === 'batch') {
        if (state === null) throw new ProtocolError('batch before hello');
        const batch = msg as unknown as Batch;
        if (batch.seq !== state.seq + 1) throw new ProtocolError('batch seq out of order');
        state.applyBatch(batch);
        const orders = state.toOrders(await bot.onBatch(state, batch));
        state.recordOrders(orders);
        const reply: Reply = { type: 'reply', seq: batch.seq, orders };
        const text = JSON.stringify(reply);
        if (new TextEncoder().encode(text).byteLength > 65536) {
          throw new OrderError('reply line over 64 KiB');
        }
        process.stdout.write(text + '\n');
      } else if (msg.type === 'done') {
        if (state === null) throw new ProtocolError('done before hello');
        const done = msg as unknown as Done;
        state.applyDone(done);
        if (bot.onDone) await bot.onDone(state, done);
        return { state, done, batches: done.seq };
      } else {
        throw new ProtocolError('unknown message type: ' + String(msg.type));
      }
    }
  } finally {
    rl.close();
  }
  throw new ProtocolError(state === null ? 'input ended before hello' : 'input ended before done');
}
