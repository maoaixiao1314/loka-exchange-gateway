import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { startAll } from './helpers.mjs';

let s;
before(async () => { s = await startAll(); });
after(() => s.close());
let n = 0;
// Every test uses its own account and its own Twin.
beforeEach(() => { n += 1; s.chat.state.twin = { id: `tw_${n}`, name: `Twin ${n} <b>` }; s.chat.state.down = false; });

function signedIn(name = `user-${n}`) {
  const c = s.client();
  const cookie = `loka_gateway_session=${s.store.createSession({ id: name, email: `${name}@example.invalid`, exp: Math.floor(Date.now() / 1000) + 600 })}`;
  const h = { Cookie: cookie };
  return {
    id: name, post: (p, b) => c.post(p, b, h),
    get: async (p) => { const r = await fetch(s.origin + p, { headers: h, redirect: 'manual' }); return r.status === 302 ? { status: 302, location: r.headers.get('location') } : { status: r.status, ...(await r.json()) }; },
  };
}
const callbackPath = (consentUrl) => { const u = new URL(s.chat.approve(new URL(consentUrl).searchParams)); return u.pathname + u.search; };
async function linked(name) {
  const c = signedIn(name);
  const { url } = await c.post('/api/trade/twin/connect');
  assert.equal((await c.get(callbackPath(url))).location, '/match?twin=connected');
  c.grant = s.chat.grants.at(-1).id;
  c.twin = async () => (await c.get('/api/trade/twin')).twin;
  c.ask = (extra = {}) => s.twinServer('POST', 'orders', c.grant, { request_id: randomUUID(), asset_id: 'pingo.ai', side: 'buy', face_usd: 1000, reason: 'test', ...extra });
  c.orders = async () => (await c.get('/api/trade/portfolio')).orders;
  c.auto = (extra = {}) => c.post('/api/trade/twin/mode', { mode: 'auto', order_usd: 2000, day_usd: 3000, assets: ['pingo.ai'], sides: ['buy'], days: 7, ...extra });
  return c;
}

test('connecting a Twin links one account to one Twin, once, and keeps tokens encrypted', async () => {
  const c = signedIn();
  const { url } = await c.post('/api/trade/twin/connect');
  const back = callbackPath(url);
  assert.equal((await signedIn('someone-else').get(back)).location, '/match?twin=expired', 'another account cannot finish it');
  const { url: second } = await c.post('/api/trade/twin/connect');
  const again = callbackPath(second);
  assert.equal((await c.get(again)).location, '/match?twin=connected');
  assert.equal((await c.get(again)).location, '/match?twin=expired', 'the same answer works once');
  const { twin } = await c.get('/api/trade/twin');
  assert.equal(twin.connection.connected, true);
  assert.equal(twin.name, `Twin ${n} b`);
  assert.equal(twin.mode, 'confirm');
  const row = s.store.get('SELECT * FROM links WHERE user_id = ?', c.id);
  assert.ok(!JSON.stringify(row).includes('loka_at_') && !JSON.stringify(row).includes('loka_rt_'));
  assert.ok(!JSON.stringify(twin).includes(row.grant_id));

  const other = signedIn(`other-${n}`);
  const { url: third } = await other.post('/api/trade/twin/connect');
  assert.equal((await other.get(callbackPath(third))).location, '/match?twin=in-use');
  assert.equal(s.chat.grants.at(-1).revoked, true, 'the unused permission is given back');
  assert.equal((await c.post('/api/trade/twin/connect')).code, 'TWIN_ALREADY_CONNECTED');
});

test('declining, or a LokaChat that does not know our permissions, links nothing', async () => {
  const c = signedIn();
  const state = new URL((await c.post('/api/trade/twin/connect')).url).searchParams.get('state');
  assert.equal((await c.get(`/api/trade/twin/callback?error=access_denied&state=${state}`)).location, '/match?twin=denied');
  const all = s.chat.state.scopes;
  s.chat.state.scopes = ['twin:profile'];
  const { url } = await c.post('/api/trade/twin/connect');
  assert.equal((await c.get(callbackPath(url))).location, '/match?twin=scopes');
  // Without the two trading permissions the Twin can be linked, but it cannot trade.
  s.chat.state.scopes = ['twin:profile', 'twin:events:write'];
  const l = await linked();
  assert.equal((await l.twin()).connection.can_trade, false);
  assert.equal((await l.ask()).code, 'SCOPE_REQUIRED');
  assert.equal((await l.auto()).code, 'TWIN_NOT_CONNECTED');
  s.chat.state.scopes = all;
});

test('a Twin order waits for the user, and only the user of that account can confirm it', async () => {
  const c = await linked();
  const id = randomUUID();
  const asked = await c.ask({ request_id: id });
  assert.equal(asked.status, 200);
  assert.equal(asked.needs_confirmation, true);
  assert.equal(asked.request.hold_reason, 'confirm_mode');
  assert.equal((await c.orders()).length, 0, 'nothing reaches the engine yet');
  assert.equal((await c.ask({ request_id: id })).request.id, asked.request.id, 'a repeat is the same request');
  assert.equal((await c.ask({ request_id: id, face_usd: 9000 })).code, 'REQUEST_ID_REUSED');

  const path = `/api/trade/proposals/${asked.request.id}/confirm`;
  assert.equal((await signedIn('stranger').post(path)).code, 'REQUEST_NOT_FOUND');
  const [x, y] = await Promise.all([c.post(path), c.post(path)]);
  assert.deepEqual([x.status, y.status], [200, 200]);
  const orders = await c.orders();
  assert.equal(orders.length, 1, 'two clicks make one order');
  assert.equal(orders[0].by_twin, true);
  assert.equal(orders[0].limit_e4, asked.request.limit_e4, 'the user got the price limit they were shown');

  const no = await c.ask();
  assert.equal((await c.post(`/api/trade/proposals/${no.request.id}/reject`)).request.status, 'rejected');
  assert.equal((await c.post(`/api/trade/proposals/${no.request.id}/confirm`)).code, 'REQUEST_CLOSED');
  const old = await c.ask();
  s.store.run('UPDATE proposals SET expires_at = 1 WHERE id = ?', old.request.id);
  assert.equal((await c.post(`/api/trade/proposals/${old.request.id}/confirm`)).code, 'REQUEST_CLOSED');
  assert.equal((await c.orders()).length, 1);
});

test('the LokaChat server needs its key and a live permission', async () => {
  const c = await linked();
  assert.equal((await s.twinServer('GET', 'portfolio', c.grant, null, 'wrong')).code, 'SERVICE_KEY_REQUIRED');
  assert.equal((await s.twinServer('GET', 'portfolio', 'gr_unknown')).code, 'TWIN_NOT_CONNECTED');
  assert.equal((await s.twinServer('GET', 'portfolio', c.grant)).markets.length, 2);
  s.chat.state.down = true;
  assert.equal((await c.ask()).code, 'LOKACHAT_OFFLINE');
  assert.equal((await c.twin()).connection.connected, true, 'an outage does not disconnect');
  s.chat.state.down = false;
  s.chat.grants.at(-1).revoked = true; // the user removed it in LokaChat
  assert.equal((await c.ask()).code, 'TWIN_NOT_CONNECTED');
  const twin = await c.twin();
  assert.equal(twin.connection.broken, true);
  assert.equal((await c.post('/api/trade/twin/connect')).status, 200, 'the user can connect again');
});

test('automatic trading stays inside every limit and falls back to asking', async () => {
  const c = await linked();
  for (const bad of [{ order_usd: 0 }, { day_usd: 1000 }, { assets: [] }, { assets: ['x.ai'] }, { sides: ['hold'] }, { days: 31 }]) {
    assert.equal((await c.auto(bad)).code, 'INVALID_LIMITS');
  }
  assert.equal((await c.auto()).twin.mode, 'auto');
  const first = await c.ask();
  assert.equal(first.request.status, 'submitted');
  assert.equal(first.request.automatic, true);
  assert.equal((await c.ask({ face_usd: 2500 })).request.hold_reason, 'over_order_limit');
  assert.equal((await c.ask({ asset_id: 'sembly.ai' })).request.hold_reason, 'company_not_allowed');
  assert.equal((await c.ask({ limit_per_1000: 1000 })).request.hold_reason, 'price_too_far');
  // $1,000 of $3,000 is used: of three simultaneous $1,000 orders only two may go through.
  const many = await Promise.all([c.ask(), c.ask(), c.ask()]);
  assert.deepEqual(many.map((r) => r.request.status).sort(), ['pending', 'submitted', 'submitted']);
  assert.equal(many.find((r) => r.needs_confirmation).request.hold_reason, 'over_daily_limit');
  assert.equal((await c.twin()).limits.used_today_usd, 3000);
  await c.post(`/api/trade/orders/${first.request.order_id}/cancel`);
  assert.equal((await c.ask()).request.hold_reason, 'over_daily_limit', 'cancelling does not free the limit');
  assert.equal((await c.post('/api/trade/twin/mode', { mode: 'confirm' })).twin.mode, 'confirm');
  assert.equal((await c.ask()).request.hold_reason, 'confirm_mode');
  await c.auto();
  s.store.run('UPDATE auto_modes SET expires_at = 1 WHERE user_id = ?', c.id);
  assert.equal((await c.twin()).mode, 'confirm');
});

test('during a risk halt an automatic order waits for the user', async () => {
  const c = await linked();
  await c.auto();
  const { markets } = await s.admin.get('operator', 'test', '/v1/markets');
  const path = `/v1/markets/${markets.find((m) => m.round_id.endsWith('pingo.ai')).id}`;
  await s.admin.post('operator', 'test', `${path}/halt`, { reason: 'test' });
  const told = await s.twinServer('GET', 'portfolio', c.grant);
  assert.equal(told.markets.find((m) => m.asset_id === 'pingo.ai').status, 'pool_halted');
  const held = await c.ask();
  assert.deepEqual([held.needs_confirmation, held.request.hold_reason], [true, 'pool_halted']);
  assert.equal((await c.post(`/api/trade/proposals/${held.request.id}/confirm`)).request.status, 'submitted');
  await s.admin.post('operator', 'test', `${path}/lift-halt`, {});
  assert.equal((await c.ask()).needs_confirmation, false);
});

test('selling has its own permission, and an order the engine refuses frees the limit', async () => {
  const c = await linked();
  await c.auto();
  assert.equal((await c.ask({ side: 'sell' })).request.hold_reason, 'side_not_allowed');
  await c.auto({ sides: ['buy', 'sell'] });
  const failed = await c.ask({ side: 'sell' });
  assert.equal(failed.request.status, 'failed');
  assert.equal(failed.request.error, 'INSUFFICIENT_BALANCE');
  assert.equal((await c.twin()).limits.used_today_usd, 0);
});

test('disconnecting stops the Twin, cancels waiting requests and keeps submitted orders', async () => {
  const c = await linked();
  await c.auto();
  const done = await c.ask();
  const waiting = await c.ask({ face_usd: 5000 });
  const { twin } = await c.post('/api/trade/twin/disconnect');
  assert.equal(twin.connection.connected, false);
  assert.equal(twin.mode, 'confirm');
  assert.equal(s.chat.grants.at(-1).revoked, true);
  assert.equal((await c.ask()).code, 'TWIN_NOT_CONNECTED');
  assert.equal((await c.post(`/api/trade/proposals/${waiting.request.id}/confirm`)).code, 'REQUEST_CLOSED');
  assert.equal((await c.orders()).find((o) => o.id === done.request.order_id).status, 'open');
});

test('an order whose answer was lost is found again and never sent twice', async () => {
  const c = await linked();
  const { request } = await c.ask();
  await c.post(`/api/trade/proposals/${request.id}/confirm`);
  s.store.run("UPDATE proposals SET status = 'submitting', order_id = NULL WHERE id = ?", request.id);
  const lost = await c.ask();
  s.store.run("UPDATE proposals SET status = 'submitting' WHERE id = ?", lost.request.id); // stopped before the engine heard of it
  await s.app.twinOrders.sweep();
  const { requests } = await c.twin();
  assert.equal(requests.find((r) => r.id === request.id).status, 'submitted');
  assert.equal(requests.find((r) => r.id === lost.request.id).status, 'failed');
  assert.equal((await c.orders()).length, 1);
});

test('order records reach the Twin once, survive an outage, and leave out orders from before', async () => {
  const c = signedIn();
  const mine = (extra) => c.post('/api/trade/orders', { asset_id: 'sembly.ai', side: 'buy', face_usd: 1000, client_key: randomUUID(), ...extra });
  await mine();
  await new Promise((r) => setTimeout(r, 5));
  await linked(c.id);
  const got = () => s.chat.events.filter((e) => e.twin_id === `tw_${n}`).map((e) => e.metadata.status);
  await s.app.sync.run();
  assert.deepEqual(got(), []);
  const { order } = await mine();
  s.chat.state.down = true;
  await s.app.sync.run();
  assert.deepEqual(got(), []);
  s.chat.state.down = false;
  await c.post(`/api/trade/orders/${order.id}/cancel`);
  s.store.run('UPDATE outbox SET next_at = 0');
  await s.app.sync.run();
  await s.app.sync.run();
  assert.deepEqual(got(), ['open', 'cancelled']);
});

test('an expired access token is renewed once even when many calls need it', async () => {
  const c = await linked();
  s.store.run('UPDATE links SET access_expires_at = 0 WHERE user_id = ?', c.id);
  const answers = await Promise.all([c.ask(), c.ask(), c.ask()]);
  assert.ok(answers.every((r) => r.status === 200));
  assert.equal((await c.twin()).connection.connected, true);
});
