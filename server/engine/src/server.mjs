import { readFile } from 'node:fs/promises';
import { adminRole, adminSnapshot, startAlerts, telemetry } from './operations.mjs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { explainRisk } from './integrations.mjs';
import { authenticate, loadKeys, requirePermission } from './auth.mjs';
import { openDatabase } from './db.mjs';
import { ApiError } from './errors.mjs';
import { revenueDropMonitor } from './risk.mjs';
import { loadCutoff, startScheduler } from './scheduler.mjs';
import * as engine from './service.mjs';

const MAX_BODY_BYTES = 1_000_000;
const MARKET_ACTIONS = {
  open: engine.openPool,
  'enterprise-day': engine.ingestEnterpriseDay,
  'risk-observations': engine.recordRiskObservation,
  'risk-reviews': engine.reviewRisk,
  'lp-preview': engine.lpPreview,
  'lp-register': engine.lpRegister,
  'lp-redeem': engine.lpRedeem,
  'lp-subscribe': engine.lpSubscribe,
  'lp-liquidate': engine.lpLiquidate,
  'lp-settle': engine.lpSettle,
  'simulated-cash': engine.depositSimulatedCash,
  revenue: engine.recordRevenue,
  reconcile: engine.recordReconciliation,
  default: engine.declareDefault,
  halt: engine.raiseHalt,
  'lift-halt': engine.liftHalt,
  orders: engine.placeOrder,
  'twin-grants': engine.grantOrder,
};

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ApiError(413, 'Request body is too large.', 'BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* reported below */ }
  throw new ApiError(400, 'The request body must be a JSON object.', 'INVALID_JSON');
}

async function route(db, principal, method, path, body, monitor, cutoff) {
  if (path === '/v1/markets') {
    if (method === 'GET') return engine.listMarkets(db, principal);
    if (method === 'POST') return engine.createMarket(db, principal, body);
  }
  const grant = path.match(/^\/v1\/markets\/([\w-]+)\/twin-grants\/([\w-]+)\/(execute|revoke)$/);
  if (grant && method === 'POST') {
    if (Object.keys(body).length) throw new ApiError(400, 'Expected an empty body.', 'INVALID_BODY');
    return engine.useGrant(db, principal, grant[1], grant[2], grant[3]);
  }
  const order = path.match(/^\/v1\/orders\/([\w-]+)$/);
  if (order && method === 'GET') return engine.orderDetails(db, principal, order[1]);
  const cancel = path.match(/^\/v1\/orders\/([\w-]+)\/cancel$/);
  if (cancel && method === 'POST') return engine.cancelOrder(db, principal, cancel[1], cutoff);

  const [, marketId, action] = path.match(/^\/v1\/markets\/([\w-]+)(?:\/([a-z-]+))?$/) ?? [];
  if (marketId && action === 'risk-reports' && method === 'GET') return engine.riskReports(db, principal, marketId);
  if (marketId && action === 'lp' && method === 'GET') return engine.lpStatement(db, principal, marketId);
  if (marketId && !action && method === 'GET') return engine.getMarketView(db, principal, marketId);
  if (marketId && action && method === 'POST') {
    if (action === 'risk-explain') {
      requirePermission(principal,'operate');
      const {reports}=await engine.riskReports(db,principal,marketId);
      const report=reports.find(r=>r.day===body.day);
      if (!report) throw new ApiError(404,'Report not found.','REPORT_MISSING');
      return explainRisk(report);
    }
    // Only the day comes from the request; the monitor and the limits are server-side.
    if (action === 'run' && cutoff) {
      throw new ApiError(409, 'Daily runs are managed by the scheduler.', 'SCHEDULE_MANAGED');
    }
    if (action === 'run') return engine.runDay(db, principal, marketId, { day: body.day, monitor });
    if (Object.hasOwn(MARKET_ACTIONS, action)) return MARKET_ACTIONS[action](db, principal, marketId, body);
  }
  throw new ApiError(404, 'Not found.', 'NOT_FOUND');
}

export function createApp({ db, keys, monitor = null, cutoff = null, admin = {}, log = console.error }) {
  return createServer(async (req, res) => {
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    try {
      const { pathname } = new URL(req.url, 'http://localhost');
      if (pathname === '/health' && req.method === 'GET') {
        await db.query('SELECT 1', []);
        return send(200, { ok: true });
      }
      if (pathname === '/admin' || pathname.startsWith('/admin/')) {
        if(!admin.ADMIN_PASSWORD) return send(404,{});
        const role=adminRole(req.headers.authorization,admin);
        if(!role){
          res.setHeader('WWW-Authenticate','Basic realm="Loka Simulation", charset="UTF-8"');
          return send(401,{});
        }
        res.setHeader('Content-Security-Policy',"default-src 'self'; frame-ancestors 'none'; object-src 'none'");
        const files={'/admin':['index.html','text/html'],'/admin/app.js':['app.js','text/javascript'],'/admin/style.css':['style.css','text/css']};
        if(req.method==='GET' && Object.hasOwn(files,pathname)){
          const [file,type]=files[pathname];
          const bytes=await readFile(new URL('../admin/'+file,import.meta.url));
          res.writeHead(200,{'Content-Type':type+'; charset=utf-8'});
          return res.end(bytes);
        }
        if(req.method==='GET' && pathname==='/admin/state'){
          const id=new URL(req.url,'http://localhost').searchParams.get('market');
          const state=await adminSnapshot(db,role,id,cutoff);
          if(state.pool && state.stats.mode==='simulated'){
            try {state.lp=await engine.lpStatement(db,{role:'operator',actorId:'console'},state.pool.id);}
            catch(err){if(!['LP_NOT_REGISTERED','MARKET_NOT_OPEN'].includes(err.code))throw err;}
          }
          return send(200,{...state,webhook:!!admin.ALERT_WEBHOOK_URL,
            model:!!(admin.OPENAI_RISK_ENABLED==='true'&&admin.OPENAI_MODEL&&admin.OPENAI_API_KEY)});
        }
        const op=pathname.match(/^\/admin\/([\w-]+)\/(halt|lift-halt|risk-reviews|lp-subscribe|lp-settle|lp-liquidate|risk-explain)$/);
        if(role!=='admin'||req.method!=='POST'||!op||req.headers['x-admin-action']!=='1') return send(403,{});
        return send(200,await route(db,{role:'operator',actorId:'console-admin'},'POST',
          '/v1/markets/'+op[1]+'/'+op[2],await readJson(req),monitor,cutoff));
      }
      const principal = authenticate(req.headers, keys);
      if(pathname==='/metrics' && req.method==='GET'){
        requirePermission(principal,'metrics');
        const stats=await telemetry(db,cutoff);
        res.writeHead(200,{'Content-Type':'text/plain; version=0.0.4; charset=utf-8'});
        return res.end(Object.entries(stats).filter(([k])=>k!=='mode').map(([k,v])=>'loka_'+k+' '+v).join('\n')+'\n');
      }
      const body = req.method === 'POST' ? await readJson(req) : {};
      return send(200, await route(db, principal, req.method, pathname, body, monitor, cutoff));
    } catch (err) {
      if (err instanceof ApiError) return send(err.status, { error: err.message, code: err.code });
      log(err);
      return send(503, { error: 'Service unavailable.', code: 'UNAVAILABLE' });
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const cutoff = loadCutoff();
  const db = openDatabase(process.env.DATABASE_URL);
  if(process.env.ADMIN_PASSWORD && (process.env.ADMIN_PASSWORD.length<16 ||
    process.env.ADMIN_PASSWORD===process.env.VIEWER_PASSWORD)) throw Error('Invalid admin credentials');
  const app = createApp({ db, keys: loadKeys(), admin: process.env, cutoff, monitor: revenueDropMonitor });
  const port = Number(process.env.PORT || 8080);
  const stopAlerts=startAlerts(db,cutoff,{url:process.env.ALERT_WEBHOOK_URL});
  let stop;
  app.listen(port, process.env.HOST || '127.0.0.1', () => {
    console.log('loka-pool-engine listening on port', port);
    if (cutoff) {
      console.log('Daily auction at', cutoff, 'UTC');
      stop = startScheduler(db, cutoff);
    }
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    const drained = Promise.all([stop?.(),stopAlerts()]);
    app.close(async () => {
      await drained;
      await db.end();
    });
  });
}
