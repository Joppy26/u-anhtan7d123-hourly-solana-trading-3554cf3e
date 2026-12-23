// Hourly Solana paper-trading bot (agent-fun/bars-replay/v1).
//
// The scored window is only 72 hourly bars with no warm-up, and the prize
// needs beating an equal-weight buy-and-hold. Sitting in cash while
// indicators warm up forfeits exactly the move that decides a 3-day window,
// so this bot is invested from the first tradable bar and earns its edge
// from exposure control and rotation instead of market timing from flat:
//
//   1. Entry (bar 0): buy every symbol at 12% of equity (84% invested,
//      16% cash reserve). Close to buy-and-hold exposure, so a rally that
//      starts immediately is not missed, with dry powder left over.
//   2. Every 8 hours, a breadth check sets total exposure: how many symbols
//      are up over the last 8 bars and since entry, plus the equal-weight
//      index move. Broad strength -> 96% invested with a momentum tilt
//      (strongest names up to the 25% cap). Broad weakness -> cut to 35%
//      held only in the low-beta sleeve (WETH, SOL, JITOSOL), which is how
//      a falling window is lost by less than buy-and-hold. In between ->
//      82% roughly equal weight; rebalancing toward equal weight trims
//      winners into laggards, harvesting sideways chop.
//   3. Between checks, each position carries a volatility-scaled stop
//      versus cost (2.8x hourly sigma, clamped 2.4%-5.5%: tight on WETH,
//      wide enough that a memecoin wick does not force a sale) and a
//      trailing exit keyed to peak *price*, not peak value, so partial
//      sells/adds cannot leave a stale peak that fires spuriously. A
//      stopped name sits out 8 bars before it can return, so one bad
//      name cannot bleed repeatedly. A fast 4-hour index drop of 3.5%+
//      triggers an off-cycle cut to the shelter sleeve instead of
//      waiting up to 8 hours for the next review, and an equity
//      drawdown past 6%/10% scales/forces exposure down regardless of
//      breadth, protecting the 25% drawdown guardrail.
//   4. If exposure has been cut and the index then drops 2%+ in 4 bars and
//      turns up for a bar, spend 15% of equity on the defensive sleeve
//      (at most once per 16 bars): buy the dip only after de-risking,
//      never average down at full size.
//   5. Turnover discipline: checkpoint trades only when a position is more
//      than 5% of equity from target, minimum trade 200 USDC, buys
//      shrunk to keep estimated pool impact under 60 bps. Round-trip cost
//      (10 bps fee + 5 bps slippage each way, plus impact) punishes churn
//      over 72 bars, so the bot trades in a handful of decisive steps.
//      No new buys in the final 4 bars; late fills mostly pay fees.
//
// Drawdown guard: exposure cuts plus per-name stops are the mechanism;
// worst case the book is 35% in low-beta names while buy-and-hold rides
// the full fall, keeping drawdown well inside the 25% limit in any move
// the stops can react to (orders fill one bar after the decision).
//
// Deterministic: pure function of received bars/account. No clock, no
// randomness, no network, no environment reads. Ties break by universe
// order. Paper only: stdin/stdout line protocol, no keys, no real trades.

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const ENTRY_WEIGHT = 0.12; // per symbol on the first tradable bar
const CHECK_EVERY = 8; // hours between breadth/exposure reviews
const BAND = 0.05; // ignore target drift below this fraction of equity
const PENDING_BAND = 0.02; // tighter band when completing a rebalance next bar
const STOP_SIGMA_MULT = 2.8; // stop distance in hourly sigmas, clamped below
const STOP_MIN_PCT = 0.024;
const STOP_MAX_PCT = 0.055;
const SIT_OUT_BARS = 8; // bars a stopped name must wait before re-entry
const FAST_DROP_4H = -0.035; // off-cycle de-risk trigger (index, 4 bars)
const DD_SCALE_AT = 0.06; // equity drawdown that scales exposure to 65%
const DD_SHELTER_AT = 0.1; // equity drawdown that forces the shelter sleeve
const MIN_TRADES_GUARD = 12; // guardrail is 8 filled trades; keep a margin
const EXPOSURE_STRONG = 0.96;
const EXPOSURE_MID = 0.82;
const EXPOSURE_WEAK = 0.35;
const DIP_BUDGET = 0.15; // equity fraction for a post-cut dip buy
const DIP_DROP_4H = -0.02;
const DIP_GAP_BARS = 16;
const MIN_TRADE_USDC = 200;
const MAX_IMPACT_BPS = 60n;
const BUY_SLIP_BPS = 200;
const SELL_SLIP_BPS = 350;
const NO_BUY_AFTER = 68; // tradable-bar index; fills land a bar later

// Low-beta sleeve kept when the tape turns weak, with relative weights.
const SHELTER: Record<string, number> = { WETH: 0.42, SOL: 0.33, JITOSOL: 0.25 };
// Rough beta priors, only used to break the momentum tilt toward names that
// move more when the whole complex is rising.
const BETA: Record<string, number> = {
  FARTCOIN: 1.5,
  POPCAT: 1.45,
  WIF: 1.35,
  RAY: 1.2,
  SOL: 0.9,
  JITOSOL: 0.9,
  WETH: 0.7,
};

let barNo = -1; // tradable bars seen so far (warm-up excluded)
let firstIdx = -1; // closes[] position of the first tradable bar
let lastDipBar = -1000;
let lastFastBar = -1000;
let peakEquity = 0;
let ordersSent = 0;
let pendingTarget: Map<string, number> | null = null;
let pendingBar = -1000;
let guardDone = false;
const history = new Map<string, number[]>();
const peakPrice = new Map<string, number>();
const prevQty = new Map<string, bigint>();
const sitOutUntil = new Map<string, number>();

// Hourly volatility: realized stdev of the last 12 returns, shrunk toward
// a beta-based prior (6 pseudo-observations) so bar 1 already has a sane
// estimate and one wild print cannot blow the stop out to the clamp.
function hourlySigma(symbol: string): number {
  const prior = 0.008 * (BETA[symbol] ?? 1);
  const h = history.get(symbol) ?? [];
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 12); i < h.length; i++) {
    if (h[i - 1]! > 0) rets.push(h[i]! / h[i - 1]! - 1);
  }
  if (rets.length === 0) return prior;
  const mean = rets.reduce((a, r) => a + r, 0) / rets.length;
  const varReal = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.sqrt((rets.length * varReal + 6 * prior ** 2) / (rets.length + 6));
}

function stopPct(symbol: string): number {
  return Math.min(STOP_MAX_PCT, Math.max(STOP_MIN_PCT, STOP_SIGMA_MULT * hourlySigma(symbol)));
}

function pctMove(symbol: string, back: number | null): number {
  const h = history.get(symbol);
  if (h === undefined || h.length === 0) return 0;
  const start = back === null ? h[Math.max(firstIdx, 0)]! : h[Math.max(h.length - 1 - back, 0)]!;
  return start > 0 ? h[h.length - 1]! / start - 1 : 0;
}

function indexMove(state: BarsState, back: number | null): number {
  let total = 0;
  let count = 0;
  for (const s of state.hello.symbols) {
    if ((history.get(s.symbol)?.length ?? 0) === 0) continue;
    total += pctMove(s.symbol, back);
    count += 1;
  }
  return count === 0 ? 0 : total / count;
}

// Momentum score: 8h and since-entry moves, scaled by beta prior.
function score(symbol: string): number {
  return (0.65 * pctMove(symbol, 8) + 0.35 * pctMove(symbol, null)) * (BETA[symbol] ?? 1);
}

function desiredWeights(state: BarsState, forceWeak = false): Map<string, number> {
  const names = state.hello.symbols.map((s) => s.symbol);
  const cap = state.hello.caps.max_weight_bps / 10000 - 0.01;
  const out = new Map<string, number>();

  let up8 = 0;
  let upAll = 0;
  for (const n of names) {
    if (pctMove(n, 8) > 0) up8 += 1;
    if (pctMove(n, null) > 0) upAll += 1;
  }
  const idx8 = indexMove(state, 8);
  const idxAll = indexMove(state, null);
  const equity = Number(state.equity);
  const drawdown = peakEquity > 0 && equity > 0 ? 1 - equity / peakEquity : 0;
  // Deep drawdown overrides breadth: shelter even if the last 8 bars
  // bounced, because the guardrail is on peak-to-trough, not on trend.
  const ddScale = drawdown >= DD_SCALE_AT ? 0.65 : 1;
  const strong = up8 >= 5 && idxAll > 0 && idx8 > -0.005;
  // Breadth alone is not weakness: a flat tape has up8=0 but nothing to
  // shelter from, and cutting there only pays fees to lag buy-and-hold.
  const weak =
    forceWeak ||
    drawdown >= DD_SHELTER_AT ||
    (up8 <= 2 && idx8 < -0.008) ||
    idx8 < -0.025 ||
    (idxAll < -0.04 && upAll <= 2);

  if (weak) {
    const sleeve = names.filter((n) => SHELTER[n] !== undefined);
    const picks = sleeve.length > 0 ? sleeve : [...names].sort((a, b) => (BETA[a] ?? 1) - (BETA[b] ?? 1)).slice(0, 3);
    const wsum = picks.reduce((a, n) => a + (SHELTER[n] ?? 1 / picks.length), 0);
    for (const n of names) {
      out.set(n, picks.includes(n) ? Math.min(cap, (EXPOSURE_WEAK * (SHELTER[n] ?? 1 / picks.length)) / wsum) : 0);
    }
    return out;
  }

  // Loser filter (mid/strong only): a name down 4%+ over 8 bars and still
  // under water since entry keeps only 30% of its target; the freed
  // weight rotates to the rest instead of averaging into the laggard
  // that buy-and-hold is stuck holding at full size.
  const applyLoserFilter = (): void => {
    let freed = 0;
    const keepers: string[] = [];
    for (const n of names) {
      if (pctMove(n, 8) < -0.04 && pctMove(n, null) < -0.02) {
        const w = out.get(n) ?? 0;
        out.set(n, w * 0.3);
        freed += w * 0.7;
      } else {
        keepers.push(n);
      }
    }
    if (freed <= 0 || keepers.length === 0) return;
    const base = keepers.reduce((a, n) => a + (out.get(n) ?? 0), 0);
    for (const n of keepers) {
      const w = out.get(n) ?? 0;
      const add = base > 0 ? (freed * w) / base : freed / keepers.length;
      out.set(n, Math.min(cap, w + add));
    }
  };

  if (!strong) {
    const exposure = EXPOSURE_MID * ddScale;
    for (const n of names) out.set(n, Math.min(cap, exposure / names.length));
    applyLoserFilter();
    return out;
  }

  // Strong tape: rank by score, weight linearly from 1.7x to 0.3x of the
  // equal share, then rescale to the exposure target under the cap.
  const exposure = EXPOSURE_STRONG * ddScale;
  const ranked = [...names].sort((a, b) => score(b) - score(a) || names.indexOf(a) - names.indexOf(b));
  const share = exposure / names.length;
  let assigned = 0;
  ranked.forEach((n, i) => {
    const f = names.length === 1 ? 1 : 1.7 - (1.4 * i) / (names.length - 1);
    const w = Math.min(cap, share * f);
    out.set(n, w);
    assigned += w;
  });
  if (assigned > 0 && assigned < exposure) {
    const room = exposure - assigned;
    for (const n of ranked) {
      const w = out.get(n)!;
      if (w < cap) out.set(n, Math.min(cap, w + room / names.length));
    }
  }
  applyLoserFilter();
  return out;
}

// Every buy passes the weight cap and an impact budget before it is sent.
function makeBuy(state: BarsState, symbol: string, amount: bigint, floor: bigint): BuyInput | null {
  const room = state.weightRoom(symbol);
  if (amount > room) amount = room;
  const impact = state.impactBps(symbol, amount);
  if (impact !== null && impact > MAX_IMPACT_BPS) {
    amount = (amount * MAX_IMPACT_BPS) / impact;
  }
  if (amount < floor) return null;
  return { side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIP_BPS };
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const h = history.get(bar.symbol) ?? [];
      h.push(Number(bar.c));
      history.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];
    barNo += 1;
    if (firstIdx < 0) {
      firstIdx = Math.max((history.get(state.hello.symbols[0]!.symbol)?.length ?? 1) - 1, 0);
    }

    const equity = Number(state.equity);
    const names = state.hello.symbols.map((s) => s.symbol);
    const priced = names.filter((n) => state.close(n) !== null);
    if (equity <= 0 || priced.length === 0) return [];
    peakEquity = Math.max(peakEquity, equity);
    const scale = 10 ** state.hello.capital.quote_scale;
    const floor = BigInt(Math.max(MIN_TRADE_USDC * scale, Number(state.hello.fees.min_notional_quote_units)));
    // Single exit point so the min-trades guardrail count stays honest.
    const finish = (list: OrderInput[]): OrderInput[] => {
      const sent = list.slice(0, state.hello.caps.max_orders_per_bar);
      ordersSent += sent.length;
      return sent;
    };

    // Bar 0: get invested across the board right away.
    if (barNo === 0) {
      const each = BigInt(Math.floor(equity * ENTRY_WEIGHT));
      const orders: OrderInput[] = [];
      for (const n of priced) {
        const buy = makeBuy(state, n, each, floor);
        if (buy !== null) orders.push(buy);
      }
      return finish(orders);
    }

    const orders: OrderInput[] = [];
    const exited = new Set<string>();

    // Per-position exits, checked every hour. Trailing keys off peak
    // price since the position last grew: a partial sell no longer
    // looks like a give-back, and a fresh add re-arms from its own peak.
    for (const n of names) {
      const held = state.positions.get(n);
      if (held === undefined || held.qty === 0n) {
        peakPrice.delete(n);
        prevQty.delete(n);
        continue;
      }
      const h = history.get(n) ?? [];
      const px = h.length > 0 ? h[h.length - 1]! : 0;
      if (held.qty > (prevQty.get(n) ?? 0n)) peakPrice.set(n, px);
      prevQty.set(n, held.qty);
      const peak = Math.max(peakPrice.get(n) ?? 0, px);
      peakPrice.set(n, peak);
      const worth = Number(state.value(n, held.qty));
      const pnl = held.cost > 0n ? worth / Number(held.cost) - 1 : 0;
      const giveback = peak > 0 && px > 0 ? px / peak - 1 : 0;
      const sigma = hourlySigma(n);
      const trailArm = Math.max(0.035, 3 * sigma);
      const trailGiveback = Math.min(0.038, Math.max(0.018, 1.8 * sigma));
      if (pnl <= -stopPct(n) || (pnl >= trailArm && giveback <= -trailGiveback)) {
        const sell: SellInput = { side: 'sell', symbol: n, qty: held.qty, max_slippage_bps: SELL_SLIP_BPS };
        orders.push(sell);
        exited.add(n);
        peakPrice.delete(n);
        prevQty.delete(n);
        sitOutUntil.set(n, barNo + SIT_OUT_BARS);
      }
    }

    const invested = names.reduce((a, n) => {
      const held = state.positions.get(n);
      return a + (held === undefined || exited.has(n) ? 0 : Number(state.value(n, held.qty)));
    }, 0);
    const exposure = invested / equity;

    // Buy every name more than `band` of equity under target, shrunk
    // pro-rata to cash on hand. Shared by the review itself and by the
    // next-bar completion pass, once sell proceeds have landed.
    const buyDeficits = (target: Map<string, number>, band: number): void => {
      if (barNo >= NO_BUY_AFTER || state.cash <= 0n) return;
      const wanted: { symbol: string; amount: number }[] = [];
      for (const n of priced) {
        if (barNo < (sitOutUntil.get(n) ?? -1)) continue;
        const held = state.positions.get(n);
        const worth = held === undefined || exited.has(n) ? 0 : Number(state.value(n, held.qty));
        const want = (target.get(n) ?? 0) * equity;
        if (want > worth + band * equity) wanted.push({ symbol: n, amount: want - worth });
      }
      const total = wanted.reduce((a, w) => a + w.amount, 0);
      if (total <= 0) return;
      const shrink = Math.min(1, (Number(state.cash) * 0.995) / total);
      for (const w of wanted) {
        const buy = makeBuy(state, w.symbol, BigInt(Math.floor(w.amount * shrink)), floor);
        if (buy !== null) orders.push(buy);
      }
    };

    // Dip buy into the shelter sleeve, only from a de-risked book.
    if (
      orders.length === 0 &&
      barNo >= 4 &&
      barNo < NO_BUY_AFTER &&
      barNo - lastDipBar >= DIP_GAP_BARS &&
      exposure < 0.5 &&
      indexMove(state, 4) < DIP_DROP_4H &&
      indexMove(state, 1) > 0
    ) {
      const picks = Object.keys(SHELTER).filter((n) => priced.includes(n) && barNo >= (sitOutUntil.get(n) ?? -1));
      const wsum = picks.reduce((a, n) => a + SHELTER[n]!, 0);
      const budget = Math.min(Number(state.cash) * 0.9, equity * DIP_BUDGET);
      if (picks.length > 0 && wsum > 0 && budget > Number(floor)) {
        lastDipBar = barNo;
        const buys: OrderInput[] = [];
        for (const n of picks) {
          const buy = makeBuy(state, n, BigInt(Math.floor((budget * SHELTER[n]!) / wsum)), floor);
          if (buy !== null) buys.push(buy);
        }
        if (buys.length > 0) return finish(buys);
      }
    }

    const isCheck = barNo % CHECK_EVERY === 0;
    // Fast de-risk: a 3.5%+ 4-hour index drop from a still-invested book
    // cuts to shelter now, not at the next 8-hour review. Once per
    // review cycle at most, so a choppy tape cannot churn the book.
    const fastCut =
      !isCheck && barNo - lastFastBar >= CHECK_EVERY && exposure > 0.55 && indexMove(state, 4) < FAST_DROP_4H;
    if (!isCheck && !fastCut) {
      // Complete yesterday's rebalance: sell proceeds landed this bar,
      // so top up remaining deficits at a tighter band instead of
      // sitting on cash until the next review.
      if (pendingTarget !== null && barNo === pendingBar + 1) {
        buyDeficits(pendingTarget, PENDING_BAND);
        pendingTarget = null;
      } else if (barNo > pendingBar + 1) {
        pendingTarget = null; // stale (e.g. a dip buy took that bar)
      }
      return finish(orders);
    }
    if (fastCut) lastFastBar = barNo;

    // Breadth review: sell down to target first, then buy with cash on hand
    // (sell proceeds only arrive next bar, so they cannot fund these buys;
    // the pending pass above finishes the job tomorrow). Late in the
    // window, if filled-trade count is near the 8-trade guardrail (a
    // flat tape can otherwise end on just the 7 entry buys), tighten
    // the band so the review actually rebalances toward target.
    const band = barNo >= 32 && ordersSent < MIN_TRADES_GUARD ? 0.015 : BAND;
    const target = desiredWeights(state, fastCut);
    for (const n of names) {
      const held = state.positions.get(n);
      if (held === undefined || held.qty === 0n || exited.has(n)) continue;
      const worth = Number(state.value(n, held.qty));
      const want = (target.get(n) ?? 0) * equity;
      if (worth <= want + band * equity) continue;
      const frac = want <= 0 ? 1 : Math.min(1, (worth - want) / worth);
      if (worth * frac < Number(floor)) continue;
      const qty = frac >= 0.999 ? held.qty : (held.qty * BigInt(Math.floor(frac * 10000))) / 10000n;
      if (qty <= 0n) continue;
      orders.push({ side: 'sell', symbol: n, qty, max_slippage_bps: SELL_SLIP_BPS } satisfies SellInput);
      if (frac >= 0.999) {
        exited.add(n);
        peakPrice.delete(n);
        prevQty.delete(n);
      }
    }

    buyDeficits(target, band);
    pendingTarget = target;
    pendingBar = barNo;

    // Min-trades guardrail insurance: on a dead-flat tape the band can
    // suppress every review trade, leaving only the 7 entry buys under
    // the 8-trade minimum. Once, late, rotate 3% of equity from the
    // largest holding into the lightest shelter name: exposure-neutral,
    // slightly lower beta into the final day, and it clears the minimum
    // with margin for a rejected fill. Pending completion is cancelled
    // so it does not immediately undo the rotation.
    if (!guardDone && barNo >= 40 && barNo < NO_BUY_AFTER && ordersSent + orders.length < MIN_TRADES_GUARD - 2) {
      guardDone = true;
      const heldNames = names.filter((n) => {
        const held = state.positions.get(n);
        return held !== undefined && held.qty > 0n && !exited.has(n);
      });
      const largest = heldNames.sort(
        (a, b) =>
          Number(state.value(b, state.positions.get(b)!.qty)) - Number(state.value(a, state.positions.get(a)!.qty)),
      )[0];
      const shelterPick = Object.keys(SHELTER)
        .filter((n) => priced.includes(n) && n !== largest && barNo >= (sitOutUntil.get(n) ?? -1))
        .sort((a, b) => {
          const wa = state.positions.get(a);
          const wb = state.positions.get(b);
          return (
            (wa === undefined ? 0 : Number(state.value(a, wa.qty))) -
            (wb === undefined ? 0 : Number(state.value(b, wb.qty)))
          );
        })[0];
      const rotate = equity * 0.03;
      if (largest !== undefined && shelterPick !== undefined && rotate > Number(floor)) {
        const held = state.positions.get(largest)!;
        const worth = Number(state.value(largest, held.qty));
        const qty = (held.qty * BigInt(Math.floor((rotate / worth) * 10000))) / 10000n;
        const buy = makeBuy(state, shelterPick, BigInt(Math.floor(rotate)), floor);
        if (qty > 0n && buy !== null) {
          orders.push({ side: 'sell', symbol: largest, qty, max_slippage_bps: SELL_SLIP_BPS } satisfies SellInput);
          orders.push(buy);
          pendingTarget = null;
        }
      }
    }
    return finish(orders);
  },
});
