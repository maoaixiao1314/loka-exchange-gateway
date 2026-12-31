import { loadCutoff, sweep, startScheduler } from '../src/scheduler.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { openLocalDb } from './database.mjs';
import { loadKeys } from '../src/auth.mjs';
import { createApp } from '../src/server.mjs';
import { addDays, daysToReconcile, verifyMarket } from '../src/service.mjs';

const DAY = '2026-12-10';
const keys = { twin: 'x'.repeat(32), trader: 't'.repeat(32), risk: 'r'.repeat(32), operator: 'o'.repeat(32) };
const investments = [{ account_id: 'ann', paid_cents: 12_000_000 }, { account_id: 'ben', paid_cents: 8_000_000 }];
const round = { round_id: 'round-1', name: 'Demo AI Co', share_bps: 1_000, repayment_cap_cents: 24_000_000, matures_on: '2028-08-01', investments };

async function setup(t, { open = true, monitor = null, cutoff = null, drop = false } = {}) {
  const db = await openLocalDb();
  const app = createApp({ db, keys:{ ...keys, metrics:'m'.repeat(32), feed:'f'.repeat(32) }, monitor, cutoff,
    admin:{ADMIN_PASSWORD:'a'.repeat(32),VIEWER_PASSWORD:'v'.repeat(32)} }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(async () => {
    app.closeAllConnections();
    await new Promise((resolve) => app.close(resolve));
    await db.end();
  });
  const [ann, ben, cat] = ['ann', 'ben', 'cat'].map((id) => ({ id, role: 'trader' }));
  const operator = { id: 'op-1', role: 'operator' };
  const risk = { id: 'risk-1', role: 'risk' };
  const call = async (who, method, path, body, expected = 200) => {
    const res = await fetch(`http://127.0.0.1:${app.address().port}/v1${path}`, {
      method,
      headers: who ? { authorization: `Bearer ${keys[who.role]}`, 'x-actor-id': who.id } : {},
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    });
    const data = await res.json();
    assert.equal(res.status, expected, `${path}: ${JSON.stringify(data)}`);
    return data;
  };
  const { market } = await call(operator, 'POST', '/markets', round);
  const base = `/markets/${market.id}`;
  if (open) {
    for (const period of ['2026-08', '2026-09', '2026-10', '2026-11']) await call(operator, 'POST', `${base}/reconcile`, { period, paid: true, amount_cents: 1_750_000 });
    await call(operator, 'POST', `${base}/open`, { pool_size_cents: 6_000_000, first_loss_cents: 1_200_000 });
    await db.query(
      `INSERT INTO pool_revenue_readings (market_id, day, amount_cents, source, recorded_by)
       SELECT $1, d::date, CASE WHEN $2::boolean AND d >= '2026-12-04' THEN 100 ELSE 566667 END, 'test', 'op-1' FROM generate_series('2026-10-01'::date, '2026-12-28'::date, interval '1 day') d`, [market.id, drop]);
    await call(operator, 'POST', `${base}/simulated-cash`, { account_id: 'cat', amount_cents: 5_000_000 });
  }
  const order = (who, side, face_cents, limit_e4, client_key = `${side}-${face_cents}-${limit_e4}`, expected = 200) =>
    call(who, 'POST', `${base}/orders`, { side, face_cents, limit_e4, client_key }, expected);
  const run = (day = DAY, expected = 200) => call(operator, 'POST', `${base}/run`, { day }, expected);
  const consistent = async () => assert.deepEqual(await verifyMarket(db, market.id), { ok: true, problems: [] });
  return { db, app, call, base, order, run, consistent, ann, ben, cat, operator, risk, marketId: market.id };
}

test('paid investments become units, and the pool opens only after three on-time payments', async (t) => {
  const x = await setup(t, { open: false });
  assert.equal((await x.call(x.ann, 'GET', x.base)).my.face_cents, 14_400_000);
  assert.equal((await x.call(x.ben, 'GET', x.base)).my.face_cents, 9_600_000);
  await x.order(x.ann, 'sell', 100, 5_000, 'k', 409);
  await x.call(x.operator, 'POST', `${x.base}/reconcile`, { period: '2026-08', paid: true, amount_cents: 1_000_000 });
  await x.call(x.operator, 'POST', `${x.base}/reconcile`, { period: '2026-09', paid: true, amount_cents: 1_000_000 });
  await x.call(x.operator, 'POST', `${x.base}/open`, { pool_size_cents: 6_000_000, first_loss_cents: 1_200_000 }, 409);
  await x.consistent();
});

test('one day end to end: people first, pool second, money and units add up', async (t) => {
  const x = await setup(t);
  await x.order(x.ann, 'sell', 300_000, 8_000);
  await x.order(x.cat, 'buy', 100_000, 9_000);
  const { run, trades } = await x.run();
  assert.deepEqual([run.sell_e4, run.buy_e4, run.unpaid_cents], [9_044, 8_179, 17_000_000]);
  assert.deepEqual([run.matched_cents, run.pool_bought_cents], [100_000, 170_000]);
  assert.equal(trades.length, 2);
  const ann = (await x.call(x.ann, 'GET', x.base)).my;
  assert.equal(ann.orders[0].status, 'partial');
  assert.equal(ann.orders[0].filled_face_cents, 270_000);
  assert.deepEqual(ann.holdbacks, [{ amount_cents: 20_856, release_on: '2027-01-24' }]);
  assert.equal((await x.call(x.cat, 'GET', x.base)).my.face_cents, 100_000);
  await x.consistent();

  // Running the same day again changes nothing.
  const again = await x.run();
  assert.equal(again.idempotent, true);
  assert.deepEqual(again.run, run);
  await x.run(addDays(DAY, -1), 409);
  await x.run('2999-01-01', 400);
});

test('two simultaneous runs of one day settle once', async (t) => {
  const x = await setup(t);
  await x.order(x.ann, 'sell', 100_000, 8_000);
  const results = await Promise.all([x.run(), x.run()]);
  assert.deepEqual(results.map((r) => r.idempotent).sort(), [false, true]);
  assert.equal((await x.db.query('SELECT COUNT(*)::int AS n FROM pool_trades', [])).rows[0].n, 1);
  await x.consistent();
});

test('orders cannot exceed holdings, face both ways, or reuse a key; cancelling frees the balance', async (t) => {
  const x = await setup(t);
  const { order } = await x.order(x.ann, 'sell', 10_000_000, 8_000, 'one');
  assert.equal((await x.order(x.ann, 'sell', 10_000_000, 8_000, 'one')).idempotent, true);
  await x.order(x.ann, 'sell', 10_000_000, 7_000, 'one', 409);
  await x.order(x.ann, 'sell', 1_000_000, 8_000, 'two', 409);
  await x.order(x.ann, 'buy', 100, 9_000, 'three', 409);
  await x.order(x.cat, 'buy', 6_000_000, 9_000, 'four', 409);
  await x.call(x.ben, 'POST', `/orders/${order.id}/cancel`, {}, 404);
  await x.call(x.ann, 'POST', `/orders/${order.id}/cancel`, {});
  await x.order(x.ann, 'sell', 1_000_000, 8_000, 'two');
});

test('a missed payment stops everything until it is made up; default keeps the holdback', async (t) => {
  const x = await setup(t);
  await x.order(x.ann, 'sell', 100_000, 8_000);
  await x.run();
  const missed = await x.call(x.operator, 'POST', `${x.base}/reconcile`, { period: '2026-12', paid: false });
  assert.deepEqual([missed.market.status, missed.market.trust_e4], ['late', 9_800]);
  await x.order(x.ann, 'sell', 100_000, 8_000, 'late', 409);
  assert.deepEqual((await x.run('2026-12-11')).run.reasons, ['company_late']);

  const cured = await x.call(x.operator, 'POST', `${x.base}/reconcile`, { period: '2026-12', paid: true, amount_cents: 1_700_000 });
  assert.deepEqual([cured.market.status, cured.market.trust_e4, cured.market.unpaid_cents], ['open', 9_800, 15_300_000]);
  await x.call(x.operator, 'POST', `${x.base}/reconcile`, { period: '2026-12', paid: true, amount_cents: 1 }, 409);
  await x.consistent();

  await x.call(x.operator, 'POST', `${x.base}/default`, { reason: 'test' }, 409);
  await x.db.query("INSERT INTO pool_reconciliations (market_id, period, status, recorded_by) VALUES ($1, '2026-07', 'missed', $2)", [x.marketId, 'op-1']);
  await x.db.query("UPDATE pool_markets SET status = 'late' WHERE id = $1", [x.marketId]);
  const before = (await x.call(x.ann, 'GET', x.base)).my.cash_cents;
  await x.call(x.operator, 'POST', `${x.base}/default`, { reason: 'company stopped paying' });
  const after = (await x.call(x.ann, 'GET', x.base)).my;
  assert.deepEqual([after.cash_cents, after.holdbacks], [before, []]);
  await x.run('2026-12-12', 409);
  await x.consistent();
});

test('holdbacks are paid out on their date, and at the latest when the company has repaid in full', async (t) => {
  const x = await setup(t);
  await x.order(x.ann, 'sell', 100_000, 8_000);
  await x.run('2026-11-10');
  assert.equal((await x.call(x.ann, 'GET', x.base)).my.holdbacks[0].release_on, '2026-12-25');
  await x.order(x.ben, 'sell', 100_000, 8_000);
  await x.run('2026-12-26');
  assert.equal((await x.call(x.ann, 'GET', x.base)).my.holdbacks.length, 0);
  await x.consistent();
  await x.order(x.ben, 'sell', 100_000, 8_000, 'open-at-close');
  const { market } = await x.call(x.operator, 'POST', `${x.base}/reconcile`, { period: '2026-12', paid: true, amount_cents: 17_000_000 });
  assert.deepEqual([market.status, market.unpaid_cents, market.pool_held_cents, market.pool_cost_cents], ['closed', 0, 0, 0]);
  await x.consistent();
});

test('a monitor halts the pool, only an operator lifts it, and it cannot set a price', async (t) => {
  let answer = { halt: true, reason: 'outage reports', probabilityBps: 3_000, sell: 1, buy: 9_999 };
  const x = await setup(t, { monitor: async () => answer });
  await x.order(x.ann, 'sell', 100_000, 8_000);
  const first = await x.run();
  assert.deepEqual([first.run.reasons, first.run.buy_e4, first.run.pool_bought_cents], [['risk_halt'], 8_179, 0]);
  answer = { halt: false };
  await x.order(x.ann, 'sell', 100_000, 8_000, 'day2');
  assert.deepEqual((await x.run('2026-12-11')).run.reasons, ['risk_halt']); // a monitor cannot lift its own halt
  await x.call(x.risk, 'POST', `${x.base}/lift-halt`, {}, 403);
  await x.call(x.operator, 'POST', `${x.base}/lift-halt`, {});
  await x.order(x.ann, 'sell', 100_000, 8_000, 'day3');
  assert.equal((await x.run('2026-12-12')).run.pool_bought_cents, 100_000);
  await x.call(x.risk, 'POST', `${x.base}/halt`, { reason: 'manual check' });
  assert.deepEqual((await x.run('2026-12-13')).run.reasons, ['risk_halt']);
});

test('traders cannot operate the pool, callers without a key see nothing, and history cannot be rewritten', async (t) => {
  const x = await setup(t);
  await x.order(x.ann, 'sell', 100_000, 8_000);
  await x.run();
  for (const [path, body] of [['run', { day: '2026-12-11' }], ['revenue', { day: DAY, amount_cents: 1, source: 'x' }], ['simulated-cash', { account_id: 'ann', amount_cents: 1 }], ['halt', { reason: 'x' }], ['reconcile', { period: '2026-12', paid: true, amount_cents: 1 }]]) {
    await x.call(x.ann, 'POST', `${x.base}/${path}`, body, 403);
  }
  await x.call(null, 'GET', x.base, undefined, 401);
  const seen = JSON.stringify((await x.call(x.cat, 'GET', x.base)).my);
  assert.ok(!seen.includes('ann') && !seen.includes('100000'));
  for (const table of ['pool_ledger', 'pool_runs', 'pool_trades', 'pool_revenue_readings', 'audit_events']) {
    await assert.rejects(x.db.query(`DELETE FROM ${table}`, []), /append-only/);
  }
  await x.db.query("UPDATE engine_settings SET value = 'disabled'", []);
  await x.call(x.ann, 'GET', '/markets', undefined, 503);
  await x.order(x.ann, 'sell', 1, 8_000, 'off', 503);
});

test('days until the next reconciliation date', () => {
  assert.equal(daysToReconcile('2026-12-10', 1), 22);
  assert.equal(daysToReconcile('2026-12-01', 1), 0);
  assert.equal(daysToReconcile('2026-12-28', 5), 8);
});

test('markets are validated and created once per round', async (t) => {
  const x = await setup(t, { open: false });
  await x.call(x.operator, 'POST', '/markets', round, 409);
  await x.call(x.ann, 'POST', '/markets', { ...round, round_id: 'r2' }, 403);
  for (const wrong of [
    { investments: [] }, { investments: [...investments, investments[0]] }, { investments: [{ account_id: 'pool', paid_cents: 1 }] },
    { repayment_cap_cents: 19_999_999 }, { share_bps: 0 }, { matures_on: '2028-02-30' },
  ]) await x.call(x.operator, 'POST', '/markets', { ...round, round_id: 'r2', ...wrong }, 400);
  // 3 equal payments of a cap that does not divide evenly still sum exactly to the cap.
  const thirds = ['a', 'b', 'c'].map((account_id) => ({ account_id, paid_cents: 100 }));
  const { market } = await x.call(x.operator, 'POST', '/markets', { ...round, round_id: 'r3', repayment_cap_cents: 400, investments: thirds });
  assert.equal((await verifyMarket(x.db, market.id)).ok, true);
});

test('the engine is disabled until someone enables it', async (t) => {
  const db = await openLocalDb({ mode: 'disabled' });
  t.after(() => db.end());
  const app = createApp({ db, keys }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => app.close());
  const url = `http://127.0.0.1:${app.address().port}`;
  assert.equal((await fetch(`${url}/health`)).status, 200);
  const headers = { authorization: `Bearer ${keys.operator}`, 'x-actor-id': 'op-1', connection: 'close' };
  assert.equal((await fetch(`${url}/v1/markets`, { headers })).status, 503);
  assert.equal((await fetch(`${url}/v1/markets`, { headers: { ...headers, authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(`${url}/v1/markets`, { headers: { ...headers, 'x-actor-id': 'pool' } })).status, 400);
  assert.equal((await fetch(`${url}/v1/markets`, { method: 'POST', headers, body: '{' })).status, 400);
});

test('service keys must be long and distinct', () => {
  const env = { POOL_ENGINE_TRADER_KEY: keys.trader, POOL_ENGINE_RISK_KEY: keys.risk, POOL_ENGINE_OPERATOR_KEY: keys.operator };
  assert.deepEqual(loadKeys({ ...env, POOL_ENGINE_TWIN_KEY: keys.twin }), keys);
  assert.equal(loadKeys(env).twin, undefined);
  assert.throws(() => loadKeys({ ...env, POOL_ENGINE_RISK_KEY: 'short' }), /at least 32/);
  assert.throws(() => loadKeys({ ...env, POOL_ENGINE_RISK_KEY: keys.trader }), /different key/);
});

test('a twin can submit only the approved order, with owner-only settlement details', async (t) => {
  const { base, call, ann, cat, order, run, consistent } = await setup(t);
  const twin = { role: 'twin', id: 'assistant' };
  const path = base + '/twin-grants';
  const spec = { twin_id: twin.id, ttl_seconds: 600, side: 'sell', face_cents: 300000, limit_e4: 7500, client_key: 'a' };
  const { grant } = await call(ann, 'POST', path, spec);
  assert.equal((await call(ann, 'POST', path, spec)).grant.id, grant.id);
  await call(ann, 'POST', path, { ...spec, limit_e4: 5000 }, 409);
  const execute = path + '/' + grant.id + '/execute';
  await call(twin, 'POST', base + '/orders', spec, 403);
  await call(twin, 'POST', path, spec, 403);
  await call({ ...twin, id: 'other' }, 'POST', execute, {}, 404);
  await call(twin, 'POST', execute, { face_cents: 100 }, 400);
  const { order: placed } = await call(twin, 'POST', execute);
  assert.equal((await call(twin, 'POST', execute)).order.id, placed.id);
  const details = '/orders/' + placed.id;
  await call(cat, 'GET', details, null, 404);
  await call(twin, 'GET', details, null, 403);
  assert.deepEqual((await call(ann, 'GET', details)).order.fills, []);
  await order(cat, 'buy', 100000, 9000);
  await run();
  const { order: result } = await call(ann, 'GET', details);
  assert.equal(result.twin_id, twin.id);
  assert.equal(result.filled_face_cents, 270000);
  assert.equal(result.fills.length, 2);
  assert.equal(result.fills.find(f => f.pool_trade).cash_cents, 139043);
  await consistent();
});

test('only the owner can revoke and expired grants cannot execute', async (t) => {
  const { base, call, ann, cat, db } = await setup(t);
  const twin = { role: 'twin', id: 'assistant' };
  const path = base + '/twin-grants';
  for (const key of ['expire', 'revoke', 'cancel']) {
    const { grant } = await call(ann, 'POST', path, {
      twin_id: twin.id, ttl_seconds: 60, side: 'sell', face_cents: 100, limit_e4: 8000, client_key: key,
    });
    const url = path + '/' + grant.id;
    if (key === 'expire') await db.query('UPDATE pool_twin_grants SET expires_at=NOW() WHERE id=$1', [grant.id]);
    if (key === 'revoke') {
      await call(cat, 'POST', url + '/revoke', {}, 404);
      await call(ann, 'POST', url + '/revoke');
    }
    if (key === 'cancel') {
      const { order } = await call(twin, 'POST', url + '/execute');
      await call(ann, 'POST', url + '/revoke', {}, 409);
      await call(ann, 'POST', '/orders/' + order.id + '/cancel');
      assert.equal((await call(twin, 'POST', url + '/execute')).order.status, 'cancelled');
    } else await call(twin, 'POST', url + '/execute', {}, 409);
  }
});

test('scheduled auction respects cutoff, expires stale orders and resells pool inventory tomorrow', async (t) => {
  const { db, order, ann, ben, cat, call, run, consistent } = await setup(t, { cutoff: '09:00' });
  const put = async (who, side, face, date) => {
    const { order: o } = await order(who, side, face, side === 'sell' ? 7500 : 9500);
    await db.query('UPDATE pool_orders SET created_at=$1 WHERE id=$2', [date, o.id]);
    return '/orders/' + o.id;
  };
  const expired = await put(ben, 'sell', 100, '2026-12-09T08:59:59Z');
  const sale = await put(ann, 'sell', 100000, '2026-12-10T08:59:59Z');
  const buy = await put(cat, 'buy', 40000, '2026-12-10T09:00:00Z');
  const scan = (time) => sweep(db, '09:00', { now: new Date(time) });
  await run(DAY, 409);
  await call(ann, 'POST', sale + '/cancel', {}, 409);
  assert.deepEqual(await scan('2026-12-10T08:59:59Z'), []);
  const today = '2026-12-10T09:00:00Z';
  const results = (await Promise.all([scan(today), scan(today)])).flat();
  assert.equal(results.filter(r => !r.idempotent).length, 1);
  assert.equal(results[0].bought, 100000);
  assert.deepEqual(await scan(today), []);
  assert.equal((await call(ben, 'GET', expired)).order.status, 'unfilled');
  assert.equal((await call(cat, 'GET', buy)).order.status, 'open');
  const [next] = await scan('2026-12-11T12:03:00Z');
  assert.equal(next.sold, 40000);
  assert.equal((await call(cat, 'GET', buy)).order.status, 'filled');
  await consistent();
});

test('scheduled risk halt prevents pool purchases', async (t) => {
  const { db, order, ann, consistent } = await setup(t, { drop: true });
  await order(ann, 'sell', 10000, 7500);
  await db.query("UPDATE pool_orders SET created_at='2026-12-10T07:00:00Z'");
  const [result] = await sweep(db, '09:00', { now: new Date('2026-12-10T09:05:00Z') });
  assert.equal(result.bought, 0);
  assert.equal((await db.query('SELECT * FROM pool_halts')).rows.length, 1);
  await consistent();
});

test('scheduler validates configuration, starts immediately and drains on stop', async () => {
  assert.equal(loadCutoff({}), null);
  assert.throws(() => loadCutoff({ POOL_ENGINE_CUTOFF_UTC: '24:00' }));
  const cutoff = loadCutoff({ POOL_ENGINE_CUTOFF_UTC: '00:00' });
  let scans = 0;
  const stop = startScheduler({ query: async () => { scans++; return { rows: [] }; } }, cutoff);
  await stop();
  assert.equal(scans, 1);
});

test('a failed market scan retries without replaying successful batches', async (t) => {
  const { db, marketId, consistent } = await setup(t);
  const now = new Date('2026-12-10T09:30:00Z');
  const original = db.query.bind(db);
  let fail = true;
  db.query = async (sql, params) => {
    if (fail && sql.includes('FROM pool_markets WHERE id')) {
      fail = false;
      throw new Error('transient read failure');
    }
    return original(sql, params);
  };
  const [failed] = await sweep(db, '09:00', { now });
  assert.equal(failed.error, 'BATCH_FAILED');
  const [retry] = await sweep(db, '09:00', { now });
  assert.equal(retry.market, marketId);
  assert.equal(retry.trades, 0);
  assert.deepEqual(await sweep(db, '09:00', { now }), []);
  await consistent();
});

test('LP previews use recorded marks, require operator and leave the ledger untouched', async (t) => {
  const { base, operator, ann, call, run, consistent, db } = await setup(t);
  const path = base + '/lp-preview';
  const body = { queue: [{ id: 'first', units: 10000 }] };
  await call(ann, 'POST', path, body, 403);
  await call(operator, 'POST', path, body, 409);
  await run();
  assert.equal((await call(operator, 'POST', path, body)).redemption_block, 'awaiting_reconciliation');
  await call(operator, 'POST', base + '/reconcile', { period: '2026-12', paid: true, amount_cents: 100000 });
  await call(operator, 'POST', path, body, 409);
  await run('2026-12-11');
  const ledger = async () => (await db.query('SELECT COUNT(*) AS n FROM pool_ledger')).rows[0].n;
  const before = await ledger();
  const preview = await call(operator, 'POST', path, body);
  assert.equal(preview.payments[0].paid_cents, 10000);
  assert.equal(preview.nav_cents, 6000000);
  assert.equal(await ledger(), before);
  await consistent();
});

const lpFunding = { contributions: [
  { account_id: 'loka', tranche: 'junior', amount_cents: 1200000 },
  { account_id: 'ann', tranche: 'senior', amount_cents: 2000000 },
  { account_id: 'ben', tranche: 'senior', amount_cents: 2800000 },
] };
const december = { period: '2026-12', paid: true, amount_cents: 100000 };

test('LP ownership, monthly gate, locked capital and idempotent simulated transfers', async t => {
  const { call, base, operator, ann, ben, cat, risk, consistent, run } = await setup(t);
  const post = (who, action, data, status) => call(who, 'POST', base + '/' + action, data, status);
  const statement = who => call(who, 'GET', base + '/lp');
  await post(ann, 'lp-register', lpFunding, 403);
  await post(operator, 'lp-register', { contributions: lpFunding.contributions.slice(0,2) }, 409);
  await post(operator, 'lp-register', lpFunding);
  assert.ok((await post(operator, 'lp-register', lpFunding)).idempotent);
  assert.equal((await statement(operator)).accounts.length, 3);
  await call(cat, 'GET', base + '/lp', null, 404);
  const exit = { units: 2000000, client_key: 'exit' };
  await post(ann, 'lp-redeem', exit, 409);
  await post(operator, 'reconcile', december);
  await run();
  await post({ ...ann, id: 'loka' }, 'lp-redeem', exit, 403);
  await post(ann, 'lp-redeem', exit);
  assert.ok((await post(ann, 'lp-redeem', exit)).idempotent);
  await post(ann, 'lp-redeem', { ...exit, client_key: 'another' }, 409);
  await post(ben, 'lp-redeem', exit);
  assert.equal((await statement(ann)).requests.length, 1);
  await post(risk, 'halt', { reason: 'review' });
  const payment = { client_key: 'settle' };
  await post(operator, 'lp-settle', payment, 409);
  await post(ann, 'lp-settle', payment, 403);
  await post(operator, 'lift-halt');
  const results = await Promise.all([1,2].map(() => post(operator, 'lp-settle', payment)));
  assert.equal(results.filter(x => x.idempotent).length, 1);
  assert.equal(results[0].redeemed_units, 4000000);
  const report = await statement(ann);
  assert.equal(report.accounts[0].units, 0);
  assert.equal(report.accounts[0].paid_cents, 2000000);
  assert.equal(report.nav_cents, 2000000);
  assert.equal((await call(ann, 'GET', base)).my.cash_cents, 4260000 + 2000000);
  await consistent();
});

test('LP FIFO partial payout, automatic batch and final redemption from company repayment', async t => {
  const { call, base, operator, ann, ben, consistent, run, order } = await setup(t);
  const post = (who, action, data) => call(who, 'POST', base + '/' + action, data);
  await post(operator, 'lp-register', lpFunding);
  for (let d=10; d<16; d++) {
    await order(ann, 'sell', 170000, 7500, 'sell-' + d);
    await run('2026-11-' + d);
  }
  await post(ann, 'lp-redeem', { units: 2000000, client_key: 'first' });
  await post(ben, 'lp-redeem', { units: 2800000, client_key: 'second' });
  await order(ann, 'sell', 1000, 7500, 'blocked');
  const { run: batch } = await run('2026-11-16');
  assert.equal(batch.pool_bought_cents, 0);
  const report = await call(operator, 'GET', base + '/lp');
  assert.deepEqual(report.requests.map(x => x.status), ['paid','partial']);
  assert.ok(report.requests[1].queued_units > 0);
  const market = await call(operator, 'GET', base);
  const available = market.pool.cash_cents - market.market.pool_held_cents;
  assert.ok(available >= 600000 && available <= 600001); // whole units only
  await post(operator, 'reconcile', { period: '2026-12', paid: true, amount_cents: 17000000 });
  await post(operator, 'lp-settle', { client_key: 'final' });
  assert.equal((await call(ben, 'GET', base + '/lp')).requests[0].status, 'paid');
  await consistent();
});

test('a failure after debiting the pool rolls back LP payments, units and both ledger legs', async t => {
  const { call, base, operator, ann, consistent, run, db } = await setup(t);
  const post = (who, action, data, status) => call(who, 'POST', base + '/' + action, data, status);
  await post(operator, 'lp-register', lpFunding);
  await post(operator, 'reconcile', december);
  await run();
  await post(ann, 'lp-redeem', { units: 20000, client_key: 'request' });
  const before = await call(ann, 'GET', base + '/lp');
  await db.query("ALTER TABLE pool_ledger ADD CONSTRAINT simulate_failure CHECK(entry_type <> 'lp_redemption' OR cash_delta < 0)");
  const key = { client_key: 'batch-retry' };
  await post(operator, 'lp-settle', key, 503);
  assert.deepEqual(await call(ann, 'GET', base + '/lp'), before);
  await consistent();
  await db.query('ALTER TABLE pool_ledger DROP CONSTRAINT simulate_failure');
  const receipt = await post(operator, 'lp-settle', key);
  assert.equal(receipt.payments[0].paid_cents, 20000);
  await consistent();
});

test('shadow suggestions cannot stop trades and sealed decisions permit a separate review', async t => {
  const { stress, normal } = await import('../scripts/risk-fixtures.mjs');
  const { db, call, base, ann, risk, operator, run, order, consistent } = await setup(t);
  const record = (signals, status) => call(operator, 'POST', base + '/risk-observations', { day:DAY, signals }, status);
  await record({ ...stress, refund_bps: 12000 }, 400);
  await record({ ...stress, halt: true }, 400);
  await record(stress);
  assert.equal((await record(stress)).idempotent, true);
  await record(normal, 409);
  for (let i=0; i<5; i++) await order(ann, 'sell', 10000, 7500, 'risk-'+i);
  assert.equal((await run()).run.pool_bought_cents, 50000);
  await run();
  await call(ann, 'GET', base + '/risk-reports', null, 403);
  const reports = async () => (await call(risk, 'GET', base + '/risk-reports')).reports;
  const saved = await reports();
  assert.equal(saved.length, 1);
  const [r] = saved;
  assert.equal(r.prediction.recommendation,'suggest_halt');
  assert.ok(r.prediction.evidence.includes('concentrated_selling'));
  assert.equal(r.prediction.executed,false);
  assert.equal(r.prediction.baseline_halt,false);
  assert.ok(r.verified);
  await assert.rejects(db.query("UPDATE risk_predictions SET payload='{}'"), /append-only/);
  const review = { day:DAY, finding:'investigate', note:'Verify issuer data.' };
  await call(risk,'POST',base+'/risk-reviews',review);
  await call(risk,'POST',base+'/risk-reviews',review,409);
  const [checked] = await reports();
  assert.equal(checked.digest,r.digest);
  assert.equal(checked.finding,'investigate');
  assert.equal((await call(operator,'GET',base)).halt,null);
  await consistent();
});

test('a shadow storage failure cannot block an otherwise valid auction', async t => {
  const { db, run, order, ann, consistent } = await setup(t);
  await db.query("ALTER TABLE risk_predictions ADD CONSTRAINT simulate_error CHECK (day IS NULL)");
  await order(ann,'sell',10000,7500);
  assert.equal((await run()).run.pool_bought_cents,10000);
  assert.equal((await db.query("SELECT * FROM audit_events WHERE action='shadow_risk_unavailable'")).rows.length,1);
  await consistent();
});

test('scheduled shadow does not use post-cutoff evidence', async t => {
  const { stress } = await import('../scripts/risk-fixtures.mjs');
  const { db, call, base, operator } = await setup(t);
  await call(operator,'POST',base+'/risk-observations',{ day:DAY, signals:stress });
  await sweep(db,'09:00',{ now:new Date(DAY+'T10:00:00Z') });
  const { reports: [r] } = await call(operator,'GET',base+'/risk-reports');
  assert.equal(r.prediction.recommendation,'insufficient_data');
  assert.equal(r.input.signals,null);
});

test('subscriptions at NAV preserve old gains and close-out is final',async t=>{
  const {call,base,operator,ann,run,order,consistent}=await setup(t);
  const post=(a,b,status)=>call(operator,'POST',base+'/'+a,b,status);
  await post('lp-register',lpFunding);
  await post('reconcile',december);
  await order(ann,'sell',50000,7000);
  await run();
  const sub={account_id:'ann',amount_cents:500000,client_key:'more'};
  const issued=await post('lp-subscribe',sub);
  assert.equal(issued.units,500000);
  assert.ok((await post('lp-subscribe',sub)).idempotent);
  await post('lp-subscribe',{...sub,amount_cents:600000},409);
  await post('lp-liquidate',{client_key:'finish',recovery_cents:0},409);
  await post('reconcile',{period:'2026-07',paid:true,amount_cents:16900000});
  const payout=await post('lp-liquidate',{client_key:'finish',recovery_cents:0});
  assert.ok(payout.nav_cents>6500000);
  assert.ok((await post('lp-liquidate',{client_key:'finish',recovery_cents:0})).idempotent);
  await post('lp-liquidate',{client_key:'twice',recovery_cents:0},409);
  assert.equal((await call(operator,'GET',base)).pool.cash_cents,0);
  await consistent();
});

test('market NAV follows LP cash movements and rejects stale repayment marks', async t => {
  const {call,base,operator,ann,run,order}=await setup(t);
  const post=(action,body)=>call(operator,'POST',base+'/'+action,body);
  const view=async()=> (await call(operator,'GET',base)).pool;
  await post('lp-register',lpFunding);
  await post('reconcile',december);
  assert.equal((await view()).current_nav_cents,null);
  await order(ann,'sell',50000,7000);
  await run();
  const before=await view();
  await post('lp-subscribe',{account_id:'newcomer',amount_cents:500000,client_key:'join'});
  const after=await view();
  assert.equal(after.current_nav_cents,before.current_nav_cents+500000);
  assert.equal(after.current_nav_cents,(await post('lp-preview',{})).nav_cents);
  assert.equal(after.last_nav_cents,before.last_nav_cents);
  await post('reconcile',{period:'2026-07',paid:true,amount_cents:10000});
  assert.equal((await view()).current_nav_cents,null);
});

test('a new senior LP joins an open pool at NAV, redeems, and registration stays repeatable',async t=>{
  const {call,base,operator,run,consistent}=await setup(t);
  const post=(a,b,status)=>call(operator,'POST',base+'/'+a,b,status);
  await post('lp-register',lpFunding);
  await post('reconcile',december);
  await run();
  const join={account_id:'newcomer',amount_cents:500000,client_key:'join'};
  const issued=await post('lp-subscribe',join);
  assert.equal(issued.joined,true);
  assert.equal(issued.allocations.find(a=>a.account_id==='newcomer').units,issued.units-issued.junior_units);
  assert.ok((await post('lp-subscribe',join)).idempotent);
  assert.equal((await post('lp-subscribe',{...join,client_key:'more'})).joined,false);
  await post('lp-register',lpFunding); // the opening cohort is unchanged
  await post('lp-subscribe',{...join,account_id:'pool',client_key:'bad'},400);
  await call({role:'trader',id:'newcomer'},'POST',base+'/lp-redeem',{units:10000,client_key:'leave'});
  const paid=await post('lp-settle',{client_key:'batch'});
  assert.equal(paid.payments.length,1);
  assert.ok(paid.payments[0].paid_cents>=10000);
  await consistent();
});

test('default resolution requires explicit pool recovery and absorbs loss in junior first',async t=>{
  const {call,base,operator,ann,run,order,consistent}=await setup(t);
  const post=(a,b,status)=>call(operator,'POST',base+'/'+a,b,status);
  await post('lp-register',lpFunding);
  await order(ann,'sell',100000,7000);
  await run();
  await post('reconcile',{period:'2026-12',paid:false});
  await post('default',{reason:'simulation'});
  await post('lp-liquidate',{client_key:'final'},400);
  const result=await post('lp-liquidate',{client_key:'final',recovery_cents:10000});
  assert.equal(result.allocations.find(a=>a.account_id==='ann').amount_cents,2000000);
  assert.ok(result.allocations.find(a=>a.account_id==='loka').amount_cents<1200000);
  await consistent();
});

test('scoped feed verifies daily inputs and atomically rejects conflicting signals',async t=>{
 const {app,base,operator,call,db}=await setup(t,{open:false});
 const {normal,stress}=await import('../scripts/risk-fixtures.mjs');
 const url='http://127.0.0.1:'+app.address().port+'/v1'+base;
 const post=async (body,path='enterprise-day')=>fetch(url+'/'+path,{method:'POST',
   headers:{authorization:'Bearer '+'f'.repeat(32),'x-actor-id':'provider'},body:JSON.stringify(body)});
 const row={day:DAY,currency:'USD',source:'test',amount_cents:1000,verified:true,signals:normal};
 assert.equal((await post({...row,verified:false})).status,400);
 assert.equal((await post({pool_size_cents:1000,first_loss_cents:200},'open')).status,403);
 await call(operator,'POST',base+'/risk-observations',{day:DAY,signals:stress});
 assert.equal((await post(row)).status,409);
 assert.equal((await db.query('SELECT * FROM pool_revenue_readings')).rows.length,0);
 row.signals=stress;
 assert.equal((await post(row)).status,200);
 assert.ok((await (await post(row)).json()).idempotent);
});

test('admin viewer cannot mutate, operations can halt and inspect metrics',async t=>{
 const {app,marketId}=await setup(t);
 const url='http://127.0.0.1:'+app.address().port;
 const auth=role=>'Basic '+Buffer.from(role+':'+role[0].repeat(32)).toString('base64');
 const halt=role=>fetch(url+'/admin/'+marketId+'/halt',{method:'POST',headers:{authorization:auth(role),'x-admin-action':'1'},body:JSON.stringify({reason:'test'})});
 assert.equal((await fetch(url+'/admin')).status,401);
 assert.equal((await halt('viewer')).status,403);
 assert.equal((await halt('admin')).status,200);
 const res=await fetch(url+'/admin/state',{headers:{authorization:auth('viewer')}});
 const state=await res.json();
 assert.equal(state.stats.halted,1);
 assert.ok(state.checks.ok);
 assert.equal((await fetch(url+'/metrics')).status,401);
 const headers={authorization:'Bearer '+'m'.repeat(32),'x-actor-id':'stats'};
 assert.equal((await fetch(url+'/v1/markets',{headers})).status,403);
 assert.equal((await fetch(url+'/metrics',{headers})).status,200);
 const metrics=await fetch(url+'/metrics',{headers:{authorization:'Bearer '+keys.operator,'x-actor-id':'stats'}});
 assert.match(await metrics.text(),/loka_halted 1/);
});
