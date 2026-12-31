// The exchange's server reports a company; its investors then trade on it. Real engine, real gateway.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { addDays, today } from '../simulation/market.mjs';
import { verifyMarket } from '../vendor/pool-engine/src/service.mjs';
import { COMPANY_KEY, SERVICE_KEY, startAll } from './helpers.mjs';

let s;
before(async () => { s = await startAll(); });
after(() => s.close());

async function report(method, path = '', body, key = COMPANY_KEY) {
  const r = await fetch(`${s.origin}/api/trade/companies${path}`, {
    method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body),
  });
  return { http: r.status, ...(await r.json()) };
}
const ANN = 'local:test-a';
const BOB = 'local:test-b';
const START = addDays(today(), -2);
// The pool stops buying just before the monthly payment, so keep that day away from the day matched here.
const reconcile_day = Math.min(28, Number(START.slice(8)) - 1 || 28);
const company = {
  asset_id: 'acme.dev', name: 'Acme', share_bps: 1000, repayment_cap_cents: 24_000_000, matures_on: addDays(today(), 540), reconcile_day,
  investments: [{ user_id: ANN, paid_cents: 15_000_000 }, { user_id: BOB, paid_cents: 5_000_000 }],
};
const daily = (day, extra = {}) => ({ day, source: 'stripe', currency: 'USD', verified: true, amount_cents: 600_000, ...extra });
/** The n-th month before this one, so every period is already over. */
const month = (n) => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, 1)).toISOString().slice(0, 7); };
async function person(account) {
  const c = s.client();
  await c.post('/api/local/test-login', { account });
  const mine = async () => (await c.get('/api/trade/portfolio')).markets.find((m) => m.asset_id === 'acme.dev');
  return { ...c, mine };
}

test('only the company key opens this interface', async () => {
  for (const key of ['', 'guess', SERVICE_KEY, s.keys.operator]) assert.equal((await report('POST', '', company, key)).code, 'COMPANY_KEY_REQUIRED');
  assert.equal((await report('GET', '/acme.dev', undefined, '')).http, 401);
  const c = await person('a');
  assert.equal((await c.post('/api/trade/companies', company)).status, 401);
});

test('a funded company is added once and its investors see what they hold', async () => {
  assert.equal((await report('POST', '/acme.dev/revenue', daily(START))).code, 'COMPANY_NOT_FOUND');
  const added = await report('POST', '', company);
  assert.equal(added.http, 200, JSON.stringify(added));
  assert.deepEqual([added.company.status, added.company.raised_cents, added.company.unpaid_cents], ['pending', 20_000_000, 24_000_000]);
  assert.equal((await report('POST', '', company)).code, 'COMPANY_EXISTS');
  assert.equal((await (await person('a')).mine()).face_cents, 18_000_000);
  assert.equal((await (await person('b')).mine()).face_cents, 6_000_000);
});

test('bad and simulated companies are refused', async () => {
  assert.equal((await report('POST', '', { ...company, asset_id: 'pingo.ai' })).code, 'SIMULATED_COMPANY');
  assert.equal((await report('POST', '/pingo.ai/revenue', daily(START))).code, 'SIMULATED_COMPANY');
  assert.equal((await report('POST', '/pingo.ai/repayments', { period: month(1), paid: true, amount_cents: 1 })).code, 'SIMULATED_COMPANY');
  assert.equal((await report('POST', '', { ...company, asset_id: 'Bad Name' })).code, 'INVALID_COMPANY');
  assert.equal((await report('POST', '', { ...company, asset_id: 'x.dev', investments: undefined })).code, 'INVALID_INVESTMENTS');
  assert.equal((await report('POST', '', { ...company, asset_id: 'x.dev', repayment_cap_cents: 100 })).code, 'CAP_BELOW_RAISED');
});

test('a round with thousands of investors fits in one request', async () => {
  const investments = Array.from({ length: 5000 }, (_, i) => ({ user_id: `usr_${String(i).padStart(24, '0')}`, paid_cents: 1000 }));
  assert.equal((await report('POST', '', { ...company, asset_id: 'many.dev', repayment_cap_cents: 6_000_000, investments })).http, 200);
});

test('revenue: repeats are safe, changed figures and unverified ones are refused', async () => {
  for (let i = -29; i <= 0; i += 1) assert.equal((await report('POST', '/acme.dev/revenue', daily(addDays(START, i)))).repeated, false);
  assert.equal((await report('POST', '/acme.dev/revenue', daily(START))).repeated, true);
  assert.equal((await report('POST', '/acme.dev/revenue', daily(START, { amount_cents: 1 }))).code, 'READING_EXISTS');
  const next = addDays(START, 1);
  for (const extra of [{ verified: false }, { currency: 'EUR' }, { amount_cents: -1 }, { amount_cents: undefined }]) {
    assert.equal((await report('POST', '/acme.dev/revenue', daily(next, extra))).code, 'INVALID_DAILY_FEED');
  }
});

test('repayments reach the holders; the company trades once its pool is open', async () => {
  const [ann, bob] = [await person('a'), await person('b')];
  const before = await ann.mine();
  for (const n of [4, 3, 2]) {
    const r = await report('POST', '/acme.dev/repayments', { period: month(n), paid: true, amount_cents: 1_800_000 });
    assert.equal(r.http, 200, JSON.stringify(r));
  }
  assert.equal((await report('POST', '/acme.dev/repayments', { period: month(2), paid: true, amount_cents: 1_800_000 })).repeated, true);
  const paid = await ann.mine();
  assert.equal(paid.cash_cents - before.cash_cents, 4_050_000, 'three quarters of three payments');
  assert.equal(before.face_cents - paid.face_cents, 4_050_000);

  const sell = (face_usd) => ({ asset_id: 'acme.dev', side: 'sell', face_usd, limit_per_1000: 700, client_key: randomUUID() });
  assert.equal((await ann.post('/api/trade/orders', sell(1000))).code, 'MARKET_NOT_OPEN');
  const { markets } = await s.admin.get('operator', 'test', '/v1/markets');
  const path = `/v1/markets/${markets.find((m) => m.round_id.endsWith('acme.dev')).id}`;
  await s.admin.post('operator', 'test', `${path}/open`, { pool_size_cents: 6_000_000, first_loss_cents: 1_200_000 });
  assert.equal((await ann.post('/api/trade/orders', sell(3000))).order.status, 'open');
  assert.equal((await bob.post('/api/trade/orders', { ...sell(1000), side: 'buy', limit_per_1000: 950 })).order.status, 'open');
  await s.admin.post('operator', 'test', `${path}/run`, { day: START });
  const { orders } = await ann.get('/api/trade/portfolio');
  assert.ok(orders[0].filled_cents > 100_000, 'the other investor and the pool both bought');

  // A missed month stops trading until it is paid.
  assert.equal((await report('POST', '/acme.dev/repayments', { period: month(1), paid: false })).company.status, 'late');
  assert.equal((await ann.post('/api/trade/orders', sell(1000))).code, 'MARKET_NOT_OPEN');
  assert.equal((await report('POST', '/acme.dev/repayments', { period: month(1), paid: true, amount_cents: 1_800_000 })).company.status, 'open');
  const { company: now } = await report('GET', '/acme.dev');
  assert.deepEqual([now.status, now.unpaid_cents, now.pool_halted], ['open', 24_000_000 - 4 * 1_800_000, false]);
  assert.deepEqual(await verifyMarket(s.engineDb, path.split('/').pop()), { ok: true, problems: [] });
});

test('the simulated companies keep running next to a reported one', async () => {
  const c = await person('a');
  const { markets } = await c.post('/api/local/run-auction');
  assert.deepEqual(markets.map((m) => m.asset_id).sort(), ['pingo.ai', 'sembly.ai']);
});
