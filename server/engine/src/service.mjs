// Applies the decisions made in core.mjs to PostgreSQL. All money is simulated.
//
// Every balance change runs in one transaction that first locks the market row, so
// two batches can never run at once and a trade is never half booked.

import { isAccountId, requirePermission } from './auth.mjs';
import {
  applyTrades, DEFAULT_RULES, decideDay, distribute, monthlyRevenue, nextTrust, POOL, splitLoss,
} from './core.mjs';
import { withTransaction } from './db.mjs';
import { ApiError, newId } from './errors.mjs';
import * as lp from './lp-book.mjs';
import { digest, sealPrediction, validateSignals } from './risk-agent.mjs';
import { askMonitor } from './risk.mjs';

const DAY_MS = 86_400_000;
const MAX_CENTS = 100_000_000_000_000;

// ---------- Helpers ----------
const bad = (message, code) => new ApiError(400, message, code);
const conflict = (message, code) => new ApiError(409, message, code);
const cents = (v, name) => {
  if (!Number.isSafeInteger(v) || v <= 0 || v > MAX_CENTS) throw bad(`${name} must be a positive whole number of USD cents.`, 'INVALID_AMOUNT');
  return v;
};
const isDay = (v) =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const calendarDay = (v, name) => {
  if (!isDay(v)) throw bad(`${name} must be a calendar date (YYYY-MM-DD).`, 'INVALID_DAY');
  return v;
};
const pastOrToday = (v, name) => {
  if (calendarDay(v, name) > new Date().toISOString().slice(0, 10)) throw bad(`${name} cannot be in the future.`, 'FUTURE_DAY');
  return v;
};
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
export const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

/** Days until the next reconciliation date; 0 on the date itself. */
export function daysToReconcile(day, reconcileDay) {
  const [y, m, d] = day.split('-').map(Number);
  const next = new Date(Date.UTC(y, d <= reconcileDay ? m - 1 : m, reconcileDay)).toISOString().slice(0, 10);
  return daysBetween(day, next);
}

const MARKET_COLUMNS = `id, round_id, name, money_mode, status, raised_cents, repayment_cap_cents, unpaid_cents, share_bps,
  matures_on::text AS matures_on, reconcile_day, reconciled_count, trust_e4, pool_size_cents, first_loss_cents,
  pool_held_cents, pool_cost_cents, last_run_day::text AS last_run_day`;

async function assertEnabled(client) {
  const { rows } = await client.query("SELECT value FROM engine_settings WHERE key = 'mode'");
  if (rows[0]?.value !== 'simulated') throw new ApiError(503, 'The pool engine is disabled.', 'ENGINE_DISABLED');
}

async function getMarket(client, marketId, { lock = false } = {}) {
  const { rows } = await client.query(`SELECT ${MARKET_COLUMNS} FROM pool_markets WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [marketId]);
  if (!rows[0]) throw new ApiError(404, 'Pool market unavailable.', 'MARKET_NOT_FOUND');
  return rows[0];
}

async function loadState(client, market) {
  const { rows } = await client.query(
    'SELECT account_key, cash_cents, face_cents FROM pool_accounts WHERE market_id = $1 ORDER BY account_key', [market.id]);
  return {
    unpaid: market.unpaid_cents,
    shareBps: market.share_bps,
    trustE4: market.trust_e4,
    poolSize: market.pool_size_cents,
    held: market.pool_held_cents,
    cost: market.pool_cost_cents,
    accounts: Object.fromEntries(rows.map((a) => [a.account_key, { cash: a.cash_cents, face: a.face_cents }])),
  };
}

async function ensureAccount(client, marketId, key) {
  await client.query('INSERT INTO pool_accounts (market_id, account_key) VALUES ($1, $2) ON CONFLICT DO NOTHING', [marketId, key]);
}

/** The only place balances change: each update also appends an immutable ledger entry. */
async function post(client, marketId, key, entryType, { cash = 0, face = 0 }, ref) {
  if (cash === 0 && face === 0) return;
  await client.query(
    `UPDATE pool_accounts SET cash_cents = cash_cents + $3, face_cents = face_cents + $4, updated_at = NOW()
      WHERE market_id = $1 AND account_key = $2`, [marketId, key, cash, face]);
  await client.query(
    `INSERT INTO pool_ledger (market_id, account_key, entry_type, cash_delta, face_delta, ref)
     VALUES ($1, $2, $3, $4, $5, $6)`, [marketId, key, entryType, cash, face, ref]);
}

const saveMarket = (client, id, state) =>
  client.query(
    `UPDATE pool_markets SET unpaid_cents = $2, trust_e4 = $3, pool_held_cents = $4, pool_cost_cents = $5, updated_at = NOW()
      WHERE id = $1`, [id, state.unpaid, state.trustE4, state.held, state.cost]);

async function audit(client, principal, marketId, action, details = {}) {
  await client.query('INSERT INTO audit_events (market_id, action, actor_role, actor_id, details) VALUES ($1, $2, $3, $4, $5::jsonb)',
    [marketId, action, principal?.role ?? 'monitor', principal?.actorId ?? null, JSON.stringify(details)]);
}

/** Shared wrapper: check permission and mode, open a transaction, lock the market. */
function onMarket(db, principal, permission, marketId, fn) {
  requirePermission(principal, permission);
  return withTransaction(db, async (client) => {
    await assertEnabled(client);
    return fn(client, await getMarket(client, marketId, { lock: true }));
  });
}

// ---------- Setup ----------

/**
 * Create a market from a funded round. `investments` lists the payments the exchange
 * has verified: [{ account_id, paid_cents }]. Each investor receives
 * repayment cap x own payment / total payments in face value.
 */
export async function createMarket(db, principal, data = {}) {
  requirePermission(principal, 'operate');
  const roundId = String(data.round_id || '').trim();
  const name = String(data.name || '').trim();
  if (!roundId || roundId.length > 128) throw bad('round_id is required.', 'INVALID_ROUND');
  if (!name || name.length > 200) throw bad('name is required.', 'INVALID_NAME');
  const cap = cents(data.repayment_cap_cents, 'repayment_cap_cents');
  const shareBps = data.share_bps;
  if (!Number.isInteger(shareBps) || shareBps < 1 || shareBps > 10_000) throw bad('share_bps must be 1 to 10000.', 'INVALID_SHARE');
  const maturesOn = calendarDay(data.matures_on, 'matures_on');
  const reconcileDay = data.reconcile_day ?? 1;
  if (!Number.isInteger(reconcileDay) || reconcileDay < 1 || reconcileDay > 28) throw bad('reconcile_day must be 1 to 28.', 'INVALID_RECONCILE_DAY');

  if (!Array.isArray(data.investments) || !data.investments.length || data.investments.length > 10_000) throw bad('investments must list 1 to 10000 verified payments.', 'INVALID_INVESTMENTS');
  const paid = data.investments.map((x) => {
    if (!isAccountId(x?.account_id)) throw bad('Each investment needs a valid account_id.', 'INVALID_ACCOUNT');
    return { key: x.account_id, paid: cents(x.paid_cents, 'paid_cents') };
  }).sort((a, b) => b.paid - a.paid || (a.key < b.key ? -1 : 1));
  if (new Set(paid.map((p) => p.key)).size !== paid.length) throw bad('List each account once.', 'DUPLICATE_ACCOUNT');
  const raised = cents(paid.reduce((n, p) => n + p.paid, 0), 'Total payments');
  if (cap < raised) throw bad('repayment_cap_cents is below the amount raised.', 'CAP_BELOW_RAISED');

  // Leftover cents go to the largest payments first, so face values always sum to the cap.
  const shares = paid.map((p) => ({ key: p.key, face: Number((BigInt(cap) * BigInt(p.paid)) / BigInt(raised)) }));
  const left = cap - shares.reduce((n, x) => n + x.face, 0);
  for (let i = 0; i < left; i += 1) shares[i].face += 1;

  return withTransaction(db, async (client) => {
    await assertEnabled(client);
    const id = newId('pool');
    const { rows } = await client.query(
      `INSERT INTO pool_markets (id, round_id, name, raised_cents, repayment_cap_cents, unpaid_cents, share_bps, matures_on, reconcile_day, created_by)
       VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9) ON CONFLICT (round_id) DO NOTHING RETURNING id`,
      [id, roundId, name, raised, cap, shareBps, maturesOn, reconcileDay, principal.actorId]);
    if (!rows.length) throw conflict('This round already has a market.', 'MARKET_EXISTS');
    await ensureAccount(client, id, POOL);
    for (const x of shares) {
      await ensureAccount(client, id, x.key);
      await post(client, id, x.key, 'issue', { face: x.face }, `round:${roundId}`);
    }
    await audit(client, principal, id, 'market_created', { round_id: roundId, cap, raised });
    return { market: await getMarket(client, id), holders: shares.length };
  });
}

/** Open the pool with simulated capital once enough reconciliations are on record. */
export function openPool(db, principal, marketId, data = {}, rules = DEFAULT_RULES) {
  const size = cents(data.pool_size_cents, 'pool_size_cents');
  const firstLoss = cents(data.first_loss_cents, 'first_loss_cents');
  return onMarket(db, principal, 'operate', marketId, async (client, market) => {
    if (market.status !== 'pending') throw conflict('Only a pending market can be opened.', 'NOT_PENDING');
    if (market.reconciled_count < rules.minReconciliations) {
      throw conflict(`${rules.minReconciliations} on-time reconciliations are required before opening.`, 'NOT_RECONCILED');
    }
    if (firstLoss > size) throw bad('first_loss_cents exceeds the pool size.', 'INVALID_AMOUNT');
    await post(client, market.id, POOL, 'pool_funding', { cash: size }, 'open');
    await client.query(
      `UPDATE pool_markets SET status = 'open', pool_size_cents = $2, first_loss_cents = $3, updated_at = NOW() WHERE id = $1`,
      [market.id, size, firstLoss]);
    await audit(client, principal, market.id, 'pool_opened', { size, first_loss: firstLoss });
    return { market: await getMarket(client, market.id) };
  });
}

/** Credit simulated cash to an account, for testing only. */
export function depositSimulatedCash(db, principal, marketId, data = {}) {
  const amount = cents(data.amount_cents, 'amount_cents');
  const accountId = data.account_id;
  if (!isAccountId(accountId)) throw bad('A valid account_id is required.', 'INVALID_ACCOUNT');
  return onMarket(db, principal, 'operate', marketId, async (client, market) => {
    await ensureAccount(client, market.id, accountId);
    await post(client, market.id, accountId, 'simulated_deposit', { cash: amount }, newId('dep'));
    await audit(client, principal, market.id, 'simulated_deposit', { account_id: accountId, amount });
    return { ok: true };
  });
}

// ---------- Daily readings and monthly reconciliation ----------

export function recordRevenue(db, principal, marketId, data = {}) {
  const day = pastOrToday(data.day, 'day');
  const amount = data.amount_cents === 0 ? 0 : cents(data.amount_cents, 'amount_cents');
  const source = String(data.source || '').trim();
  if (!source || source.length > 300) throw bad('Name the source of this revenue figure.', 'INVALID_SOURCE');
  return onMarket(db, principal, 'operate', marketId, async (client, market) => {
    const { rows } = await client.query(
      `INSERT INTO pool_revenue_readings (market_id, day, amount_cents, source, recorded_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (market_id, day) DO NOTHING RETURNING day`, [market.id, day, amount, source, principal.actorId]);
    if (!rows.length) {
      const old = (await client.query('SELECT amount_cents FROM pool_revenue_readings WHERE market_id = $1 AND day = $2', [market.id, day])).rows[0];
      if (old.amount_cents !== amount) throw conflict('This day already has a different reading.', 'READING_EXISTS');
    }
    return { ok: true, day, idempotent: !rows.length };
  });
}

async function releaseHoldbacks(client, state, marketId, throughDay) {
  const { rows } = await client.query(
    `UPDATE pool_holdbacks SET status = 'released', updated_at = NOW()
      WHERE market_id = $1 AND status = 'held' AND ($2::date IS NULL OR release_on <= $2::date)
      RETURNING trade_id, account_key, amount_cents`, [marketId, throughDay]);
  for (const h of rows) {
    await post(client, marketId, POOL, 'holdback_release', { cash: -h.amount_cents }, h.trade_id);
    await post(client, marketId, h.account_key, 'holdback_release', { cash: h.amount_cents }, h.trade_id);
    state.accounts[POOL].cash -= h.amount_cents;
    state.accounts[h.account_key].cash += h.amount_cents;
    state.held -= h.amount_cents;
  }
}

/**
 * Monthly reconciliation. paid = true records an on-time payment, or makes up a missed
 * month; paid = false records a missed payment. All trading stops until every missed
 * month has been made up.
 */
export function recordReconciliation(db, principal, marketId, data = {}, rules = DEFAULT_RULES) {
  const { period, paid } = data;
  if (typeof period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period) || period > new Date().toISOString().slice(0, 7)) {
    throw bad('period must be a current or past month (YYYY-MM).', 'INVALID_PERIOD');
  }
  if (typeof paid !== 'boolean') throw bad('paid must be true or false.', 'INVALID_PAID');
  const amount = paid ? cents(data.amount_cents, 'amount_cents') : 0;

  return onMarket(db, principal, 'operate', marketId, async (client, market) => {
    if (['defaulted', 'closed'].includes(market.status)) throw conflict('This market has ended.', 'MARKET_ENDED');
    if (amount > market.unpaid_cents) throw conflict('Payment exceeds the unpaid amount.', 'OVERPAYMENT');
    const prior = (await client.query('SELECT status, amount_cents FROM pool_reconciliations WHERE market_id = $1 AND period = $2', [market.id, period])).rows[0];
    if (prior && !(prior.status === 'missed' && paid)) {
      const same = paid ? prior.status !== 'missed' && prior.amount_cents === amount : prior.status === 'missed';
      if (same) return { market, idempotent: true };
      throw conflict('This month is already reconciled.', 'PERIOD_RECONCILED');
    }

    let state = await loadState(client, market);
    if (!prior) state.trustE4 = Math.max(0, nextTrust(state.trustE4, paid, rules)); // making up a missed month changes nothing further
    await client.query(
      `INSERT INTO pool_reconciliations (market_id, period, status, amount_cents, recorded_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (market_id, period) DO UPDATE SET status = 'paid_late', amount_cents = EXCLUDED.amount_cents,
         recorded_by = EXCLUDED.recorded_by, updated_at = NOW()`,
      [market.id, period, paid ? 'paid' : 'missed', amount, principal.actorId]);

    if (paid) {
      const res = distribute(state, amount);
      state = res.state;
      for (const p of res.parts) await post(client, market.id, p.key, 'repayment', { cash: p.part, face: -p.part }, `period:${period}`);
    }
    const missed = (await client.query("SELECT 1 FROM pool_reconciliations WHERE market_id = $1 AND status = 'missed'", [market.id])).rows.length > 0;
    // A payment can be missed before opening; such a market returns to pending.
    let status = missed ? 'late' : market.pool_size_cents > 0 ? 'open' : 'pending';
    if (state.unpaid === 0) {
      status = 'closed';
      await releaseHoldbacks(client, state, market.id, null);
      await client.query("UPDATE pool_orders SET status = 'cancelled', updated_at = NOW() WHERE market_id = $1 AND status = 'open'", [market.id]);
    }
    await saveMarket(client, market.id, state);
    await client.query('UPDATE pool_markets SET status = $2, reconciled_count = reconciled_count + $3 WHERE id = $1', [market.id, status, paid && !prior ? 1 : 0]);
    await audit(client, principal, market.id, paid ? 'repayment_recorded' : 'repayment_missed', { period, amount, from: market.status, to: status });
    return { market: await getMarket(client, market.id), idempotent: false };
  });
}

/** Declare a default: trading ends and money still held back stays with the pool. */
export function declareDefault(db, principal, marketId, data = {}) {
  const reason = String(data.reason || '').trim();
  if (!reason || reason.length > 500) throw bad('Give a reason.', 'INVALID_REASON');
  return onMarket(db, principal, 'operate', marketId, async (client, market) => {
    if (market.status !== 'late') throw conflict('Only a market with a missed payment can be declared in default.', 'NOT_LATE');
    await client.query("UPDATE pool_holdbacks SET status = 'forfeited', updated_at = NOW() WHERE market_id = $1 AND status = 'held'", [market.id]);
    await client.query("UPDATE pool_orders SET status = 'cancelled', updated_at = NOW() WHERE market_id = $1 AND status = 'open'", [market.id]);
    await client.query("UPDATE pool_markets SET status = 'defaulted', pool_held_cents = 0, updated_at = NOW() WHERE id = $1", [market.id]);
    await audit(client, principal, market.id, 'default_declared', { reason });
    return { market: await getMarket(client, market.id) };
  });
}

// ---------- Halts ----------

export function raiseHalt(db, principal, marketId, data = {}) {
  const reason = String(data.reason || '').trim();
  if (!reason || reason.length > 500) throw bad('Give a reason.', 'INVALID_REASON');
  return onMarket(db, principal, 'halt', marketId, async (client, market) => {
    await client.query(
      `INSERT INTO pool_halts (id, market_id, source, reason, raised_by) VALUES ($1, $2, 'operator', $3, $4)
       ON CONFLICT (market_id) WHERE lifted_at IS NULL DO NOTHING`, [newId('halt'), market.id, reason, principal.actorId]);
    await audit(client, principal, market.id, 'pool_halted', { reason });
    return { halted: true };
  });
}

export function liftHalt(db, principal, marketId) {
  return onMarket(db, principal, 'operate', marketId, async (client, market) => {
    const { rows } = await client.query(
      'UPDATE pool_halts SET lifted_by = $2, lifted_at = NOW() WHERE market_id = $1 AND lifted_at IS NULL RETURNING id', [market.id, principal.actorId]);
    if (rows.length) await audit(client, principal, market.id, 'halt_lifted');
    return { halted: false };
  });
}

// ---------- Orders ----------

const orderView = `id, market_id, side, face_cents, limit_e4, filled_face_cents, status, run_day::text AS run_day, created_at`;

function parseOrder(data) {
  const face = cents(data.face_cents, 'face_cents');
  const { side, limit_e4: limit } = data;
  const clientKey = String(data.client_key || '').trim();
  if (!['buy', 'sell'].includes(side)) throw bad('side must be buy or sell.', 'INVALID_SIDE');
  if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw bad('limit_e4 must be 1 to 10000 (0.0001 to 1.0000).', 'INVALID_LIMIT');
  if (!clientKey || clientKey.length > 128) throw bad('client_key is required.', 'INVALID_CLIENT_KEY');

  return { face, side, limit, clientKey };
}

export function placeOrder(db, principal, marketId, data = {}) {
  const order = parseOrder(data);
  if (order.clientKey.startsWith('twin:')) throw bad('Reserved client key.', 'INVALID_CLIENT_KEY');
  return onMarket(db, principal, 'trade', marketId, (client, market) =>
    insertOrder(client, market, principal.actorId, order));
}

async function insertOrder(client, market, account, { face, side, limit, clientKey }) {
  const replay = (await client.query(
    `SELECT ${orderView} FROM pool_orders WHERE market_id = $1 AND account_id = $2 AND client_key = $3`, [market.id, account, clientKey])).rows[0];
  if (replay) {
    if (replay.side !== side || replay.face_cents !== face || replay.limit_e4 !== limit) throw conflict('client_key was used for a different order.', 'CLIENT_KEY_REUSED');
    return { order: replay, idempotent: true };
  }
  if (market.status !== 'open') throw conflict('This market is not accepting orders.', 'MARKET_NOT_OPEN');

  const acct = (await client.query('SELECT cash_cents, face_cents FROM pool_accounts WHERE market_id = $1 AND account_key = $2', [market.id, account])).rows[0]
    ?? { cash_cents: 0, face_cents: 0 };
  const { rows: open } = await client.query("SELECT side, face_cents, limit_e4 FROM pool_orders WHERE market_id = $1 AND account_id = $2 AND status = 'open'", [market.id, account]);
  if (open.some((o) => o.side !== side)) throw conflict('Cancel your open orders on the other side first.', 'OPPOSITE_ORDER_OPEN');
  const cost = (o) => (BigInt(o.face_cents) * BigInt(side === 'sell' ? 10_000 : o.limit_e4) + 9_999n) / 10_000n;
  const needed = [...open, { face_cents: face, limit_e4: limit }].reduce((n, o) => n + cost(o), 0n);
  if (needed > BigInt(side === 'sell' ? acct.face_cents : acct.cash_cents)) {
    throw conflict(side === 'sell' ? 'You do not hold enough units.' : 'Not enough simulated cash.', 'INSUFFICIENT_BALANCE');
  }
  const { rows } = await client.query(
    `INSERT INTO pool_orders (id, market_id, account_id, client_key, side, face_cents, limit_e4, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp()) RETURNING ${orderView}`, [newId('ord'), market.id, account, clientKey, side, face, limit]);
  return { order: rows[0], idempotent: false };
}

export async function cancelOrder(db, principal, orderId, cutoff = null) {
  requirePermission(principal, 'trade');
  const own = (await db.query('SELECT market_id FROM pool_orders WHERE id = $1 AND account_id = $2', [orderId, principal.actorId])).rows[0];
  if (!own) throw new ApiError(404, 'Order unavailable.', 'ORDER_NOT_FOUND');
  // Lock the market first so a cancellation cannot race the daily batch.
  return onMarket(db, principal, 'trade', own.market_id, async (client) => {
    const { rows } = await client.query(
      `UPDATE pool_orders SET status = 'cancelled', updated_at = NOW() WHERE id = $1
       AND (status = 'cancelled' OR (status = 'open' AND ($2::time IS NULL OR
         clock_timestamp() AT TIME ZONE 'UTC' <
         ((created_at AT TIME ZONE 'UTC' - ($2::time - time '00:00'))::date + 1) + $2::time)))
       RETURNING ${orderView}`, [orderId, cutoff]);
    if (!rows[0]) throw conflict('This order is past cutoff or already closed.', 'ORDER_CLOSED');
    return { order: rows[0] };
  });
}

// ---------- Daily batch ----------

async function revenueWindow(client, marketId, day, length) {
  const { rows } = await client.query(
    `SELECT r.amount_cents FROM generate_series($2::date - ($3::int - 1), $2::date, interval '1 day') AS d(day)
       LEFT JOIN pool_revenue_readings r ON r.market_id = $1 AND r.day = d.day::date ORDER BY d.day`, [marketId, day, length]);
  return rows.map((r) => r.amount_cents);
}

const RUN_COLUMNS = `day::text AS day, trust_e4, unpaid_cents, month_revenue_cents, months_to_repay::float8 AS months_to_repay, sell_e4, buy_e4, match_e4,
  reasons, offered_cents, matched_cents, pool_bought_cents, pool_sold_cents, pool_nav_cents`;

async function readRun(client, marketId, day) {
  const run = (await client.query(`SELECT ${RUN_COLUMNS} FROM pool_runs WHERE market_id = $1 AND day = $2`, [marketId, day])).rows[0];
  if (!run) return null;
  const { rows: trades } = await client.query(
    'SELECT seller_key, buyer_key, face_cents, price_e4, cash_cents, holdback_cents FROM pool_trades WHERE market_id = $1 AND day = $2 ORDER BY created_at, id', [marketId, day]);
  return { run, trades };
}

/**
 * Run the batch for one day. Repeating a day returns the first result.
 * The monitor can only halt the pool; see risk.mjs.
 */
export async function runDay(db, principal, marketId, { day, cutoffAt = null, monitor = null, rules = DEFAULT_RULES } = {}) {
  requirePermission(principal, 'operate');
  pastOrToday(day, 'day');
  await assertEnabled(db);
  const before = await getMarket(db, marketId);
  const done = await readRun(db, marketId, day);
  if (done) return { ...done, idempotent: true };

  // A monitor may take many seconds, so ask before taking any lock.
  const dailyRevenue = await revenueWindow(db, marketId, day, rules.revenueWindowDays);
  const verdict = await askMonitor(before.status === 'open' ? monitor : null, {
    marketId, day,
    dailyRevenue,
    unpaidCents: before.unpaid_cents, shareBps: before.share_bps, trustE4: before.trust_e4, maturesOn: before.matures_on,
  });

  return onMarket(db, principal, 'operate', marketId, async (client, market) => {
    const raced = await readRun(client, marketId, day);
    if (raced) return { ...raced, idempotent: true };
    if (!['open', 'late'].includes(market.status)) throw conflict('This market is not trading.', 'MARKET_NOT_OPEN');
    if (market.last_run_day && day < market.last_run_day) throw conflict('A later day has already run.', 'DAY_OUT_OF_ORDER');

    const readings = await revenueWindow(client, marketId, day, rules.revenueWindowDays);
    if (market.status !== before.status || market.unpaid_cents !== before.unpaid_cents ||
        market.trust_e4 !== before.trust_e4 || readings.some((x, i) => x !== dailyRevenue[i])) {
      throw conflict('Market inputs changed during the risk check. Retry.', 'INPUTS_CHANGED');
    }
    if (verdict.halt) {
      const { rows } = await client.query(
        `INSERT INTO pool_halts (id, market_id, source, reason, probability_bps) VALUES ($1, $2, 'monitor', $3, $4)
         ON CONFLICT (market_id) WHERE lifted_at IS NULL DO NOTHING RETURNING id`, [newId('halt'), marketId, verdict.reason, verdict.probabilityBps]);
      if (rows.length) await audit(client, null, marketId, 'pool_halted', { reason: verdict.reason });
    }
    const halted = (await client.query('SELECT 1 FROM pool_halts WHERE market_id = $1 AND lifted_at IS NULL', [marketId])).rows.length > 0;
    const late = market.status === 'late';

    let state = await loadState(client, market);
    if (!late) await releaseHoldbacks(client, state, marketId, day);
    const revenue = monthlyRevenue(readings, rules);
    // Orders submitted at the cutoff belong to the next auction.
    if (cutoffAt) {
      await client.query(
        `UPDATE pool_orders SET status='unfilled', updated_at=NOW()
         WHERE market_id=$1 AND status='open' AND created_at < $2::timestamptz - interval '24 hours'`,
        [marketId, cutoffAt]);
    }
    const { rows: orders } = await client.query(
      `SELECT id, account_id, side, face_cents, limit_e4 FROM pool_orders
       WHERE market_id=$1 AND status='open' AND ($2::timestamptz IS NULL OR created_at < $2)
       ORDER BY seq`, [marketId, cutoffAt]);

    // The shadow model has no execution path to the pool. A malformed observation
    // or failed inference must not veto a valid batch or disable baseline controls.
    if (!late && process.env.POOL_ENGINE_RISK_AGENT !== 'off') {
      await client.query('SAVEPOINT shadow_risk');
      try {
        await sealPrediction(client, { market, day, dailyRevenue: readings, orders, cutoffAt });
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT shadow_risk');
        await audit(client, principal, marketId, 'shadow_risk_unavailable', { day });
      }
      await client.query('RELEASE SAVEPOINT shadow_risk');
    }
    state.openingSize = Number((await client.query(
      `SELECT COALESCE(SUM(amount_cents),0) + (SELECT COALESCE(SUM((details->>'units')::bigint),0)
       FROM lp_capital_events WHERE market_id=$1 AND kind='subscribe') AS n FROM lp_contributions WHERE market_id=$1`, [marketId])).rows[0].n) || state.poolSize;
    const pendingExit = (await client.query(
      `SELECT 1 FROM lp_requests r WHERE market_id=$1 AND units >
       COALESCE((SELECT SUM(p.units) FROM lp_payments p WHERE p.request_id=r.id),0) LIMIT 1`, [marketId])).rows.length > 0;
    const result = decideDay(state, orders.map((o) => ({ id: o.id, who: o.account_id, side: o.side, face: o.face_cents, limit: o.limit_e4 })), {
      monthRevenue: revenue,
      daysToMaturity: daysBetween(day, market.matures_on),
      daysToReconcile: daysToReconcile(day, market.reconcile_day),
      haltPool: halted,
      pendingExit,
      late,
    }, rules);
    state = applyTrades(state, result.trades);

    await client.query(
      `INSERT INTO pool_runs (market_id, day, trust_e4, unpaid_cents, month_revenue_cents, months_to_repay, sell_e4, buy_e4, match_e4,
         reasons, offered_cents, matched_cents, pool_bought_cents, pool_sold_cents, pool_nav_cents, rules_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,$16::jsonb)`,
      [marketId, day, state.trustE4, state.unpaid, revenue == null ? null : Math.round(revenue),
        // Cap the stored value: near-zero revenue makes it meaninglessly large.
        result.months == null ? null : Math.min(result.months, 99_999_999).toFixed(4),
        result.sell, result.buy, result.matchPrice, JSON.stringify(result.reasons), result.offered, result.matched,
        result.poolBought, result.poolSold, result.nav, JSON.stringify(rules)]);

    const filled = new Map();
    for (const t of result.trades) {
      const tradeId = newId('ptr');
      await client.query(
        `INSERT INTO pool_trades (id, market_id, day, seller_key, buyer_key, sell_order_id, buy_order_id, face_cents, price_e4, cash_cents, holdback_cents)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [tradeId, marketId, day, t.seller, t.buyer, t.sellOrder, t.buyOrder, t.face, t.price, t.cash, t.holdback]);
      await post(client, marketId, t.seller, 'trade', { cash: t.cash - t.holdback, face: -t.face }, tradeId);
      await post(client, marketId, t.buyer, 'trade', { cash: t.holdback - t.cash, face: t.face }, tradeId);
      if (t.holdback > 0) {
        await client.query('INSERT INTO pool_holdbacks (trade_id, market_id, account_key, amount_cents, release_on) VALUES ($1,$2,$3,$4,$5)',
          [tradeId, marketId, t.seller, t.holdback, addDays(day, rules.holdbackDays)]);
      }
      for (const id of [t.sellOrder, t.buyOrder]) if (id) filled.set(id, (filled.get(id) ?? 0) + t.face);
    }
    for (const o of orders) {
      const n = filled.get(o.id) ?? 0;
      await client.query('UPDATE pool_orders SET status = $2, filled_face_cents = $3, run_day = $4, updated_at = NOW() WHERE id = $1',
        [o.id, n === 0 ? 'unfilled' : n === o.face_cents ? 'filled' : 'partial', n, day]);
    }
    await saveMarket(client, marketId, state);
    await client.query('UPDATE pool_markets SET last_run_day = $2 WHERE id = $1', [marketId, day]);
    if (pendingExit && !late && !halted) {
      const updated = await getMarket(client, marketId);
      const book = await lp.readBook(client, updated);
      const quote = await lp.valuation(client, updated, state, book);
      if (quote && !quote.redemption_block) {
        await settleBook(client, principal, updated, book, { client_key: 'batch:' + day }, quote);
      }
    }
    await audit(client, principal, marketId, 'day_run', { day, trades: result.trades.length, reasons: result.reasons });
    return { ...(await readRun(client, marketId, day)), idempotent: false };
  });
}

// ---------- Queries ----------

export async function listMarkets(db, principal) {
  requirePermission(principal, 'read');
  await assertEnabled(db);
  const { rows } = await db.query(
    `SELECT m.id, m.round_id, m.name, m.status, m.money_mode, m.unpaid_cents, m.repayment_cap_cents, m.matures_on::text AS matures_on,
            l.day::text AS priced_on, l.sell_e4, l.buy_e4
       FROM pool_markets m
       LEFT JOIN LATERAL (SELECT day, sell_e4, buy_e4 FROM pool_runs WHERE market_id = m.id ORDER BY day DESC LIMIT 1) l ON TRUE
      ORDER BY m.created_at DESC`);
  return { markets: rows };
}

/** Market data plus the calling account's own position and orders, never anyone else's. */
export async function getMarketView(db, principal, marketId) {
  requirePermission(principal, 'read');
  return withTransaction(db, async client => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    return readMarketSnapshot(client, principal, marketId);
  });
}

async function readMarketSnapshot(db, principal, marketId) {
  await assertEnabled(db);
  const m = await getMarket(db, marketId);
  const runs = await db.query(`SELECT ${RUN_COLUMNS} FROM pool_runs WHERE market_id = $1 ORDER BY day DESC LIMIT 60`, [m.id]);
  const halt = await db.query('SELECT source, raised_at FROM pool_halts WHERE market_id = $1 AND lifted_at IS NULL', [m.id]);
  const mine = await db.query('SELECT cash_cents, face_cents FROM pool_accounts WHERE market_id = $1 AND account_key = $2', [m.id, principal.actorId]);
  const held = await db.query("SELECT amount_cents, release_on::text AS release_on FROM pool_holdbacks WHERE market_id = $1 AND account_key = $2 AND status = 'held' ORDER BY release_on", [m.id, principal.actorId]);
  const orders = await db.query(`SELECT ${orderView} FROM pool_orders WHERE market_id = $1 AND account_id = $2 ORDER BY seq DESC LIMIT 50`, [m.id, principal.actorId]);
  const poolAcct = await db.query('SELECT cash_cents, face_cents FROM pool_accounts WHERE market_id = $1 AND account_key = $2', [m.id, POOL]);
  const last = runs.rows[0];
  const account = poolAcct.rows[0];
  const nav = lp.currentNav(m, { held: m.pool_held_cents, accounts: {
    [POOL]: { cash: account.cash_cents, face: account.face_cents },
  } }, last);
  return {
    market: m,
    halt: halt.rows[0] ?? null,
    pool: {
      ...poolAcct.rows[0],
      last_nav_cents: last?.pool_nav_cents ?? null,
      current_nav_cents: nav,
      loss_split: last?.pool_nav_cents == null ? null : splitLoss(last.pool_nav_cents,
        m.pool_size_cents + Number((await db.query(
          'SELECT COALESCE(SUM(units),0) AS n FROM lp_payments WHERE market_id=$1 AND day >= $2',
          [marketId, last.day])).rows[0].n), m.first_loss_cents),
    },
    runs: runs.rows,
    my: { ...(mine.rows[0] ?? { cash_cents: 0, face_cents: 0 }), holdbacks: held.rows, orders: orders.rows },
  };
}

/** Self-check: balances equal the ledger, face values sum to the unpaid amount, holdbacks match. */
export async function verifyMarket(client, marketId) {
  const m = await getMarket(client, marketId);
  const q = async (sql) => Number((await client.query(sql, [marketId])).rows[0].n);
  const drift = await q(
    `SELECT COUNT(*) AS n FROM pool_accounts a
       LEFT JOIN (SELECT account_key, SUM(cash_delta) AS c, SUM(face_delta) AS f FROM pool_ledger WHERE market_id = $1 GROUP BY account_key) l USING (account_key)
      WHERE a.market_id = $1 AND (a.cash_cents <> COALESCE(l.c, 0) OR a.face_cents <> COALESCE(l.f, 0))`);
  const face = await q('SELECT COALESCE(SUM(face_cents), 0) AS n FROM pool_accounts WHERE market_id = $1');
  const held = await q("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM pool_holdbacks WHERE market_id = $1 AND status = 'held'");
  const problems = [];
  const lpDrift = await q(
    `WITH payouts AS (
       SELECT p.id,p.amount_cents,r.account_id FROM lp_payments p JOIN lp_requests r ON r.id=p.request_id
       WHERE p.market_id=$1
     ), transfers AS (
       SELECT ref,account_key,cash_delta FROM pool_ledger WHERE market_id=$1 AND entry_type='lp_redemption'
     )
     SELECT COUNT(*) AS n FROM (
       SELECT COALESCE(p.id,t.ref) FROM payouts p FULL JOIN transfers t ON t.ref=p.id
       GROUP BY p.id,t.ref HAVING COUNT(*) <> 2 OR
         COUNT(*) FILTER (WHERE t.account_key='pool' AND t.cash_delta=-p.amount_cents) <> 1 OR
         COUNT(*) FILTER (WHERE t.account_key=p.account_id AND t.cash_delta=p.amount_cents) <> 1
     ) mismatches`);
  if (lpDrift) problems.push(`${lpDrift} LP payout(s) differ from the ledger`);
  const contributions = await q('SELECT COALESCE(SUM(amount_cents),0) AS n FROM lp_contributions WHERE market_id=$1');
  if (contributions) {
    const added = await q("SELECT COALESCE(SUM((details->>'units')::bigint),0) AS n FROM lp_capital_events WHERE market_id=$1 AND kind='subscribe'");
    const redeemed = await q('SELECT COALESCE(SUM(units),0) AS n FROM lp_payments WHERE market_id=$1');
    if (contributions + added - redeemed !== m.pool_size_cents) problems.push('LP unit supply mismatch');
  }
  if (drift) problems.push(`${drift} account(s) differ from the ledger`);
  if (face !== m.unpaid_cents) problems.push(`units ${face} differ from unpaid ${m.unpaid_cents}`);
  if (held !== m.pool_held_cents) problems.push(`holdbacks ${held} differ from ${m.pool_held_cents}`);
  return { ok: problems.length === 0, problems };
}



// A grant authorizes one exact instruction. The twin cannot supply order fields.
export function grantOrder(db, principal, marketId, data) {
  const { face, side, limit, clientKey } = parseOrder(data);
  const { twin_id: twin, ttl_seconds: ttl } = data;
  if (!isAccountId(twin) || !Number.isInteger(ttl) || ttl < 1 || ttl > 86400) {
    throw bad('Provide twin_id and ttl_seconds (1-86400).', 'INVALID_GRANT');
  }
  return onMarket(db, principal, 'trade', marketId, async (client, market) => {
    const args = [market.id, principal.actorId, clientKey];
    const prior = (await client.query(
      'SELECT * FROM pool_twin_grants WHERE market_id=$1 AND account_id=$2 AND client_key=$3', args)).rows[0];
    if (prior) {
      if (prior.twin_id !== twin || prior.side !== side || prior.face_cents !== face ||
          prior.limit_e4 !== limit || prior.ttl_seconds !== ttl) {
        throw conflict('Grant key already used.', 'CLIENT_KEY_REUSED');
      }
      return { grant: prior, idempotent: true };
    }
    if (market.status !== 'open') throw conflict('Market is closed.', 'MARKET_NOT_OPEN');
    const { rows } = await client.query(
      `INSERT INTO pool_twin_grants
       (market_id,account_id,client_key,id,twin_id,side,face_cents,limit_e4,ttl_seconds,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp()+make_interval(secs => $9::integer))
       RETURNING *`, [...args, newId('grant'), twin, side, face, limit, ttl]);
    return { grant: rows[0], idempotent: false };
  });
}

export function useGrant(db, principal, marketId, id, action) {
  const revoke = action === 'revoke';
  return onMarket(db, principal, revoke ? 'trade' : 'execute-grant', marketId, async (client, market) => {
    const grant = (await client.query(
      `SELECT *, expires_at <= clock_timestamp() AS expired FROM pool_twin_grants
       WHERE id=$1 AND market_id=$2 AND ${revoke ? 'account_id' : 'twin_id'}=$3 FOR UPDATE`,
      [id, market.id, principal.actorId])).rows[0];
    if (!grant) throw new ApiError(404, 'Grant unavailable.', 'GRANT_NOT_FOUND');
    if (revoke) {
      if (grant.order_id) throw conflict('Cancel the submitted order instead.', 'ALREADY_SUBMITTED');
      await client.query('UPDATE pool_twin_grants SET revoked=true WHERE id=$1', [id]);
      return { revoked: true };
    }
    if (!grant.order_id && (grant.revoked || grant.expired)) throw conflict('Grant inactive.', 'GRANT_INACTIVE');
    const result = await insertOrder(client, market, grant.account_id, {
      face: grant.face_cents, side: grant.side, limit: grant.limit_e4, clientKey: 'twin:' + id,
    });
    if (!grant.order_id) await client.query('UPDATE pool_twin_grants SET order_id=$2 WHERE id=$1', [id, result.order.id]);
    return result;
  });
}

export async function orderDetails(db, principal, id) {
  requirePermission(principal, 'trade');
  await assertEnabled(db);
  const { rows } = await db.query(
    `SELECT ${orderView},
      (SELECT twin_id FROM pool_twin_grants WHERE order_id=o.id) AS twin_id,
      (SELECT json_agg(json_build_object('face_cents',face_cents,'price_e4',price_e4,
        'cash_cents',cash_cents,'holdback_cents',holdback_cents,
        'pool_trade',seller_key='pool' OR buyer_key='pool') ORDER BY created_at,id)
       FROM pool_trades WHERE sell_order_id=o.id OR buy_order_id=o.id) AS fills
     FROM pool_orders o WHERE id=$1 AND account_id=$2`, [id, principal.actorId]);
  if (!rows.length) throw new ApiError(404, 'Order unavailable.', 'ORDER_NOT_FOUND');
  return { order: { ...rows[0], fills: rows[0].fills ?? [] } };
}

// LP accounting shares the market lock and transaction with the trading ledger.
function lpAction(action) {
  return (db, principal, marketId, data = {}) => {
    const operator = principal?.role === 'operator';
    const permission = action === 'redeem' || (action === 'statement' && !operator) ? 'trade' : 'operate';
    return onMarket(db, principal, permission, marketId, async (client, market) => {
      const book = await lp.readBook(client, market);
      if (action === 'register') {
        const result = await lp.register(client, market, book, data);
        if (!result.idempotent) await audit(client, principal, marketId, 'lp_registered', { accounts: data.contributions.length });
        return result;
      }
      if (!market.pool_size_cents) throw conflict('Funded pool required.', 'MARKET_NOT_OPEN');
      const state = await loadState(client, market);
      const quote = await lp.valuation(client, market, state, book, action === 'preview' ? data.queue ?? [] : book.queue);
      if (action === 'subscribe' || action === 'liquidate') {
        if (!book.accounts.size) throw conflict('Register opening contributions first.', 'LP_NOT_REGISTERED');
        return recordCapital(client,principal,market,book,state,quote,action,data);
      }
      if (book.final && action !== 'statement') throw conflict('Pool liquidated.', 'LP_FINAL');
      if (action === 'preview') {
        if (!quote) throw conflict('A priced batch after reconciliation is required.', 'LP_MARK_MISSING');
        return quote;
      }
      if (!book.accounts.size) throw conflict('Register opening contributions first.', 'LP_NOT_REGISTERED');
      if (action === 'statement') {
        const mine = row => operator || row.account_id === principal.actorId;
        const accounts = [...book.accounts.values()].filter(mine);
        if (!accounts.length) throw new ApiError(404, 'LP account unavailable.', 'LP_NOT_FOUND');
        const { rows: payments } = await client.query(
          `SELECT p.*,r.account_id FROM lp_payments p JOIN lp_requests r ON r.id=p.request_id
           WHERE p.market_id=$1 AND ($2::text IS NULL OR r.account_id=$2) ORDER BY p.created_at,p.id`,
          [marketId, operator ? null : principal.actorId]);
        for (const h of accounts) {
          const senior = state.poolSize - market.first_loss_cents;
          h.equity_cents = book.final ? 0 : !quote ? null : h.tranche === 'junior' ? quote.loka_equity_cents :
            senior ? Number(BigInt(quote.anchor_equity_cents) * BigInt(h.units) / BigInt(senior)) : 0;
        }
        return { accounts, payments, requests: book.requests.filter(mine),
          liquidated: !!book.final, capital: book.capital.map(c => operator ? c :
            {kind:c.kind,created_at:c.created_at,allocations:c.details.allocations.filter(mine)}),
          as_of: quote?.as_of, nav_cents: quote?.nav_cents, opening_cents: book.openingSize };
      }
      if (action === 'redeem') {
        const result = await lp.requestExit(client, market, book, principal.actorId, data, quote);
        if (!result.idempotent) await audit(client, principal, marketId, 'lp_requested', { id: result.request.id });
        return result;
      }
      if (data.client_key?.startsWith?.('batch:')) throw bad('Reserved key.', 'INVALID_CLIENT_KEY');
      return settleBook(client, principal, market, book, data, quote);
    });
  };
}

export const lpSubscribe = lpAction('subscribe');
export const lpLiquidate = lpAction('liquidate');
export const lpRegister = lpAction('register');
export const lpPreview = lpAction('preview');
export const lpStatement = lpAction('statement');
export const lpRedeem = lpAction('redeem');
export const lpSettle = lpAction('settle');

async function settleBook(client, principal, market, book, data, quote) {
  const marketId = market.id;
  const result = await lp.settle(client, market, book, data, quote, async (owner, amount, ref) => {
    await ensureAccount(client, marketId, owner);
    await post(client, marketId, POOL, 'lp_redemption', { cash: -amount }, ref);
    await post(client, marketId, owner, 'lp_redemption', { cash: amount }, ref);
  });
  if (!result.idempotent) await audit(client, principal, marketId, 'lp_settled',
    { key: data.client_key, units: result.redeemed_units });
  return result;
}

// Shadow reports are internal, never trade instructions.
export function recordRiskObservation(db, principal, marketId, { day, signals }) {
  pastOrToday(day, 'day');
  if (!validateSignals(signals)) throw bad('Invalid simulated operating signals.', 'INVALID_SIGNALS');
  return onMarket(db, principal, 'operate', marketId, async (client, market) => {
    const prior = (await client.query(
      'SELECT signals=$3::jsonb AS same FROM risk_observations WHERE market_id=$1 AND day=$2',
      [marketId, day, JSON.stringify(signals)])).rows[0];
    if (prior?.same) return { day, idempotent: true };
    if (prior || (market.last_run_day && day <= market.last_run_day)) {
      throw conflict('Observations for this day are sealed.', 'RISK_DAY_SEALED');
    }
    await client.query('INSERT INTO risk_observations(market_id,day,signals,recorded_by) VALUES ($1,$2,$3,$4)',
      [marketId,day,JSON.stringify(signals),principal.actorId]);
    return { day, idempotent: false };
  });
}

export function riskReports(db, principal, marketId) {
  return onMarket(db, principal, 'halt', marketId, async client => {
    const { rows } = await client.query(
      `SELECT p.payload,p.digest,p.created_at,r.finding,r.note,r.reviewer,r.created_at AS reviewed_at
       FROM risk_predictions p LEFT JOIN risk_reviews r USING (market_id,day)
       WHERE p.market_id=$1 ORDER BY p.day DESC LIMIT 90`, [marketId]);
    return { reports: rows.map(({ payload, ...row }) => ({
      ...JSON.parse(payload), ...row, verified: digest(payload) === row.digest,
    })) };
  });
}

export function reviewRisk(db, principal, marketId, { day, finding, note }) {
  pastOrToday(day, 'day');
  if (!['confirm','dismiss','investigate'].includes(finding) ||
      typeof note !== 'string' || !note.trim() || note.length > 500) throw bad('Invalid review.', 'INVALID_REVIEW');
  return onMarket(db, principal, 'halt', marketId, async client => {
    const { rows } = await client.query(
      `INSERT INTO risk_reviews(market_id,day,reviewer,finding,note)
       SELECT market_id,day,$3,$4,$5 FROM risk_predictions WHERE market_id=$1 AND day=$2
       ON CONFLICT DO NOTHING RETURNING finding`, [marketId,day,principal.actorId,finding,note]);
    if (!rows.length) throw conflict('Prediction missing or already reviewed.', 'REVIEW_UNAVAILABLE');
    return { day, finding };
  });
}

async function recordCapital(client,principal,m,book,state,quote,kind,data) {
  const key=data.client_key;
  if(typeof key!=='string'||!key.trim()||key.length>128) throw bad('Invalid key.','INVALID_CLIENT_KEY');
  const prior=(await client.query('SELECT kind,details FROM lp_capital_events WHERE market_id=$1 AND client_key=$2',[m.id,key])).rows[0];
  if(prior) {
    const fields=kind==='subscribe'?['amount_cents','account_id']:['recovery_cents'];
    if(prior.kind!==kind||fields.some(f=>prior.details[f]!==data[f])) throw conflict('Key reused.','CLIENT_KEY_REUSED');
    return {...prior.details,idempotent:true};
  }
  if(book.final) throw conflict('Pool liquidated.','LP_FINAL');
  const ref=newId('capital');
  let result;
  if(kind==='subscribe') {
    result=lp.subscription(m,book,quote,data);
    if(result.joined) await client.query("INSERT INTO lp_contributions(market_id,account_id,tranche,amount_cents) VALUES ($1,$2,'senior',0)",[m.id,result.account_id]);
    await post(client,m.id,POOL,'lp_subscription',{cash:result.amount_cents},ref);
    await client.query('UPDATE pool_markets SET pool_size_cents=pool_size_cents+$2,first_loss_cents=first_loss_cents+$3 WHERE id=$1',
      [m.id,result.units,result.junior_units]);
  } else {
    if((await client.query('SELECT 1 FROM pool_halts WHERE market_id=$1 AND lifted_at IS NULL',[m.id])).rows.length)
      throw conflict('Resolve active halt first.','LP_WINDOW_CLOSED');
    result=lp.liquidation(m,book,state,data);
    await post(client,m.id,POOL,'lp_recovery',{cash:result.recovery_cents},ref);
    for(const a of result.allocations) {
      await ensureAccount(client,m.id,a.account_id);
      await post(client,m.id,POOL,'lp_final',{cash:-a.amount_cents},ref);
      await post(client,m.id,a.account_id,'lp_final',{cash:a.amount_cents},ref);
    }
  }
  result.ref=ref;
  await client.query('INSERT INTO lp_capital_events(market_id,client_key,kind,details) VALUES ($1,$2,$3,$4)',
    [m.id,key,kind,JSON.stringify(result)]);
  await audit(client,principal,m.id,'lp_'+kind,{ref,key});
  return {...result,idempotent:false};
}

// Provider-facing daily data. Reuse the existing revenue and risk stores atomically.
export function ingestEnterpriseDay(db, principal, marketId, data) {
  const { day, amount_cents: amount, source, signals }=data;
  pastOrToday(day,'day');
  if(data.currency!=='USD'||data.verified!==true||!isAccountId(source)||
      !Number.isSafeInteger(amount)||amount<0||amount>MAX_CENTS||
      (signals!==undefined&&!validateSignals(signals))) throw bad('Expected verified daily USD data.','INVALID_DAILY_FEED');
  return onMarket(db,principal,'ingest',marketId,async (client,m)=>{
    const prev=(await client.query('SELECT source,amount_cents FROM pool_revenue_readings WHERE market_id=$1 AND day=$2',[marketId,day])).rows[0];
    if(prev && (prev.amount_cents!==amount || prev.source!==source)) throw conflict('Revenue mismatch.','READING_EXISTS');
    const sig=signals && (await client.query('SELECT signals=$3::jsonb AS same FROM risk_observations WHERE market_id=$1 AND day=$2',
      [marketId,day,JSON.stringify(signals)])).rows[0];
    if(sig && !sig.same) throw conflict('Signals mismatch.','RISK_DAY_SEALED');
    if(prev && (!signals||sig)) return {day,idempotent:true};
    if(m.last_run_day && day<=m.last_run_day) throw conflict('Batch already processed.','DAY_SEALED');
    if(!prev) await client.query('INSERT INTO pool_revenue_readings(market_id,day,amount_cents,source,recorded_by) VALUES($1,$2,$3,$4,$5)',
      [marketId,day,amount,source,principal.actorId]);
    if(signals && !sig) await client.query('INSERT INTO risk_observations(market_id,day,signals,recorded_by) VALUES($1,$2,$3,$4)',
      [marketId,day,JSON.stringify(signals),principal.actorId]);
    await audit(client,principal,marketId,'enterprise_day',{day,source});
    return {day,idempotent:false};
  });
}
