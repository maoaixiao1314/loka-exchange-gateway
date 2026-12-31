import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { startEngine } from '../local/engine.mjs';
import { createSimulation } from '../simulation/index.mjs';
import { createEngine } from '../src/engine.mjs';
import { openStore } from '../src/store.mjs';
import { createTrade } from '../src/trade.mjs';
import { sweep } from '../vendor/pool-engine/src/scheduler.mjs';
import { ASSETS, secret } from './helpers.mjs';

test('the test site prices today through the engine schedule, right after its first start', async () => {
  const keys = Object.fromEntries(['trader', 'twin', 'risk', 'operator', 'feed'].map((r) => [r, randomBytes(32).toString('hex')]));
  const server = await startEngine({ port: 0, keys });
  const store = openStore(':memory:', { secret });
  try {
    const engine = createEngine({ url: server.url, keys });
    const trade = createTrade({ engine, store });
    const simulation = createSimulation({ engine, assets: ASSETS, trade, store, historyDays: 1 });
    await simulation.seed();
    await simulation.prepareToday();
    await simulation.prepareToday(); // it runs every ten minutes
    const events = await sweep(server.db, '00:00');
    assert.equal(events.length, 2);
    for (const e of events) { assert.equal(e.error, undefined); assert.deepEqual(e.reasons, []); }
    const today = new Date().toISOString().slice(0, 10);
    assert.ok((await trade.markets()).every((m) => m.day === today && m.ask_e4 > m.bid_e4));
    await simulation.prepareToday();
  } finally {
    store.close();
    await server.close();
  }
});
