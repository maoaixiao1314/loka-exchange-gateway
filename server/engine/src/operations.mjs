import { createHash,timingSafeEqual } from 'node:crypto';
import { ApiError } from './errors.mjs';
import { withTransaction } from './db.mjs';
import { verifyMarket } from './service.mjs';

export function adminRole(header,env){
  const digest=s=>createHash('sha256').update(s).digest();
  const raw=String(header||'').match(/^Basic ([A-Za-z0-9+/=]+)$/i)?.[1];
  if(!raw)return null;
  const pair=Buffer.from(raw,'base64').toString();
  for(const [name,password] of [['admin',env.ADMIN_PASSWORD],['viewer',env.VIEWER_PASSWORD]]){
    if(password?.length>=16 && timingSafeEqual(digest(pair),digest(name+':'+password)))return name;
  }
  return null;
}

export async function telemetry(db,cutoff,now=new Date()){
  const iso=now.toISOString(),day=iso.slice(0,10);
  const due=cutoff && now.getTime() >= Date.parse(day+'T'+cutoff+':00Z')+300000;
  const {rows:[stats]}=await db.query(
    `SELECT (SELECT value FROM engine_settings WHERE key='mode') AS mode,
       count(*)::int AS markets, count(*) FILTER(WHERE m.status='late')::int AS late,
       count(*) FILTER(WHERE h.id IS NOT NULL)::int AS halted,
       count(*) FILTER(WHERE h.raised_at < now()-interval '24 hours')::int AS overdue_halts,
       count(*) FILTER(WHERE m.status IN ('open','late') AND $2::boolean
         AND (m.last_run_day IS NULL OR m.last_run_day < $1::date))::int AS delayed,
       count(*) FILTER(WHERE r.reasons ? 'revenue_unavailable' AND m.status='open')::int AS missing_revenue,
       count(*) FILTER(WHERE r.reasons ? 'loss_stop' AND m.status='open')::int AS loss_stop,
       count(*) FILTER(WHERE p.payload::jsonb->'prediction'->>'recommendation'='suggest_halt'
         AND m.status='open' AND v.day IS NULL)::int AS unreviewed,
       (SELECT count(*)::int FROM audit_events WHERE action='shadow_risk_unavailable'
         AND created_at > now()-interval '24 hours') AS shadow_errors
     FROM pool_markets m LEFT JOIN pool_halts h ON h.market_id=m.id AND h.lifted_at IS NULL
     LEFT JOIN pool_runs r ON r.market_id=m.id AND r.day=m.last_run_day
     LEFT JOIN risk_predictions p ON p.market_id=m.id AND p.day=r.day
     LEFT JOIN risk_reviews v ON v.market_id=p.market_id AND v.day=p.day`,[day,Boolean(due)]);
  return stats;
}

export function startAlerts(db,cutoff,{url,send=fetch,log=console.log,interval=60000}={}){
  if(url && new URL(url).protocol!=='https:') throw Error('ALERT_WEBHOOK_URL requires HTTPS');
  let stopped=false,timer,previous='',last=0;
  async function check(){
    let stats;
    try {stats=await telemetry(db,cutoff);} catch {stats={database_error:1};}
    const active=Object.entries(stats).filter(([k,v])=>!['markets','mode'].includes(k)&&v>0);
    const fingerprint=JSON.stringify(active);
    if((active.length||previous) && (fingerprint!==previous||Date.now()-last>=900000)){
      const event={event:active.length?'engine_alert':'engine_recovered',at:new Date().toISOString(),counts:Object.fromEntries(active)};
      log(JSON.stringify(event));
      try {
        if(url){
          const res=await send(url,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},
            signal:AbortSignal.timeout(5000), body:JSON.stringify(event)});
          if(!res.ok)throw Error();
        }
        previous=active.length?fingerprint:'';
        last=Date.now();
      }catch{log('Alert delivery failed. Retrying on next scan.');}
    }
    if(!stopped)timer=setTimeout(()=>{pending=check();},interval);
  }
  let pending=check();
  return async ()=>{stopped=true;clearTimeout(timer);await pending;};
}

export async function adminSnapshot(db,role,id,cutoff){
  const stats=await telemetry(db,cutoff);
  return withTransaction(db,async c=>{
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const markets=(await c.query('SELECT id,name,status FROM pool_markets ORDER BY created_at DESC')).rows;
    const market=id||markets[0]?.id;
    const base={role,cutoff,markets,stats};
    if(!market)return base;
    if(!markets.some(m=>m.id===market))throw new ApiError(404,'Market missing','NOT_FOUND');
    const query=async sql=>(await c.query(sql,[market])).rows;
    const [pool]=await query(`SELECT m.id,m.status,m.unpaid_cents,m.pool_size_cents,m.pool_held_cents,
      a.cash_cents,a.face_cents,h.reason,m.first_loss_cents FROM pool_markets m
      LEFT JOIN pool_accounts a ON a.market_id=m.id AND a.account_key='pool'
      LEFT JOIN pool_halts h ON h.market_id=m.id AND h.lifted_at IS NULL WHERE m.id=$1`);
    const runs=await query('SELECT r.*,r.day::text AS trade_day,d.demo_close FROM pool_runs r LEFT JOIN demo_closes d USING(market_id,day) WHERE market_id=$1 ORDER BY r.day DESC LIMIT 30');
    const ledger=await query('SELECT created_at,account_key,entry_type,cash_delta,face_delta,ref FROM pool_ledger WHERE market_id=$1 ORDER BY id DESC LIMIT 100');
    const audit=await query('SELECT created_at,actor_id,action,details FROM audit_events WHERE market_id=$1 ORDER BY id DESC LIMIT 50');
    const risk=await query(`SELECT p.day::text,p.payload::jsonb->'prediction' AS prediction,r.finding FROM risk_predictions p
      LEFT JOIN risk_reviews r USING(market_id,day) WHERE p.market_id=$1 ORDER BY p.day DESC LIMIT 30`);
    return {...base,pool,runs,ledger,audit,risk,checks:await verifyMarket(c,market)};
  });
}
