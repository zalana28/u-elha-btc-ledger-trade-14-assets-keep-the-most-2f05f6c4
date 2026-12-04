// BTC Ledger bot: relative-strength rotation across ETH / SOL / RAY, quoted in BTC.
//
// Idea: the field is crowded with single-asset BTC momentum bots (EMA trend +
// trailing stop). This bot instead rotates into whichever of the three assets
// is strongest *relative to BTC* right now, trades rarely (every fill pays a
// 0.3% fee, so churn is the enemy), and carries an explicit drawdown guard
// that de-risks to BTC when equity falls too far from its peak. Score is
// final BTC x (1 - worst drawdown), so both axes matter: never chase a rally
// at the cost of a deep hole.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per stdin line,
//   {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
// prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit.
// Answer each line with exactly one JSON object before the next line arrives:
//   {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
// with N a whole number 20..100. Read until EOF, then exit.
//
// The bot mirrors the replay engine's ledger in BigInt so its decisions use
// the same totals the grader uses: total holdings E = BTC balance + positions
// valued at their latest close. A buy spends floor(E*N/100) and fills at the
// asset's next candle open (fee 0.3%); a sell fills the same way. An order
// decided on a line fills only when the asset's next line closes exactly one
// step (15 min) later; a later line means the order was rejected (no candle).
// Fully deterministic: no clock, no randomness, no network, integer math only.

const STEP_MS = 15 * 60_000;
const START_PBTC = 1_000_000_000_000n;
const FEE_NUM = 9_970n; // keep 99.7% after the 0.3% fee
const FEE_DEN = 10_000n;
const UNIT = 1_000_000_000_000n; // 10^12: pBTC per BTC, and 10^-12 units per qty unit
const HOLD = { action: 'hold' } as const;

// --- Strategy constants (all in basis points unless noted) ---
const BUY_PCT = 25; // every buy risks 25% of total holdings (>= 20% minimum)
const SELL_PCT = 100; // exits close the whole position
const MAX_POSITIONS = 3; // all three assets may be held when all three trend;
// the drawdown guard and the per-position stop-loss, not the slot count,
// are what cap the risk. (A pending buy counts as held: fills land at the
// next step's opens, before that step's lines, so a buy decided one line
// earlier is already committed when the next asset's line is answered.)
const SHORT_BARS = 4; // 1h momentum window
const MID_BARS = 16; // 4h momentum window
const LONG_BARS = 32; // 8h momentum window
const TREND_BARS = 8; // 2h trend filter
const VOL_BARS = 12; // volatility window
const BUY_SCORE_MIN = 300; // weighted momentum score needed to enter (a real trend, not chop)
const BUY_MID_MIN = 150; // 4h return must be clearly positive
const BUY_LONG_MIN = 200; // 8h return must be clearly positive
// Insurance against a quiet final window: if no trade has filled by step 192
// (48h in), relax the entry gate to the looser thresholds so the bot still
// takes at least one trade (an entry with none takes no prize, however good
// its paper score). Deterministic: step index comes from the candle time.
const RELAX_STEP = 192;
const RELAX_SCORE_MIN = 150;
const RELAX_MID_MIN = 40;
const RELAX_LONG_MIN = 0;
const RELAX_ABOVE_MEAN_BPS = 0;
const BUY_ABOVE_MEAN_BPS = 50; // close must sit above its 8h mean (established trend)
const ROTATE_EDGE = 300; // unheld asset must beat a held one by this to force a switch
const SELL_LONG_MAX = -300; // 8h return clearly negative exits (slow exits only:
// 4h noise never exits a position — in chop, a fast exit just locks in the
// noise and pays the fee twice; the 3% stop-loss and the guard cap the risk.
// -1% 8h pullbacks are normal chop and must not exit a position.)
const STOP_LOSS_BPS = 300; // exit a position down 3% from its entry cost
const MIN_HOLD_STEPS = 16; // trend exits wait 4h after entry (stop-loss/guard bypass)
const GUARD_ON_BPS = 250; // equity drawdown that trips the de-risk guard
const GUARD_OFF_BPS = 100; // drawdown must recover to this before buying again
const VOL_MAX_BPS = 700; // skip entries when the recent 12-bar range is wider
const COOLDOWN_STEPS = 12; // bars to wait before re-entering an asset just sold

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  spend: bigint; // buy: pBTC committed; sell: pBTC value targeted (unused)
  qty: bigint; // sell: qty to sell (0 until computed); buy: 0 until filled
}

interface AssetState {
  closes: bigint[]; // close per bar, oldest first
  ranges: bigint[]; // (high-low)*10000/close per bar, in bps
  qty: bigint; // position size in 10^-12 units
  cost: bigint; // pBTC spent building the position (fee-inclusive basis)
  pending: Pending | null;
  lastSellStep: number; // step index of the last sell fill, for cooldown
  entryStep: number; // step index the current position was opened (min-hold clock)
}

const assets = new Map<string, AssetState>();
let balance: bigint = START_PBTC; // BTC balance in pBTC
let peak: bigint = START_PBTC; // highest total holdings seen
let guard = false; // drawdown guard latched on
let fills = 0; // filled orders of our own (buy or sell)
let t0: number | null = null; // close time of the first line seen (window start)

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], ranges: [], qty: 0n, cost: 0n, pending: null, lastSellStep: -1_000_000, entryStep: -1_000_000 };
    assets.set(asset, s);
  }
  return s;
}

/** Latest close per asset, for valuing positions. */
const latestClose = new Map<string, bigint>();

/** Total holdings E: balance + every position at its latest close, floored per position. */
function totalHoldings(): bigint {
  let e = balance;
  for (const [asset, s] of assets) {
    const c = latestClose.get(asset);
    if (c !== undefined && s.qty > 0n) e += (s.qty * c) / UNIT;
  }
  return e;
}

/** Return of closes[now] vs closes[now-n], in basis points (BigInt, may be negative). */
function retBps(closes: bigint[], n: number): bigint {
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - n];
  return ((now - then) * 10_000n) / then;
}

/** Weighted momentum score in bps: 2x 1h + 2x 4h + 1x 8h return. */
function momentumScore(s: AssetState): bigint {
  return 2n * retBps(s.closes, SHORT_BARS) + 2n * retBps(s.closes, MID_BARS) + retBps(s.closes, LONG_BARS);
}

/** Mean of the last LONG_BARS closes (8h average price). */
function meanClose(s: AssetState): bigint {
  let sum = 0n;
  for (let i = s.closes.length - LONG_BARS; i < s.closes.length; i++) sum += s.closes[i];
  return sum / BigInt(LONG_BARS);
}

/** Mean recent 12-bar (high-low)/close range in bps. */
function meanRangeBps(s: AssetState): bigint {
  const r = s.ranges;
  let sum = 0n;
  for (let i = Math.max(0, r.length - VOL_BARS); i < r.length; i++) sum += r[i];
  const n = BigInt(Math.min(VOL_BARS, r.length));
  return n === 0n ? 0n : sum / n;
}

/** Best momentum score among assets other than `asset` that are not held. */
function bestOtherScore(asset: string): bigint | null {
  let best: bigint | null = null;
  for (const [a, s] of assets) {
    if (a === asset || s.qty > 0n) continue;
    if (s.closes.length <= LONG_BARS) continue;
    const sc = momentumScore(s);
    if (best === null || sc > best) best = sc;
  }
  return best;
}

function openPrice(s: string): bigint {
  return /^[0-9]{1,20}$/.test(s) ? BigInt(s) : 0n;
}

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

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, high, low, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof high !== 'string' ||
    typeof low !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(high) ||
    !/^[0-9]{1,20}$/.test(low) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  if (t0 === null) t0 = t as number;
  const step = Math.floor(((t as number) - (t0 as number)) / STEP_MS); // 0-based step in this window
  const s = stateFor(asset as string);
  const openP = BigInt(open as string);
  const highP = BigInt(high as string);
  const lowP = BigInt(low as string);
  const closeP = BigInt(close as string);

  // 1. Settle the pending order decided on this asset's previous line.
  //    It filled at this candle's open only when this is the very next step.
  if (s.pending !== null) {
    const p = s.pending;
    s.pending = null;
    if ((t as number) === p.t + STEP_MS && openP > 0n) {
      if (p.side === 'buy') {
        const qty = ((p.spend * FEE_NUM) / FEE_DEN) * UNIT / openP;
        if (qty > 0n && p.spend <= balance) {
          balance -= p.spend;
          if (s.qty === 0n) s.entryStep = step;
          s.qty += qty;
          s.cost += p.spend;
          fills += 1;
        }
        // qty 0 or insufficient balance: rejected at the fill, nothing moves.
      } else {
        const qty = p.qty > s.qty ? s.qty : p.qty;
        if (qty > 0n) {
          const proceeds = ((qty * openP) / UNIT) * FEE_NUM / FEE_DEN;
          balance += proceeds;
          fills += 1;
          // Reduce cost basis pro-rata.
          if (s.qty > 0n) s.cost -= (s.cost * qty) / s.qty;
          s.qty -= qty;
          s.lastSellStep = step;
        }
      }
    }
    // Later than the next step: the order was rejected (no candle), nothing moves.
  }

  // 2. Record this candle.
  latestClose.set(asset as string, closeP);
  s.closes.push(closeP);
  if (s.closes.length > 256) s.closes.shift();
  const rangeBps = closeP > 0n ? ((highP - lowP) * 10_000n) / closeP : 0n;
  s.ranges.push(rangeBps);
  if (s.ranges.length > 256) s.ranges.shift();

  // 3. Update equity peak and the drawdown guard.
  const e = totalHoldings();
  if (e > peak) peak = e;
  const ddBps = peak > 0n ? ((peak - e) * 10_000n) / peak : 0n;
  if (!guard && ddBps > BigInt(GUARD_ON_BPS)) guard = true;
  if (guard && ddBps <= BigInt(GUARD_OFF_BPS)) guard = false;

  // 4. Decide for this asset's line. One pending order at a time per asset.
  if (s.pending !== null) return HOLD;
  if (s.closes.length <= LONG_BARS) return HOLD;

  const held = s.qty > 0n;
  const score = momentumScore(s);

  if (held) {
    // Position drawdown vs entry cost.
    const value = (s.qty * closeP) / UNIT;
    const underwater = s.cost > 0n && value * 10_000n < s.cost * BigInt(10_000 - STOP_LOSS_BPS);
    // Trend exits read the 8h window only, never 1h/4h noise, and wait out
    // the minimum hold so a position is not flipped on one choppy bar.
    const matured = step - s.entryStep >= MIN_HOLD_STEPS;
    const trendDead = matured && retBps(s.closes, LONG_BARS) < BigInt(SELL_LONG_MAX);
    // Rotation: a much stronger unheld asset wants this slot.
    const other = bestOtherScore(asset as string);
    const rotateOut =
      matured &&
      other !== null &&
      score < 0n &&
      other - score > BigInt(ROTATE_EDGE) &&
      positionsHeld() >= MAX_POSITIONS;
    if (guard || underwater || trendDead || rotateOut) {
      s.pending = { side: 'sell', t: t as number, spend: 0n, qty: 0n };
      // Sell qty is fixed at decision time: floor(E * 100% / latest close), capped at the position.
      const qty = (e * UNIT) / closeP;
      s.pending.qty = qty;
      return { action: 'sell', pct: SELL_PCT };
    }
    return HOLD;
  }

  // Not held: consider entering.
  if (guard) return HOLD;
  if (positionsHeld() >= MAX_POSITIONS) return HOLD;
  if (step - s.lastSellStep < COOLDOWN_STEPS) return HOLD;
  // Entry gate: strict by default, relaxed after step 192 when nothing has
  // filled yet (see RELAX_STEP). One gate, two threshold sets.
  const relaxed = fills === 0 && step >= RELAX_STEP;
  const scoreMin = relaxed ? RELAX_SCORE_MIN : BUY_SCORE_MIN;
  const midMin = relaxed ? RELAX_MID_MIN : BUY_MID_MIN;
  const longMin = relaxed ? RELAX_LONG_MIN : BUY_LONG_MIN;
  const meanMin = relaxed ? RELAX_ABOVE_MEAN_BPS : BUY_ABOVE_MEAN_BPS;
  if (score <= BigInt(scoreMin)) return HOLD;
  if (retBps(s.closes, MID_BARS) <= BigInt(midMin)) return HOLD;
  if (retBps(s.closes, LONG_BARS) <= BigInt(longMin)) return HOLD; // only established 8h uptrends
  if (retBps(s.closes, TREND_BARS) <= 0n) return HOLD;
  // Price must sit above its 8h mean: in chop the price hugs the mean, in a
  // real trend it rides clearly above it.
  const mean = meanClose(s);
  if (closeP * 10_000n <= mean * BigInt(10_000 + meanMin)) return HOLD;
  if (meanRangeBps(s) > BigInt(VOL_MAX_BPS)) return HOLD;
  // The buy must be affordable: spend (25% of E) within the free BTC balance
  // after reserving spends of buys still waiting to fill.
  const spend = (e * BigInt(BUY_PCT)) / 100n;
  let reserved = 0n;
  for (const [, o] of assets) {
    if (o.pending !== null && o.pending.side === 'buy') reserved += o.pending.spend;
  }
  if (spend > balance - reserved) return HOLD;
  s.pending = { side: 'buy', t: t as number, spend, qty: 0n };
  return { action: 'buy', pct: BUY_PCT };
}

function positionsHeld(): number {
  let n = 0;
  for (const [, s] of assets) {
    if (s.qty > 0n) n++;
    else if (s.pending !== null && s.pending.side === 'buy') n++; // committed, not yet filled
  }
  return n;
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
