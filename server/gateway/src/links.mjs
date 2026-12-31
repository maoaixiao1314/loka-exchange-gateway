// Links one exchange account to one LokaChat Twin through OAuth, and keeps its tokens usable.
import { createHash, randomBytes } from 'node:crypto';
import { HttpError } from './errors.mjs';
import { pkce, REQUIRED_SCOPES } from './lokachat.mjs';

const STATE_TTL_SECONDS = 600;
const seconds = () => Math.floor(Date.now() / 1000);
const hash = (v) => createHash('sha256').update(v).digest('hex');
/** LokaChat names are free text; keep only what the exchange allows in a Twin name. */
const twinName = (raw) => String(raw ?? '').replace(/[^\p{L}\p{N}_. -]/gu, '').replace(/^[^\p{L}\p{N}]+/u, '').trim().slice(0, 32) || 'Loka Twin';

export function createLinks({ store, lokachat, log = console.error }) {
  const refreshing = new Map(); // refresh tokens work once, so only one refresh per account may run

  function connect(userId) {
    if (!lokachat) throw new HttpError(503, 'TWIN_CONNECT_OFF', 'Connecting a LokaChat Twin is not set up here.');
    const current = store.link(userId);
    if (current && !current.broken) throw new HttpError(409, 'TWIN_ALREADY_CONNECTED', 'Disconnect the current Twin first.');
    if (current) store.removeLink(userId); // it can no longer be used; automatic trading must be turned on again
    const state = randomBytes(32).toString('base64url');
    const { verifier, challenge } = pkce();
    store.saveState(hash(state), userId, verifier, seconds() + STATE_TTL_SECONDS);
    return { url: lokachat.authorizeUrl({ state, challenge }) };
  }

  const drop = (token) => lokachat.revoke(token).catch((err) => log('LokaChat revoke failed:', err.code));

  /** Finishes the sign-in. Returns the result code shown on the exchange page. */
  async function callback(userId, params) {
    const state = params.get('state') ?? '';
    const saved = store.takeState(hash(state), seconds());
    // The person coming back must be the account that started this, or a link sent by someone else could bind their Twin.
    if (!lokachat || !saved || !userId || saved.user_id !== userId) return 'expired';
    if (params.get('error')) return 'denied';
    const code = params.get('code');
    if (!code) return 'failed';
    let tokens;
    try {
      tokens = await lokachat.exchange(code, saved.verifier);
      const scopes = String(tokens.scope ?? '').split(' ');
      if (!tokens.twin_id || !tokens.grant_id || !tokens.refresh_token) throw new Error('incomplete token answer');
      if (!REQUIRED_SCOPES.every((s) => scopes.includes(s))) { await drop(tokens.access_token); return 'scopes'; }
      const profile = await lokachat.profile(tokens.access_token);
      const linked = store.saveLink({
        user_id: userId, twin_id: tokens.twin_id, grant_id: tokens.grant_id, scope: scopes.join(' '), name: twinName(profile.display_name),
        access: tokens.access_token, refresh: tokens.refresh_token, access_expires_at: seconds() + Number(tokens.expires_in || 0), created_at: Date.now(),
      });
      if (!linked) { await drop(tokens.access_token); return 'in-use'; }
      store.saveTwin(userId, twinName(profile.display_name), store.twin(userId)?.risk_tier ?? 'balanced');
      return 'connected';
    } catch (err) {
      log('LokaChat connect failed:', err.code ?? err.message);
      if (tokens?.access_token) await drop(tokens.access_token);
      return 'failed';
    }
  }

  async function refresh(userId) {
    const link = store.link(userId);
    if (!link) throw new HttpError(409, 'TWIN_NOT_CONNECTED');
    try {
      const t = await lokachat.refresh(link.refresh);
      store.saveTokens(link.grant_id, { access: t.access_token, refresh: t.refresh_token, access_expires_at: seconds() + Number(t.expires_in || 0) });
      return t.access_token;
    } catch (err) {
      // Only "this grant no longer exists" ends the link. Our own wrong client secret or an outage must not.
      if (err.rejected && err.code === 'invalid_grant') store.breakLink(link.grant_id);
      throw err;
    }
  }

  function renewed(userId) {
    if (!refreshing.has(userId)) refreshing.set(userId, refresh(userId).finally(() => refreshing.delete(userId)));
    return refreshing.get(userId);
  }

  /** Runs one LokaChat call with a valid access token, renewing it once if LokaChat says it is no longer valid. */
  async function withAccess(userId, action) {
    if (refreshing.has(userId)) await refreshing.get(userId).catch(() => {});
    const link = store.link(userId);
    if (!link || link.broken) throw new HttpError(409, 'TWIN_NOT_CONNECTED', 'This Twin is no longer connected.');
    let access = link.access;
    if (link.access_expires_at <= seconds() + 60) access = await renewed(userId);
    try {
      return await action(access);
    } catch (err) {
      if (err.status !== 401) throw err;
      return action(await renewed(userId));
    }
  }

  /** Before the Twin trades: is the user's permission still there on the LokaChat side? */
  async function checkLive(userId) {
    try {
      const profile = await withAccess(userId, (access) => lokachat.profile(access));
      if (profile.twin_id !== store.link(userId)?.twin_id) throw new HttpError(409, 'TWIN_NOT_CONNECTED');
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (err.rejected && err.code === 'invalid_grant') throw new HttpError(409, 'TWIN_NOT_CONNECTED', 'The user removed this permission in LokaChat.');
      throw new HttpError(503, 'LOKACHAT_OFFLINE', 'LokaChat did not confirm this permission. Nothing was ordered.');
    }
  }

  async function disconnect(userId) {
    await refreshing.get(userId)?.catch(() => {});
    const link = store.link(userId);
    if (!link) return;
    store.removeLink(userId); // stops the Twin here even if LokaChat cannot be reached
    if (lokachat) await drop(link.refresh);
  }

  const sendEvent = (access, event) => lokachat.sendEvent(access, event);
  return { connect, callback, disconnect, withAccess, checkLive, sendEvent, enabled: Boolean(lokachat) };
}
