// Simulator + tests for main.ts.  Run: node test.ts
// (node >= 22 strips types natively; no dependencies.)
//
// Match model: 30 orders (size uniform 1..5, per-unit cap uniform
// 8..28), each bot starts with 24 capacity, lowest valid bid
// (> 3, <= cap, capacity sufficient) wins at its own bid, ties to the
// seat-0 bot; the same orders are replayed with seats swapped and
// profits summed over both passes.
import { bid, resetMemory, PARAMS } from "./main.ts";

type Order = { size: number; cap: number };
type BotFn = (ctx: {
  order: Order; myCap: number; oppCap: number; round: number;
  ordersLeft: number; seat: number; history: unknown[];
}) => number | null;

function mulberry(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function genOrders(seed: number): Order[] {
  const r = mulberry(seed);
  return Array.from({ length: 30 }, () => ({
    size: 1 + Math.floor(r() * 5),
    cap: 8 + r() * 20,
  }));
}

/** One pass. bots[0] holds tie priority. Returns profits. */
function playPass(
  orders: Order[], bots: [BotFn, BotFn], withHistory: boolean,
): [number, number] {
  const caps = [24, 24];
  const profit = [0, 0];
  const history: unknown[] = [];
  orders.forEach((order, round) => {
    const bids = bots.map((fn, i) =>
      fn({
        order, myCap: caps[i], oppCap: caps[1 - i], round,
        ordersLeft: orders.length - round, seat: i,
        history: withHistory ? history : [],
      }));
    let winner = -1;
    let winBid = Infinity;
    bids.forEach((b, i) => {
      if (b === null || b <= 3 || b > order.cap || order.size > caps[i])
        return;
      if (b < winBid) { winBid = b; winner = i; } // seat 0 wins ties
    });
    if (winner >= 0) {
      caps[winner] -= order.size;
      profit[winner] += (winBid - 3) * order.size;
    }
    history.push({
      round, size: order.size, cap: order.cap,
      winner: winner === -1 ? null : winner === 0 ? "seat0" : "seat1",
      winningBid: winner === -1 ? null : winBid,
    });
  });
  return profit as [number, number];
}

/** Two passes, seats swapped. Returns [ourProfit, oppProfit]. */
function playMatch(
  orders: Order[], opp: BotFn, withHistory: boolean,
): [number, number] {
  const ours: BotFn = (ctx) =>
    bid({
      order: { size: ctx.order.size, priceCap: ctx.order.cap },
      myCapacity: ctx.myCap,
      opponentCapacity: ctx.oppCap,
      round: ctx.round,
      ordersLeft: ctx.ordersLeft,
      seat: ctx.seat,
      // Translate history into our perspective.
      history: ctx.history.map((h) => {
        const ho = h as Record<string, unknown>;
        const iWon =
          (ctx.seat === 0 && ho.winner === "seat0") ||
          (ctx.seat === 1 && ho.winner === "seat1");
        return {
          winningBid: ho.winningBid,
          winner: ho.winner === null ? null : iWon ? "me" : "opponent",
        };
      }),
    });
  resetMemory();
  const p1 = playPass(orders, [ours, opp], withHistory);
  const p2 = playPass(orders, [opp, ours], withHistory);
  return [p1[0] + p2[1], p1[1] + p2[0]];
}

// --- baseline bots ---------------------------------------------------------
const markup = (m: number): BotFn => ({ order, myCap }) =>
  order.size > myCap ? null : Math.min(order.cap, 3 + m);
const greedyLow: BotFn = ({ order, myCap }) =>
  order.size > myCap ? null : 3.01;
const capBidder: BotFn = ({ order, myCap }) =>
  order.size > myCap ? null : order.cap;
const selectiveCap: BotFn = ({ order, myCap, ordersLeft }) =>
  order.size > myCap || (order.cap < 16 && ordersLeft > 8)
    ? null
    : order.cap;
function randomBot(seed: number): BotFn {
  const r = mulberry(seed);
  return ({ order, myCap }) =>
    order.size > myCap ? null : 3.01 + r() * (order.cap - 3.01);
}
const selfBot: BotFn = (ctx) =>
  bid({
    order: { size: ctx.order.size, priceCap: ctx.order.cap },
    myCapacity: ctx.myCap, opponentCapacity: ctx.oppCap,
    round: ctx.round, ordersLeft: ctx.ordersLeft, seat: ctx.seat,
  });

function evaluate(
  name: string, makeOpp: (seed: number) => BotFn,
  matches: number, withHistory: boolean,
) {
  let wins = 0, draws = 0, ourSum = 0, oppSum = 0;
  for (let seed = 1; seed <= matches; seed++) {
    const orders = genOrders(seed * 7919);
    const [us, them] = playMatch(orders, makeOpp(seed), withHistory);
    ourSum += us; oppSum += them;
    if (us > them + 1e-9) wins++;
    else if (Math.abs(us - them) <= 1e-9) draws++;
  }
  console.log(
    `${name.padEnd(22)} win ${(100 * wins / matches).toFixed(1)}%  ` +
    `draw ${(100 * draws / matches).toFixed(1)}%  ` +
    `avg profit us ${(ourSum / matches).toFixed(1)} vs ` +
    `them ${(oppSum / matches).toFixed(1)}  (n=${matches})`);
  return { winRate: wins / matches, diff: (ourSum - oppSum) / matches };
}

function main() {
  // --- unit checks ---------------------------------------------------------
  resetMemory();
  const b1 = bid({ order: { size: 3, priceCap: 20 }, myCapacity: 24,
                   opponentCapacity: 24, round: 0, ordersLeft: 30, seat: 0 });
  console.assert(b1 === null || (b1 > 3 && b1 <= 20), "valid bid", b1);
  resetMemory();
  console.assert(
    bid({ order: { size: 5, priceCap: 20 }, myCapacity: 4,
          opponentCapacity: 24, round: 0, ordersLeft: 30, seat: 0 }) === null,
    "pass when capacity insufficient");
  resetMemory();
  const mono = bid({ order: { size: 2, priceCap: 25 }, myCapacity: 10,
                     opponentCapacity: 0, round: 28, ordersLeft: 2, seat: 1 });
  console.assert(mono === 25, "monopoly bids cap", mono);
  resetMemory();
  const last = bid({ order: { size: 2, priceCap: 9 }, myCapacity: 10,
                     opponentCapacity: 10, round: 29, ordersLeft: 1, seat: 0 });
  console.assert(last !== null && last > 3 && last <= 9,
                 "last order: bid to win", last);
  // total-price mode conversion
  resetMemory();
  const tot = bid({ order: { size: 2, totalPriceCap: 50 }, myCapacity: 10,
                    opponentCapacity: 0, round: 28, ordersLeft: 2, seat: 0 });
  console.assert(tot === 50, "total mode bids total cap", tot);
  console.log("unit checks ok");

  // --- optional tuning sweep -------------------------------------------------
  if (process.env.TUNE) {
    for (const ls of [0.5, 0.65, 0.75, 0.85, 0.95, 1.05]) {
      PARAMS.lambdaScale = ls;
      console.log(`-- lambdaScale=${ls}`);
      evaluate("markup+5", () => markup(5), 300, true);
      evaluate("random", (s) => randomBot(s), 300, true);
      evaluate("capBidder", () => capBidder, 300, true);
      evaluate("selectiveCap", () => selectiveCap, 300, true);
    }
    PARAMS.lambdaScale = 0.85;
  }

  // --- main evaluation -------------------------------------------------------
  const N = 1000;
  console.log(`with history in state (n=${N} matches, 2 passes each):`);
  evaluate("markup+2 (bid 5)", () => markup(2), N, true);
  evaluate("markup+5 (bid 8)", () => markup(5), N, true);
  evaluate("markup+9 (bid 12)", () => markup(9), N, true);
  evaluate("greedy 3.01", () => greedyLow, N, true);
  evaluate("random uniform", (s) => randomBot(s), N, true);
  evaluate("cap bidder", () => capBidder, N, true);
  evaluate("selective cap", () => selectiveCap, N, true);
  evaluate("markup+14 (bid 17)", () => markup(14), N, true);
  evaluate("selective cap>=14", () => (ctx) =>
    ctx.order.size > ctx.myCap || (ctx.order.cap < 14 && ctx.ordersLeft > 8)
      ? null : ctx.order.cap, N, true);
  console.log("without history (opponent inferred from capacity deltas):");
  evaluate("markup+5 (bid 8)", () => markup(5), N, false);
  evaluate("random uniform", (s) => randomBot(s), N, false);
  evaluate("cap bidder", () => capBidder, N, false);
}
main();
