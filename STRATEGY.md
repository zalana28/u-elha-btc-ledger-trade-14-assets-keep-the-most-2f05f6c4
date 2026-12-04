# STRATEGY.md — BTC Ledger bot

## The game

The bot starts with 1.0 BTC of paper money and answers one 15-minute candle
line per asset (ETH, SOL, RAY, each quoted in BTC) with `hold`, `buy` or
`sell`, sizing every trade as a percent of total holdings (minimum 20%).
Every fill pays a 0.3% fee and lands at the asset's next candle open. Score
is **final BTC × (1 − worst drawdown)**, so both axes matter: a bot that
chases rallies into deep holes loses to one that grows slowly and never
gives much back. At least one filled trade is required to take a prize.

## Idea: rotate into relative strength, trade rarely, guard the drawdown

The field is crowded with single-asset BTC momentum bots (EMA trend +
trailing stop, 48-bar momentum). This bot differentiates on three points:

1. **Relative-strength rotation across all three assets.** Each asset is
   scored on its momentum *against BTC* (prices arrive already BTC-quoted),
   and the bot buys whichever asset is strongest right now, up to one
   position per asset. When a held asset's momentum dies while another
   asset is much stronger, it rotates out of the weak one into the strong
   one (rotation needs a 300 bps score edge and a full book).
2. **Trade rarely.** Every round trip costs ~0.6% in fees, so entries
   demand a real trend, not noise: weighted momentum score above 300 bps
   (2× 1h + 2× 4h + 1× 8h return), 4h return above 150 bps, 8h return
   above 200 bps, 2h trend positive, and the close above its 8h mean by
   50 bps. Exits are deliberately slow — only an 8h return below −300 bps
   exits on trend, after a 16-bar (4h) minimum hold — because in chop a
   fast exit just locks in the noise and pays the fee twice.
3. **Explicit drawdown guard.** The bot mirrors the replay engine's ledger
   exactly (BigInt, same formulas) and tracks total holdings E against its
   peak after every line. If the drawdown passes 2.5%, the guard latches:
   all positions are sold and no new buys happen until the drawdown
   recovers under 1.0%. Each position also carries a 3% stop-loss against
   its entry cost, and a 12-bar cooldown follows every sell so the bot
   cannot re-enter the same chop it just left.

## Sizing and mechanics

- Every buy risks **25% of total holdings** (above the 20% minimum).
- Every sell closes **100%** of the position.
- At most three positions (one per asset); a pending buy counts as held,
  because fills land at the next step's opens before that step's lines.
- A buy is skipped when its spend would exceed the free BTC balance after
  reserving the spends of buys still waiting to fill.
- A sell decided on a line fills at the asset's next candle open; if the
  asset has no candle at the next step the order is rejected and the bot's
  internal ledger (which tracks pending orders per asset) stays in sync
  with the engine.
- Fully deterministic: integer math only, no clock, no randomness, no
  network, no floats. Two runs on the same candles give byte-identical
  answers.

## Insurance: the quiet-window relaxation

If no trade has filled by step 192 (48h into the 72h window), the entry
gate relaxes (score 150, 4h 40 bps, 8h 0 bps, no above-mean requirement)
so the bot still takes at least one trade — an entry with no filled trade
takes no prize, however good its paper score. The step index is counted
from the first candle's close time, not from the epoch (an absolute
millisecond step would make this condition true from the first line —
caught and fixed during verification). The relaxation is a function of
the candle times only, so determinism is preserved.

## Practice-window backtest (kit data, 2026-12-01 → 2026-12-04, 288 steps)

Replayed with the kit's own engine (`sim/btc-ledger/ledger.ts`):

- Final BTC: **1.046873** (from 1.0)
- Score (final × (1 − drawdown)): **1.031180 BTC**
- Worst drawdown: **1.4991%**
- Trades: **5** (2 RAY round trips in chop, then ETH + RAY + SOL held
  through the late rally to the close)
- Fees paid: **0.006140 BTC**
- Rejects: **0**; determinism: two runs byte-identical
  (`answers_sha256 1bf2387a1897530b330a76e8644fa274c2b7ad4d82add6d46848c802101c39cd`)

Baselines on the same window, for context: hold scores 1.000000 with
0 trades (ineligible for prizes); the kit's momentum baseline scores
0.620892 with 440 trades and a 21.2% drawdown.

Down-market stress test (practice candles reversed): final 0.983873 BTC,
score 0.964891, worst drawdown 1.9293%, 5 trades — the guard and stops
hold the drawdown shallow even when the market falls the whole window.

## Known limits

- The final window (2026-12-11 → 2026-12-14) is recorded after entries
  close; no threshold is fitted to it. The practice window is one 72h
  sample — the strict entry gate is the main defence against overfitting
  to it, and the quiet-window relaxation is the defence against a final
  window with no strong trend at all.
- The bot never sees volume (always "0" in this competition) and never
  sees BTC's own line; all signals come from the three BTC-quoted series.
