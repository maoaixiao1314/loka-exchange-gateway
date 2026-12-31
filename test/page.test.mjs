import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at } from '../local/env.mjs';
import { createPage } from '../src/page.mjs';

const { withEnginePrices, toLedger } = await import('../vendor/page/engine-client.js');
const { computePoolPricing, normalizeDiscoveryProject } = await import('../vendor/page/data.js');

test('the page formula shows the engine price', () => {
  const project = normalizeDiscoveryProject({ domain: 'pingo.ai', name: 'Pingo', mrr: 200000 });
  for (const [ask, months] of [[9227, 8.02], [9044, 10], [8713, 13.37], [9900, 1.04]]) {
    const [p] = withEnginePrices([project], [{ asset_id: 'pingo.ai', ask_e4: ask, months_to_repay: months }]);
    const price = computePoolPricing(p, 1);
    assert.ok(Math.abs(price.buyPer1000 - ask / 10) <= 0.6, `${price.buyPer1000} vs ${ask}`);
    assert.equal(p.mrr, 200000);
  }
  assert.equal(withEnginePrices([project], [])[0].engineListed, false);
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
