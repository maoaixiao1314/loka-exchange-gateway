// Starts the engine and the gateway as two separate processes that only talk over HTTP.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { at, assets, CHAT_PORT, ENGINE_PORT, GATEWAY_PORT, localKeys, localSecrets } from './env.mjs';
import { createFakeLokaChat } from './fake-lokachat.mjs';
import { createLocal } from './routes.mjs';
import { createSimulation } from '../simulation/index.mjs';
import { createApp } from '../src/app.mjs';
import { createEngine } from '../src/engine.mjs';
import { sessionIdentity } from '../src/identity.mjs';
import { createLokaChat, SCOPES } from '../src/lokachat.mjs';
import { createPage } from '../src/page.mjs';
import { createPrivy } from '../src/privy.mjs';
import { openStore } from '../src/store.mjs';

if (!existsSync(at('vendor/page/markets.js'))) {
  console.error('Run npm run setup first.');
  process.exit(1);
}
mkdirSync(at('data'), { recursive: true });
const keys = localKeys();
const child = spawn(process.execPath, [at('local/engine.mjs')], { stdio: 'inherit' });
let stopping = false;
child.once('exit', (code) => { if (!stopping) { console.error('Engine stopped', code); process.exit(1); } });

const url = `http://127.0.0.1:${ENGINE_PORT}`;
for (let i = 0; ; i += 1) {
  if (await fetch(`${url}/health`).then((r) => r.ok, () => false)) break;
  if (i > 120) { child.kill(); throw new Error('Engine did not start.'); }
  await new Promise((r) => setTimeout(r, 250));
}

const secrets = localSecrets();
const store = openStore(at('data/gateway.db'), { secret: secrets.GATEWAY_SECRET });
const origin = `http://localhost:${GATEWAY_PORT}`;
const chatUrl = `http://localhost:${CHAT_PORT}`;
const client = { id: 'loka-exchange-local', secret: secrets.FAKE_LOKACHAT_SECRET, redirect: `${origin}/api/trade/twin/callback`, scopes: SCOPES };
const chat = createFakeLokaChat({ client, gatewayUrl: () => origin, serviceKey: secrets.TWIN_SERVICE_KEY });
await new Promise((ok, fail) => chat.server.once('error', fail).listen(CHAT_PORT, 'localhost', ok));

const app = createApp({
  origin, engineUrl: url, keys, store, serviceKey: secrets.TWIN_SERVICE_KEY,
  lokachat: createLokaChat({ url: chatUrl, clientId: client.id, clientSecret: client.secret, redirectUri: client.redirect }),
  // Operator and feed keys stay in the simulation.
  makeSimulation: (parts) => createSimulation({ ...parts, engine: createEngine({ url, keys }), assets: assets() }),
  makeLocal: createLocal,
  identity: sessionIdentity({ store, origin, privy: createPrivy({ appId: process.env.PRIVY_APP_ID || 'cmmn4pr2v05400cjmn7csjfoc' }) }),
  page: createPage({
    webDir: at('vendor/exchange/web'), moduleDir: at('vendor/page'),
    upstream: 'https://exchange.loka.cash', localBar: at('local/local-bar.js'),
  }),
});
console.log('Preparing simulated markets…');
await app.simulation.seed();
app.startBackground(5000);
app.server.listen(GATEWAY_PORT, 'localhost', () => console.log(`Open ${origin}/match\nStand-in LokaChat: ${chatUrl}`));

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  stopping = true;
  chat.server.close();
  chat.server.closeAllConnections();
  app.stop(() => {
    store.close();
    child.once('exit', () => process.exit(0));
    child.kill('SIGTERM');
  });
});
