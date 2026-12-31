import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at } from '../local/env.mjs';
import { createPage } from '../src/page.mjs';

const { withEnginePrices, toLedger } = await import('../vendor/page/engine-client.js');
const { computePoolPricing, normalizeDiscoveryProject } = await import('../vendor/page/data.js');

test('the page shows the engine price as it is', () => {
  const project = normalizeDiscoveryProject({ domain: 'pingo.ai', name: 'Pingo', mrr: 200000 });
  for (const [ask, bid, months] of [[9227, 8514, 8.02], [9044, 8179, 10], [9703, 9000, 13.37]]) {
    const [p] = withEnginePrices([project], [{ asset_id: 'pingo.ai', ask_e4: ask, bid_e4: bid, months_to_repay: months, trust_e4: 9900 }]);
    const price = computePoolPricing(p, 1);
    assert.deepEqual([price.quoted, price.buyPer1000, price.sellPer1000], [true, ask / 10, bid / 10]);
    assert.equal(p.mrr, 200000);
    assert.ok(computePoolPricing(p, 0.7).buyPer1000 < price.buyPer1000); // a stress test still uses the formula
  }
  const [waiting] = withEnginePrices([project], [{ asset_id: 'pingo.ai', ask_e4: null, bid_e4: null, months_to_repay: null }]);
  assert.deepEqual([waiting.engineListed, computePoolPricing(waiting, 1).quoted], [true, false]);
  assert.equal(withEnginePrices([project], [])[0].engineListed, false);
});

test('a sale shows what arrived and what the pool held back', () => {
  const order = { id: '1', asset_id: 'pingo.ai', asset_name: 'Pingo', side: 'sell', face_cents: 200000, filled_cents: 200000, limit_e4: 8000, status: 'filled', run_day: '2026-12-01', created_at: new Date(),
    fills: [{ cash_cents: 90000, holdback_cents: 0 }, { cash_cents: 80000, holdback_cents: 12000 }] };
  const [f] = toLedger({ markets: [], orders: [order] }, false).fills;
  assert.deepEqual([f.notionalUsd, f.receivedUsd, f.heldUsd], [1700, 1580, 120]);
  assert.equal(toLedger({ markets: [], orders: [{ ...order, side: 'buy' }] }, false).fills[0].heldUsd, 0); // the seller's holdback is not the buyer's
});

test('waiting orders are not shown as fills', () => {
  const base = { asset_id: 'pingo.ai', asset_name: 'Pingo', side: 'buy', face_cents: 100000, limit_e4: 9400, created_at: new Date(), fills: [], filled_cents: 0 };
  const l = toLedger({ markets: [], orders: [{ ...base, id: '1', status: 'open' }, { ...base, id: '2', status: 'unfilled', run_day: '2026-12-01' }, { ...base, id: '3', status: 'cancelled' }] }, false);
  assert.deepEqual(l.openOrders.map((o) => o.id), ['1']);
  assert.deepEqual(l.fills.map((o) => [o.id, o.priceLabel, o.notionalUsd]), [['2', 'Unfilled', 0]]);
});

test('serves only page files', async () => {
  const page = createPage({ webDir: at('vendor/exchange/web'), moduleDir: at('vendor/page'), upstream: 'http://127.0.0.1:9' });
  const html = String((await page.file('/match')).body);
  assert.match(html, /match-v12\/markets\.js/);
  assert.doesNotMatch(html, /local-bar/);
  assert.ok(await page.file('/match-v12/engine-client.js'));
  assert.ok(await page.file('/production-account.js'));
  for (const p of ['/../package.json', '/%2e%2e/package.json', '/match-v12/..%2f..%2f..%2f.env.local', '/.env.local', '/%']) assert.equal(await page.file(p), null, p);
});
