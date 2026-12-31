// What the exchange's server reports about funded companies: the round, each day's revenue and each month's repayment.
// It carries its own key. Amounts are whole cents and rates are basis points, as in the exchange's database.
import { HttpError } from './errors.mjs';
import { ROUND_PREFIX } from './trade.mjs';

const ACTOR = 'exchange-server';
const bad = (code, message) => new HttpError(400, code, message);

/** simulated: company ids whose data is made up here. Reported data is never mixed into those; joining their pools is allowed. */
export function createCompanies({ engine, simulated = [] }) {
  const madeUp = new Set(simulated);

  function checkId(id, simulatedToo = false) {
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,99}$/.test(id)) throw bad('INVALID_COMPANY', 'Use the company domain in lower case as asset_id.');
    if (madeUp.has(id) && !simulatedToo) throw new HttpError(409, 'SIMULATED_COMPANY', 'This company runs on simulated data here.');
    return id;
  }

  async function find(id, { simulatedToo = false } = {}) {
    checkId(id, simulatedToo);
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

  // ---------- The pool ----------

  /**
   * Opens the pool with money the exchange has already collected: Loka's part, which takes losses first and must be
   * exactly 20%, and one or more LPs. contributions: [{ user_id, amount_cents }].
   */
  async function openPool(id, body) {
    const market = await find(id);
    const { loka, contributions } = body;
    const rows = [{ ...loka, tranche: 'junior' }, ...(Array.isArray(contributions) ? contributions : []).map((x) => ({ ...x, tranche: 'senior' }))]
      .map((x) => ({ account_id: x.user_id, tranche: x.tranche, amount_cents: x.amount_cents }));
    if (rows.length < 2 || !rows.every((x) => typeof x.account_id === 'string' && Number.isSafeInteger(x.amount_cents) && x.amount_cents > 0)) {
      throw bad('INVALID_CONTRIBUTIONS', "Give Loka's part and at least one LP, in whole cents.");
    }
    if (new Set(rows.map((x) => x.account_id)).size !== rows.length) throw bad('DUPLICATE_ACCOUNT', 'List each account once.');
    const size = rows.reduce((n, x) => n + x.amount_cents, 0);
    if (rows[0].amount_cents !== Math.ceil(size / 5)) throw bad('INVALID_FIRST_LOSS', "Loka's part must be 20% of the pool.");
    const path = `/v1/markets/${market.id}`;
    const exists = () => new HttpError(409, 'POOL_EXISTS', 'This pool is already open with other amounts.');
    try {
      await engine.post('operator', ACTOR, `${path}/open`, { pool_size_cents: size, first_loss_cents: rows[0].amount_cents });
    } catch (err) {
      // A repeat, or a first try that stopped between the two steps: carry on, the next step compares every amount.
      if (err.code !== 'NOT_PENDING') throw err;
    }
    try {
      await engine.post('operator', ACTOR, `${path}/lp-register`, { contributions: rows });
    } catch (err) {
      throw ['LP_ALREADY_REGISTERED', 'LP_FUNDING_MISMATCH'].includes(err.code) ? exists() : err;
    }
    return pool(id);
  }

  async function pool(id) {
    const { id: marketId } = await find(id, { simulatedToo: true });
    const path = `/v1/markets/${marketId}`;
    const { market } = await engine.get('operator', ACTOR, path);
    if (!market.pool_size_cents) return { pool: { asset_id: id, open: false } };
    // Joining and leaving need a price from after this month's repayment, and no risk halt.
    const quote = await engine.post('operator', ACTOR, `${path}/lp-preview`, {}).catch((err) => {
      if (err.code === 'LP_MARK_MISSING') return { redemption_block: 'awaiting_price' };
      throw err;
    });
    return { pool: {
      asset_id: id, open: true, size_cents: market.pool_size_cents, first_loss_cents: market.first_loss_cents,
      value_cents: quote.nav_cents ?? null, blocked: quote.redemption_block ?? null,
    } };
  }

  /**
   * Adds an LP, or more money from one. total_cents is the LP's 80% and Loka's matching 20% together;
   * the answer says what to take from each. deposit_id makes a repeat safe.
   */
  async function deposit(id, body) {
    const market = await find(id, { simulatedToo: true });
    const { user_id, total_cents, deposit_id } = body;
    if (typeof deposit_id !== 'string' || !/^[\w-]{8,64}$/.test(deposit_id)) throw bad('INVALID_DEPOSIT_ID');
    const r = await engine.post('operator', ACTOR, `/v1/markets/${market.id}/lp-subscribe`, { account_id: user_id, amount_cents: total_cents, client_key: deposit_id });
    const [loka, lp] = r.allocations;
    return { deposit_id, user_id, lp_pays_cents: lp.amount_cents, loka_pays_cents: loka.amount_cents, units: lp.units, repeated: r.idempotent };
  }

  // ---------- Regular reports ----------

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

  return { add, get, revenue, repayment, openPool, pool, deposit };
}
