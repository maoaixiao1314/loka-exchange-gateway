import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { exchangeIdentity } from '../src/identity.mjs';
import { startAll } from './helpers.mjs';

let s, backend, answer;
before(async () => {
  backend = createServer((req, res) => {
    const [status, body] = answer(req);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((r) => backend.listen(0, 'localhost', r));
  s = await startAll({ extra: { identity: exchangeIdentity({ url: `http://localhost:${backend.address().port}` }), edgeKey: 'edge-secret', page: null, makeLocal: null } });
});
after(async () => { backend.close(); await s.close(); });
const get = (path, headers = {}) => fetch(s.origin + path, { headers: { 'X-Loka-Edge-Key': 'edge-secret', ...headers } }).then(async (r) => ({ status: r.status, ...(await r.json()) }));

test('production asks the exchange who is signed in', async () => {
  answer = (req) => [200, { user_id: req.headers.cookie === '__Host-loka_identity=good' ? 'usr_1' : null }];
  assert.equal((await get('/api/trade/portfolio', { Cookie: '__Host-loka_identity=good' })).markets.length, 2);
  assert.equal((await get('/api/trade/portfolio', { Cookie: '__Host-loka_identity=bad' })).code, 'SIGN_IN_REQUIRED');
  assert.equal((await get('/api/trade/portfolio')).code, 'SIGN_IN_REQUIRED');
  answer = () => [500, {}];
  assert.equal((await get('/api/trade/portfolio', { Cookie: '__Host-loka_identity=good' })).code, 'SIGN_IN_UNAVAILABLE');
});

test('a website sign-in counts only through the exchange proxy; there is no page, sign-in or test route', async () => {
  answer = () => [200, { user_id: 'usr_1' }];
  assert.equal((await get('/api/trade/portfolio', { 'X-Loka-Edge-Key': 'guess', Cookie: '__Host-loka_identity=good' })).code, 'EDGE_KEY_REQUIRED');
  for (const path of ['/match', '/api/v2/rounds/account', '/api/local/status', '/api/discovery']) assert.equal((await get(path)).status, 404);
  assert.equal((await fetch(`${s.origin}/health`)).status, 200);
});
