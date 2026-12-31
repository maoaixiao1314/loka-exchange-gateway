// Pricing, the daily uniform-price batch, and pool limits.
//
// Pure computation: no database, no clock, no model calls. Prices come from
// quote() alone. A risk monitor (see risk.mjs) can only set haltPool to true;
// nothing in this file lets it change a price.
//
// Units: money and face value are integer cents (1 unit = the right to receive
// USD 1 = 100 face cents). Prices are integers in 1/10000 USD (9044 = 0.9044 per
// USD 1 of face value). Rates are basis points.

export const POOL = 'pool';
export const PRICE_ONE = 10_000;

/** Default parameters. Callers may pass their own rules object. */
export const DEFAULT_RULES = Object.freeze({
  trustMaxE4: 9_900, // q is capped at 0.99
  trustUpE4: 20, // +0.002 for each on-time month
  trustDownE4: 100, // -0.01 for each missed month
  buyCapE4: 9_000, // the pool never bids above 0.90
  dailyBuyBps: 100, // daily purchases <= 1% of the unpaid amount
  inventoryBps: 2_500, // inventory <= 25% of the pool and of the unpaid amount
  cashFloorBps: 1_000, // keep at least 10% in cash
  lossStopBps: 1_200, // stop buying after a 12% loss
  holdbackBps: 1_500, // hold back 15% of the pool's payment
  holdbackDays: 45,
  quietDays: 5, // sell only during the 5 days before reconciliation
  minReconciliations: 3, // on-time reconciliations needed before opening
  revenueWindowDays: 30,
  minRevenueReadings: 27, // of the 30 days; today's reading is always required
});

const mulDiv = (a, b, d) => Number((BigInt(a) * BigInt(b)) / BigInt(d));
const mulDivUp = (a, b, d) => Number((BigInt(a) * BigInt(b) + BigInt(d) - 1n) / BigInt(d));
const bps = (amount, rate) => mulDiv(amount, rate, 10_000);

/** 30-day revenue in cents. The last entry is today; use null for a missing day. Returns null when there are too few readings. */
export function monthlyRevenue(daily, rules = DEFAULT_RULES) {
  const last = daily.slice(-rules.revenueWindowDays);
  if (last.length < rules.revenueWindowDays || last.at(-1) == null) return null;
  const read = last.filter((x) => x != null);
  if (read.length < rules.minRevenueReadings) return null;
  return (read.reduce((a, b) => a + b, 0) / read.length) * rules.revenueWindowDays;
}

/** P = q^t, where t = unpaid amount / monthly repayment. Bid = ask squared, capped. Returns null when no price can be computed. */
export function quote({ unpaid, monthRevenue, shareBps, trustE4 }, rules = DEFAULT_RULES) {
  const monthlyPayment = (monthRevenue * shareBps) / 10_000;
  if (!(monthlyPayment > 0) || !(unpaid > 0) || !(trustE4 > 0)) return null;
  const months = unpaid / monthlyPayment;
  const raw = Math.pow(trustE4 / 10_000, months);
  // Round in the pool's favour; 1e-7 only absorbs floating-point error.
  const sell = Math.ceil(raw * PRICE_ONE - 1e-7);
  const buy = Math.min(Math.floor(raw * raw * PRICE_ONE + 1e-7), rules.buyCapE4);
  return { months, sell, buy };
}

export function nextTrust(trustE4, onTime, rules = DEFAULT_RULES) {
  return onTime ? Math.min(trustE4 + rules.trustUpE4, rules.trustMaxE4) : trustE4 - rules.trustDownE4;
}

/**
 * Uniform-price auction: maximise volume, then take the middle of the feasible range.
 * floor / cap are the pool's executable bid / ask today, so participants never trade
 * with each other at a worse price than the pool offers.
 * Equal limits are filled in the order received.
 */
export function clearAuction(orders, floor = null, cap = null) {
  const pick = (side, dir) =>
    orders
      .map((o, i) => ({ i, side: o.side, limit: o.limit, left: o.face }))
      .filter((o) => o.side === side && o.left > 0)
      .sort((a, b) => dir * (a.limit - b.limit) || a.i - b.i);
  const sells = pick('sell', 1);
  const buys = pick('buy', -1);
  if (!sells.length || !buys.length) return { price: null, fills: [] };

  const sum = (list) => list.reduce((n, o) => n + o.left, 0);
  const volume = (p) => Math.min(sum(sells.filter((o) => o.limit <= p)), sum(buys.filter((o) => o.limit >= p)));
  const points = [...new Set([...sells, ...buys].map((o) => o.limit).concat(floor ?? [], cap ?? []))]
    .filter((p) => (floor == null || p >= floor) && (cap == null || p <= cap))
    .sort((a, b) => a - b)
    .map((p) => ({ p, v: volume(p) }));
  const best = Math.max(0, ...points.map((x) => x.v));
  if (best === 0) return { price: null, fills: [] };
  const good = points.filter((x) => x.v === best).map((x) => x.p);
  // Every price between the lowest and highest feasible point clears the same volume; split the gain evenly.
  const price = Math.floor((good[0] + good.at(-1)) / 2);

  const s = sells.filter((o) => o.limit <= price);
  const b = buys.filter((o) => o.limit >= price);
  const fills = [];
  for (let i = 0, j = 0; i < s.length && j < b.length; ) {
    const face = Math.min(s[i].left, b[j].left);
    fills.push({ sell: s[i].i, buy: b[j].i, face });
    s[i].left -= face;
    b[j].left -= face;
    if (s[i].left === 0) i += 1;
    if (b[j].left === 0) j += 1;
  }
  return { price, fills };
}

/** Pool net asset value: inventory at the bid, excluding money held back from sellers. */
export function poolNav(state, buy) {
  const pool = state.accounts[POOL];
  return pool.cash - state.held + mulDiv(pool.face, buy, PRICE_ONE);
}

/** First-loss capital absorbs losses before the anchor buyer does. */
export function splitLoss(nav, poolSize, firstLoss) {
  const loss = Math.max(0, poolSize - nav);
  const junior = Math.min(loss, firstLoss);
  return { loss, first_loss: junior, anchor: loss - junior };
}

/**
 * Decide one day. Returns decisions without changing state; use applyTrades() to book them.
 *
 * state:  { unpaid, shareBps, trustE4, poolSize, held, cost, accounts: { [key]: { cash, face } } }
 * orders: [{ id, who, side: 'buy' | 'sell', face, limit }], oldest first
 * input:  { monthRevenue, daysToMaturity, daysToReconcile, haltPool, late }
 */
export function decideDay(state, orders, input, rules = DEFAULT_RULES) {
  const result = {
    months: null, sell: null, buy: null, matchPrice: null, nav: null, room: 0, reasons: [], trades: [],
    offered: orders.reduce((n, o) => n + (o.side === 'sell' ? o.face : 0), 0),
    matched: 0, poolBought: 0, poolSold: 0,
  };
  const stop = (code) => result.reasons.push(code);
  if (input.late) {
    stop('company_late');
    return result;
  }

  // 1. Price
  const priced = input.monthRevenue == null ? null : quote({ ...state, monthRevenue: input.monthRevenue }, rules);
  let canBuy = Boolean(priced) && priced.buy > 0; // the bid approaches 0 at very low revenue
  let canSell = Boolean(priced);
  if (!priced) stop('revenue_unavailable');
  else {
    Object.assign(result, priced, { nav: poolNav(state, priced.buy) });
    if (priced.months > input.daysToMaturity / 30) {
      canBuy = canSell = false;
      stop('cannot_repay_before_maturity');
    }
  }

  // 2. Halts and limits
  if (input.haltPool) {
    canBuy = canSell = false;
    stop('risk_halt');
  }
  if (canBuy && input.pendingExit) {
    canBuy = false;
    stop('lp_redemptions_pending');
  }
  if (canBuy && input.daysToReconcile <= rules.quietDays) {
    canBuy = false;
    stop('quiet_period');
  }
  if (canBuy && result.nav <= bps(state.poolSize, 10_000 - rules.lossStopBps)) {
    canBuy = false;
    stop('loss_stop');
  }
  const pool = state.accounts[POOL];
  if (canBuy) {
    const freeCash = pool.cash - state.held - mulDivUp(state.openingSize ?? state.poolSize, rules.cashFloorBps, 10_000);
    const costRoom = bps(state.poolSize, rules.inventoryBps) - state.cost;
    result.room = Math.max(0, Math.min(
      bps(state.unpaid, rules.dailyBuyBps),
      bps(state.unpaid, rules.inventoryBps) - pool.face,
      mulDiv(Math.max(0, Math.min(freeCash, costRoom)), PRICE_ONE, priced.buy)
    ));
    if (result.room === 0) stop('limit_reached');
  }
  let room = result.room;
  let stock = canSell ? pool.face : 0;

  // 3. Clamp orders to what each account actually holds
  const usedFace = {};
  const usedCash = {};
  const live = [];
  for (const o of orders) {
    const acct = state.accounts[o.who];
    if (!acct || o.who === POOL || !(o.face > 0) || !(o.limit > 0 && o.limit <= PRICE_ONE)) continue;
    let face;
    if (o.side === 'sell') {
      face = Math.min(o.face, acct.face - (usedFace[o.who] ?? 0));
      usedFace[o.who] = (usedFace[o.who] ?? 0) + Math.max(0, face);
    } else {
      face = Math.min(o.face, mulDiv(Math.max(0, acct.cash - (usedCash[o.who] ?? 0)), PRICE_ONE, o.limit));
      usedCash[o.who] = (usedCash[o.who] ?? 0) + mulDivUp(face, o.limit, PRICE_ONE);
    }
    if (face > 0) live.push({ ...o, face });
  }

  const trade = (seller, buyer, face, price) => {
    // Round down when the pool pays and up when it is paid, so rounding cannot drain it.
    const cash = (seller.who === POOL ? mulDivUp : mulDiv)(face, price, PRICE_ONE);
    result.trades.push({
      seller: seller.who, buyer: buyer.who, face, price, cash,
      holdback: buyer.who === POOL ? bps(cash, rules.holdbackBps) : 0,
      sellOrder: seller.id ?? null, buyOrder: buyer.id ?? null,
    });
  };

  // 4. Match participants first
  const auction = clearAuction(live, room > 0 ? priced.buy : null, stock > 0 ? priced.sell : null);
  result.matchPrice = auction.price;
  for (const f of auction.fills) {
    const seller = live[f.sell];
    const buyer = live[f.buy];
    seller.face -= f.face;
    buyer.face -= f.face;
    if (seller.who === buyer.who) continue; // no self-trades
    trade(seller, buyer, f.face, auction.price);
    result.matched += f.face;
  }

  // 5. The pool takes the remainder
  const pooled = { who: POOL };
  for (const o of live.filter((x) => x.side === 'sell').sort((a, b) => a.limit - b.limit)) {
    const face = Math.min(o.face, room);
    if (face > 0 && o.limit <= priced.buy) {
      trade(o, pooled, face, priced.buy);
      room -= face;
      result.poolBought += face;
    }
  }
  for (const o of live.filter((x) => x.side === 'buy').sort((a, b) => b.limit - a.limit)) {
    const face = Math.min(o.face, stock);
    if (face > 0 && o.limit >= priced.sell) {
      trade(pooled, o, face, priced.sell);
      stock -= face;
      result.poolSold += face;
    }
  }
  return result;
}

const copy = (state) => ({
  ...state,
  accounts: Object.fromEntries(Object.entries(state.accounts).map(([k, a]) => [k, { ...a }])),
});

/** Book trades and return a new state. Throws instead of creating a negative balance. */
export function applyTrades(state, trades) {
  const next = copy(state);
  for (const t of trades) {
    const seller = next.accounts[t.seller];
    const buyer = next.accounts[t.buyer];
    if (seller.face < t.face || buyer.cash < t.cash) throw new Error('Insufficient units or cash');
    if (t.seller === POOL) next.cost -= mulDiv(next.cost, t.face, seller.face);
    if (t.buyer === POOL) next.cost += t.cash;
    seller.face -= t.face;
    buyer.face += t.face;
    buyer.cash -= t.cash - t.holdback; // the holdback stays in the pool account
    seller.cash += t.cash - t.holdback;
    next.held += t.holdback;
  }
  return next;
}

/** Distribute a repayment pro rata to all holders, including the pool, and retire the same face value. */
export function distribute(state, amount) {
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > state.unpaid) throw new Error('Invalid repayment amount');
  const next = copy(state);
  const holders = Object.entries(next.accounts)
    .filter(([, a]) => a.face > 0)
    .sort(([ka, a], [kb, b]) => b.face - a.face || (ka < kb ? -1 : 1));
  let left = amount;
  const parts = holders.map(([key, a]) => {
    const part = mulDiv(a.face, amount, state.unpaid);
    left -= part;
    return { key, part };
  });
  // Hand out the remaining cents (fewer than the number of holders), largest holder first.
  for (const p of parts) {
    if (left === 0) break;
    if (p.part < next.accounts[p.key].face) {
      p.part += 1;
      left -= 1;
    }
  }
  for (const { key, part } of parts) {
    const a = next.accounts[key];
    if (key === POOL) next.cost -= mulDiv(next.cost, part, a.face);
    a.cash += part;
    a.face -= part;
  }
  next.unpaid -= amount;
  return { state: next, parts: parts.filter((p) => p.part > 0) };
}
