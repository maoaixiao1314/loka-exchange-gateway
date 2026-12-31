// Opening a pool, joining it, earning and leaving, as the exchange's server and signed-in LPs see it.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { addDays, today } from '../simulation/market.mjs';
import { verifyMarket } from '../vendor/pool-engine/src/service.mjs';
import { COMPANY_KEY, startAll } from './helpers.mjs';

let s, path;
let day = addDays(today(), -3);
if (addDays(day, 1).endsWith('-01')) day = addDays(day, -1); // keep both matching days in one month
const period = day.slice(0, 7); // joining and leaving need this month's repayment
before(async () => { s = await startAll(); });
after(() => s.close());

async function report(method, rest, body) {
  const r = await fetch(`${s.origin}/api/trade/companies${rest}`, {
    method, headers: { Authorization: `Bearer ${COMPANY_KEY}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body),
  });
  return { http: r.status, ...(await r.json()) };
}
const op = (action, body) => s.admin.post('operator', 'test', `${path}/${action}`, body);
async function person(account) {
  const c = s.client();
  await c.post('/api/local/test-login', { account });
  return { ...c, lp: async () => (await c.get('/api/trade/lp')).pools.find((p) => p.asset_id === 'acme.dev') };
}
const revenue = (d) => report('POST', '/acme.dev/revenue', { day: d, source: 'stripe', currency: 'USD', verified: true, amount_cents: 600_000 });
async function checkPublicNav(expected) {
  const { markets } = await s.client().get('/api/trade/markets');
  const publicPool = markets.find(m => m.asset_id === 'acme.dev').pool;
  assert.equal(publicPool.value_cents, expected);
  assert.equal(publicPool.value_cents, (await report('GET', '/acme.dev/pool')).pool.value_cents);
}
async function nextDay() {
  day = addDays(day, 1);
  assert.equal((await revenue(day)).http, 200);
  return (await op('run', { day })).run;
}
const pool = { loka: { user_id: 'loka', amount_cents: 1_200_000 }, contributions: [{ user_id: 'local:test-a', amount_cents: 4_800_000 }] };

test('a pool opens after three repayments, with exactly 20% from Loka, and repeats are safe', async () => {
  await report('POST', '', {
    asset_id: 'acme.dev', name: 'Acme', share_bps: 1000, repayment_cap_cents: 24_000_000, matures_on: addDays(today(), 540),
    // The pool stops buying just before the monthly payment, so keep that day away from the days matched here.
    reconcile_day: Math.min(28, Number(day.slice(8)) - 1 || 28), investments: [{ user_id: 'holder', paid_cents: 20_000_000 }],
  });
  const { markets } = await s.admin.get('operator', 'test', '/v1/markets');
  path = `/v1/markets/${markets.find((m) => m.round_id.endsWith('acme.dev')).id}`;
  assert.deepEqual((await report('GET', '/acme.dev/pool')).pool, { asset_id: 'acme.dev', open: false });
  assert.equal((await report('POST', '/acme.dev/pool', pool)).code, 'NOT_RECONCILED');
  for (const n of [3, 2, 1, 0]) {
    const [y, m] = period.split('-').map(Number);
    await report('POST', '/acme.dev/repayments', { period: new Date(Date.UTC(y, m - 1 - n, 1)).toISOString().slice(0, 7), paid: true, amount_cents: 1_800_000 });
  }
  assert.equal((await report('POST', '/acme.dev/pool', { ...pool, loka: { user_id: 'loka', amount_cents: 600_000 } })).code, 'INVALID_FIRST_LOSS');
  assert.equal((await report('POST', '/acme.dev/pool', { loka: pool.loka })).code, 'INVALID_CONTRIBUTIONS');
  assert.equal((await report('POST', '/acme.dev/pool', { ...pool, contributions: [{ user_id: 'loka', amount_cents: 4_800_000 }] })).code, 'DUPLICATE_ACCOUNT');
  const opened = await report('POST', '/acme.dev/pool', pool);
  assert.deepEqual([opened.pool.size_cents, opened.pool.first_loss_cents, opened.pool.blocked], [6_000_000, 1_200_000, 'awaiting_price'], JSON.stringify(opened));
  assert.equal((await report('POST', '/acme.dev/pool', pool)).http, 200);
  assert.equal((await report('POST', '/acme.dev/pool', { loka: { user_id: 'loka', amount_cents: 1_300_000 }, contributions: [{ user_id: 'local:test-a', amount_cents: 5_200_000 }] })).code, 'POOL_EXISTS');
});

test('a first try that stopped after opening is completed by a repeat', async () => {
  await report('POST', '', { asset_id: 'half.dev', name: 'Half', share_bps: 1000, repayment_cap_cents: 24_000_000, matures_on: addDays(today(), 540), reconcile_day: 5, investments: [{ user_id: 'holder', paid_cents: 20_000_000 }] });
  for (const p of ['2026-01', '2026-02', '2026-03']) await report('POST', '/half.dev/repayments', { period: p, paid: true, amount_cents: 1_800_000 });
  const { markets } = await s.admin.get('operator', 'test', '/v1/markets');
  await s.admin.post('operator', 'test', `/v1/markets/${markets.find((m) => m.round_id.endsWith('half.dev')).id}/open`, { pool_size_cents: 6_000_000, first_loss_cents: 1_200_000 });
  assert.equal((await report('POST', '/half.dev/pool', pool)).pool.open, true);
});

test('someone new joins an open pool; the money is split 80/20 and a repeat counts once', async () => {
  const b = await person('b');
  const deposit = { user_id: 'local:test-b', total_cents: 1_000_000, deposit_id: randomUUID() };
  assert.equal((await report('POST', '/acme.dev/pool/deposits', deposit)).code, 'LP_WINDOW_CLOSED', 'no price yet');
  for (let i = -29; i <= 0; i += 1) await revenue(addDays(day, i));
  await op('run', { day });
  assert.equal((await report('GET', '/acme.dev/pool')).pool.blocked, null);
  assert.equal(await b.lp(), undefined);
  await checkPublicNav(6_000_000);
  const joined = await report('POST', '/acme.dev/pool/deposits', deposit);
  assert.equal(joined.http, 200, JSON.stringify(joined));
  await checkPublicNav(7_000_000);
  assert.equal(joined.lp_pays_cents + joined.loka_pays_cents, 1_000_000);
  assert.deepEqual([joined.lp_pays_cents, joined.repeated], [800_000, false]);
  assert.equal((await report('POST', '/acme.dev/pool/deposits', deposit)).repeated, true);
  assert.equal((await report('POST', '/acme.dev/pool/deposits', { ...deposit, total_cents: 5 })).code, 'CLIENT_KEY_REUSED');
  for (const user_id of ['loka', 'pool', '']) {
    assert.equal((await report('POST', '/acme.dev/pool/deposits', { ...deposit, user_id, deposit_id: randomUUID() })).code, 'INVALID_LP_ACCOUNT', user_id);
  }
  const mine = await b.lp();
  assert.deepEqual([mine.paid_in_cents, mine.units, mine.value_cents, mine.first_loss], [800_000, 800_000, 800_000, false]);
  assert.equal((await report('GET', '/acme.dev/pool')).pool.size_cents, 7_000_000);
  await report('POST', '/acme.dev/pool/deposits', { ...deposit, deposit_id: randomUUID() });
  assert.equal((await b.lp()).paid_in_cents, 1_600_000, 'the same LP can add more');
  assert.equal((await report('POST', '/acme.dev/pool', pool)).http, 200, 'repeating the opening still matches after others joined');
});

test('an LP leaves in part, is paid at the next matching, and nobody else can act for them', async () => {
  const [a, b] = [await person('a'), await person('b')];
  const cash = async (c) => (await c.get('/api/trade/portfolio')).markets.find((m) => m.asset_id === 'acme.dev').cash_cents;
  const before = await cash(b);
  const ask = { asset_id: 'acme.dev', units: 600_000, client_key: randomUUID() };
  assert.equal((await s.client().post('/api/trade/lp/redeem', ask)).code, 'SIGN_IN_REQUIRED');
  assert.equal((await b.post('/api/trade/lp/redeem', { ...ask, units: 9_999_999 })).code, 'INSUFFICIENT_LP_UNITS');
  assert.equal((await a.post('/api/trade/lp/redeem', { ...ask, asset_id: 'pingo.ai' })).code, 'NOT_AN_LP');
  assert.equal((await b.post('/api/trade/lp/redeem', ask)).request.status, 'queued');
  assert.equal((await b.post('/api/trade/lp/redeem', ask)).repeated, true);
  assert.equal((await b.lp()).waiting_units, 600_000);
  await nextDay();
  const left = await b.lp();
  assert.deepEqual([left.units, left.waiting_units, left.requests[0].status], [1_000_000, 0, 'paid']);
  assert.equal(await cash(b) - before, left.received_cents);
  assert.ok(left.received_cents >= 600_000);
  await checkPublicNav(8_000_000 - left.received_cents);
  assert.deepEqual((await a.lp()).requests, []);
  assert.deepEqual(await verifyMarket(s.engineDb, path.split('/').pop()), { ok: true, problems: [] });
});

test('during a risk halt nobody joins or leaves', async () => {
  const b = await person('b');
  await op('halt', { reason: 'test' });
  assert.equal((await report('GET', '/acme.dev/pool')).pool.blocked, 'risk');
  assert.equal((await b.post('/api/trade/lp/redeem', { asset_id: 'acme.dev', units: 100, client_key: randomUUID() })).code, 'LP_WINDOW_CLOSED');
  assert.equal((await report('POST', '/acme.dev/pool/deposits', { user_id: 'new', total_cents: 1_000_000, deposit_id: randomUUID() })).code, 'LP_WINDOW_CLOSED');
  await op('lift-halt', {});
});

test('a simulated pool can be joined too, although it takes no company data', async () => {
  const b = await person('b');
  const r = await report('POST', '/sembly.ai/pool/deposits', { user_id: 'local:test-b', total_cents: 1_000_000, deposit_id: randomUUID() });
  assert.equal(r.http, 200, JSON.stringify(r));
  assert.equal((await b.get('/api/trade/lp')).pools.find((p) => p.asset_id === 'sembly.ai').paid_in_cents, r.lp_pays_cents);
  assert.equal((await report('POST', '/sembly.ai/pool', pool)).code, 'SIMULATED_COMPANY');
});

test('daily history is public and holds nothing about any account', async () => {
  const get = (p) => fetch(`${s.origin}/api/trade/markets/${p}`).then((r) => r.json());
  const h = await get('acme.dev');
  assert.deepEqual(h.days.map((d) => d.day), [addDays(day, -1), day]);
  assert.ok(h.days.every((d) => d.ask_e4 > d.bid_e4 && d.pool_value_cents > 0));
  // An LP left, so Loka's part is now a little more than 20%.
  assert.ok(h.market.pool.first_loss_cents * 5 >= h.market.pool.size_cents);
  assert.ok(!/cash|my|user_id|account/.test(JSON.stringify(h)));
  assert.equal((await get('none.dev')).code, 'ASSET_NOT_LISTED');
});
