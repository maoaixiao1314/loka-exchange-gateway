// Service-to-service authentication.
//
// The exchange authenticates its own users, then calls this service with a role key
// and the account it acts for. Keys come from the environment and are never stored.
//   trader:   place and cancel orders, read one account's own position
//   risk:     read markets and halt a pool
//   operator: everything that runs a market
import { createHash, timingSafeEqual } from 'node:crypto';
import { ApiError } from './errors.mjs';

export const PERMISSIONS = Object.freeze({
  metrics: ['metrics'],
  feed: ['ingest'],
  twin: ['execute-grant'],
  trader: ['read', 'trade'],
  risk: ['read', 'halt'],
  operator: ['read', 'halt', 'operate', 'metrics'],
});
const ID = /^[A-Za-z0-9][A-Za-z0-9_:.-]{0,127}$/;
const MIN_KEY_LENGTH = 32;

export function loadKeys(env = process.env) {
  const keys = Object.fromEntries(Object.keys(PERMISSIONS).map((role) => [role, env[`POOL_ENGINE_${role.toUpperCase()}_KEY`] || '']));
  if (!keys.metrics) delete keys.metrics;
  if (!keys.feed) delete keys.feed;
  if (!keys.twin) delete keys.twin;
  for (const [role, key] of Object.entries(keys)) {
    if (key.length < MIN_KEY_LENGTH) throw new Error(`POOL_ENGINE_${role.toUpperCase()}_KEY must have at least ${MIN_KEY_LENGTH} characters.`);
  }
  if (new Set(Object.values(keys)).size !== Object.keys(keys).length) throw new Error('Each role needs a different key.');
  return keys;
}

export function isAccountId(value) {
  return typeof value === 'string' && ID.test(value) && value !== 'pool';
}

/** Returns { role, actorId }. X-Actor-Id names the end user or operator behind the call. */
export function authenticate(headers, keys) {
  const token = String(headers.authorization || '').match(/^Bearer (\S+)$/)?.[1];
  const digest = (v) => createHash('sha256').update(v).digest();
  const role = token && Object.keys(keys).find((r) => timingSafeEqual(digest(token), digest(keys[r])));
  if (!role) throw new ApiError(401, 'A valid service key is required.', 'UNAUTHENTICATED');
  const actorId = headers['x-actor-id'];
  if (!isAccountId(actorId)) throw new ApiError(400, 'X-Actor-Id is required.', 'INVALID_ACTOR');
  return { role, actorId };
}

export function requirePermission(principal, permission) {
  if (!principal) throw new ApiError(401, 'A valid service key is required.', 'UNAUTHENTICATED');
  if (!PERMISSIONS[principal.role]?.includes(permission)) throw new ApiError(403, 'This key cannot perform that action.', 'FORBIDDEN');
}
