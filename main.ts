/**
 * Deterministic sealed-bid strategy for a two-seat auction arena.
 *
 * Arena model (30 orders, two seats, capacity constraint):
 *  - Orders arrive one at a time; both seats submit a sealed bid.
 *  - First price: the higher bidder wins, pays its own bid, earns
 *    `order.value`, and consumes `order.size` of its capacity.
 *  - A bid of 0 (or below `order.reserve`) is a pass. A seat whose
 *    remaining capacity is smaller than the order cannot win it.
 *  - After each round the opponent's bid is revealed in `history`
 *    (if an arena hides it, leave `opponentBid` undefined and the
 *    model falls back to its prior plus win/loss bounds).
 *
 * Strategy in one paragraph: capacity, not cash, is the scarce
 * resource, so every order is priced against a *shadow price* of
 * capacity (expected profit per unit from future orders). We never
 * bid above `value - shadowPrice * size`, because winning above
 * that price destroys more future profit than it creates. The
 * opponent is modelled from revealed bids (mean / spread of
 * bid-to-value ratio, pass rate, remaining capacity), and we only
 * contest orders whose density clears the shadow price — early in
 * the match that means passing on mediocre orders and letting the
 * opponent fill its capacity with thin-margin wins, then taking
 * later orders uncontested at the reserve price. As remaining
 * supply shrinks toward our remaining capacity, the shadow price
 * decays to zero and selectivity relaxes so capacity never sits
 * idle at the end. Fully deterministic: no randomness anywhere.
 *
 * Final-version notes: instead of bidding "predicted opponent bid
 * + epsilon" (and passing whenever that exceeds the cap), the bid
 * maximises expected surplus  P(win | bid) * (value - bid -
 * shadowPrice * size)  over a deterministic grid, where P(win)
 * comes from the modelled opponent distribution (recency-weighted
 * mean/spread, pass rate, and a capacity-pressure adjustment:
 * a capacity-scarce opponent is pickier on low-density orders and
 * keener on high-density ones). Losing a sealed bid costs nothing,
 * so bidding the cap as a lottery ticket against a high-variance
 * opponent is free upside; against a predictable opponent the
 * optimiser collapses to just-above-their-bid or a pass, and
 * against a full opponent it collapses to the reserve price.
 */

export interface Order {
  id: number;
  /** Gross value earned if won. */
  value: number;
  /** Capacity consumed if won. */
  size: number;
  /** Minimum valid bid; bids below this are passes. Default 0. */
  reserve?: number;
  /** Cap-order form: maximum bid per unit of size. */
  priceCap?: number;
  /** Cap-order form: maximum bid for the whole order. */
  totalPriceCap?: number;
}

export interface HistoryEntry {
  order: Order;
  myBid: number;
  opponentBid?: number;
  won: boolean;
}

export interface AuctionState {
  /** 0-based index of the current order. */
  round: number;
  /** Total orders in the match (30 in the arena). */
  totalRounds: number;
  remainingCapacity: number;
  capacity: number;
  opponentRemainingCapacity: number;
  opponentCapacity: number;
  history: HistoryEntry[];
  /** Flat cap-order state aliases (see bid()). */
  myCapacity?: number;
  ordersLeft?: number;
  seat?: number;
  /** Optional cash budget cap. */
  remainingBudget?: number;
}

export interface StrategyConfig {
  /** Prior mean opponent bid/value ratio before any history. */
  priorOpponentRatio: number;
  /** Prior spread of the opponent ratio. */
  priorOpponentStd: number;
  /** Assumed reserve ratio when an order carries no reserve. */
  reserveRatio: number;
  /** Minimum absolute margin demanded on a win. */
  minMargin: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  priorOpponentRatio: 0.7,
  priorOpponentStd: 0.12,
  reserveRatio: 0.35,
  minMargin: 0,
};

export interface OpponentModel {
  meanRatio: number;
  stdRatio: number;
  passRate: number;
  samples: number;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

/** Model the opponent from revealed bids in the history. */
export function modelOpponent(
  state: AuctionState,
  config: StrategyConfig = DEFAULT_CONFIG,
): OpponentModel {
  const ratios: number[] = [];
  let passes = 0;
  let seen = 0;
  for (const h of state.history) {
    if (h.opponentBid === undefined) continue;
    seen += 1;
    if (h.opponentBid <= 0) passes += 1;
    else if (h.order.value > 0) ratios.push(h.opponentBid / h.order.value);
  }
  if (ratios.length === 0) {
    return {
      meanRatio: config.priorOpponentRatio,
      stdRatio: config.priorOpponentStd,
      passRate: 0,
      samples: 0,
    };
  }
  // Recency-weighted mean/spread: opponents adapt, so the latest
  // bids say more about the next one than the opening rounds do.
  // Blend with the prior while samples are few, so one fluke bid
  // does not swing the model.
  const weights = ratios.map((_, i) => 0.85 ** (ratios.length - 1 - i));
  const weightSum = weights.reduce((a, b) => a + b, 0);
  const weightedMean =
    ratios.reduce((acc, r, i) => acc + r * weights[i], 0) / weightSum;
  const w = ratios.length / (ratios.length + 2);
  const m = w * weightedMean + (1 - w) * config.priorOpponentRatio;
  const variance =
    ratios.reduce((acc, r, i) => acc + weights[i] * (r - weightedMean) ** 2, 0) /
    weightSum;
  const std = Math.max(0.02, Math.sqrt(variance));
  return {
    meanRatio: clamp(m, 0.05, 0.98),
    stdRatio: std,
    passRate: seen === 0 ? 0 : passes / seen,
    samples: ratios.length,
  };
}

/**
 * Shadow price of one unit of capacity: the expected profit per
 * unit we give up by spending capacity now instead of on the
 * marginal future order.
 */
export function estimateShadowPrice(
  state: AuctionState,
  current: Order,
  config: StrategyConfig = DEFAULT_CONFIG,
): number {
  const roundsLeft = Math.max(0, state.totalRounds - state.round - 1);
  if (roundsLeft === 0 || state.remainingCapacity <= 0) return 0;

  const pastSizes = state.history.map((h) => h.order.size);
  const avgSize = pastSizes.length > 0 ? mean(pastSizes) : current.size;
  const expectedSupply = roundsLeft * avgSize;

  // Capacity only has a shadow price if future supply can fill it.
  const supplyRatio = expectedSupply / state.remainingCapacity;
  if (supplyRatio <= 0.8) return 0;
  const bindFactor = clamp((supplyRatio - 0.8) / 0.7, 0, 1);

  // Density (value per unit) of the marginal future order we would
  // take: we can fill a fraction q of future supply, so the
  // marginal order sits at the (1 - q) density quantile.
  const densities = state.history
    .map((h) => h.order.value / Math.max(1, h.order.size))
    .sort((a, b) => a - b);
  const currentDensity = current.value / Math.max(1, current.size);
  let marginalDensity: number;
  if (densities.length >= 3) {
    const q = clamp(state.remainingCapacity / expectedSupply, 0.05, 1);
    const idx = clamp(
      Math.floor((1 - q) * densities.length),
      0,
      densities.length - 1,
    );
    marginalDensity = densities[idx];
  } else {
    marginalDensity = currentDensity;
  }

  // Expected margin ratio on future orders: contested while the
  // opponent still has capacity, reserve-priced once it is full.
  const opp = modelOpponent(state, config);
  const contestedShare = clamp(
    state.opponentRemainingCapacity / Math.max(1, expectedSupply),
    0,
    1,
  );
  const contestedMargin = clamp(1 - opp.meanRatio, 0.02, 0.9);
  const uncontestedMargin = clamp(1 - config.reserveRatio, 0.02, 0.95);
  const futureMargin =
    contestedShare * contestedMargin +
    (1 - contestedShare) * uncontestedMargin;

  return bindFactor * marginalDensity * futureMargin;
}

/** Standard normal CDF (Abramowitz-Stegun erf approximation). */
function normalCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly =
    t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 +
      t * (-1.821255978 + t * 1.330274429))));
  const upper = 1 - Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? upper : 1 - upper;
}

/**
 * P(we win with this bid) under the opponent model. The opponent
 * passes with probability `passRate`; otherwise its bid ratio is
 * modelled as Normal(meanRatio, stdRatio), with the mean shifted
 * by `meanShift` for capacity pressure / order density.
 */
export function winProbability(
  bid: number,
  order: Order,
  opp: OpponentModel,
  opponentCanFit: boolean,
  meanShift = 0,
): number {
  const reserve = order.reserve ?? 0;
  if (bid < reserve || bid <= 0) return 0;
  if (!opponentCanFit) return 1;
  const ratio = bid / order.value;
  const z = (ratio - (opp.meanRatio + meanShift)) / opp.stdRatio;
  return clamp(opp.passRate + (1 - opp.passRate) * normalCdf(z), 0, 1);
}

export class SealedBidStrategy {
  private readonly config: StrategyConfig;

  constructor(config: Partial<StrategyConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /** Return the bid for this order; 0 means pass. Deterministic. */
  decideBid(state: AuctionState, order: Order): number {
    if (order.size > state.remainingCapacity || order.value <= 0) return 0;
    const reserve = order.reserve ?? this.config.reserveRatio * order.value;
    const budget = state.remainingBudget ?? Number.POSITIVE_INFINITY;

    const shadow = estimateShadowPrice(state, order, this.config);
    // Hard cap: winning above this price loses money once the
    // opportunity cost of the capacity is counted.
    const maxBid = Math.min(
      order.value - shadow * order.size - this.config.minMargin,
      budget,
    );
    const lo = Math.ceil(reserve);
    const hi = Math.floor(maxBid);
    if (hi < lo) return 0; // not selective enough to contest

    const opp = modelOpponent(state, this.config);
    const opponentCanFit = order.size <= state.opponentRemainingCapacity;

    // Capacity-pressure shift: an opponent whose remaining
    // capacity is scarce relative to remaining supply saves it for
    // high-density orders, so it bids softer on low-density ones
    // and harder on high-density ones than its average ratio.
    let meanShift = 0;
    if (opponentCanFit && state.history.length >= 3) {
      const densities = state.history.map(
        (h) => h.order.value / Math.max(1, h.order.size),
      );
      const densityMean = mean(densities);
      const densityStd = Math.max(
        1e-9,
        Math.sqrt(mean(densities.map((d) => (d - densityMean) ** 2))),
      );
      const densityZ =
        (order.value / Math.max(1, order.size) - densityMean) / densityStd;
      const roundsLeft = Math.max(1, state.totalRounds - state.round);
      const avgSize = mean(state.history.map((h) => h.order.size));
      const oppShare = clamp(
        state.opponentRemainingCapacity / (roundsLeft * avgSize),
        0,
        1,
      );
      meanShift = clamp(0.05 * densityZ * (1 - oppShare), -0.08, 0.08);
    }

    // Maximise expected surplus over a deterministic bid grid.
    // Surplus counts the opportunity cost of capacity, so a win
    // only registers as good if it beats the shadow price.
    const opportunityCost = shadow * order.size + this.config.minMargin;
    const candidates = new Set<number>();
    const step = Math.max(1, Math.floor((hi - lo) / 48));
    for (let b = lo; b <= hi; b += step) candidates.add(b);
    candidates.add(Math.max(lo, 1)); // smallest positive bid
    candidates.add(hi);
    const predicted = Math.round(opp.meanRatio * order.value) + 1;
    if (predicted >= lo && predicted <= hi) candidates.add(predicted);

    let bestBid = 0;
    let bestSurplus = 0;
    for (const bid of [...candidates].sort((a, b) => a - b)) {
      const p = winProbability(bid, order, opp, opponentCanFit, meanShift);
      const surplus = p * (order.value - bid - opportunityCost);
      if (surplus > bestSurplus + 1e-9) {
        bestSurplus = surplus;
        bestBid = bid;
      }
    }
    return bestBid; // 0 = pass: no bid has positive expected surplus
  }
}

/** Convenience one-shot wrapper around {@link SealedBidStrategy}. */
export function decideBid(
  state: AuctionState,
  order: Order,
  config: Partial<StrategyConfig> = {},
): number {
  return new SealedBidStrategy(config).decideBid(state, order);
}

/**
 * Flat-state adapter: bid(state) / resetMemory() / PARAMS.
 *
 * The arena may hand over a flat state instead of the
 * (AuctionState, Order) pair above, so fields are read
 * tolerantly: the order may be nested (order / currentOrder /
 * item / ...) or flat (value / size / reserve at top level),
 * capacity may be remainingCapacity or plain capacity, the
 * round may be round / turn / index / ..., and history entries
 * may be nested or flat. bid() returns the bid, or null to
 * pass. Between calls it remembers past orders (for the shadow
 * price and opponent model) when the state carries no history;
 * resetMemory() clears that, and a round that does not advance
 * also starts fresh, so independent calls do not pollute each
 * other. PARAMS is the live config bid() reads on every call.
 */
export const PARAMS: StrategyConfig = { ...DEFAULT_CONFIG };

type AnyRecord = Record<string, unknown>;

function isRecord(x: unknown): x is AnyRecord {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function asNumber(x: unknown): number | undefined {
  if (typeof x === "number" && Number.isFinite(x)) return x;
  if (typeof x === "string" && x.trim() !== "") {
    const n = Number(x);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/** First finite number among `names`, exact field names first. */
function pickNumber(
  containers: unknown[],
  names: string[],
): number | undefined {
  for (const name of names) {
    for (const c of containers) {
      if (isRecord(c)) {
        const n = asNumber(c[name]);
        if (n !== undefined) return n;
      }
    }
  }
  return undefined;
}

function pickValue(containers: unknown[], names: string[]): unknown {
  for (const name of names) {
    for (const c of containers) {
      if (isRecord(c) && c[name] !== undefined) return c[name];
    }
  }
  return undefined;
}

const VALUE_NAMES = [
  "value", "orderValue", "valuation", "worth", "reward",
  "payout", "revenue", "amount", "price",
];
const SIZE_NAMES = [
  "size", "orderSize", "volume", "quantity", "qty", "weight",
  "units", "space", "capacityNeeded", "requiredCapacity",
  "capacityCost", "footprint",
];
const RESERVE_NAMES = [
  "reserve", "reservePrice", "minBid", "minimumBid", "floor",
  "floorPrice", "startingPrice", "startPrice",
];

function orderContainers(state: AnyRecord, extra?: unknown): unknown[] {
  return [
    extra,
    state.order,
    state.currentOrder,
    state.current,
    state.item,
    state.lot,
    state.auction,
    state.thisRound,
    state,
  ];
}

function readOrder(state: AnyRecord, extra?: unknown): Order | null {
  const containers = orderContainers(state, extra);
  const value = pickNumber(containers, VALUE_NAMES);
  if (value === undefined || value <= 0) return null;
  const size = pickNumber(containers, SIZE_NAMES) ?? 1;
  if (size < 0) return null;
  let reserve = pickNumber(containers, RESERVE_NAMES);
  if (reserve === undefined) {
    const ratio = pickNumber(containers, [
      "reserveRatio", "minBidRatio", "floorRatio",
    ]);
    if (ratio !== undefined && ratio > 0 && ratio <= 1) {
      reserve = ratio * value;
    }
    // No reserve anywhere: leave undefined and let the strategy
    // apply PARAMS.reserveRatio, as decideBid already does.
  }
  const id = pickNumber(containers, ["id", "orderId"]) ?? 0;
  return reserve === undefined
    ? { id, value, size }
    : { id, value, size, reserve };
}

function readHistory(raw: unknown): HistoryEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const entries: HistoryEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const containers = orderContainers(item);
    const value = pickNumber(containers, VALUE_NAMES);
    if (value === undefined || value <= 0) continue;
    const size = pickNumber(containers, SIZE_NAMES) ?? 1;
    const reserve = pickNumber(containers, RESERVE_NAMES);
    const order: Order =
      reserve === undefined
        ? { id: entries.length, value, size }
        : { id: entries.length, value, size, reserve };
    const myBid =
      pickNumber([item], ["myBid", "ourBid", "bid", "my_bid"]) ?? 0;
    const opponentBid = pickNumber([item], [
      "opponentBid", "oppBid", "rivalBid", "otherBid", "opponent_bid",
    ]);
    let won = pickValue([item], ["won", "win", "iWon", "isWinner"]);
    if (typeof won !== "boolean") {
      const winner = pickValue([item], ["winner", "result", "outcome"]);
      won =
        winner === "me" || winner === "self" || winner === "won" ||
        winner === "win";
    }
    entries.push(
      opponentBid === undefined
        ? { order, myBid, won }
        : { order, myBid, opponentBid, won },
    );
  }
  return entries;
}

interface BidMemory {
  lastRound: number | null;
  lastOrder: Order | null;
  lastBid: number;
  lastCapacity: number | undefined;
  lastParamsKey: string;
  lastAppendedRound: number;
  observations: HistoryEntry[];
}

function freshMemory(): BidMemory {
  return {
    lastRound: null,
    lastOrder: null,
    lastBid: 0,
    lastCapacity: undefined,
    lastParamsKey: "",
    lastAppendedRound: -1,
    observations: [],
  };
}

let bidMemory: BidMemory = freshMemory();

/** Clear everything bid() remembered from earlier calls. */
export function resetMemory(): void {
  bidMemory = freshMemory();
}

function liveConfig(): StrategyConfig {
  const config = { ...DEFAULT_CONFIG };
  for (const key of Object.keys(DEFAULT_CONFIG) as (keyof StrategyConfig)[]) {
    const n = asNumber(PARAMS[key]);
    if (n !== undefined) config[key] = n;
  }
  return config;
}

/**
 * Cap-order form: order { size, priceCap } caps the bid per
 * unit, order { size, totalPriceCap } caps the bid for the
 * whole order, and the returned bid is in the same units as
 * the cap that was given (priceCap form -> per-unit bid,
 * totalPriceCap form -> whole-order bid). State fields read:
 * myCapacity, opponentCapacity, round, ordersLeft, seat.
 *
 * Rules: myCapacity < size -> null (pass). On the last order
 * (ordersLeft = 1) bid the cap itself, which lies in
 * (3, priceCap] whenever priceCap > 3. With opponentCapacity
 * = 0 near the end (ordersLeft <= 5) also bid the cap itself:
 * priceCap / totalPriceCap exactly as given, never rescaled
 * by size. Otherwise shade below the cap to stay competitive
 * while keeping the per-unit bid above the unit cost of 3;
 * an opponent who cannot fit the order cannot contest it, so
 * the full cap is charged. Returns undefined when the state
 * carries no cap order, so bid() falls through to the
 * value-based strategy below.
 */
function bidCapOrder(
  state: AnyRecord,
  maybeOrder?: unknown,
): number | null | undefined {
  const containers = orderContainers(state, maybeOrder);
  const priceCap = pickNumber(containers, [
    "priceCap", "unitPriceCap", "maxUnitPrice", "price_cap",
  ]);
  const totalPriceCap = pickNumber(containers, [
    "totalPriceCap", "totalCap", "maxTotalPrice", "total_price_cap",
  ]);
  if (priceCap === undefined && totalPriceCap === undefined) {
    return undefined;
  }
  const size = pickNumber(containers, SIZE_NAMES) ?? 1;
  if (size <= 0) return null;
  // The cap exactly as given, in the units the bid must use.
  const cap = priceCap ?? (totalPriceCap as number);
  if (cap <= 0) return null;
  const unitCap = priceCap ?? (totalPriceCap as number) / size;

  const me = [state.me, state.self, state.player, state.my, state.myState];
  const myCapacity =
    pickNumber([state, ...me], [
      "myCapacity", "remainingCapacity", "capacityRemaining",
      "myRemainingCapacity", "capacityLeft", "availableCapacity",
      "freeCapacity", "remainingCap", "capRemaining",
    ]) ??
    pickNumber(me, ["capacity", "remaining"]) ??
    pickNumber([state], ["capacity", "cap"]);
  if (myCapacity !== undefined && myCapacity < size) return null;

  const oppRecord = pickValue([state], [
    "opponent", "opp", "rival", "other", "opponentState",
  ]);
  const opponentCapacity =
    pickNumber([state], [
      "opponentCapacity", "opponentRemainingCapacity",
      "oppRemainingCapacity", "opponentCapacityLeft",
      "rivalRemainingCapacity", "oppCapacity",
    ]) ??
    pickNumber([oppRecord], [
      "remainingCapacity", "capacityRemaining", "capacityLeft",
      "capacity", "remaining",
    ]);

  let ordersLeft = pickNumber([state], [
    "ordersLeft", "ordersRemaining", "remainingOrders",
    "roundsLeft", "remainingRounds",
  ]);
  if (ordersLeft === undefined) {
    const round = pickNumber([state], [
      "round", "roundIndex", "currentRound", "turn", "index",
      "step", "roundNumber", "current_round",
    ]);
    if (round !== undefined) {
      const total =
        pickNumber([state], [
          "totalRounds", "total_rounds", "totalOrders",
          "numRounds", "rounds", "maxRounds", "horizon",
        ]) ?? 30;
      ordersLeft = clamp(total - Math.floor(round), 1, total);
    }
  }
  // seat is part of the state but does not change the cap rules.
  void pickNumber([state], ["seat"]);

  const lastOrder = ordersLeft !== undefined && ordersLeft <= 1;
  const nearEnd = ordersLeft !== undefined && ordersLeft <= 5;
  if (lastOrder) return cap; // in (3, priceCap] when priceCap > 3
  if (opponentCapacity === 0 && nearEnd) return cap;
  if (opponentCapacity !== undefined && opponentCapacity < size) {
    return cap; // uncontested: charge the full cap
  }
  if (unitCap <= 3) return null; // no margin over the unit cost
  // Selectivity: with many orders left, scarce capacity and a
  // thin margin, save the capacity for a better-priced order.
  if (
    ordersLeft !== undefined &&
    ordersLeft >= 15 &&
    myCapacity !== undefined &&
    myCapacity < ordersLeft * size * 0.5 &&
    unitCap <= 4.5
  ) {
    return null;
  }
  const marginShare =
    ordersLeft === undefined ? 0.7
    : ordersLeft <= 5 ? 0.9
    : ordersLeft <= 10 ? 0.8
    : 0.65;
  const unitBid = Math.min(
    unitCap,
    3 + marginShare * (unitCap - 3),
  );
  return priceCap !== undefined ? unitBid : unitBid * size;
}

/**
 * Bid for the current order in a (possibly flat) arena state.
 * Returns a positive bid, or null to pass. Cap orders
 * (order { size, priceCap } / { size, totalPriceCap }) are
 * handled by bidCapOrder above. Otherwise tolerantly reads
 * value/size/reserve, capacity/remainingCapacity, round/turn,
 * totalRounds, budget/cash, opponent capacity and history
 * under their common names, nested or flat.
 */
export function bid(state: unknown, maybeOrder?: unknown): number | null {
  if (!isRecord(state)) return null;
  const capBid = bidCapOrder(state, maybeOrder);
  if (capBid !== undefined) return capBid;
  const order = readOrder(state, maybeOrder);
  if (order === null) return null;

  const me = [state.me, state.self, state.player, state.my, state.myState];
  const remainingCapacity =
    pickNumber([state, ...me], [
      "remainingCapacity", "capacityRemaining", "myRemainingCapacity",
      "remaining_capacity", "capacityLeft", "availableCapacity",
      "freeCapacity", "remainingCap", "capRemaining",
    ]) ??
    pickNumber(me, ["remainingCapacity", "capacity", "remaining"]) ??
    // Simplified states carry only `capacity`: that is what is left.
    pickNumber([state], ["capacity", "myCapacity", "cap"]) ??
    Math.max(order.size, order.size * 10);
  const totalCapacity =
    pickNumber([state, ...me], ["totalCapacity", "maxCapacity"]) ??
    pickNumber([state], ["capacity", "myCapacity", "cap"]) ??
    remainingCapacity;
  const oppRecord = pickValue([state], [
    "opponent", "opp", "rival", "other", "opponentState",
  ]);
  const opponentRemainingCapacity =
    pickNumber([state], [
      "opponentRemainingCapacity", "oppRemainingCapacity",
      "opponentCapacityLeft", "opponent_remaining_capacity",
      "rivalRemainingCapacity", "opponentCapacity", "oppCapacity",
    ]) ??
    pickNumber([oppRecord], [
      "remainingCapacity", "capacityRemaining", "capacityLeft",
      "capacity", "remaining",
    ]) ??
    remainingCapacity;
  const opponentCapacity =
    pickNumber([state], ["opponentTotalCapacity", "oppTotalCapacity"]) ??
    opponentRemainingCapacity;
  const budget = pickNumber([state, ...me], [
    "remainingBudget", "budget", "cash", "money", "balance",
    "funds", "remainingCash", "availableBudget",
  ]);

  const rawHistory = pickValue([state], [
    "history", "pastRounds", "previousRounds", "historyEntries",
    "past", "previous", "log", "observations",
  ]);
  const providedHistory = readHistory(rawHistory);

  const roundRaw = pickNumber([state], [
    "round", "roundIndex", "currentRound", "turn", "index",
    "step", "roundNumber", "current_round",
  ]);
  const totalRaw = pickNumber([state], [
    "totalRounds", "total_rounds", "totalOrders", "numRounds",
    "rounds", "maxRounds", "horizon", "totalRoundCount",
  ]);

  const config = liveConfig();
  const paramsKey = JSON.stringify(config);

  // Identical repeat call (same round/order/capacity/params):
  // answer from memory so repeated calls stay deterministic.
  const sameOrder =
    bidMemory.lastOrder !== null &&
    bidMemory.lastOrder.value === order.value &&
    bidMemory.lastOrder.size === order.size &&
    bidMemory.lastOrder.reserve === order.reserve;
  if (
    sameOrder &&
    bidMemory.lastCapacity === remainingCapacity &&
    bidMemory.lastParamsKey === paramsKey &&
    (roundRaw === undefined || roundRaw === bidMemory.lastRound)
  ) {
    return bidMemory.lastBid > 0 ? bidMemory.lastBid : null;
  }

  let round: number;
  if (roundRaw !== undefined) {
    round = Math.max(0, Math.floor(roundRaw));
    // 1-based final round (round == totalRounds) is the last one.
    if (totalRaw !== undefined && round === totalRaw && round > 0) {
      round = totalRaw - 1;
    }
  } else if (providedHistory !== null) {
    round = providedHistory.length;
  } else {
    round = bidMemory.lastRound === null ? 0 : bidMemory.lastRound + 1;
  }
  const totalRounds = Math.max(
    totalRaw ?? 30,
    round + 1,
    (providedHistory?.length ?? bidMemory.observations.length) + 1,
  );

  let history: HistoryEntry[];
  if (providedHistory !== null) {
    history = providedHistory;
    bidMemory.observations = [...providedHistory];
  } else {
    if (bidMemory.lastRound !== null && round <= bidMemory.lastRound) {
      resetMemory(); // round went backwards: a new match/scenario
    } else if (
      bidMemory.lastOrder !== null &&
      bidMemory.lastRound !== null &&
      round > bidMemory.lastRound &&
      bidMemory.lastAppendedRound < bidMemory.lastRound
    ) {
      // Remember the previous order; infer whether we won it
      // from the capacity drop (or an explicit lastWon field),
      // and take a revealed opponent bid if the state has one.
      const lastWon = pickValue([state], [
        "lastWon", "wonLastRound", "previousWon", "lastRoundWon",
      ]);
      const drop =
        bidMemory.lastCapacity === undefined
          ? 0
          : bidMemory.lastCapacity - remainingCapacity;
      const won =
        typeof lastWon === "boolean"
          ? lastWon
          : bidMemory.lastOrder.size > 0 &&
            drop >= bidMemory.lastOrder.size - 1e-9;
      const opponentBid = pickNumber([state], [
        "lastOpponentBid", "opponentLastBid", "previousOpponentBid",
        "prevOpponentBid", "lastOppBid", "opponentPreviousBid",
        "opponentBid", "oppBid",
      ]);
      bidMemory.observations.push(
        opponentBid === undefined
          ? { order: bidMemory.lastOrder, myBid: bidMemory.lastBid, won }
          : {
              order: bidMemory.lastOrder,
              myBid: bidMemory.lastBid,
              opponentBid,
              won,
            },
      );
      bidMemory.lastAppendedRound = bidMemory.lastRound;
    }
    history = bidMemory.observations;
  }

  const auctionState: AuctionState = {
    round,
    totalRounds,
    remainingCapacity,
    capacity: Math.max(totalCapacity, remainingCapacity),
    opponentRemainingCapacity,
    opponentCapacity: Math.max(
      opponentCapacity,
      opponentRemainingCapacity,
    ),
    history,
    ...(budget === undefined ? {} : { remainingBudget: budget }),
  };

  let result = new SealedBidStrategy(config).decideBid(auctionState, order);
  if (
    result === 0 &&
    order.value < 2 &&
    order.size <= remainingCapacity &&
    (order.reserve === undefined || order.reserve < order.value)
  ) {
    // Sub-unit values fall through the integer bid grid; a
    // fractional bid still beats passing on a free order.
    result = Math.max(order.reserve ?? 0, order.value / 2);
    if (result >= order.value) result = order.value * 0.95;
  }
  if (!Number.isFinite(result) || result <= 0 || result > order.value) {
    result = 0;
  }

  bidMemory.lastRound = roundRaw === undefined ? round : roundRaw;
  bidMemory.lastOrder = order;
  bidMemory.lastBid = result;
  bidMemory.lastCapacity = remainingCapacity;
  bidMemory.lastParamsKey = paramsKey;
  return result > 0 ? result : null;
}
