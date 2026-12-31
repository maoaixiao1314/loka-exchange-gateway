import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { createPrivy } from '../src/privy.mjs';

const APP = 'test-app';
const good = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const now = Math.floor(Date.now() / 1000);
const part = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
function token(claims, { key = good.privateKey, header = {} } = {}) {
  const body = `${part({ alg: 'ES256', kid: 'k1', ...header })}.${part({ iss: 'privy.io', aud: APP, sub: 'did:privy:user1', iat: now, exp: now + 600, ...claims })}`;
  return `${body}.${sign('sha256', Buffer.from(body), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}
const email = (address) => ({ linked_accounts: JSON.stringify([{ type: 'email', address, latest_verified_at: now }]) });
let fetches = 0;
const privy = createPrivy({ appId: APP, fetchKeys: async () => { fetches += 1; return { keys: [{ ...good.publicKey.export({ format: 'jwk' }), kid: 'k1' }] }; } });
const signIn = (access, identity, who = 'user@example.com') => privy.signIn({ access, identity, email: who });

test('accepts a genuine email sign-in', async () => {
  const who = await signIn(token({ sid: 's1' }), token({ sid: 's1', ...email('User@example.com') }));
  assert.equal(who.id, 'did:privy:user1');
  assert.equal(who.email, 'user@example.com');
});

test('refuses forged, expired, mismatched or foreign tokens', async () => {
  const access = token({ sid: 's1' });
  const identity = token({ sid: 's1', ...email('user@example.com') });
  const cases = {
    'signed by another key': [token({ sid: 's1' }, { key: other.privateKey }), identity],
    'forged identity': [access, token({ sid: 's1', ...email('user@example.com') }, { key: other.privateKey })],
    'no signature': [access.replace(/[^.]+$/, ''), identity],
    'alg none': [token({ sid: 's1' }, { header: { alg: 'none' } }), identity],
    'another app': [token({ sid: 's1', aud: 'other' }), identity],
    'another issuer': [token({ sid: 's1', iss: 'evil' }), identity],
    expired: [token({ sid: 's1', exp: now - 1 }), identity],
    'another user': [access, token({ sid: 's1', sub: 'did:privy:user2', ...email('user@example.com') })],
    'another session': [access, token({ sid: 's2', ...email('user@example.com') })],
    'identity token used for access': [identity, identity],
    'unverified email': [access, token({ sid: 's1', linked_accounts: [{ type: 'email', address: 'user@example.com' }] })],
    missing: [undefined, undefined],
  };
  for (const [name, [a, i]] of Object.entries(cases)) assert.equal(await signIn(a, i), null, name);
  assert.equal(await signIn(access, identity, 'someone@example.com'), null, 'email differs');
});

test('unknown key ids do not trigger repeated key downloads', async () => {
  const before = fetches;
  for (let i = 0; i < 5; i += 1) await signIn(token({ sid: 's1' }, { header: { kid: `x${i}` } }), 'x.y.z');
  assert.equal(fetches, before);
});
