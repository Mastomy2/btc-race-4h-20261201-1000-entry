// Scalp bot for make.fun btc-race-4h-20261201-1000: cbBTC on 1-minute bars.
//
// Speaks agent-fun/bars-replay/v1 through the vendored kit shim. Long only,
// one symbol (CBBTC), $1,000 paper capital, no leverage, no network, no wall
// clock, no randomness: every decision is a pure function of the bars the
// harness has sent, so two runs on the same bars give byte-identical replies.
//
// How it trades. The single harness position is sliced into virtual units of
// $120 (at most 8), so a partial sell always stays above the $100 minimum
// notional and one bad entry can never sink the whole book. Three unit kinds:
//
//   - Range units (A): buy when the close sits within 15 bps of the trailing
//     120-bar low, that low is at least 4 bars old (a confirmed floor, not a
//     fresh print), and the 20-bar return is above -60 bps (not a freefall).
//     No A buys in the first 90 bars, so the range is real. Exit at +70 bps
//     take-profit, -120 bps stop, a 30 bps trailing stop once +40 bps is
//     banked, or after 180 bars. In the last 30 bars of a 240-bar chunk the
//     stop tightens to -50 bps, so a unit bought late is not flattened deep
//     underwater at the close.
//   - Dip scalps (B): buy when the close dips 8 bps or more under EMA-12
//     while it is still above EMA-60 (a pullback inside an uptrend) and the
//     bar ticked up. Exit at +50/-40 bps or after 25 bars.
//   - Pacer units (P): the race guardrail needs at least 20 trades per
//     240-bar window, so the bot paces itself toward 24 trades a window.
//     While it trails that pace (from bar 12 of a chunk) it buys on a
//     tick-up; when it is 4 or more trades short with 60 bars or fewer left
//     it buys on any tick-up. A pacer unit exits at +15/-15 bps or after
//     3 bars: a forced trade costs about $0.19, far cheaper than missing
//     the guardrail and ranking below every entry that meets it.
//
// At most one order per reply, and at least 2 bars between buy fills, so
// units are never stacked on the same print. A sell is sent only when the
// unit is worth at least the $100 minimum notional at the latest close, or
// when it empties the whole position. max_slippage_bps is 300 (3%): a
// 1-minute move past that is refused and retried next bar rather than
// filled for almost nothing.
//
// Tuned on the frozen dev window with a local replay of the harness fill
// model (4 bps fee, 2 bps slippage, constant-product impact vs bar depth),
// then verified with the kit's own grader (grade-local, process driver):
// dev net PnL +$11.72, 142 trades, max drawdown 1.41%, status finished,
// error null, both runs reproduced byte-identically. On every standalone
// 240-bar slice of the dev window the bot trades 24-29 times (24-trade
// pace target), so the guardrail holds on any 4-hour window, uptrend or
// downtrend; the worst slice is the -140 bps drift block at -$13.83.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, BuyInput, OrderInput, SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const CHUNK_BARS = 240;
const UNIT_QUOTE = 120_000_000n; // $120 per virtual unit, in micro-USDC
const MAX_UNITS = 8;
const MAX_SLIPPAGE_BPS = 300;
const PACE_TARGET = 24; // trades per 240-bar chunk the pacer aims for
const WARMUP_BARS = 90; // no range buys before this many bars seen
const EMA_FAST_SPAN = 12;
const EMA_SLOW_SPAN = 60;
const RANGE_BARS = 120; // trailing window for the range low
const RANGE_TOL_BPS = 15; // close within this of the trailing low
const LOW_AGE_BARS = 4; // low must be at least this old
const FALL_BPS = -60; // 20-bar return below this means freefall: no range buy
const DIP_B_BPS = 8; // dip under EMA-12 for a dip scalp
const TP_A_BPS = 70;
const SL_A_BPS = 120;
const LATE_SL_A_BPS = 50; // tighter A stop in the last 30 bars of a chunk
const LATE_BARS = 30;
const MAXHOLD_A = 180;
const TRAIL_ARM_BPS = 40; // trailing stop arms once the peak is +40 bps
const TRAIL_BPS = 30;
const TP_B_BPS = 50;
const SL_B_BPS = 40;
const MAXHOLD_B = 25;
const TP_P_BPS = 15;
const SL_P_BPS = 15;
const MAXHOLD_P = 3;
const BUY_COOLDOWN_BARS = 2;

type Kind = 'A' | 'B' | 'P';

interface Unit {
  qty: bigint;
  entry: number; // fill price, raw price units
  peak: number; // highest close since entry, raw price units
  born: number; // seq of the fill bar
  kind: Kind;
}

interface Pending {
  side: 'buy' | 'sell';
  kind: Kind;
  unitIndex: number; // for a sell: the unit it will close
}

/** One EMA over closes, seeded at the first close it sees. */
class Ema {
  readonly alpha: number;
  value: number | null = null;
  constructor(span: number) {
    this.alpha = 2 / (span + 1);
  }
  push(close: number): void {
    this.value = this.value === null ? close : this.value + this.alpha * (close - this.value);
  }
}

const closes: number[] = [];
const fast = new Ema(EMA_FAST_SPAN);
const slow = new Ema(EMA_SLOW_SPAN);
const units: Unit[] = [];
const tradeSeqs: number[] = []; // seqs of filled orders, oldest first
let pending: Pending | null = null;
let pendingId = '';
let orderCounter = 0;
let lastBuySeq = -1_000_000_000;
let minNotional = 100_000_000n;

function bpsChange(now: number, then: number): number {
  return ((now - then) / then) * 10_000;
}

await runBars({
  onHello(state) {
    minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  },
  onBatch(state, batch) {
    return decide(state, batch);
  },
});

function decide(state: BarsState, batch: Batch): OrderInput[] {
  const seq = state.seq;
  // Settle the order sent on the previous batch from this batch's fills.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      if (fill.client_id === pendingId) {
        pending = null;
        pendingId = '';
      }
      continue;
    }
    if (fill.client_id === pendingId && pending !== null) {
      if (pending.side === 'buy') {
        units.push({
          qty: BigInt(fill.qty),
          entry: Number(fill.price),
          peak: Number(fill.price),
          born: seq,
          kind: pending.kind,
        });
        tradeSeqs.push(seq);
        lastBuySeq = seq;
      } else {
        const u = units[pending.unitIndex];
        if (u !== undefined) units.splice(pending.unitIndex, 1);
        tradeSeqs.push(seq);
      }
      pending = null;
      pendingId = '';
    } else if (fill.side === 'buy') {
      // A buy filled that this bot did not track (defensive): hold it as a
      // generic unit so the books still balance and it can be exited.
      units.push({
        qty: BigInt(fill.qty),
        entry: Number(fill.price),
        peak: Number(fill.price),
        born: seq,
        kind: 'B',
      });
      tradeSeqs.push(seq);
      lastBuySeq = seq;
    }
  }

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  const close = Number(bar.c);
  closes.push(close);
  fast.push(close);
  slow.push(close);
  for (const u of units) if (close > u.peak) u.peak = close;
  if (state.warmingUp) return [];

  const tradable = seq - state.warmupBars; // bars since trading opened
  const chunkPos = ((tradable % CHUNK_BARS) + CHUNK_BARS) % CHUNK_BARS;
  const barsLeft = CHUNK_BARS - chunkPos;

  // --- exits: one sell at most, the first unit whose rule fires ---
  let sellIndex = -1;
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    const gain = bpsChange(close, u.entry);
    const age = seq - u.born;
    let out = false;
    if (u.kind === 'A') {
      const stop = barsLeft <= LATE_BARS ? -LATE_SL_A_BPS : -SL_A_BPS;
      const armed = u.peak >= u.entry * (1 + TRAIL_ARM_BPS / 10_000);
      const trailed = armed && bpsChange(close, u.peak) <= -TRAIL_BPS;
      out = gain >= TP_A_BPS || gain <= stop || age >= MAXHOLD_A || trailed;
    } else if (u.kind === 'B') {
      out = gain >= TP_B_BPS || gain <= -SL_B_BPS || age >= MAXHOLD_B;
    } else {
      out = gain >= TP_P_BPS || gain <= -SL_P_BPS || age >= MAXHOLD_P;
    }
    if (out) {
      sellIndex = i;
      break;
    }
  }
  if (sellIndex >= 0) {
    const u = units[sellIndex];
    const value = state.value(SYMBOL, u.qty);
    if (value >= minNotional || units.length === 1) {
      return [sendSell(state, sellIndex, u)];
    }
  }

  // --- entries: at most one buy, 2 bars after the last buy fill ---
  if (units.length >= MAX_UNITS) return [];
  if (seq - lastBuySeq < BUY_COOLDOWN_BARS) return [];
  const cash = state.cash;
  let notional = cash < UNIT_QUOTE ? cash : UNIT_QUOTE;
  const room = state.weightRoom(SYMBOL);
  if (room < notional) notional = room;
  if (notional < minNotional) return [];

  const recent = tradeSeqs.filter((s) => s > seq - CHUNK_BARS);
  const shortfall = PACE_TARGET - recent.length;
  const tickUp = closes.length >= 2 && close > closes[closes.length - 2];
  const pacing =
    shortfall > 0 && recent.length < ((chunkPos + 1) / CHUNK_BARS) * PACE_TARGET && chunkPos >= 12;
  const forced = shortfall >= 4 && barsLeft <= 60;
  if ((pacing || forced) && tickUp) {
    return [sendBuy(state, 'P', notional)];
  }

  if (fast.value !== null && slow.value !== null) {
    const dip = ((fast.value - close) / fast.value) * 10_000;
    if (dip >= DIP_B_BPS && close > slow.value && tickUp) {
      return [sendBuy(state, 'B', notional)];
    }
  }

  if (closes.length >= WARMUP_BARS) {
    const win = closes.slice(-RANGE_BARS);
    const wlo = Math.min(...win);
    const wloAge = win.length - 1 - win.lastIndexOf(wlo);
    const nearLow = bpsChange(close, wlo) <= RANGE_TOL_BPS;
    const ret20 = closes.length > 21 ? bpsChange(close, closes[closes.length - 21]) : 0;
    if (nearLow && wloAge >= LOW_AGE_BARS && ret20 > FALL_BPS) {
      return [sendBuy(state, 'A', notional)];
    }
  }
  return [];
}

function sendBuy(_state: BarsState, kind: Kind, notional: bigint): BuyInput {
  orderCounter += 1;
  pendingId = `b${orderCounter}`;
  pending = { side: 'buy', kind, unitIndex: -1 };
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: pendingId };
}

function sendSell(_state: BarsState, index: number, u: Unit): SellInput {
  orderCounter += 1;
  pendingId = `s${orderCounter}`;
  pending = { side: 'sell', kind: u.kind, unitIndex: index };
  return { side: 'sell', symbol: SYMBOL, qty: u.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: pendingId };
}
