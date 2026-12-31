// Verifies a Privy email sign-in with the same rules as the exchange's own
// release/acquisition/identity.mjs: access + identity token, same user, verified email.
import { createPublicKey, verify } from 'node:crypto';

const json = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

export function createPrivy({ appId, fetchKeys = defaultFetchKeys, now = () => Math.floor(Date.now() / 1000) }) {
  let cache = { keys: new Map(), at: 0 };

  async function keyFor(kid) {
    const age = now() - cache.at;
    // Unknown key ids may refetch at most once a minute, so forged tokens cannot flood Privy.
    if (age > 6 * 3600 || (!cache.keys.has(kid) && age > 60)) {
      const { keys } = await fetchKeys(appId);
      cache = { at: now(), keys: new Map(keys.filter((k) => k.kid).map((k) => [k.kid, createPublicKey({ key: k, format: 'jwk' })])) };
    }
    return cache.keys.get(kid);
  }

  async function claims(token) {
    if (typeof token !== 'string' || !token || token.length > 16_384) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const header = json(parts[0]);
    if (header.alg !== 'ES256' || typeof header.kid !== 'string') return null;
    const key = await keyFor(header.kid);
    if (!key || key.asymmetricKeyType !== 'ec') return null;
    const ok = verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(parts[2], 'base64url'));
    if (!ok) return null;
    const p = json(parts[1]);
    if (p.iss !== 'privy.io' || p.aud !== appId) return null;
    if (!Number.isInteger(p.exp) || p.exp <= now() || !Number.isInteger(p.iat) || p.iat > now() + 15) return null;
    if (typeof p.sub !== 'string' || !/^did:privy:[a-z0-9_-]{1,100}$/i.test(p.sub)) return null;
    return p;
  }

  /** Returns { id, email, exp } or null. */
  async function signIn({ access, identity, email }) {
    try {
      const a = await claims(access);
      if (!a || typeof a.sid !== 'string' || !a.sid || 'linked_accounts' in a) return null;
      const i = await claims(identity);
      if (!i || i.sub !== a.sub || (i.sid && i.sid !== a.sid)) return null;
      const linked = typeof i.linked_accounts === 'string' ? JSON.parse(i.linked_accounts) : i.linked_accounts;
      if (!Array.isArray(linked)) return null;
      const verified = new Set(linked.filter((x) => {
        const at = x?.latest_verified_at ?? x?.verified_at ?? x?.verifiedAt;
        return x?.type === 'email' && typeof x.address === 'string' && Number.isFinite(at) && at > 0 && at <= now() + 15;
      }).map((x) => x.address.trim().toLowerCase()));
      const wanted = typeof email === 'string' ? email.trim().toLowerCase() : '';
      if (verified.size !== 1 || !verified.has(wanted)) return null;
      return { id: a.sub, email: wanted, exp: Math.min(a.exp, i.exp, now() + 3600) };
    } catch {
      return null;
    }
  }
  return { signIn };
}

async function defaultFetchKeys(appId) {
  const response = await fetch(`https://auth.privy.io/api/v1/apps/${appId}/jwks.json`, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('Privy keys unavailable');
  return response.json();
}
