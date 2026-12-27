// BotArena bidding strategy.
//
// Rules assumed (see STRATEGY.md): 30 orders, each needs 1-5 capacity
// and has a per-unit price cap in [8, 28]; each bot starts with 24
// capacity; a valid bid is > cost 3 per unit, <= cap, and the bot must
// have enough capacity; the lowest valid bid wins and pays its own bid
// (profit = (bid - 3) * size, capacity decreases by size); ties go to
// the fixed seat priority; the same orders are replayed with seats
// swapped.  If the harness instead quotes caps/bids as totals, the
// state can say so (priceMode: "total", or totalPriceCap-style fields)
// and bids are converted; an ambiguous cap that would be infeasible as
// a total (cap <= 3*size) is treated as per-unit.
//
// Entry points:
//   export function bid(state): number | null   (null = pass)
//   stdin: read one JSON state, print the bid (number or null).

export interface BidState {
  [key: string]: unknown;
}

// Tunable parameters (exported so the simulator can grid-search them;
// defaults are the tuned values -- see STRATEGY.md for measurements).
export const PARAMS = {
  lambdaScale: 0.85, // scale on the capacity shadow price
  priorOppBid: 20, // prior estimate of a typical opponent bid
  tick: 0.01, // minimum price increment
  avgSize: 3, // expected size of a future order (uniform 1..5)
  capLo: 8,
  capHi: 28,
  cost: 3,
};

const COST = 3;

// ---------------------------------------------------------------------------
// Opponent model, persisted across bid() calls in the same process.
// Even if the state carries no history, the outcome of our previous bid
// is inferred from capacity changes: if our capacity dropped we won
// (opponent bid >= ours); if an opponent's dropped they won
// (opponent bid <= ours).  Explicit history in the state, when present,
// gives exact opponent winning prices on rounds we lost.
// ---------------------------------------------------------------------------
interface Memory {
  lastRound: number;
  lastMyCap: number;
  lastOppCap: number;
  lastBid: number | null;
  lastSize: number;
  lastCap: number;
  oppSamples: number[]; // exact opponent bids observed (rounds we lost)
  oppLo: number; // opponent bid is >= this (from rounds we won)
  oppHi: number; // opponent bid is <= this (from rounds we lost)
}
let mem: Memory = freshMemory();
function freshMemory(): Memory {
  return {
    lastRound: -1,
    lastMyCap: -1,
    lastOppCap: -1,
    lastBid: null,
    lastSize: 0,
    lastCap: Infinity,
    oppSamples: [],
    oppLo: COST,
    oppHi: Infinity,
  };
}
export function resetMemory(): void {
  mem = freshMemory();
}

function num(...vals: unknown[]): number | undefined {
  for (const v of vals) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(+v))
      return +v;
  }
  return undefined;
}
function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

interface Norm {
  size: number;
  capPerUnit: number;
  totalMode: boolean;
  myCap: number;
  oppCaps: number[];
  ordersLeft: number; // including current
  tieAdvantage: boolean;
  round: number;
  tick: number;
}

function normalize(state: BidState): Norm | null {
  const s = obj(state);
  const order = obj(s.order ?? s.currentOrder ?? s.job ?? s.task);
  const me = obj(s.me ?? s.self ?? s.myBot ?? s.player);
  const opp = obj(s.opponent ?? s.rival ?? s.enemy);
  const size =
    num(order.size, order.capacity, order.units, order.demand,
        s.size, s.orderSize, s.capacityNeeded, s.units) ?? 1;

  // --- price cap, per-unit vs total -------------------------------------
  const modeStr = String(
    s.priceMode ?? s.bidMode ?? order.priceMode ?? "",
  ).toLowerCase();
  const capTotalField = num(
    order.totalPriceCap, order.maxTotalPrice, order.totalCap,
    s.totalPriceCap, s.maxTotalPrice,
  );
  const capUnitField = num(
    order.capPerUnit, order.unitPriceCap, order.maxUnitPrice,
    order.priceCapPerUnit, s.capPerUnit, s.unitPriceCap,
  );
  const capAmbiguous = num(
    order.priceCap, order.maxPrice, order.cap, order.priceLimit,
    order.ceiling, s.priceCap, s.maxPrice, s.cap, s.priceLimit,
  );
  let capPerUnit: number;
  let totalMode = false;
  if (capUnitField !== undefined) {
    capPerUnit = capUnitField;
  } else if (capTotalField !== undefined) {
    capPerUnit = capTotalField / size;
    totalMode = true;
  } else if (capAmbiguous !== undefined) {
    if (modeStr.includes("total")) {
      capPerUnit = capAmbiguous / size;
      totalMode = true;
    } else if (modeStr.includes("unit") || modeStr.includes("per")) {
      capPerUnit = capAmbiguous;
    } else if (capAmbiguous <= COST * size) {
      capPerUnit = capAmbiguous; // infeasible as a total => per-unit
    } else {
      capPerUnit = capAmbiguous; // caps are quoted 8..28 per unit
    }
  } else {
    return null;
  }

  // --- capacities ---------------------------------------------------------
  let myCap = num(
    s.myCapacity, s.capacity, s.remainingCapacity, s.myRemainingCapacity,
    me.capacity, me.remainingCapacity, me.remaining,
  );
  let oppCaps: number[] = [];
  const oppCapSingle = num(
    s.opponentCapacity, s.oppCapacity, s.rivalCapacity,
    opp.capacity, opp.remainingCapacity, opp.remaining,
  );
  if (oppCapSingle !== undefined) oppCaps = [oppCapSingle];
  const capsArr = (s.capacities ?? s.remainingCapacities) as unknown;
  const playersArr = (s.players ?? s.bots) as unknown;
  const mySeat = num(s.seat, s.mySeat, s.seatIndex, me.seat, me.index) ?? 0;
  if (Array.isArray(capsArr) && capsArr.every((x) => typeof x === "number")) {
    if (myCap === undefined) myCap = capsArr[mySeat] as number;
    oppCaps = capsArr.filter((_, i) => i !== mySeat) as number[];
  } else if (Array.isArray(playersArr)) {
    playersArr.forEach((p, i) => {
      const po = obj(p);
      const c = num(po.capacity, po.remainingCapacity, po.remaining);
      if (c === undefined) return;
      const isMe =
        i === mySeat || po.isMe === true || po.me === true ||
        (s.myId !== undefined && po.id === s.myId);
      if (isMe) {
        if (myCap === undefined) myCap = c;
      } else oppCaps.push(c);
    });
  }
  if (myCap === undefined) myCap = 24;
  if (oppCaps.length === 0) oppCaps = [24];

  // --- progress -----------------------------------------------------------
  const round =
    num(s.round, s.roundIndex, s.orderIndex, s.index, s.turn) ?? 0;
  const totalOrders = num(s.totalOrders, s.numOrders, s.ordersTotal) ?? 30;
  let ordersLeft = num(
    s.ordersLeft, s.remainingOrders, s.ordersRemaining,
  );
  if (ordersLeft === undefined) {
    const upcoming = (s.upcomingOrders ?? s.remainingOrderList) as unknown;
    if (Array.isArray(upcoming)) ordersLeft = upcoming.length + 1;
    else ordersLeft = Math.max(1, totalOrders - round);
  }

  // --- tie priority ---------------------------------------------------------
  let tieAdvantage = mySeat === 0;
  const tie = s.tieBreaker ?? s.tiePriority ?? s.prioritySeat;
  if (typeof tie === "number") tieAdvantage = tie === mySeat;
  if (typeof s.tieAdvantage === "boolean") tieAdvantage = s.tieAdvantage;
  if (typeof s.hasPriority === "boolean") tieAdvantage = s.hasPriority;

  const tick = num(s.tick, s.minIncrement, s.priceIncrement) ?? PARAMS.tick;
  return {
    size, capPerUnit, totalMode, myCap, oppCaps,
    ordersLeft, tieAdvantage, round, tick,
  };
}

function ingestHistory(state: BidState): void {
  const s = obj(state);
  const hist = (s.history ?? s.pastRounds ?? s.previousRounds) as unknown;
  if (!Array.isArray(hist)) return;
  // Rebuild exact samples from scratch each call (idempotent).
  const samples: number[] = [];
  for (const h of hist) {
    const ho = obj(h);
    const oppBid = num(ho.opponentBid, ho.oppBid, ho.rivalBid);
    if (oppBid !== undefined) {
      samples.push(oppBid);
      continue;
    }
    const winPrice = num(ho.winningBid, ho.winningPrice, ho.price);
    const winner = ho.winner ?? ho.wonBy;
    const iWon =
      winner === "me" || winner === "self" || ho.iWon === true ||
      ho.won === true;
    if (winPrice !== undefined && !iWon && winner !== undefined)
      samples.push(winPrice);
  }
  if (samples.length > 0) mem.oppSamples = samples;
}

function updateMemoryFromDelta(n: Norm): void {
  // New match/pass detection: round went backwards or capacities reset.
  if (n.round < mem.lastRound || (n.myCap > mem.lastMyCap && mem.lastMyCap >= 0 && n.round === 0)) {
    const keepSamples = mem.oppSamples;
    const keepLo = mem.oppLo, keepHi = mem.oppHi;
    mem = freshMemory();
    mem.oppSamples = keepSamples; // same opponent across the seat swap
    mem.oppLo = keepLo;
    mem.oppHi = keepHi;
  }
  if (mem.lastMyCap >= 0 && n.round > mem.lastRound) {
    const oppCapNow0 = n.oppCaps.reduce((a, b) => a + b, 0);
    if (mem.lastBid === null && oppCapNow0 < mem.lastOppCap) {
      // Opponent won an order we passed on: their bid was <= its cap.
      mem.oppHi = Math.min(mem.oppHi, mem.lastCap);
    }
  }
  if (mem.lastBid !== null && mem.lastMyCap >= 0 && n.round > mem.lastRound) {
    const oppCapNow = n.oppCaps.reduce((a, b) => a + b, 0);
    if (n.myCap < mem.lastMyCap) {
      // We won at lastBid: opponent bid >= lastBid (strictly > if the
      // opponent holds tie priority).
      mem.oppLo = Math.max(mem.oppLo, mem.lastBid);
    } else if (oppCapNow < mem.lastOppCap) {
      // Opponent won: their bid <= our bid.
      mem.oppHi = Math.min(mem.oppHi, mem.lastBid);
    }
    // If the interval collapses, the opponent is not a fixed bidder;
    // widen it again and rely on samples / prior.
    if (mem.oppLo > mem.oppHi) {
      mem.oppLo = COST;
      mem.oppHi = Infinity;
    }
  }
}

function opponentEstimate(): number {
  if (mem.oppSamples.length >= 2) {
    const sorted = [...mem.oppSamples].sort((a, b) => a - b);
    // Aim to beat a typical (median) opponent bid; the shadow-price
    // floor below decides whether winning at that price is worth it.
    return sorted[Math.floor(sorted.length / 2)];
  }
  if (mem.oppSamples.length === 1) return mem.oppSamples[0];
  if (Number.isFinite(mem.oppHi)) return Math.min(mem.oppHi, PARAMS.priorOppBid);
  return PARAMS.priorOppBid;
}

/** Mean cap of the top `capacity` units drawn from `demand` units of
 *  future orders with caps uniform on [capLo, capHi] (selection value). */
function selectiveAvgCap(capacity: number, demand: number): number {
  const { capLo, capHi } = PARAMS;
  if (demand <= capacity) return (capLo + capHi) / 2;
  const frac = capacity / demand;
  const threshold = capHi - (capHi - capLo) * frac;
  return (threshold + capHi) / 2;
}

export function bid(state: BidState): number | null {
  const n = normalize(state);
  if (!n) return null;
  ingestHistory(state);
  updateMemoryFromDelta(n);

  const { size, capPerUnit: cap, myCap, ordersLeft, tick } = n;
  const oppCap = n.oppCaps.reduce((a, b) => a + b, 0);
  const finish = (perUnit: number | null): number | null => {
    let out: number | null = null;
    if (perUnit !== null) {
      const clamped = Math.min(cap, Math.max(COST + tick, perUnit));
      out = n.totalMode ? clamped * size : clamped;
      out = Math.round(out * 10000) / 10000;
    }
    mem.lastRound = n.round;
    mem.lastMyCap = myCap;
    mem.lastOppCap = oppCap;
    mem.lastBid = out === null ? null : n.totalMode ? out / size : out;
    mem.lastSize = size;
    mem.lastCap = cap;
    return out;
  };

  if (size > myCap || cap <= COST + tick / 2) return finish(null);

  // --- shadow price of capacity ------------------------------------------
  // Expected future demand (excluding current order) and the demand
  // opponents cannot absorb.  If opponents will fill up and still leave
  // at least our capacity worth of demand, we will sell later at
  // (selectively chosen) caps, so capacity is valuable and we should
  // only win now at a high price.  As orders run out or our capacity
  // exceeds remaining demand, the shadow price collapses to zero and
  // we clear inventory at any profitable price.
  const futureDemand = Math.max(0, ordersLeft - 1) * PARAMS.avgSize;
  const leftover = Math.max(0, futureDemand - oppCap);
  let futurePrice: number;
  if (oppCap <= 0) {
    futurePrice = selectiveAvgCap(myCap, futureDemand);
  } else if (leftover >= myCap) {
    futurePrice = selectiveAvgCap(myCap, leftover);
  } else {
    // Competition persists to the end: blend between monopoly selection
    // value and cost by how much demand opponents cannot absorb.
    const sel = selectiveAvgCap(myCap, Math.max(leftover, 1));
    const w = myCap > 0 ? leftover / myCap : 0;
    futurePrice = COST + (sel - COST) * w;
  }
  // Adapt selectivity to the opponent: against a low bidder they fill
  // cheaply and early, so moderate selectivity already captures the
  // monopoly tail; against a cap-level bidder only high selectivity
  // wins the cap-selection game.  (Grid-searched in test.ts: fixed
  // 0.65 crushes weak bots but loses to selective cap bidders, fixed
  // 0.85 does the reverse; adapting gets most of both.)
  const est0 = opponentEstimate();
  const adapt = Math.min(
    PARAMS.lambdaScale,
    Math.max(0.6, 0.6 + (PARAMS.lambdaScale - 0.6) * ((est0 - 5) / 11)),
  );
  let lambda = Math.max(0, futurePrice - COST) * adapt;
  // Capacity beyond expected future demand has no marginal value.
  if (futureDemand < myCap) lambda *= futureDemand / Math.max(myCap, 1);
  // Fragmentation: exactly filling capacity is a bonus; leaving a
  // single unit stranded is a (small) waste.
  const remainder = myCap - size;
  if (remainder === 0) lambda = Math.max(0, lambda - 1);
  else if (remainder === 1) lambda += 0.5;

  const floor = COST + lambda;
  if (cap < floor) return finish(null); // winning here wastes capacity

  // --- bid level -----------------------------------------------------------
  // Never bid below the floor (a win must beat the opportunity cost),
  // and otherwise bid just under the estimated opponent bid -- or the
  // cap itself when the opponent is expected to bid at/above it, which
  // is the wait-them-out / monopoly price.  Without tie priority,
  // shave one tick off the cap to beat cap-bidding opponents.
  const oppEst = opponentEstimate();
  let target: number;
  if (oppCap <= 0) {
    target = cap;
  } else if (oppEst >= cap) {
    target = n.tieAdvantage ? cap : cap - tick;
  } else {
    target = Math.max(floor, oppEst - tick);
    if (target > cap) target = n.tieAdvantage ? cap : cap - tick;
  }
  if (target < floor) target = floor;
  if (target > cap) return finish(null);
  return finish(target);
}

export default bid;

// ---------------------------------------------------------------------------
// stdin mode: read one JSON state, print the bid (number or null).
// ---------------------------------------------------------------------------
const isMain =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  /main\.(ts|js|mjs)$/.test(process.argv[1] ?? "");
if (isMain) {
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => (data += chunk));
  process.stdin.on("end", () => {
    let out: number | null = null;
    try {
      out = bid(JSON.parse(data));
    } catch {
      out = null;
    }
    process.stdout.write(String(out) + "\n");
  });
}
