// BTC Ledger trend bot.
//
// Strategy: per asset, follow the medium-term trend of its BTC-quoted price
// and cut losers fast, because the score is final BTC times (1 - worst
// drawdown) -- a deep drawdown costs as much as a bad finish.
//
//   - Trend filter: fast EMA (8 candles) above slow EMA (32 candles) plus a
//     positive 8-candle return means "uptrend".
//   - Entry: buy 50% of total holdings on an uptrend when flat.
//   - Add: buy a further 30% when the uptrend strengthens (8-candle return
//     above 1%) and the position is still under 55% of total holdings.
//   - Exit: sell everything when the fast EMA falls back under the slow EMA,
//     or when the close drops 3% below the highest close since entry
//     (trailing stop).
//   - Safety valve: if estimated total holdings fall 7% below their peak,
//     sell every position. This caps the drawdown leg of the score.
//   - No trade is ever sent that the ledger cannot afford, so the bot's own
//     bookkeeping (BTC balance, positions, pending fills) stays in lockstep
//     with the replay engine.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close ms>,"open":"...","high":"...","low":"...",
//     "close":"...","volume":"0"} -- prices are decimal integer strings in
//     pBTC (10^-12 BTC) per whole unit. One line per asset per 15-minute step,
//     in the order ETH, SOL, RAY.
//   - Out: exactly one decision per input line, before the next line is sent:
//     {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//     with N a whole number from 20 to 100. Anything else counts as a hold.
//   - Read lines until end of input, then exit promptly.
//
// Fills: an order decided on a line fills at the open of that asset's next
// candle (the next step), with a 0.3% fee. So when this asset's next line
// arrives exactly one step later, the pending order filled at this line's
// open; otherwise it was rejected and nothing changed. The bot mirrors that
// in its own ledger so it always knows what it holds and what it can spend.
//
// Deterministic: no randomness, no clock, no network, no file reads. The same
// candles always produce the same decisions, so the two grading runs agree.
//
// One file, no imports, erasable TypeScript (node 22 runs it as it is).
// Lines are split on "\n" alone; every line read is answered, an empty one
// or one it cannot parse with a hold. Nothing is written to stderr.

const STEP_MS = 15 * 60_000;
const SCALE = 1_000_000_000_000n; // pBTC per BTC, and 10^-12 units per unit
const START_PBTC = 1_000_000_000_000n;
const FEE_NUM = 9970n; // 0.3% fee: the bot keeps 9970/10000 of a fill
const FEE_DEN = 10000n;

const FAST_SPAN = 8; // candles for the fast EMA
const SLOW_SPAN = 32; // candles for the slow EMA
const RET_N = 8; // candles for the momentum return
const ENTRY_RET = 0.002; // 8-candle return needed to enter
const ADD_RET = 0.01; // 10-candle return needed to add
const BUY_PCT = 50; // percent of total holdings on entry
const ADD_PCT = 30; // percent of total holdings when adding
const MAX_POS_FRAC = 0.55; // never let one position pass 55% of holdings
const STOP_PCT = 0.03; // trailing stop: 3% below the peak since entry
const EQUITY_STOP = 0.07; // safety valve: 7% below the equity peak

const HOLD = { action: 'hold' } as const;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;

/** Pending order decided on this asset's previous line, awaiting its fill. */
interface Pending {
  side: 'buy' | 'sell';
  t: number;
  spend: bigint; // buy: pBTC the fill will take from the BTC balance
  qty: bigint; // sell: 10^-12 units the fill will take from the position
}

/** One asset's view: price history, trend state, and ledger state. */
interface AssetView {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  qty: bigint; // position held, in 10^-12 units
  latestClose: bigint; // latest close seen, pBTC per whole unit
  peak: number; // highest close since entry, for the trailing stop
  pending: Pending | null;
}

const views = new Map<string, AssetView>();

function viewFor(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = { closes: [], emaFast: null, emaSlow: null, qty: 0n, latestClose: 0n, peak: 0, pending: null };
    views.set(asset, v);
  }
  return v;
}

/** The bot's own ledger: BTC balance and the spend of buys still waiting. */
let btcBalance = START_PBTC;
let reservedSpend = 0n;
/** Highest estimated total holdings seen, for the equity safety valve. */
let equityPeak = Number(START_PBTC);

/** value(q, p) = floor(q * p / 10^12): the pBTC value of q units at price p. */
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / SCALE;
}

/** Total holdings E: BTC balance plus every position at its latest close. */
function totalHoldings(): bigint {
  let e = btcBalance;
  for (const a of ASSETS) {
    const v = views.get(a);
    if (v !== undefined && v.qty > 0n) e += valueOf(v.qty, v.latestClose);
  }
  return e;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line, an empty line is a line, and a last line with no newline
 * is yielded too. Each is answered before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

/**
 * Resolve the order decided on this asset's previous line. It filled at this
 * line's open only when this is the very next step; otherwise it was rejected
 * (no candle at the next step, or the run ended) and nothing changed.
 */
function resolvePending(v: AssetView, t: number, open: bigint, closeNum: number): void {
  const p = v.pending;
  v.pending = null;
  if (p === null || t !== p.t + STEP_MS) return;
  if (p.side === 'buy') {
    const qty = ((p.spend * FEE_NUM) / FEE_DEN) * SCALE / open;
    reservedSpend -= p.spend;
    if (qty <= 0n) return; // rejected at the fill: a zero-quantity buy
    btcBalance -= p.spend;
    v.qty += qty;
    v.peak = closeNum;
  } else {
    const proceeds = (valueOf(p.qty, open) * FEE_NUM) / FEE_DEN;
    btcBalance += proceeds;
    v.qty -= p.qty;
    if (v.qty < 0n) v.qty = 0n;
  }
}

/** The decision for one candle line. */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  const openBig = BigInt(open);
  const closeBig = BigInt(close);
  const closeNum = Number(closeBig);

  const v = viewFor(asset);
  resolvePending(v, tNum, openBig, closeNum);
  v.latestClose = closeBig;

  // Trend state: EMAs on the close, and the N-candle return.
  v.closes.push(closeNum);
  const aFast = 2 / (FAST_SPAN + 1);
  const aSlow = 2 / (SLOW_SPAN + 1);
  v.emaFast = v.emaFast === null ? closeNum : closeNum * aFast + v.emaFast * (1 - aFast);
  v.emaSlow = v.emaSlow === null ? closeNum : closeNum * aSlow + v.emaSlow * (1 - aSlow);

  // Not enough history to judge a trend yet: hold and keep learning.
  if (v.closes.length < SLOW_SPAN + 2) return HOLD;
  const retN = closeNum / v.closes[v.closes.length - 1 - RET_N] - 1;
  const uptrend = (v.emaFast as number) > (v.emaSlow as number);

  const holdings = totalHoldings();
  const holdingsNum = Number(holdings);
  if (holdingsNum > equityPeak) equityPeak = holdingsNum;

  const held = v.qty > 0n;

  // Safety valve: holdings fell 7% below their peak -- sell everything held.
  // The peak resets to the post-sale level, so a later stop needs a fresh 7%
  // leg down: without the reset, any new position dipping at all would
  // re-trigger against the stale peak and whipsaw the bot in and out.
  if (held && holdingsNum < equityPeak * (1 - EQUITY_STOP)) {
    equityPeak = holdingsNum;
    v.pending = { side: 'sell', t: tNum, spend: 0n, qty: v.qty };
    return { action: 'sell', pct: 100 };
  }

  if (held) {
    if (closeNum > v.peak) v.peak = closeNum;
    // Exit: trend turned, or the trailing stop tripped.
    if (!uptrend || closeNum < v.peak * (1 - STOP_PCT)) {
      v.pending = { side: 'sell', t: tNum, spend: 0n, qty: v.qty };
      return { action: 'sell', pct: 100 };
    }
    // Add: trend still up and strengthening, position still under its cap.
    if (uptrend && retN > ADD_RET && valueOf(v.qty, closeBig) * 100n < holdings * BigInt(Math.round(MAX_POS_FRAC * 100))) {
      const spend = (holdings * BigInt(ADD_PCT)) / 100n;
      if (spend > 0n && spend <= btcBalance - reservedSpend) {
        reservedSpend += spend;
        v.pending = { side: 'buy', t: tNum, spend, qty: 0n };
        return { action: 'buy', pct: ADD_PCT };
      }
    }
    return HOLD;
  }

  // Entry: uptrend confirmed by the momentum return.
  if (uptrend && retN > ENTRY_RET) {
    const spend = (holdings * BigInt(BUY_PCT)) / 100n;
    if (spend > 0n && spend <= btcBalance - reservedSpend) {
      reservedSpend += spend;
      v.pending = { side: 'buy', t: tNum, spend, qty: 0n };
      return { action: 'buy', pct: BUY_PCT };
    }
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
