[![BTC Ledger](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/zalana28/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/zalana28/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

# BTC Ledger bot — trade ETH, SOL and RAY against BTC, keep the most BTC

Entry for [BTC Ledger: Trade 14 Assets, Keep the Most BTC](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) on make.fun.

The bot starts with 1.0 BTC of paper money and answers each 15-minute
candle (ETH, SOL, RAY, quoted in BTC) with one decision — `buy`, `sell`
or `hold` — sized as a percent of total holdings. It is scored on the BTC
it finishes with times one minus its worst drawdown. Nothing trades for
real.

## How it decides

- **Relative-strength rotation:** buys whichever asset's momentum against
  BTC is strongest (weighted 1h/4h/8h returns), up to one position per
  asset; rotates out of a weak holding into a much stronger asset.
- **Trades rarely:** entries demand a real trend (score > 300 bps, 4h
  return > 150 bps, 8h return > 200 bps, close above its 8h mean), exits
  are slow (8h return < −300 bps, after a 4h minimum hold) — every round
  trip pays 0.6% in fees, so churn is the enemy.
- **Drawdown guard:** de-risks to BTC when equity falls 2.5% from its
  peak, plus a 3% stop-loss per position and a 12-bar cooldown after
  every sell.

See [STRATEGY.md](STRATEGY.md) for the full strategy and the
practice-window backtest numbers.

## Run it

Requires Node 22.18+ (the grader runs Node 22.23.4). One JSON candle per
stdin line, one JSON decision per stdout line:

```sh
node main.ts
```

`main.ts` is a single file with no imports and no dependencies. It is
fully deterministic: integer math only, no clock, no randomness, no
network — two runs on the same candles give byte-identical answers
(`answers_sha256 1bf2387a1897530b330a76e8644fa274c2b7ad4d82add6d46848c802101c39cd`
on the practice window).

Repository layout: `main.ts` (the bot), `STRATEGY.md` (how it decides),
`README.md`, `LICENSE` (MIT), `NOTES.md` (build notes, backtest numbers,
flag hits), `.makefun/owner.json` (payout wallet claim).

## Practice-window result

Replayed with the kit's own engine on the practice window
(2026-12-01 → 2026-12-04, 288 steps): final **1.046873 BTC**, score
**1.031180 BTC**, worst drawdown **1.4991%**, 5 trades, 0 rejects.
Details in [NOTES.md](NOTES.md).

## License

MIT — see [LICENSE](LICENSE).
