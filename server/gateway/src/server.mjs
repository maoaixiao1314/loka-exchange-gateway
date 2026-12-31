import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { HttpError } from './errors.mjs';

const MAX_BODY_BYTES = 40_000;
const WRITES_PER_MINUTE = 60;
const COMPANY_CALLS_PER_MINUTE = 600; // enough to load a company's past revenue
const COMPANY_BODY_BYTES = 1_000_000; // a round can have thousands of investors

async function readJson(req, maxBytes = MAX_BODY_BYTES) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'JSON_REQUIRED');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* reported below */ }
  throw new HttpError(400, 'INVALID_JSON');
}

const digest = (v) => createHash('sha256').update(String(v ?? '')).digest();
const sameKey = (given, expected) => Boolean(expected) && timingSafeEqual(digest(given), digest(expected));

function createLimiter(max) {
  let minute = 0;
  let counts = new Map();
  return (who) => {
    const current = Math.floor(Date.now() / 60_000);
    if (current !== minute) { minute = current; counts = new Map(); }
    const n = (counts.get(who) ?? 0) + 1;
    counts.set(who, n);
    if (n > max) throw new HttpError(429, 'TOO_MANY_REQUESTS', 'Too many requests. Try again in a minute.');
  };
}

/**
 * origin:     the address people see, e.g. https://exchange.loka.cash; form posts must come from it
 * host:       the address this service itself answers on, when a proxy forwards to another name
 * edgeKey:    when set, requests that rely on a website's sign-in must come through a proxy that knows it.
 *             Prices are public, and callers with their own credential (LokaChat now, others later) need no website.
 * serviceKey: lets the LokaChat server act for Twins that users connected
 * companyKey: lets the exchange's server report companies, revenue and repayments
 * page, simulation, local: optional parts that a production service does not have
 */
export function createGateway({
  origin, host = new URL(origin).host, edgeKey = '', serviceKey = '', companyKey = '', companies = null, lp, identity, store, trade, links, twinOrders,
  page = null, simulation = null, local = null, log = console.error,
}) {
  const limit = createLimiter(WRITES_PER_MINUTE);
  const limitCompanies = createLimiter(COMPANY_CALLS_PER_MINUTE);

  function twinView(userId) {
    const twin = store.twin(userId);
    const link = store.link(userId);
    return {
      ...(twin ? { registered: true, name: twin.name, riskTier: twin.risk_tier } : { registered: false }),
      connection: {
        available: links.enabled, connected: Boolean(link) && !link.broken, broken: Boolean(link?.broken), name: link?.name ?? null,
        can_trade: Boolean(link) && !link.broken && link.scope.split(' ').includes('twin:trade:order'),
      },
      ...twinOrders.mode(userId),
      requests: twinOrders.list(userId),
    };
  }

  function accountView(user) {
    if (!user) return { user_id: null, email: null, roles: [], canClaim: false, archives: [] };
    return { user_id: user.id, email: user.email, roles: [], canClaim: false, archives: [], twin: twinView(user.id) };
  }

  /** Calls from the LokaChat server. They carry a service key instead of a browser session. */
  async function twinApi(req, route) {
    if (!sameKey(req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1], serviceKey)) throw new HttpError(401, 'SERVICE_KEY_REQUIRED');
    const grant = req.headers['x-loka-grant'];
    if (route === 'GET /api/trade/twin/portfolio') return twinOrders.twinPortfolio(grant);
    limit(`grant:${grant}`);
    return twinOrders.request(grant, await readJson(req));
  }

  /** Calls from the exchange's server about companies. Never made by a browser. */
  async function companyApi(req, path) {
    if (!sameKey(req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1], companyKey)) throw new HttpError(401, 'COMPANY_KEY_REQUIRED');
    limitCompanies('exchange');
    const [, id, action] = path.match(/^\/api\/trade\/companies(?:\/([a-z0-9.-]+)(?:\/(revenue|repayments|pool|pool\/deposits))?)?$/) ?? [];
    if (req.method === 'GET' && id && !action) return companies.get(id);
    if (req.method === 'GET' && action === 'pool') return companies.pool(id);
    if (req.method === 'POST' && path === '/api/trade/companies') return companies.add(await readJson(req, COMPANY_BODY_BYTES));
    if (req.method === 'POST' && action === 'pool') return companies.openPool(id, await readJson(req, COMPANY_BODY_BYTES));
    if (req.method === 'POST' && action === 'pool/deposits') return companies.deposit(id, await readJson(req));
    if (req.method === 'POST' && action === 'revenue') return companies.revenue(id, await readJson(req));
    if (req.method === 'POST' && action === 'repayments') return companies.repayment(id, await readJson(req));
    throw new HttpError(404, 'NOT_FOUND');
  }

  async function api(req, res, url) {
    const path = url.pathname;
    const route = `${req.method} ${path}`;
    if (companies && /^\/api\/trade\/companies(\/|$)/.test(path)) return companyApi(req, path);
    if (['GET /api/trade/twin/portfolio', 'POST /api/trade/twin/orders'].includes(route)) return twinApi(req, route);
    if (route === 'GET /api/trade/markets') return { markets: await trade.markets() };
    const one = path.match(/^\/api\/trade\/markets\/([a-z0-9.-]+)$/);
    if (one && req.method === 'GET') return trade.history(one[1]);
    if (route === 'GET /api/discovery' && page) return page.discovery();
    if (edgeKey && !sameKey(req.headers['x-loka-edge-key'], edgeKey)) throw new HttpError(403, 'EDGE_KEY_REQUIRED');

    let body = {};
    if (req.method === 'POST') {
      if (req.headers.origin !== origin) throw new HttpError(403, 'WRONG_ORIGIN');
      body = await readJson(req);
    } else if (req.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED');

    if (identity.ownsSessions) {
      if (route === 'POST /api/v2/auth/session') return identity.signIn(req, res, body);
      if (route === 'POST /api/v2/auth/signout') return identity.signOut(req, res);
    }
    const user = await identity.user(req);
    const need = () => {
      if (!user) throw new HttpError(401, 'SIGN_IN_REQUIRED', 'Sign in first.');
      if (req.method === 'POST') limit(`user:${user.id}`);
      return user.id;
    };
    const twin = (id) => ({ twin: twinView(id) });

    if (identity.ownsSessions && route === 'GET /api/v2/rounds/account') return accountView(user);
    if (route === 'GET /api/trade/portfolio') {
      const id = need();
      return { ...(await trade.portfolio(id)), ...twin(id) };
    }
    if (route === 'POST /api/trade/orders') return trade.placeOrder(need(), body);
    const cancel = path.match(/^\/api\/trade\/orders\/([\w-]+)\/cancel$/);
    if (cancel && req.method === 'POST') return trade.cancel(need(), cancel[1]);

    if (route === 'GET /api/trade/lp') return lp.mine(need());
    if (route === 'POST /api/trade/lp/redeem') return lp.redeem(need(), body);

    if (route === 'GET /api/trade/twin') return twin(need());
    if (route === 'POST /api/trade/twin') {
      const id = need();
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!/^[\p{L}\p{N}][\p{L}\p{N}_. -]{0,31}$/u.test(name)) throw new HttpError(400, 'INVALID_TWIN_NAME');
      if (!['conservative', 'balanced', 'growth'].includes(body.risk_tier)) throw new HttpError(400, 'INVALID_RISK_TIER');
      store.saveTwin(id, name, body.risk_tier);
      return twin(id);
    }
    if (route === 'POST /api/trade/twin/connect') return links.connect(need());
    if (route === 'GET /api/trade/twin/callback') return { redirect: `/match?twin=${await links.callback(user?.id, url.searchParams)}` };
    if (route === 'POST /api/trade/twin/disconnect') {
      const id = need();
      await links.disconnect(id);
      return twin(id);
    }
    if (route === 'POST /api/trade/twin/mode') {
      const id = need();
      await twinOrders.setMode(id, body);
      return twin(id);
    }
    const answer = path.match(/^\/api\/trade\/proposals\/([\w-]+)\/(confirm|reject)$/);
    if (answer && req.method === 'POST') return twinOrders[answer[2]](need(), answer[1]);

    if (simulation && route === 'POST /api/trade/top-up') return simulation.topUp(need(), body.asset_id);
    if (local && path.startsWith('/api/local/')) {
      const result = await local.route(route, body, { signIn: (who) => identity.start(req, res, who) });
      if (result) return result;
    }
    throw new HttpError(404, 'NOT_FOUND');
  }

  return createServer(async (req, res) => {
    const json = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' });
      res.end(JSON.stringify(data));
    };
    const redirect = (to) => {
      res.writeHead(302, { Location: to, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      res.end();
    };
    try {
      if (req.url === '/health') return json(200, { ok: true });
      // Refuse other host names, so another website cannot reach this service through DNS tricks.
      if (req.headers.host !== host) throw new HttpError(421, 'WRONG_HOST', `Open ${origin}/match`);
      const url = new URL(req.url, origin);
      if (url.pathname.startsWith('/api/')) {
        const data = await api(req, res, url);
        return data.redirect ? redirect(data.redirect) : json(200, data);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'METHOD_NOT_ALLOWED');
      if (!page) throw new HttpError(404, 'NOT_FOUND');
      if (url.pathname === '/') return redirect('/match');
      const file = await page.file(url.pathname);
      if (!file) throw new HttpError(404, 'NOT_FOUND');
      res.writeHead(200, { 'Content-Type': file.type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
      return res.end(file.body);
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { error: err.message, code: err.code });
      log(err);
      return json(500, { error: 'Something went wrong.', code: 'INTERNAL' });
    }
  });
}
