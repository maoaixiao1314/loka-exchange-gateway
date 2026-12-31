import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { startAll } from './helpers.mjs';
import { verifyMarket } from '../vendor/pool-engine/src/service.mjs';
import { addDays } from '../simulation/market.mjs';
import { available, marketLimit } from '../src/trade.mjs';

let s;
before(async () => { s = await startAll(); });
after(() => s.close());

async function trader(account) {
  const c = s.client();
  assert.equal((await c.post('/api/local/test-login', { account })).status, 200);
  assert.equal((await c.post('/api/trade/twin', { name: `${account}.twin`, risk_tier: 'balanced' })).twin.registered, true);
  return c;
}
const order = (extra) => ({ asset_id: 'pingo.ai', side: 'buy', face_usd: 5000, client_key: randomUUID(), via: 'twin', ...extra });
const market = async (c, id = 'pingo.ai') => (await c.get('/api/trade/portfolio')).markets.find((m) => m.asset_id === id);

test('signed-out visitors see prices but no account and cannot trade', async () => {
  const c = s.client();
  const { markets } = await c.get('/api/trade/markets');
  assert.equal(markets.length, 2);
  assert.ok(markets.every((m) => m.ask_e4 > m.bid_e4 && !('cash_cents' in m)));
  assert.equal((await c.get('/api/v2/rounds/account')).user_id, null);
  assert.equal((await c.get('/api/trade/portfolio')).status, 401);
  assert.equal((await c.post('/api/trade/orders', order())).status, 401);
});

test('a Twin order waits for the auction, then fills and can be sold', async () => {
  const c = await trader('a');
  const start = await market(c);
  assert.equal(start.cash_cents, 5_000_000);
  const placed = await c.post('/api/trade/orders', order());
  assert.equal(placed.status, 200);
  assert.equal(placed.by_twin, true);
  assert.equal(placed.order.status, 'open');
  const waiting = await market(c);
  assert.equal(waiting.face_cents, 0);
  assert.equal(waiting.cash_cents, start.cash_cents, 'no money moves before the auction');
  assert.ok(waiting.available_cash_cents < start.cash_cents);

  await c.post('/api/local/run-auction');
  const p = await c.get('/api/trade/portfolio');
  const done = p.orders.find((o) => o.id === placed.order.id);
  assert.equal(done.status, 'filled');
  assert.equal(done.by_twin, true);
  const paid = done.fills.reduce((n, f) => n + f.cash_cents, 0);
  const held = p.markets.find((m) => m.asset_id === 'pingo.ai');
  assert.equal(held.face_cents, 500_000);
  assert.equal(held.cash_cents, start.cash_cents - paid);

  assert.equal((await c.post('/api/trade/orders', order({ side: 'sell', face_usd: 6000 }))).code, 'INSUFFICIENT_BALANCE');
  const sell = await c.post('/api/trade/orders', order({ side: 'sell' }));
  assert.equal(sell.order.status, 'open');
  assert.equal((await c.post('/api/trade/orders', order())).code, 'OPPOSITE_ORDER_OPEN');
  await c.post('/api/local/run-auction');
  assert.equal((await market(c)).face_cents, 0);
});

test('repeating a request with the same key creates one order', async () => {
  const c = await trader('a');
  const same = order({ face_usd: 1000 });
  const [x, y] = await Promise.all([c.post('/api/trade/orders', same), c.post('/api/trade/orders', same)]);
  assert.equal(x.order.id, y.order.id);
  assert.equal((await c.post(`/api/trade/orders/${x.order.id}/cancel`)).order.status, 'cancelled');
});

test('accounts cannot see or cancel each other\'s orders, even by naming another user', async () => {
  const a = await trader('a');
  const b = await trader('b');
  const mine = await a.post('/api/trade/orders', order({ limit_per_1000: 600 }));
  assert.equal(mine.status, 200);
  assert.ok(!(await b.get('/api/trade/portfolio')).orders.some((o) => o.id === mine.order.id));
  assert.equal((await b.post(`/api/trade/orders/${mine.order.id}/cancel`)).code, 'ORDER_NOT_FOUND');
  const spoof = await b.post('/api/trade/orders', order({ limit_per_1000: 600, user_id: 'local:test-a', account_id: 'local:test-a' }), { 'X-Actor-Id': 'local:test-a' });
  assert.ok((await b.get('/api/trade/portfolio')).orders.some((o) => o.id === spoof.order.id));
  assert.ok(!(await a.get('/api/trade/portfolio')).orders.some((o) => o.id === spoof.order.id));
  await a.post(`/api/trade/orders/${mine.order.id}/cancel`);
  await b.post(`/api/trade/orders/${spoof.order.id}/cancel`);
});

test('a limit order below the market stays unfilled and returns its reserve', async () => {
  const c = await trader('b');
  const placed = await c.post('/api/trade/orders', order({ asset_id: 'sembly.ai', limit_per_1000: 500 }));
  await c.post('/api/local/run-auction');
  const p = await c.get('/api/trade/portfolio');
  assert.equal(p.orders.find((o) => o.id === placed.order.id).status, 'unfilled');
  assert.equal(p.markets.find((m) => m.asset_id === 'sembly.ai').available_cash_cents, 5_000_000);
});

test('Twin orders need a Twin; bad input and unlisted companies are refused', async () => {
  const c = s.client();
  await c.post('/api/local/test-login', { account: 'b' });
  s.store.run('DELETE FROM twins');
  assert.equal((await c.post('/api/trade/orders', order())).code, 'TWIN_REQUIRED');
  assert.equal((await c.post('/api/trade/twin', { name: '<img>', risk_tier: 'balanced' })).code, 'INVALID_TWIN_NAME');
  for (const [extra, code] of [
    [{ face_usd: 0 }, 'INVALID_AMOUNT'], [{ face_usd: 1.5 }, 'INVALID_AMOUNT'], [{ side: 'x' }, 'INVALID_SIDE'],
    [{ limit_per_1000: 1001 }, 'INVALID_LIMIT'], [{ client_key: 'x' }, 'INVALID_CLIENT_KEY'], [{ asset_id: 'unknown.ai' }, 'ASSET_NOT_LISTED'],
  ]) assert.equal((await c.post('/api/trade/orders', order({ via: 'user', ...extra }))).code, code);
});

test('other websites cannot use the session', async () => {
  const c = await trader('a');
  assert.equal((await c.post('/api/trade/orders', order(), { Origin: 'https://evil.example' })).code, 'WRONG_ORIGIN');
  assert.equal((await c.post('/api/trade/orders', order(), { 'Content-Type': 'text/plain' })).code, 'JSON_REQUIRED');
  const login = await c.post('/api/local/test-login', { account: 'a' });
  assert.match(login.cookie, /HttpOnly; SameSite=Lax/);
  await c.post('/api/v2/auth/signout');
  assert.equal((await c.get('/api/trade/portfolio')).status, 401);
});

test('a risk halt stops the pool, while users still trade with each other', async () => {
  const [a, b] = [await trader('a'), await trader('b')];
  await a.post('/api/trade/orders', order({ asset_id: 'sembly.ai' }));
  await a.post('/api/local/run-auction');
  const { markets } = await s.admin.get('operator', 'test', '/v1/markets');
  const path = `/v1/markets/${markets.find((m) => m.round_id.endsWith('sembly.ai')).id}`;
  await s.admin.post('operator', 'test', `${path}/halt`, { reason: 'test' });
  const shown = await market(a, 'sembly.ai');
  assert.deepEqual([shown.status, shown.pool_halted], ['open', true]);

  const sell = await a.post('/api/trade/orders', order({ asset_id: 'sembly.ai', side: 'sell', face_usd: 3000 }));
  const buy = await b.post('/api/trade/orders', order({ asset_id: 'sembly.ai', face_usd: 1000 }));
  assert.deepEqual([sell.status, buy.status], [200, 200]);
  // No simulated traders: only these two orders and the halted pool.
  const { runs } = await s.admin.get('operator', 'test', path);
  const day = addDays(runs[0].day, 1);
  await s.admin.post('feed', 'test', `${path}/enterprise-day`, { day, source: 'simulation', currency: 'USD', verified: true, amount_cents: 476_666 });
  await s.admin.post('operator', 'test', `${path}/run`, { day });
  const filled = async (c, id) => { const o = (await c.get('/api/trade/portfolio')).orders.find((x) => x.id === id); return [o.status, o.filled_cents]; };
  assert.deepEqual(await filled(a, sell.order.id), ['partial', 100_000]);
  assert.deepEqual(await filled(b, buy.order.id), ['filled', 100_000]);
  await s.admin.post('operator', 'test', `${path}/lift-halt`, {});
});

test('the engine ledger balances after all of the above', async () => {
  const { markets } = await s.admin.get('operator', 'test', '/v1/markets');
  for (const m of markets) {
    assert.deepEqual(await verifyMarket(s.engineDb, m.id), { ok: true, problems: [] });
  }
});

test('market limits allow 2% and never exceed what the account can afford', () => {
  const run = { sell_e4: 9000, buy_e4: 8100 };
  assert.equal(marketLimit('buy', run, 100_000, 1_000_000), 9180);
  assert.equal(marketLimit('buy', run, 100_000, 90_500), 9050);
  assert.equal(marketLimit('buy', { sell_e4: 9950 }, 100_000, 1_000_000), 10_000);
  assert.equal(marketLimit('sell', run, 100_000, 0), 7938);
  assert.throws(() => marketLimit('buy', undefined, 1, 1), { code: 'NO_PRICE' });
  assert.deepEqual(available({ cash_cents: 1000, face_cents: 500, orders: [{ status: 'open', side: 'buy', face_cents: 101, limit_e4: 9000 }] }), { cash: 909, face: 500 });
});

test('an offline engine is reported without leaking details', async () => {
  const c = await trader('a');
  await s.stopEngine();
  const r = await c.post('/api/trade/orders', order());
  assert.equal(r.status, 503);
  assert.equal(r.code, 'ENGINE_OFFLINE');
});
