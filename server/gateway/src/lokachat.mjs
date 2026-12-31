// HTTP client for LokaChat's open platform (OAuth 2.0 + the Twin API).
import { createHash, randomBytes } from 'node:crypto';

export const SCOPES = ['twin:profile', 'twin:events:write', 'twin:trade:read', 'twin:trade:order'];
export const REQUIRED_SCOPES = ['twin:profile', 'twin:events:write'];

/** rejected: LokaChat answered and said no. Otherwise it was unreachable or failing, and may work later. */
export class LokaChatError extends Error {
  constructor(code, rejected, status = 0) {
    super(code);
    this.code = code;
    this.rejected = rejected;
    this.status = status;
  }
}

export function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function createLokaChat({ url, clientId, clientSecret, redirectUri, timeoutMs = 10_000 }) {
  const app = { client_id: clientId, client_secret: clientSecret };

  async function call(method, path, { access, body } = {}) {
    let response;
    let data;
    try {
      response = await fetch(new URL(`/api/twin/v1/open${path}`, url), {
        method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(access ? { Authorization: `Bearer ${access}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      data = await response.json();
    } catch {
      throw new LokaChatError('LOKACHAT_OFFLINE', false);
    }
    if (response.ok) return data;
    const detail = data?.detail?.error ?? data?.detail;
    const rejected = response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status);
    throw new LokaChatError(typeof detail === 'string' ? detail : `HTTP_${response.status}`, rejected, response.status);
  }

  return {
    authorizeUrl({ state, challenge }) {
      const to = new URL('/oauth/authorize', url);
      to.search = new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: SCOPES.join(' '),
        state, code_challenge: challenge, code_challenge_method: 'S256',
      });
      return to.href;
    },
    exchange: (code, verifier) => call('POST', '/oauth/token', { body: { ...app, grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier } }),
    refresh: (token) => call('POST', '/oauth/token', { body: { ...app, grant_type: 'refresh_token', refresh_token: token } }),
    revoke: (token) => call('POST', '/oauth/revoke', { body: { ...app, token } }),
    profile: (access) => call('GET', '/twin/profile', { access }),
    sendEvent: (access, event) => call('POST', '/twin/events', { access, body: event }),
  };
}
