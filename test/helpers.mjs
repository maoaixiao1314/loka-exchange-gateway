import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { startEngine } from '../local/engine.mjs';
import { createFakeLokaChat } from '../local/fake-lokachat.mjs';
import { createLocal } from '../local/routes.mjs';
import { createSimulation } from '../simulation/index.mjs';
import { createApp } from '../src/app.mjs';
import { createEngine } from '../src/engine.mjs';
import { sessionIdentity } from '../src/identity.mjs';
import { createLokaChat, SCOPES } from '../src/lokachat.mjs';
import { openStore } from '../src/store.mjs';

export const ASSETS = [
  { asset_id: 'pingo.ai', name: 'Pingo', monthly_revenue_usd: 200000, months_unpaid: 8 },
  { asset_id: 'sembly.ai', name: 'Sembly AI', monthly_revenue_usd: 143000, months_unpaid: 10 },
];
export const SERVICE_KEY = randomBytes(32).toString('hex');
export const COMPANY_KEY = randomBytes(32).toString('hex');
export const secret = randomBytes(32).toString('hex');

export async function freePort() {
  const probe = createServer();
  await new Promise((r) => probe.listen(0, 'localhost', r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  return port;
}
const listen = (server, port) => new Promise((r) => server.listen(port, 'localhost', r));

/** The real engine, the real gateway and a stand-in LokaChat, all over HTTP, on temporary data. */
export async function startAll({ privy = { signIn: async () => null }, extra = {} } = {}) {
  const keys = Object.fromEntries(['trader', 'twin', 'risk', 'operator', 'feed'].map((r) => [r, randomBytes(32).toString('hex')]));
  const engine = await startEngine({ port: 0, keys });
  const store = openStore(':memory:', { secret });
  const admin = createEngine({ url: engine.url, keys });
  // The port is part of the allowed origin, so choose it first.
  const origin = `http://localhost:${await freePort()}`;
  const client = { id: 'exchange', secret: 'chat-secret', redirect: `${origin}/api/trade/twin/callback`, scopes: SCOPES };
  const chat = createFakeLokaChat({ client });
  await listen(chat.server, 0);
  const app = createApp({
    origin, engineUrl: engine.url, keys, store, serviceKey: SERVICE_KEY, companyKey: COMPANY_KEY, simulatedIds: ASSETS.map((a) => a.asset_id),
    lokachat: createLokaChat({ url: `http://localhost:${chat.server.address().port}`, clientId: client.id, clientSecret: client.secret, redirectUri: client.redirect }),
    makeSimulation: (parts) => createSimulation({ ...parts, engine: admin, assets: ASSETS }),
    makeLocal: createLocal,
    identity: sessionIdentity({ store, privy, origin }),
    page: { file: async () => null, discovery: async () => ({ projects: [] }) },
    ...extra,
  });
  await app.simulation.seed();
  await app.simulation.seed(); // a second start changes nothing
  await listen(app.server, Number(new URL(origin).port));

  function browser() {
    let cookie = '';
    async function request(method, path, body, headers = {}) {
      const r = await fetch(origin + path, {
        method, redirect: 'manual', headers: { ...(cookie ? { Cookie: cookie } : {}), ...(method === 'POST' ? { Origin: origin, 'Content-Type': 'application/json' } : {}), ...headers },
        body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      });
      const set = r.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      if (r.status === 302) return { status: 302, location: r.headers.get('location') };
      return { status: r.status, cookie: set, ...(await r.json()) };
    }
    return { get: (p) => request('GET', p), post: (p, b, h) => request('POST', p, b, h) };
  }
  /** What the LokaChat server sends for a Twin. */
  async function twinServer(method, path, grant, body, key = SERVICE_KEY) {
    const r = await fetch(`${origin}/api/trade/twin/${path}`, {
      method, headers: { Authorization: `Bearer ${key}`, 'X-Loka-Grant': grant, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body),
    });
    return { status: r.status, ...(await r.json()) };
  }
  return {
    client: browser, twinServer, origin, keys, admin, app, store, chat, engineDb: engine.db, stopEngine: () => engine.close(),
    async close() {
      app.server.closeAllConnections();
      await new Promise((r) => app.stop(r));
      chat.server.closeAllConnections();
      chat.server.close();
      await engine.close().catch(() => {});
      store.close();
    },
  };
}
