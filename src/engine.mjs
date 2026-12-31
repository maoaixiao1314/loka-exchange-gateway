// HTTP client for loka-pool-engine. Role keys stay in this process; the actor is
// always chosen by the caller from a verified session, never from a request body.
import { HttpError } from './errors.mjs';

export function createEngine({ url, keys, timeoutMs = 15_000 }) {
  async function call(role, actorId, method, path, body) {
    if (!keys[role]) throw new Error(`No ${role} key configured`);
    let response, data;
    try {
      response = await fetch(new URL(path, url), {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Bearer ${keys[role]}`,
          'X-Actor-Id': actorId,
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        },
        body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      });
      data = await response.json();
    } catch {
      throw new HttpError(503, 'ENGINE_OFFLINE', 'The trading engine did not answer.');
    }
    if (response.ok) return data;
    // A rejected service key is our configuration problem, not the user's session.
    if (response.status === 401 || response.status === 403) {
      throw new HttpError(503, 'ENGINE_KEY_REJECTED', 'The trading engine refused this service.');
    }
    throw new HttpError(response.status, data.code || 'ENGINE_ERROR', data.error || 'The trading engine refused the request.');
  }
  return {
    get: (role, actorId, path) => call(role, actorId, 'GET', path),
    post: (role, actorId, path, body) => call(role, actorId, 'POST', path, body),
  };
}
