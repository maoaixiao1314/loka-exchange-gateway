// Everything a real operator, data feed and other traders would do, replaced by clearly
// simulated inputs. Uses the engine's HTTP interface only.
import { createHash } from 'node:crypto';
import { HttpError } from '../src/errors.mjs';
import { ROUND_PREFIX } from '../src/trade.mjs';

const DAY = 86_400_000;
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
export const today = () => new Date().toISOString().slice(0, 10);
const HISTORY_DAYS = 20; // auctions available before the simulation reaches the real date
const TERM_DAYS = 540;
const MAKERS = ['sim-maker-a', 'sim-maker-b'];
export const START_CASH_CENTS = 5_000_000;
const OPERATOR = 'simulation-operator';
const POOL_OWNERS = ['sim-loka', 'sim-lp'];

/** Repeatable daily revenue: the company's monthly figure with a small wave. */
export function dailyRevenue(asset, day) {
  const n = Date.parse(`${day}T00:00:00Z`) / DAY;
  const phase = createHash('sha256').update(asset.asset_id).digest()[0];
  return Math.round(((asset.monthly_revenue_usd * 100) / 30) * (1 + 0.06 * Math.sin((n + phase) / 4)));
}

export function createMarkets({ engine, assets, trade, historyDays = HISTORY_DAYS }) {
  const byId = new Map(assets.map((a) => [a.asset_id, a]));
  const op = (path, body) => engine.post('operator', OPERATOR, path, body);
  const feed = (marketId, asset, day) => engine.post('feed', 'simulation-feed', `/v1/markets/${marketId}/enterprise-day`, {
    day, source: 'simulation', currency: 'USD', verified: true, amount_cents: dailyRevenue(asset, day),
  });

  /** Records who funded a simulated pool, so that other LPs can join it. Repeating it changes nothing. */
  async function nameOwners(path, { pool_size_cents: size, first_loss_cents: junior }) {
    const contributions = [[junior, 'junior'], [size - junior, 'senior']].map(([amount_cents, tranche], i) => ({ account_id: POOL_OWNERS[i], tranche, amount_cents }));
    await op(`${path}/lp-register`, { contributions }).catch((err) => { if (err.code !== 'LP_ALREADY_REGISTERED') throw err; });
  }

  async function setUp(asset) {
    const round = ROUND_PREFIX + asset.asset_id;
    const { markets } = await engine.get('operator', OPERATOR, '/v1/markets');
    let market = markets.find((m) => m.round_id === round);
    if (market?.priced_on) return;
    const payment = asset.monthly_revenue_usd * 10; // 10% of a month's revenue, in cents
    const cap = Math.round(payment * (asset.months_unpaid + 4));
    // An interrupted set-up continues from the dates it started with.
    const start = market ? addDays(market.matures_on, -TERM_DAYS) : addDays(today(), -historyDays);
    if (!market) {
      const dayOfMonth = Number(start.slice(8));
      ({ market } = await op('/v1/markets', {
        name: asset.name, round_id: round, share_bps: 1000, repayment_cap_cents: cap, matures_on: addDays(start, TERM_DAYS),
        // Put the next monthly payment as far away as possible: the pool stops buying five days before it.
        reconcile_day: Math.min(28, dayOfMonth > 1 ? dayOfMonth - 1 : 28),
        investments: MAKERS.map((account_id) => ({ account_id, paid_cents: Math.floor(cap / 3) })),
      }));
    }
    const path = `/v1/markets/${market.id}`;
    if (market.status === 'pending') {
      const [y, m] = start.split('-').map(Number);
      for (let i = 3; i >= 0; i -= 1) {
        await op(`${path}/reconcile`, { period: new Date(Date.UTC(y, m - 1 - i, 1)).toISOString().slice(0, 7), paid: true, amount_cents: payment });
      }
      const size = Math.round(cap / 4);
      await op(`${path}/open`, { pool_size_cents: size, first_loss_cents: Math.round(size / 5) });
      await nameOwners(path, { pool_size_cents: size, first_loss_cents: Math.round(size / 5) });
      for (const account_id of MAKERS) await op(`${path}/simulated-cash`, { account_id, amount_cents: cap });
    }
    for (let i = -29; i <= 0; i += 1) await feed(market.id, asset, addDays(start, i));
    await op(`${path}/run`, { day: start }); // first price
  }

  /** One simulated trader sells and the other buys, swapping every day, so users always have a counterparty. */
  async function makerOrders(path, day, run) {
    if (!run?.sell_e4 || !run.buy_e4) return;
    const [seller, buyer] = Date.parse(day) / DAY % 2 ? MAKERS : [...MAKERS].reverse();
    for (const [actor, side, limit_e4] of [
      // Less eager than a user's market order (2% slippage), so users trade first.
      [seller, 'sell', run.buy_e4],
      [buyer, 'buy', Math.min(10_000, Math.ceil(run.sell_e4 * 1.01))],
    ]) {
      await engine.post('trader', actor, `${path}/orders`, { side, face_cents: 2_000_000, limit_e4, client_key: `sim-${day}` })
        .catch((err) => { if (err.code !== 'INSUFFICIENT_BALANCE') throw err; });
    }
  }

  async function runNextDay() {
    const rows = (await trade.listed()).filter((m) => byId.has(m.asset_id));
    const last = rows.map((m) => m.priced_on).sort()[0];
    if (!last) throw new HttpError(409, 'NOT_SEEDED');
    const day = addDays(last, 1);
    if (day > today()) throw new HttpError(409, 'NO_DAYS_LEFT', 'The simulation has reached today. Run npm run reset or continue tomorrow.');
    const results = [];
    for (const m of rows.filter((x) => x.priced_on < day)) { // a retry skips markets that already ran
      const path = `/v1/markets/${m.id}`;
      await feed(m.id, byId.get(m.asset_id), day);
      await makerOrders(path, day, m);
      const { run } = await op(`${path}/run`, { day });
      results.push({ asset_id: m.asset_id, match_e4: run.match_e4, matched_cents: run.matched_cents, reasons: run.reasons });
    }
    return { day, markets: results };
  }

  /** Prepares today's inputs for the engine's own daily schedule. Repeating it changes nothing. */
  async function prepareToday() {
    const day = today();
    for (const m of await trade.listed()) {
      const asset = byId.get(m.asset_id);
      if (!asset || !m.priced_on || m.priced_on >= day || !['open', 'late'].includes(m.status)) continue;
      const path = `/v1/markets/${m.id}`;
      const { market } = await engine.get('operator', OPERATOR, path);
      if (market.status === 'open') await nameOwners(path, market);
      // Days missed while the server was off still belong in the 30-day revenue average.
      for (let d = addDays(m.priced_on, 1); d <= day; d = addDays(d, 1)) await feed(m.id, asset, d);
      if (Number(day.slice(8)) >= market.reconcile_day) {
        const amount_cents = Math.min(asset.monthly_revenue_usd * 10, market.unpaid_cents);
        await op(`${path}/reconcile`, { period: day.slice(0, 7), paid: true, amount_cents }).catch((err) => { if (err.code !== 'PERIOD_RECONCILED') throw err; });
      }
      await makerOrders(path, day, m);
    }
  }

  const deposit = (userId, marketId, amount_cents) => op(`/v1/markets/${marketId}/simulated-cash`, { account_id: userId, amount_cents });

  return {
    async seed() { for (const a of assets) await setUp(a); },
    runNextDay,
    prepareToday,
    deposit,
    daysLeft: async () => {
      const days = (await trade.listed()).filter((m) => byId.has(m.asset_id)).map((m) => m.priced_on).filter(Boolean).sort();
      return { day: days[0] ?? null, left: days[0] ? Math.max(0, Math.round((Date.parse(today()) - Date.parse(days[0])) / DAY)) : 0 };
    },
  };
}
