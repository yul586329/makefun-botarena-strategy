/**
 * Simulation tests for the sealed-bid strategy.
 *
 * Arena: 30 orders per match, two seats, capacity 90 each.
 * Each order has size 5-15 and a unit price of 6-20, so
 * value = size * unitPrice and densities vary a lot — selectivity
 * is worth real money. Reserve price is 35% of value. First price,
 * ties go to the opponent (conservative for us).
 *
 * Baselines:
 *  - greedy: bids 85% of value whenever the order fits.
 *  - markup: bids a fixed 65% of value whenever the order fits.
 *  - random: bids a uniform 40%-95% of value (seeded PRNG, test
 *    only — the strategy itself contains no randomness).
 *
 * A match is "won" when our total profit (value - bid over won
 * orders) exceeds the opponent's. We require a clear majority win
 * rate and higher average profit against every baseline, plus
 * determinism and capacity/budget compliance.
 */
import { SealedBidStrategy } from "./main.ts";
import type { AuctionState, HistoryEntry, Order } from "./main.ts";

// Deterministic PRNG for the test harness only.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOTAL_ROUNDS = 30;
const CAPACITY = 90;

function makeOrders(rng: () => number): Order[] {
  const orders: Order[] = [];
  for (let i = 0; i < TOTAL_ROUNDS; i++) {
    const size = 5 + Math.floor(rng() * 11); // 5..15
    const unitPrice = 6 + rng() * 14; // density 6..20
    const value = Math.round(size * unitPrice);
    orders.push({ id: i, value, size, reserve: Math.round(0.35 * value) });
  }
  return orders;
}

type Baseline = (
  order: Order,
  remainingCapacity: number,
  rng: () => number,
) => number;

const baselines: Record<string, Baseline> = {
  greedy: (order, cap) =>
    order.size <= cap ? Math.floor(0.85 * order.value) : 0,
  markup: (order, cap) =>
    order.size <= cap ? Math.floor(0.65 * order.value) : 0,
  random: (order, cap, rng) =>
    order.size <= cap ? Math.floor((0.4 + rng() * 0.55) * order.value) : 0,
};

interface MatchResult {
  myProfit: number;
  oppProfit: number;
  myWins: number;
}

function playMatch(orders: Order[], baseline: Baseline, rng: () => number): MatchResult {
  const strategy = new SealedBidStrategy();
  let myCap = CAPACITY;
  let oppCap = CAPACITY;
  let myProfit = 0;
  let oppProfit = 0;
  let myWins = 0;
  const history: HistoryEntry[] = [];

  for (let round = 0; round < orders.length; round++) {
    const order = orders[round];
    const state: AuctionState = {
      round,
      totalRounds: TOTAL_ROUNDS,
      remainingCapacity: myCap,
      capacity: CAPACITY,
      opponentRemainingCapacity: oppCap,
      opponentCapacity: CAPACITY,
      history,
    };
    const myBid = strategy.decideBid(state, order);
    const oppBid = baseline(order, oppCap, rng);

    // Compliance: never bid on what does not fit, never below
    // reserve (except a 0 pass), never above value.
    if (myBid !== 0) {
      if (order.size > myCap) throw new Error("bid exceeds capacity");
      if (myBid < (order.reserve ?? 0)) throw new Error("bid below reserve");
      if (myBid > order.value) throw new Error("bid above value");
    }

    const reserve = order.reserve ?? 0;
    const iWin = myBid >= reserve && myBid > oppBid && order.size <= myCap;
    const oppWins =
      !iWin && oppBid >= reserve && oppBid >= myBid && order.size <= oppCap;
    if (iWin) {
      myProfit += order.value - myBid;
      myCap -= order.size;
      myWins += 1;
    } else if (oppWins) {
      oppProfit += order.value - oppBid;
      oppCap -= order.size;
    }
    history.push({ order, myBid, opponentBid: oppBid, won: iWin });
  }
  return { myProfit, oppProfit, myWins };
}

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
}

function main(): void {
  // Determinism: identical state -> identical bid, every time.
  const strategy = new SealedBidStrategy();
  const order: Order = { id: 0, value: 200, size: 10, reserve: 70 };
  const state: AuctionState = {
    round: 5,
    totalRounds: TOTAL_ROUNDS,
    remainingCapacity: 80,
    capacity: CAPACITY,
    opponentRemainingCapacity: 70,
    opponentCapacity: CAPACITY,
    history: [],
  };
  const first = strategy.decideBid(state, order);
  for (let i = 0; i < 20; i++) {
    assert(strategy.decideBid(state, order) === first, "deterministic bid");
  }

  // Capacity: an order that does not fit is always passed.
  assert(
    strategy.decideBid({ ...state, remainingCapacity: 9 }, order) === 0,
    "pass when order exceeds remaining capacity",
  );

  // Last round, opponent full: take it at the reserve price.
  const lastRoundBid = strategy.decideBid(
    { ...state, round: TOTAL_ROUNDS - 1, opponentRemainingCapacity: 0 },
    order,
  );
  assert(lastRoundBid === 70, `last-round reserve bid, got ${lastRoundBid}`);

  // Head-to-head simulation against each baseline.
  const matches = 200;
  for (const [name, baseline] of Object.entries(baselines)) {
    let wins = 0;
    let myTotal = 0;
    let oppTotal = 0;
    for (let m = 0; m < matches; m++) {
      const rng = mulberry32(1000 + m * 7919);
      const orders = makeOrders(rng);
      const result = playMatch(orders, baseline, rng);
      if (result.myProfit > result.oppProfit) wins += 1;
      myTotal += result.myProfit;
      oppTotal += result.oppProfit;
    }
    const winRate = wins / matches;
    console.log(
      `vs ${name}: win rate ${(winRate * 100).toFixed(1)}% ` +
        `(${wins}/${matches}), avg profit us ${(myTotal / matches).toFixed(1)} ` +
        `vs opp ${(oppTotal / matches).toFixed(1)}`,
    );
    assert(winRate >= 0.6, `win rate vs ${name} is ${winRate}`);
    assert(myTotal > oppTotal, `avg profit vs ${name}`);
  }

  console.log("botarena-strategy: all tests passed");
}

main();
