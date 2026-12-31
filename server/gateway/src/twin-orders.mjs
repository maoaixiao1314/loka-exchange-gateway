// Orders the user's LokaChat Twin asks for. Each one waits for the user's confirmation, unless the user has
// turned on automatic trading on the exchange page and the order is inside every limit they set there.
import { randomUUID } from 'node:crypto';
import { HttpError } from './errors.mjs';

const PROPOSAL_TTL_MS = 24 * 3600_000;
const MAX_PENDING = 20;
const MAX_AUTO_DAYS = 30;
const DAY = 86_400_000;
const bad = (code, message) => new HttpError(400, code, message);
const wholeUsd = (v) => Number.isInteger(v) && v >= 1 && v <= 10_000_000;

export function createTwinOrders({ store, trade, links, pageUrl, now = Date.now, log = console.error }) {
  const active = new Set(); // requests this process is sending to the engine right now

  const find = (id) => store.get('SELECT * FROM proposals WHERE id = ?', id);
  function setStatus(id, status, { orderId = null, error = null } = {}) {
    store.run('UPDATE proposals SET status = ?, order_id = ?, error = ?, updated_at = ? WHERE id = ?', status, orderId, error, now(), id);
    return find(id);
  }
  const expireOld = () => store.run("UPDATE proposals SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expires_at <= ?", now(), now());

  const view = (p) => ({
    id: p.id, status: p.status, automatic: Boolean(p.auto), hold_reason: p.hold, asset_id: p.asset_id, asset_name: p.asset_name, side: p.side,
    face_cents: p.face_cents, limit_e4: p.limit_e4, reason: p.reason, order_id: p.order_id, error: p.error,
    created_at: new Date(p.created_at).toISOString(), expires_at: new Date(p.expires_at).toISOString(),
  });

  // ---------- Automatic trading ----------

  function mode(userId) {
    const m = store.get('SELECT * FROM auto_modes WHERE user_id = ?', userId);
    if (!m || m.expires_at <= now()) return { mode: 'confirm', limits: null };
    return {
      mode: 'auto',
      limits: {
        order_usd: m.order_cents / 100, day_usd: m.day_cents / 100, assets: JSON.parse(m.assets), sides: JSON.parse(m.sides),
        expires_at: new Date(m.expires_at).toISOString(), used_today_usd: usedToday(userId) / 100,
      },
    };
  }

  /** Automatic orders since 00:00 UTC. Cancelled ones still count, so cancelling cannot be used to go over the limit. */
  function usedToday(userId) {
    const start = Math.floor(now() / DAY) * DAY;
    return store.get("SELECT COALESCE(SUM(face_cents), 0) AS n FROM proposals WHERE user_id = ? AND auto = 1 AND created_at >= ? AND status IN ('submitting', 'submitted')", userId, start).n;
  }

  /** Only called for a signed-in user on the exchange page, never for a request from LokaChat. */
  async function setMode(userId, body) {
    if (body.mode === 'confirm') {
      store.run('DELETE FROM auto_modes WHERE user_id = ?', userId);
      return mode(userId);
    }
    if (body.mode !== 'auto') throw bad('INVALID_MODE');
    const { order_usd: order, day_usd: day, assets, sides, days } = body;
    if (!wholeUsd(order) || !wholeUsd(day) || day < order) throw bad('INVALID_LIMITS', 'Set a limit per order and a daily limit that is not smaller.');
    if (!Number.isInteger(days) || days < 1 || days > MAX_AUTO_DAYS) throw bad('INVALID_LIMITS', `Choose 1 to ${MAX_AUTO_DAYS} days.`);
    if (!Array.isArray(sides) || !sides.length || !sides.every((s) => ['buy', 'sell'].includes(s))) throw bad('INVALID_LIMITS', 'Choose buy, sell or both.');
    const listed = new Set((await trade.listed()).map((m) => m.asset_id));
    if (!Array.isArray(assets) || !assets.length || !assets.every((a) => listed.has(a))) throw bad('INVALID_LIMITS', 'Choose at least one company.');
    // Checked after the last wait, so a Twin that was just disconnected cannot be given limits.
    const link = store.link(userId);
    if (!link || link.broken || !link.scope.split(' ').includes('twin:trade:order')) throw new HttpError(409, 'TWIN_NOT_CONNECTED', 'Connect your Twin first.');
    store.run(`INSERT INTO auto_modes VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET
      order_cents = excluded.order_cents, day_cents = excluded.day_cents, assets = excluded.assets, sides = excluded.sides, expires_at = excluded.expires_at`,
    userId, order * 100, day * 100, JSON.stringify([...new Set(assets)]), JSON.stringify([...new Set(sides)]), now() + days * DAY);
    return mode(userId);
  }

  /** Why this order still needs the user, or null when it may go through on its own. */
  function holdReason(userId, q) {
    const { limits } = mode(userId);
    if (!limits) return 'confirm_mode';
    if (q.pool_halted) return 'pool_halted'; // a risk warning is for the user to judge
    if (!limits.assets.includes(q.asset_id)) return 'company_not_allowed';
    if (!limits.sides.includes(q.side)) return 'side_not_allowed';
    if (q.face_cents > limits.order_usd * 100) return 'over_order_limit';
    if (usedToday(userId) + q.face_cents > limits.day_usd * 100) return 'over_daily_limit';
    // A limit price written by the Twin must stay as close to the market as a market order would.
    const [price, worst] = q.side === 'buy' ? [q.ask_e4, q.ask_e4 * 1.02] : [q.bid_e4, q.bid_e4 * 0.98];
    if (!price || (q.side === 'buy' ? q.limit_e4 > Math.ceil(worst) : q.limit_e4 < Math.floor(worst))) return 'price_too_far';
    return null;
  }

  // ---------- Requests from the Twin ----------

  /** The LokaChat server names the permission (grant) it acts under; the account comes only from our own link. */
  function linkFor(grantId, scope) {
    const link = typeof grantId === 'string' && grantId ? store.linkByGrant(grantId) : null;
    if (!link) throw new HttpError(409, 'TWIN_NOT_CONNECTED', 'This Twin is not connected to an exchange account.');
    if (!link.scope.split(' ').includes(scope)) throw new HttpError(403, 'SCOPE_REQUIRED', `The user has not allowed ${scope}.`);
    return link;
  }

  async function submit(p) {
    active.add(p.id);
    try {
      const order = await trade.submitAsTwin(p.user_id, p.engine_twin_id, p, p.id);
      return setStatus(p.id, 'submitted', { orderId: order.id });
    } catch (err) {
      if (err.code === 'ORDER_UNCONFIRMED') return find(p.id); // stays "submitting" until sweep() finds out
      if (!(err instanceof HttpError)) log(err);
      return setStatus(p.id, 'failed', { error: err.code ?? 'INTERNAL' });
    } finally {
      active.delete(p.id);
    }
  }

  const answer = (p) => ({ request: view(p), needs_confirmation: p.status === 'pending', confirm_url: `${pageUrl}?twin=requests`, settings_url: `${pageUrl}?twin=settings` });

  async function request(grantId, body) {
    const link = linkFor(grantId, 'twin:trade:order');
    const { request_id: requestId, reason = '' } = body;
    if (typeof requestId !== 'string' || !/^[\w-]{8,64}$/.test(requestId)) throw bad('INVALID_REQUEST_ID');
    if (typeof reason !== 'string' || reason.length > 500) throw bad('INVALID_REASON');
    const input = JSON.stringify([body.asset_id, body.side, body.face_usd, body.limit_per_1000 ?? null]);
    const earlier = () => {
      const p = store.get('SELECT * FROM proposals WHERE grant_id = ? AND request_id = ?', grantId, requestId);
      if (p && p.input !== input) throw new HttpError(409, 'REQUEST_ID_REUSED', 'This request id was used for a different order.');
      return p;
    };
    expireOld();
    const repeat = earlier();
    if (repeat) return answer(repeat);

    await links.checkLive(link.user_id);
    const q = await trade.quote(link.user_id, body);

    // No waiting in here: the limit check and the reservation happen together.
    const { p, fresh } = store.atomic(() => {
      const raced = earlier();
      if (raced) return { p: raced, fresh: false };
      if (!store.linkByGrant(grantId)) throw new HttpError(409, 'TWIN_NOT_CONNECTED');
      const hold = holdReason(link.user_id, q);
      if (hold && store.get("SELECT COUNT(*) AS n FROM proposals WHERE user_id = ? AND status = 'pending'", link.user_id).n >= MAX_PENDING) {
        throw new HttpError(429, 'TOO_MANY_PENDING', 'Too many orders are already waiting for the user.');
      }
      const id = randomUUID();
      store.run(`INSERT INTO proposals (id, user_id, grant_id, request_id, asset_id, asset_name, market_id, side, face_cents, limit_e4, input, reason,
        auto, hold, engine_twin_id, status, created_at, expires_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, link.user_id, grantId, requestId, q.asset_id, q.asset_name, q.market_id, q.side, q.face_cents, q.limit_e4, input, reason.trim(),
      hold ? 0 : 1, hold, store.twin(link.user_id).twin_id, hold ? 'pending' : 'submitting', now(), now() + PROPOSAL_TTL_MS, now());
      return { p: find(id), fresh: true };
    });
    return answer(fresh && p.status === 'submitting' ? await submit(p) : p);
  }

  async function twinPortfolio(grantId) {
    const { user_id: userId } = linkFor(grantId, 'twin:trade:read');
    const { markets, orders } = await trade.portfolio(userId);
    // LokaChat only passes the status on to the Twin, so the warning goes there.
    const seen = markets.map((m) => (m.pool_halted ? { ...m, status: 'pool_halted' } : m));
    return { simulated: true, markets: seen, orders: orders.slice(0, 20), requests: list(userId), ...mode(userId), settings_url: `${pageUrl}?twin=settings` };
  }

  // ---------- The user's answer ----------

  function own(userId, id) {
    expireOld();
    const p = store.get('SELECT * FROM proposals WHERE id = ? AND user_id = ?', id, userId);
    if (!p) throw new HttpError(404, 'REQUEST_NOT_FOUND');
    return p;
  }

  async function confirm(userId, id) {
    own(userId, id);
    const claimed = store.run("UPDATE proposals SET status = 'submitting', updated_at = ? WHERE id = ? AND user_id = ? AND status = 'pending'", now(), id, userId);
    const p = claimed ? await submit(find(id)) : find(id);
    if (!claimed && !['submitting', 'submitted'].includes(p.status)) throw new HttpError(409, 'REQUEST_CLOSED', 'This request is already closed.');
    if (p.status === 'failed') throw new HttpError(409, p.error, 'The engine refused this order.');
    return { request: view(p) };
  }

  function reject(userId, id) {
    const p = own(userId, id);
    if (store.run("UPDATE proposals SET status = 'rejected', updated_at = ? WHERE id = ? AND status = 'pending'", now(), id) || p.status === 'rejected') return { request: view(find(id)) };
    throw new HttpError(409, 'REQUEST_CLOSED', 'This request is already closed.');
  }

  function list(userId) {
    expireOld();
    return store.all("SELECT * FROM proposals WHERE user_id = ? ORDER BY status = 'pending' DESC, created_at DESC LIMIT 20", userId).map(view);
  }

  /** Settles requests whose answer was lost, for example after a restart. It never sends an order again. */
  async function sweep() {
    expireOld();
    for (const p of store.all("SELECT * FROM proposals WHERE status = 'submitting'")) {
      if (active.has(p.id)) continue;
      active.add(p.id);
      try {
        const order = await trade.settleGrant(p.user_id, p.engine_twin_id, p, p.id);
        setStatus(p.id, order ? 'submitted' : 'failed', order ? { orderId: order.id } : { error: 'NOT_SUBMITTED' });
      } catch (err) {
        if (err.code !== 'ORDER_UNCONFIRMED') log(err);
      } finally {
        active.delete(p.id);
      }
    }
  }

  return { mode, setMode, request, twinPortfolio, confirm, reject, list, sweep };
}
