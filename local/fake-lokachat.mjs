// A stand-in for LokaChat on this computer: the same OAuth and Twin API answers, plus a small page that plays
// the Twin's chat. It keeps everything in memory and is never deployed.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const token = (p) => `${p}_${randomBytes(24).toString('base64url')}`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const LABELS = { 'twin:profile': '读取分身名称', 'twin:events:write': '把交易记录写进分身记忆', 'twin:trade:read': '让分身查看你的模拟持仓', 'twin:trade:order': '让分身发起模拟订单' };

export function createFakeLokaChat({ client, gatewayUrl = () => '', serviceKey = '' }) {
  const codes = new Map();
  const grants = [];
  const events = [];
  const state = { down: false, scopes: client.scopes, twin: { id: 'tw_demo_01', name: 'Sepera' } };

  async function askGateway(method, path, grant, body) {
    const r = await fetch(gatewayUrl() + path, {
      method, headers: { Authorization: `Bearer ${serviceKey}`, 'X-Loka-Grant': grant, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body),
    });
    return { status: r.status, ...(await r.json()) };
  }
  const issue = (g) => {
    Object.assign(g, { access: token('loka_at'), refresh: token('loka_rt'), exp: Date.now() + 3600_000 });
    return { token_type: 'Bearer', access_token: g.access, refresh_token: g.refresh, expires_in: 3600, scope: g.scopes.join(' '), twin_id: g.twin.id, grant_id: g.id };
  };
  /** Creates the code the consent page would create. */
  function approve(q) {
    const code = token('loka_code');
    const asked = (q.get('scope') || '').split(' ').filter((s) => state.scopes.includes(s));
    codes.set(code, { redirect: q.get('redirect_uri'), challenge: q.get('code_challenge'), scopes: asked.length ? asked : state.scopes, twin: { ...state.twin } });
    const to = new URL(q.get('redirect_uri'));
    to.searchParams.set('code', code);
    to.searchParams.set('state', q.get('state'));
    return to.href;
  }
  const page = (body) => `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>模拟 LokaChat</title>
<style>body{font:16px/1.6 system-ui;max-width:560px;margin:40px auto;padding:0 16px;color:#21344a}button,a.b{font:inherit;padding:10px 16px;margin:4px 8px 4px 0;border:1px solid #9db4ca;border-radius:10px;background:#fff;color:inherit;text-decoration:none;display:inline-block;cursor:pointer}a.p{background:#234766;color:#fff}pre{white-space:pre-wrap;background:#eef3f8;padding:12px;border-radius:10px}</style>
<p><b>模拟 LokaChat</b>（只在本机，代替 chat.loka.global）</p>${body}</html>`;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let raw = '';
    for await (const c of req) raw += c;
    const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    const html = (body) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page(body)); };
    const no = (status, error) => send(status, { detail: { error } });
    const path = url.pathname.replace('/api/twin/v1/open', '');

    if (url.pathname === '/oauth/authorize') {
      const q = url.searchParams;
      if (q.get('client_id') !== client.id || q.get('redirect_uri') !== client.redirect) return html('<p>应用没有登记</p>');
      const deny = new URL(q.get('redirect_uri'));
      deny.searchParams.set('error', 'access_denied');
      deny.searchParams.set('state', q.get('state'));
      return html(`<h1>连接你的分身</h1><p>「Loka 交易所」想连接分身 <b>${esc(state.twin.name)}</b>，用来：</p><ul>${state.scopes.map((s) => `<li>${esc(LABELS[s] ?? s)}</li>`).join('')}</ul>
        <a class="b" href="${esc(deny.href)}">拒绝</a><a class="b p" href="/approve?${esc(url.searchParams)}">确认授权并继续</a>`);
    }
    if (url.pathname === '/approve') { res.writeHead(302, { Location: approve(url.searchParams) }); return res.end(); }
    if (url.pathname === '/' || url.pathname === '/chat') {
      const g = grants.findLast((x) => !x.revoked);
      if (!g) return html('<h1>分身聊天</h1><p>还没有连接交易所。请在交易页点“分身连接”去连接。</p>');
      const [, side, asset, face] = (url.searchParams.get('do') ?? '').match(/^(buy|sell):([\w.-]+):(\d+)$/) ?? [];
      const answer = side ? await askGateway('POST', '/api/trade/twin/orders', g.id, { request_id: randomUUID(), asset_id: asset, side, face_usd: Number(face), reason: '模拟聊天里用户提出的操作' }) : null;
      return html(`<h1>${esc(g.twin.name)} 的聊天</h1><p>点一下，等于在聊天里让分身去做：</p>
        ${[['buy:pingo.ai:2000', '买 Pingo $2,000'], ['buy:pingo.ai:20000', '买 Pingo $20,000'], ['buy:sembly.ai:3000', '买 Sembly $3,000'], ['sell:pingo.ai:1000', '卖 Pingo $1,000']].map(([v, l]) => `<a class="b" href="/chat?do=${v}">${l}</a>`).join('')}
        ${answer ? `<h2>交易所回复</h2><pre>${esc(JSON.stringify(answer, null, 1))}</pre>` : ''}<h2>分身记住的交易记录（${events.length}）</h2><ul>${events.slice(-12).reverse().map((e) => `<li>${esc(e.title)}</li>`).join('')}</ul>`);
    }

    if (state.down) return send(502, {});
    const body = raw ? JSON.parse(raw) : {};
    if (path.startsWith('/oauth/')) {
      if (body.client_id !== client.id || body.client_secret !== client.secret) return no(path === '/oauth/revoke' ? 401 : 400, 'invalid_client');
      if (path === '/oauth/revoke') {
        const g = grants.find((x) => [x.access, x.refresh].includes(body.token));
        if (g) g.revoked = true;
        return send(200, { ok: true, revoked: Boolean(g) });
      }
      if (body.grant_type === 'refresh_token') {
        const g = grants.find((x) => x.refresh === body.refresh_token && !x.revoked);
        return g ? send(200, issue(g)) : no(400, 'invalid_grant');
      }
      const c = codes.get(body.code);
      codes.delete(body.code);
      if (!c || c.redirect !== body.redirect_uri) return no(400, 'invalid_grant');
      if (c.challenge !== createHash('sha256').update(body.code_verifier ?? '').digest('base64url')) return no(400, 'invalid_pkce_verifier');
      const g = { id: `gr_${randomBytes(8).toString('hex')}`, scopes: c.scopes, twin: c.twin, revoked: false };
      grants.push(g);
      return send(200, issue(g));
    }
    const g = grants.find((x) => `Bearer ${x.access}` === req.headers.authorization && !x.revoked && x.exp > Date.now());
    if (!g) return send(401, { detail: 'invalid_token' });
    if (path === '/twin/profile') return send(200, { twin_id: g.twin.id, display_name: g.twin.name, scopes: g.scopes });
    if (path === '/twin/events') {
      if (!events.some((e) => e.metadata.event_id === body.metadata.event_id && e.twin_id === g.twin.id)) events.push({ ...body, twin_id: g.twin.id });
      return send(201, { ok: true });
    }
    return send(404, {});
  });
  return { server, state, grants, events, approve };
}
