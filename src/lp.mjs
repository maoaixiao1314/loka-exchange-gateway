// What a signed-in LP sees and does. Money comes in through the exchange's server (companies.mjs), never from here.
import { HttpError } from './errors.mjs';

const NOTHING = ['LP_NOT_FOUND', 'LP_NOT_REGISTERED', 'MARKET_NOT_OPEN'];

export function createLp({ engine, trade }) {
  const read = (userId, marketId) => engine.get('trader', userId, `/v1/markets/${marketId}/lp`)
    .catch((err) => { if (NOTHING.includes(err.code)) return null; throw err; });

  /** The pools this account has put money in. One unit was worth one cent when the pool opened. */
  async function mine(userId) {
    const rows = await Promise.all((await trade.listed()).map(async (m) => {
      const s = await read(userId, m.id);
      const me = s?.accounts[0];
      if (!me) return null;
      return {
        asset_id: m.asset_id, name: m.name, day: s.as_of ?? null, closed: s.liquidated, first_loss: me.tranche === 'junior',
        paid_in_cents: me.amount_cents + (me.additional_cents ?? 0), received_cents: me.paid_cents, value_cents: me.equity_cents,
        units: me.units, waiting_units: me.locked_units,
        requests: s.requests.map((r) => ({ id: r.id, units: r.units, waiting_units: r.queued_units, received_cents: r.paid_cents, status: r.status, created_at: r.created_at })),
      };
    }));
    return { pools: rows.filter(Boolean) };
  }

  /** Asks to leave. It is paid in order, as far as the pool's spare cash goes, at the value on the day of payment. */
  async function redeem(userId, { asset_id: assetId, units, client_key: key }) {
    if (!Number.isSafeInteger(units) || units < 1) throw new HttpError(400, 'INVALID_UNITS');
    if (typeof key !== 'string' || !/^[\w-]{8,64}$/.test(key)) throw new HttpError(400, 'INVALID_CLIENT_KEY');
    const market = (await trade.listed()).find((m) => m.asset_id === assetId);
    if (!market) throw new HttpError(404, 'ASSET_NOT_LISTED');
    // The engine answers "not an LP" with 403, which would look like a rejected service key.
    if (!(await read(userId, market.id))) throw new HttpError(409, 'NOT_AN_LP', 'You have no money in this pool.');
    const { request, idempotent } = await engine.post('trader', userId, `/v1/markets/${market.id}/lp-redeem`, { units, client_key: key });
    return { request: { id: request.id, units: request.units, status: request.status }, repeated: idempotent };
  }

  return { mine, redeem };
}
