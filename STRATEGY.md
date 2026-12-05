# Strategy

The bot trades ETH, SOL and RAY against BTC on 15-minute candles, starting
from 1 BTC of paper money. Every decision is made per asset, from that
asset's own BTC-quoted closes only. The score is final BTC × (1 − worst
drawdown), so the strategy is built to bank gains and keep drawdowns shallow,
not to chase every move.

## Trend filter

- Fast EMA over 8 candles, slow EMA over 32 candles, both on the close.
- 8-candle return: close divided by the close 8 candles ago, minus 1.
- An asset is in an "uptrend" when its fast EMA is above its slow EMA and
  its 8-candle return is positive.

The first 33 candles of each asset are warm-up: the bot only holds while the
slow EMA is still forming.

## Entries and exits

- **Enter:** when flat and an uptrend is confirmed (8-candle return above
  0.2%), buy 50% of total holdings.
- **Add:** when holding, the uptrend is still up and strengthening
  (8-candle return above 1%), and the position is still under 55% of total
  holdings, buy a further 30%.
- **Exit:** when holding, sell the whole position (100%) as soon as the fast
  EMA falls back under the slow EMA, or the close drops 3% below the highest
  close since entry (trailing stop).
- **Safety valve:** if estimated total holdings fall 7% below their peak,
  sell every position. The peak then resets to the post-sale level, so a
  later stop needs a fresh 7% leg down instead of re-triggering on the same
  stale peak.

## Ledger bookkeeping

The bot mirrors the replay ledger in its own state so it always knows what
it holds and what it can spend:

- An order decided on a line fills at the open of that asset's next candle
  (the next step), with a 0.3% fee. When the asset's next line arrives
  exactly one step later, the pending order is applied at that line's open;
  otherwise it was rejected and nothing changed.
- Buys are only sent when the spend fits the BTC balance minus the spend of
  buys still waiting to fill, so no order is ever rejected for insufficient
  funds and the bot's bookkeeping never drifts from the engine's.
- Total holdings are the BTC balance plus every position valued at its
  latest close — the same definition the engine uses for sizing.

## Determinism

No randomness, no clock, no network, no file reads. The same candles always
produce the same decisions, so the entry's two grading runs agree.

## Practice-window result

Graded locally on the kit's practice window (288 steps, 2026-12-01 to
2026-12-04) with the kit's own grader: 21 filled trades, final
1,042,432,843,883 pBTC, worst drawdown 4.6487%, score 993,972,742,963 pBTC.
Practice scores do not count toward the places; the final window is recorded
after entries close.
