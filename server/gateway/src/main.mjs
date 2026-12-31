// Server start. All settings come from the environment; see deploy/env.example.
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.mjs';
import { createEngine } from './engine.mjs';
import { exchangeIdentity, sessionIdentity } from './identity.mjs';
import { createLokaChat } from './lokachat.mjs';
import { createPage } from './page.mjs';
import { createPrivy } from './privy.mjs';
import { openStore } from './store.mjs';

const env = process.env;
const at = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
function need(name) {
  if (!env[name]) throw new Error(`${name} is not set.`);
  return env[name];
}

const origin = new URL(need('PUBLIC_ORIGIN')).origin;
const engineUrl = need('ENGINE_URL');
const dataDir = env.DATA_DIR || '/data';
mkdirSync(dataDir, { recursive: true });
const store = openStore(join(dataDir, 'gateway.db'), { secret: need('GATEWAY_SECRET') });
const keys = { trader: need('POOL_ENGINE_TRADER_KEY'), twin: need('POOL_ENGINE_TWIN_KEY') };

const signIn = need('SIGN_IN');
if (!['privy', 'exchange'].includes(signIn)) throw new Error('SIGN_IN must be privy or exchange.');
const viaExchange = signIn === 'exchange'; // the exchange's site forwards requests here and owns the sign-in
const simulated = env.SIMULATION === 'on';

const lokachat = env.LOKACHAT_CLIENT_SECRET ? createLokaChat({
  url: need('LOKACHAT_URL'), clientId: need('LOKACHAT_CLIENT_ID'), clientSecret: env.LOKACHAT_CLIENT_SECRET, redirectUri: `${origin}/api/trade/twin/callback`,
}) : null;

// Reporting company data needs two stronger engine keys. Without COMPANY_KEY that interface does not exist.
const companyKey = env.COMPANY_KEY || '';
if (companyKey) Object.assign(keys, { operator: need('POOL_ENGINE_OPERATOR_KEY'), feed: need('POOL_ENGINE_FEED_KEY') });

let makeSimulation = null;
let simulatedIds = [];
if (simulated) {
  const { createSimulation } = await import('../simulation/index.mjs');
  const engine = createEngine({ url: engineUrl, keys: { trader: keys.trader, operator: need('POOL_ENGINE_OPERATOR_KEY'), feed: need('POOL_ENGINE_FEED_KEY') } });
  const assets = JSON.parse(readFileSync(at('config/markets.json'), 'utf8'));
  simulatedIds = assets.map((a) => a.asset_id);
  makeSimulation = (parts) => createSimulation({ ...parts, engine, assets, historyDays: 1 });
}

const app = createApp({
  origin, engineUrl, keys, store, lokachat, makeSimulation, companyKey, simulatedIds,
  host: env.GATEWAY_HOST || new URL(origin).host,
  edgeKey: viaExchange ? need('EDGE_KEY') : '',
  serviceKey: env.TWIN_SERVICE_KEY || '',
  identity: viaExchange
    ? exchangeIdentity({ url: need('EXCHANGE_BACKEND_URL') })
    : sessionIdentity({ store, origin, privy: createPrivy({ appId: need('PRIVY_APP_ID') }) }),
  page: viaExchange ? null : createPage({ webDir: at('page/web'), moduleDir: at('page/match-v12'), upstream: 'https://exchange.loka.cash' }),
});

if (env.SEED_ONLY === 'on') {
  // First start only: the engine must not run its own schedule yet, because this sets yesterday's price.
  await app.simulation.seed();
  await app.simulation.prepareToday(); // the schedule may run at once, so today's revenue must already be there
  store.close();
  console.log('Simulated markets are ready.');
} else {
  app.server.listen(Number(env.PORT || 3000), '0.0.0.0', () => console.log(`Gateway for ${origin} (${viaExchange ? 'behind the exchange' : 'own page'}, ${simulated ? 'simulated funds' : 'no simulation'})`));
  app.startBackground(30_000);
  let timer;
  if (simulated) {
    const daily = async () => {
      await app.simulation.prepareToday().catch((err) => console.error('Simulation:', err.code ?? err));
      timer = setTimeout(daily, 600_000);
    };
    daily();
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    clearTimeout(timer);
    app.stop(() => { store.close(); process.exit(0); });
  });
}
