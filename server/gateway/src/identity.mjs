// Who is calling? Either this service signs people in itself with Privy (test site), or it asks the
// exchange's own backend about the caller's session (production), so people sign in only once.
import { HttpError } from './errors.mjs';

const COOKIE = 'loka_gateway_session';

export function sessionIdentity({ store, privy, origin }) {
  const secure = origin.startsWith('https:');
  const cookie = (value, maxAge) => `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  const tokenOf = (req) => req.headers.cookie?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`))?.[1];

  function start(req, res, who) {
    store.endSession(tokenOf(req));
    res.setHeader('Set-Cookie', cookie(store.createSession(who), Math.max(0, who.exp - Math.floor(Date.now() / 1000))));
    return { ok: true, email: who.email };
  }
  return {
    ownsSessions: true,
    user: async (req) => store.readSession(tokenOf(req)),
    start,
    async signIn(req, res, body) {
      const access = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
      const who = await privy.signIn({ access, identity: body.identity, email: body.email });
      if (!who) throw new HttpError(401, 'IDENTITY_REQUIRED', 'Unable to verify your identity and email. Sign in again.');
      return start(req, res, who);
    },
    signOut(req, res) {
      store.endSession(tokenOf(req));
      res.setHeader('Set-Cookie', cookie('', 0));
      return { ok: true };
    },
  };
}

export function exchangeIdentity({ url, timeoutMs = 8000 }) {
  return {
    ownsSessions: false,
    async user(req) {
      if (!req.headers.cookie) return null;
      let account;
      try {
        const response = await fetch(new URL('/api/v2/rounds/account', url), {
          headers: { Cookie: req.headers.cookie, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.status === 401) return null;
        if (!response.ok) throw new Error(`status ${response.status}`);
        account = await response.json();
      } catch {
        throw new HttpError(503, 'SIGN_IN_UNAVAILABLE', 'The exchange could not confirm who is signed in.');
      }
      if (!account.user_id) return null;
      // The engine accepts only these characters in an account id.
      if (!/^[A-Za-z0-9][A-Za-z0-9_:.-]{0,127}$/.test(account.user_id)) throw new HttpError(503, 'SIGN_IN_UNAVAILABLE');
      return { id: account.user_id, email: account.email ?? '' };
    },
  };
}
