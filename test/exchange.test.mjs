// The deployed setup: exchange site -> its forwarding code -> main.mjs with simulated funds -> the real engine.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startEngine } from '../local/engine.mjs';
import { tradeProxy } from '../product-patch/trade-proxy.mjs';
import { freePort, SERVICE_KEY, secret } from './helpers.mjs';

const EDGE = randomBytes(32).toString('hex');
const COMPANY_KEY = randomBytes(32).toString('hex');
const USERS = { 'session=ann': { user_id: 'usr_ann', email: 'ann@example.com' }, 'session=bob': { user_id: 'usr_bob', email: 'bob@example.com' } };
let engine, site, origin, gateway, gatewayUrl, dir;

before(async () => {
  const keys = Object.fromEntries(['trader', 'twin', 'risk', 'operator', 'feed'].map((r) => [r, randomBytes(32).toString('hex')]));
  engine = await startEngine({ port: 0, keys });
  dir = mkdtempSync(join(tmpdir(), 'gateway-'));
  const port = await freePort();
  gatewayUrl = `http://localhost:${port}`;
  // Stands in for the exchange's Pages worker: its own account route, everything else through the real forwarding code.
  site = createServer(async (req, res) => {
    if (req.url === '/api/v2/rounds/account') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify(USERS[req.headers.cookie] ?? { user_id: null }));
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const answer = await tradeProxy(new Request(origin + req.url, {
      method: req.method, headers: req.headers, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined,
    }), { TRADE_GATEWAY_URL: gatewayUrl, TRADE_EDGE_KEY: EDGE }, origin);
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    res.end(Buffer.from(await answer.arrayBuffer()));
  });
  site.listen(0, 'localhost');
  await once(site, 'listening');
  origin = `http://localhost:${site.address().port}`;
  const env = {
    PATH: process.env.PATH, PORT: String(port), DATA_DIR: dir, PUBLIC_ORIGIN: origin, EXCHANGE_BACKEND_URL: origin, GATEWAY_HOST: `localhost:${port}`,
    EDGE_KEY: EDGE, COMPANY_KEY, SIGN_IN: 'exchange', SIMULATION: 'on', ENGINE_URL: engine.url, GATEWAY_SECRET: secret, TWIN_SERVICE_KEY: SERVICE_KEY,
    ...Object.fromEntries(['TRADER', 'TWIN', 'OPERATOR', 'FEED'].map((r) => [`POOL_ENGINE_${r}_KEY`, keys[r.toLowerCase()]])),
  };
  const run = (extra) => spawn(process.execPath, [fileURLToPath(new URL('../src/main.mjs', import.meta.url))], { env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'inherit'] });
  assert.equal((await once(run({ SEED_ONLY: 'on' }), 'exit'))[0], 0);
  gateway = run();
  await once(gateway.stdout, 'data');
});
after(async () => {
  gateway?.kill('SIGTERM');
  if (gateway) await once(gateway, 'exit');
  site?.closeAllConnections();
  site?.close();
  await engine?.close();
  if (dir) rmSync(dir, { recursive: true });
});

async function call(cookie, path, body) {
  const r = await fetch(origin + path, {
    method: body ? 'POST' : 'GET', headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { Origin: origin, 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body),
  });
  return { status: r.status, ...(await r.json()) };
}

test('a signed-in exchange user gets simulated cash and places and cancels an order on the exchange site', async () => {
  const { markets } = await call('', '/api/trade/markets');
  assert.ok(markets.length > 0 && markets.every((m) => m.status === 'open' && m.ask_e4 > 0));
  const asset_id = markets[0].asset_id;
  const start = await call('session=ann', '/api/trade/portfolio');
  assert.equal(start.status, 200);
  assert.ok(start.markets.find((m) => m.asset_id === asset_id).available_cash_cents > 0);

  await call('session=ann', '/api/trade/twin', { name: 'Ann', risk_tier: 'balanced' });
  const order = await call('session=ann', '/api/trade/orders', { asset_id, side: 'buy', face_usd: 1000, limit_per_1000: null, via: 'twin', client_key: crypto.randomUUID() });
  assert.equal(order.status, 200, JSON.stringify(order));
  const open = (await call('session=ann', '/api/trade/portfolio')).orders;
  assert.deepEqual(open.map((o) => o.status), ['open']);
  assert.equal((await call('session=bob', '/api/trade/portfolio')).orders.length, 0);
  assert.equal((await call('session=ann', `/api/trade/orders/${open[0].id}/cancel`, {})).status, 200);
});

test('prices are public; accounts need the exchange site or a credential of their own', async () => {
  assert.equal((await call('', '/api/trade/portfolio')).code, 'SIGN_IN_REQUIRED');
  const direct = (path, headers) => fetch(gatewayUrl + path, { headers }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
  assert.equal((await direct('/api/trade/markets')).status, 200);
  assert.equal((await direct('/api/trade/portfolio', { Cookie: 'session=ann' })).code, 'EDGE_KEY_REQUIRED');
  // LokaChat calls this server directly: its key is checked first, then the user's permission.
  assert.equal((await direct('/api/trade/twin/portfolio', { Authorization: 'Bearer wrong', 'X-Loka-Grant': 'g' })).code, 'SERVICE_KEY_REQUIRED');
  const known = await direct('/api/trade/twin/portfolio', { Authorization: `Bearer ${SERVICE_KEY}`, 'X-Loka-Grant': 'g' });
  assert.ok(known.status >= 400 && !['SERVICE_KEY_REQUIRED', 'EDGE_KEY_REQUIRED'].includes(known.code), JSON.stringify(known));
});

test('the exchange server reports company data straight to this server, and never for a simulated company', async () => {
  const send = (key) => fetch(`${gatewayUrl}/api/trade/companies/acme.dev`, { headers: { Authorization: `Bearer ${key}` } }).then((r) => r.json());
  assert.equal((await send('wrong')).code, 'COMPANY_KEY_REQUIRED');
  assert.equal((await send(COMPANY_KEY)).code, 'COMPANY_NOT_FOUND');
  const { markets } = await call('', '/api/trade/markets');
  const r = await fetch(`${gatewayUrl}/api/trade/companies/${markets[0].asset_id}`, { headers: { Authorization: `Bearer ${COMPANY_KEY}` } });
  assert.equal((await r.json()).code, 'SIMULATED_COMPANY');
});
