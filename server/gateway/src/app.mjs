// Puts the gateway together. Used by the server (main.mjs), the local start and the tests.
import { createCompanies } from './companies.mjs';
import { createEngine } from './engine.mjs';
import { createLinks } from './links.mjs';
import { createGateway } from './server.mjs';
import { createLp } from './lp.mjs';
import { createSync } from './sync.mjs';
import { createTrade } from './trade.mjs';
import { createTwinOrders } from './twin-orders.mjs';

export function createApp({ origin, engineUrl, keys, store, lokachat = null, companyKey = '', simulatedIds = [], makeSimulation = null, makeLocal = null, ...rest }) {
  const pageUrl = `${origin}/match`;
  // People and Twins reach the engine only through these two keys, whatever else the caller holds.
  const engine = createEngine({ url: engineUrl, keys: { trader: keys.trader, twin: keys.twin } });
  let simulation = null;
  const trade = createTrade({ engine, store, beforeAccount: async (...args) => simulation?.fund(...args) });
  simulation = makeSimulation?.({ trade, store }) ?? null;
  const links = createLinks({ store, lokachat });
  const twinOrders = createTwinOrders({ store, trade, links, pageUrl });
  const companies = companyKey ? createCompanies({ engine: createEngine({ url: engineUrl, keys: { operator: keys.operator, feed: keys.feed } }), simulated: simulatedIds }) : null;
  const sync = createSync({ store, trade, links, pageUrl });
  const server = createGateway({ origin, store, trade, links, twinOrders, companies, companyKey, lp: createLp({ engine, trade }), simulation, local: makeLocal?.({ simulation }) ?? null, ...rest });

  let timer = null;
  let stopped = false;
  async function pass(ms) {
    try { await twinOrders.sweep(); await sync.run(); } catch (err) { console.error(err); }
    if (!stopped) timer = setTimeout(pass, ms, ms);
  }
  return {
    server, trade, simulation, sync, twinOrders,
    startBackground: (ms) => { pass(ms); },
    stop(done) {
      stopped = true;
      clearTimeout(timer);
      server.close(done);
      server.closeIdleConnections();
    },
  };
}
