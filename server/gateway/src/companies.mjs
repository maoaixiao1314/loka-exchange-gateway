// What the exchange's server reports about funded companies: the round, each day's revenue and each month's repayment.
// It carries its own key. Amounts are whole cents and rates are basis points, as in the exchange's database.
import { HttpError } from './errors.mjs';
import { ROUND_PREFIX } from './trade.mjs';

const ACTOR = 'exchange-server';
const bad = (code, message) => new HttpError(400, code, message);

/** simulated: company ids whose data is made up here. Reported data is never mixed into those. */
export function createCompanies({ engine, simulated = [] }) {
  const madeUp = new Set(simulated);

  function checkId(id) {
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,99}$/.test(id)) throw bad('INVALID_COMPANY', 'Use the company domain in lower case as asset_id.');
    if (madeUp.has(id)) throw new HttpError(409, 'SIMULATED_COMPANY', 'This company runs on simulated data here.');
    return id;
  }

  async function find(id) {
    checkId(id);
    const { markets } = await engine.get('operator', ACTOR, '/v1/markets');
    const found = markets.find((m) => m.round_id === ROUND_PREFIX + id);
    if (!found) throw new HttpError(404, 'COMPANY_NOT_FOUND', 'Add this company first.');
    return found;
  }

  const view = (id, m) => ({
    asset_id: id, name: m.name, status: m.status, raised_cents: m.raised_cents, repayment_cap_cents: m.repayment_cap_cents, unpaid_cents: m.unpaid_cents,
    share_bps: m.share_bps, matures_on: m.matures_on, reconcile_day: m.reconcile_day, months_repaid: m.reconciled_count,
  });

  async function get(id) {
    const { id: marketId } = await find(id);
    const { market, halt } = await engine.get('operator', ACTOR, `/v1/markets/${marketId}`);
    return { company: { ...view(id, market), pool_halted: Boolean(halt) } };
  }

  /** Adds a company once its round is funded. investments: [{ user_id, paid_cents }], with the ids people sign in with. */
  async function add(body) {
    const id = checkId(body.asset_id);
    if (!Array.isArray(body.investments)) throw bad('INVALID_INVESTMENTS', 'List every investor and what they paid.');
    const { market } = await engine.post('operator', ACTOR, '/v1/markets', {
      round_id: ROUND_PREFIX + id, name: body.name, share_bps: body.share_bps, repayment_cap_cents: body.repayment_cap_cents,
      matures_on: body.matures_on, reconcile_day: body.reconcile_day,
      investments: body.investments.map((x) => ({ account_id: x?.user_id, paid_cents: x?.paid_cents })),
    }).catch((err) => {
      if (err.code === 'MARKET_EXISTS') throw new HttpError(409, 'COMPANY_EXISTS', 'This company was already added.');
      throw err;
    });
    return { company: view(id, market) };
  }

  /** One figure per company per day (UTC), before that day's matching. A missing day must stay missing, not become zero. */
  async function revenue(id, body) {
    const market = await find(id);
    const { day, source, currency, verified, amount_cents, signals } = body;
    const result = await engine.post('feed', ACTOR, `/v1/markets/${market.id}/enterprise-day`, { day, source, currency, verified, amount_cents, ...(signals === undefined ? {} : { signals }) });
    return { day: result.day, repeated: result.idempotent };
  }

  /** paid: false stops all trading in the company until that month is reported as paid. */
  async function repayment(id, body) {
    const market = await find(id);
    const { period, paid, amount_cents } = body;
    const result = await engine.post('operator', ACTOR, `/v1/markets/${market.id}/reconcile`, { period, paid, ...(paid ? { amount_cents } : {}) });
    return { company: view(id, result.market), repeated: result.idempotent };
  }

  return { add, get, revenue, repayment };
}
