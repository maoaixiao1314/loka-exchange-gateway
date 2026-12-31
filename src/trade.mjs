// Translates between the page (assets, dollars, price per $1,000 of face value) and
// the engine (markets, cents, 1/10000 prices).
import { HttpError } from './errors.mjs';

export const ROUND_PREFIX = 'loka-exchange:';
const READER = 'exchange-gateway';
const SLIPPAGE_BPS = 200; // a "market" order may move at most 2% from the last engine price
const GRANT_TTL_SECONDS = 600;
const bad = (code, message) => new HttpError(400, code, message);

const reserve = (o) => Math.ceil((o.face_cents * o.limit_e4) / 10_000);

/** What the account can still commit after its open orders. */
export function available(my) {
  const open = my.orders.filter((o) => o.status === 'open');
  return {
    cash: my.cash_cents - open.filter((o) => o.side === 'buy').reduce((n, o) => n + reserve(o), 0),
    face: my.face_cents - open.filter((o) => o.side === 'sell').reduce((n, o) => n + o.face_cents, 0),
  };
}

/** Protective limit for a market order, based on the last daily price. */
export function marketLimit(side, run, face, cash) {
  const price = side === 'buy' ? run?.sell_e4 : run?.buy_e4;
  if (!price) throw new HttpError(409, 'NO_PRICE', 'There is no current engine price.');
  if (side === 'sell') return Math.max(1, Math.floor((price * (10_000 - SLIPPAGE_BPS)) / 10_000));
  const limit = Math.min(10_000, Math.ceil((price * (10_000 + SLIPPAGE_BPS)) / 10_000));
  // Use less slippage rather than reject an order the account can afford at today's price.
  const affordable = Math.floor((cash * 10_000) / face);
  return affordable >= price ? Math.min(limit, affordable) : limit;
}

export function createTrade({ engine, store, beforeAccount = async () => {} }) {
  const closedOrders = new Map(); // settled orders never change

  async function listed() {
    const { markets } = await engine.get('trader', READER, '/v1/markets');
    return markets.filter((m) => m.round_id.startsWith(ROUND_PREFIX))
      .map((m) => ({ ...m, asset_id: m.round_id.slice(ROUND_PREFIX.length) }));
  }

  async function marketFor(assetId) {
    const market = (await listed()).find((m) => m.asset_id === assetId);
    if (!market) throw new HttpError(404, 'ASSET_NOT_LISTED', 'This company is not on the trading engine.');
    return market;
  }

  const view = (userId, marketId) => engine.get('trader', userId, `/v1/markets/${marketId}`);

  function publicMarket(assetId, v) {
    const run = v.runs[0];
    return {
      asset_id: assetId,
      name: v.market.name,
      status: v.market.status,
      pool_halted: Boolean(v.halt), // the pool stops, but users can still trade with each other
      day: run?.day ?? null,
      ask_e4: run?.sell_e4 ?? null,
      bid_e4: run?.buy_e4 ?? null,
      months_to_repay: run?.months_to_repay ?? null,
      month_revenue_cents: run?.month_revenue_cents ?? null,
      trust_e4: v.market.trust_e4,
      pool: v.market.pool_size_cents ? { size_cents: v.market.pool_size_cents, first_loss_cents: v.market.first_loss_cents, value_cents: v.pool.current_nav_cents ?? null } : null,
    };
  }

  /** One company with its last 60 matching days, oldest first. There is one price a day, so nothing finer exists. */
  async function history(assetId) {
    const market = await marketFor(assetId);
    const v = await view(READER, market.id);
    return {
      market: publicMarket(assetId, v),
      days: v.runs.map((r) => ({
        day: r.day, ask_e4: r.sell_e4, bid_e4: r.buy_e4, match_e4: r.match_e4, month_revenue_cents: r.month_revenue_cents,
        // Face value traded: between users, and by the pool.
        users_cents: r.matched_cents, pool_bought_cents: r.pool_bought_cents, pool_sold_cents: r.pool_sold_cents, pool_value_cents: r.pool_nav_cents,
      })).reverse(),
    };
  }

  async function markets() {
    const rows = await listed();
    return Promise.all(rows.map(async (m) => publicMarket(m.asset_id, await view(READER, m.id))));
  }

  async function details(userId, order) {
    if (closedOrders.has(order.id)) return closedOrders.get(order.id);
    const { order: d } = await engine.get('trader', userId, `/v1/orders/${order.id}`);
    const extra = { fills: d.fills, by_twin: Boolean(d.twin_id) };
    if (d.status !== 'open') {
      if (closedOrders.size > 5000) closedOrders.clear();
      closedOrders.set(order.id, extra);
    }
    return extra;
  }

  async function portfolio(userId) {
    const rows = await listed();
    await beforeAccount(userId, rows);
    const parts = await Promise.all(rows.map(async (m) => {
      const v = await view(userId, m.id);
      const left = available(v.my);
      const orders = await Promise.all(v.my.orders.map(async (o) => ({
        id: o.id, asset_id: m.asset_id, asset_name: v.market.name, side: o.side, status: o.status,
        face_cents: o.face_cents, filled_cents: o.filled_face_cents, limit_e4: o.limit_e4,
        run_day: o.run_day, created_at: o.created_at, ...(await details(userId, o)),
      })));
      return {
        market: {
          ...publicMarket(m.asset_id, v),
          cash_cents: v.my.cash_cents, available_cash_cents: left.cash,
          face_cents: v.my.face_cents, available_face_cents: left.face,
          held_back_cents: v.my.holdbacks.reduce((n, h) => n + h.amount_cents, 0),
        },
        orders,
      };
    }));
    return {
      markets: parts.map((p) => p.market),
      orders: parts.flatMap((p) => p.orders).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
    };
  }

  /** Checks an order request and fixes its price limit. Nothing is written to the engine. */
  async function quote(userId, input) {
    const { asset_id: assetId, side, face_usd: face, limit_per_1000: limit = null } = input;
    if (!['buy', 'sell'].includes(side)) throw bad('INVALID_SIDE');
    if (!Number.isInteger(face) || face < 1 || face > 10_000_000) throw bad('INVALID_AMOUNT', 'Enter a whole dollar amount.');
    if (limit !== null && !(Number.isFinite(limit) && limit >= 1 && limit <= 1000)) throw bad('INVALID_LIMIT');
    const market = await marketFor(assetId);
    await beforeAccount(userId, [market]);
    const v = await view(userId, market.id);
    const cents = face * 100;
    return {
      market_id: market.id, asset_id: assetId, asset_name: v.market.name, side, face_cents: cents,
      limit_e4: limit === null ? marketLimit(side, v.runs[0], cents, available(v.my).cash) : Math.round(limit * 10),
      // The engine's prices this order was checked against; a limit order may be placed without one.
      ask_e4: v.runs[0]?.sell_e4 ?? null, bid_e4: v.runs[0]?.buy_e4 ?? null, pool_halted: Boolean(v.halt),
    };
  }

  const grantBody = (q, twinId, key) => ({ side: q.side, face_cents: q.face_cents, limit_e4: q.limit_e4, client_key: key, twin_id: twinId, ttl_seconds: GRANT_TTL_SECONDS });
  const UNCERTAIN = () => new HttpError(503, 'ORDER_UNCONFIRMED', 'The engine did not confirm this order yet.');

  /**
   * Records a single-use approval, then has the Twin execute exactly that approval.
   * Throws ORDER_UNCONFIRMED only when the order may exist; any other error means it does not.
   */
  async function submitAsTwin(userId, twinId, q, key) {
    const path = `/v1/markets/${q.market_id}/twin-grants`;
    const { grant } = await engine.post('trader', userId, path, grantBody(q, twinId, key));
    try {
      return (await engine.post('twin', twinId, `${path}/${grant.id}/execute`)).order;
    } catch (err) {
      const order = await settleGrant(userId, twinId, q, key);
      if (order) return order;
      throw err;
    }
  }

  /** Finds out what became of an approval, and makes sure an unused one can never be used. Returns the order or null. */
  async function settleGrant(userId, twinId, q, key) {
    const path = `/v1/markets/${q.market_id}/twin-grants`;
    let grant;
    try {
      ({ grant } = await engine.post('trader', userId, path, grantBody(q, twinId, key))); // the same key returns the recorded approval
    } catch (err) {
      if (err.status === 503) throw UNCERTAIN();
      return null;
    }
    if (!grant.order_id) {
      try {
        await engine.post('trader', userId, `${path}/${grant.id}/revoke`);
        return null;
      } catch (err) {
        if (err.code !== 'ALREADY_SUBMITTED') throw UNCERTAIN();
      }
    }
    try {
      return (await engine.post('twin', twinId, `${path}/${grant.id}/execute`)).order; // a used approval only returns its order
    } catch {
      throw UNCERTAIN();
    }
  }

  /** An order the user places on the exchange page: directly, or through their Twin. */
  async function placeOrder(userId, input) {
    const { client_key: key, via = 'user' } = input;
    if (!['user', 'twin'].includes(via)) throw bad('INVALID_VIA');
    if (typeof key !== 'string' || !/^[\w-]{8,64}$/.test(key)) throw bad('INVALID_CLIENT_KEY');
    const twin = via === 'twin' ? store.twin(userId) : null;
    if (via === 'twin' && !twin) throw new HttpError(409, 'TWIN_REQUIRED', 'Register your Twin first.');
    const q = await quote(userId, input);
    if (twin) return { order: await submitAsTwin(userId, twin.twin_id, q, key), by_twin: true };
    const { order } = await engine.post('trader', userId, `/v1/markets/${q.market_id}/orders`, { side: q.side, face_cents: q.face_cents, limit_e4: q.limit_e4, client_key: key });
    return { order, by_twin: false };
  }

  async function cancel(userId, orderId) {
    return engine.post('trader', userId, `/v1/orders/${orderId}/cancel`);
  }

  return { markets, history, portfolio, quote, placeOrder, submitAsTwin, settleGrant, cancel, listed };
}
