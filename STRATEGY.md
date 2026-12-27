# BotArena strategy

## Assumed rules / interface

30 orders; each needs 1–5 capacity and has a price cap of 8–28 **per
unit of capacity**; each bot starts with 24 capacity; a valid bid is
> cost 3/unit, ≤ cap, with enough capacity; the lowest valid bid wins
and pays its own bid, so profit = (bid − 3) × size and capacity drops
by size; ties go to the fixed seat priority; the same orders are
replayed with seats swapped.

Entry points (`main.ts`, no dependencies):

- `export function bid(state): number | null` — `null` means pass.
  The state parser accepts many field-name variants (`order.size` /
  `priceCap`, `myCapacity`, `opponentCapacity` or `capacities[]` /
  `players[]`, `round`, `ordersLeft`, `seat`, `history`, …).
- stdin mode: read one JSON state, print the bid (number or `null`).
- If caps/bids are totals rather than per-unit, say so in the state
  (`priceMode: "total"` or `totalPriceCap`-style fields) and the bid is
  converted; an ambiguous cap that would be infeasible as a total
  (cap ≤ 3×size) is treated as per-unit.

## Core idea: capacity is the scarce asset, price is not

Total demand is ≈ 30 × 3 = 90 units; total supply is 2 × 24 = 48.
Whoever fills their 24 units at the highest average price wins, and
the binding decision is *which orders to spend capacity on*, not how
cheaply to win any single order. Winning an order at 5 against a
low bidder is a loss in disguise: that capacity could have been sold
later, after the opponent fills up, at a cap of 20+.

So the strategy prices capacity at its **shadow price** λ (the
expected profit per unit of capacity from future orders) and never
wins below `floor = 3 + λ`:

- Expected future demand `D = (ordersLeft − 1) × 3`; demand opponents
  cannot absorb is `leftover = max(0, D − oppCapacity)`.
- If opponents will fill up and still leave ≥ our capacity of demand,
  our future sales are monopoly sales where we can *select* the best
  caps: future price = mean of the top `myCap/leftover` fraction of
  the cap distribution U[8, 28]. λ is that minus cost, scaled by a
  tuned factor (see below).
- If competition persists to the end (opponent capacity large relative
  to remaining demand), the future price blends down toward cost.
- **Endgame clearance:** when our remaining capacity exceeds expected
  future demand, λ collapses toward 0 — stranded capacity is worth
  nothing, so we bid to win at any profitable price. Exactly filling
  capacity gets a small bonus; leaving 1 unit stranded a small penalty
  (fragmentation).
- If the current cap is below the floor, **pass** (`null`) rather than
  win a capacity-wasting order on a tie.

## Opponent modelling

- If the state carries `history`, exact opponent winning prices from
  rounds we lost are collected; the opponent estimate is their median.
- If it does not, outcomes are inferred across `bid()` calls from
  capacity deltas (our capacity dropped ⇒ we won ⇒ opponent bid ≥
  ours; opponent's dropped ⇒ they won ⇒ their bid ≤ ours; opponent won
  an order we passed ⇒ their bid ≤ that cap). The model is kept across
  the seat-swap pass (same opponent), capacities reset.
- Bid level: never below the floor; otherwise just under the estimated
  opponent bid, or the cap itself when the opponent is expected to bid
  at/above it (the wait-them-out / monopoly price). Without tie
  priority, shave one tick (0.01) off the cap to beat cap-bidders.
  With no opponent capacity left, bid the cap.

## Adaptivity (the tuned part)

Selectivity trades off against opponent type: fixed λ-scale 0.65
crushes weak bots but loses to selective cap-bidders; fixed 0.85 does
the reverse (grid search in `test.ts`, `TUNE=1 node test.ts`). The
scale therefore adapts to the estimated opponent bid: ≈0.60 against
low bidders (they fill cheaply; moderate selectivity captures the
monopoly tail), rising to 0.85 against cap-level bidders (only high
selectivity wins the cap-selection game).

## Measured results (`node test.ts`, 1000 matches × 2 passes each)

| opponent | win rate | avg profit us vs them |
|---|---|---|
| greedy bid 3.01 | 100.0% | 706 vs 1 |
| markup +2 (bid 5) | 100.0% | 706 vs 96 |
| markup +5 (bid 8) | 99.4% | 709 vs 240 |
| random uniform (3, cap] | 99.2% | 715 vs 296 |
| cap bidder | 94.6% | 797 vs 558 |
| markup +9 (bid 12) | 90.4% | 696 vs 412 |
| selective cap ≥14 | 88.5% | 821 vs 711 |
| selective cap ≥16 | 85.8% | 825 vs 740 |
| markup +14 (bid 17) | 69.1% | 669 vs 574 |

Without history in the state (opponent inferred from capacity deltas
only) results are nearly identical (markup+5: 98.4%, random: 97.1%,
cap bidder: 94.7%).
