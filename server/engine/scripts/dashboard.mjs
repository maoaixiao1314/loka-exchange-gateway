import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { openLocalDb } from './local-db.mjs';
import * as e from '../src/service.mjs';
import { normal, stress } from './risk-fixtures.mjs';
import { revenueDropMonitor } from '../src/risk.mjs';

const op = { role: 'operator', actorId: 'console' };
const user = actorId => ({role:'trader',actorId});
const port = Number(process.env.DASHBOARD_PORT || 4179);
const address = '127.0.0.1:' + port;
const end = new Date().toISOString().slice(0,10);
const start = e.addDays(end,-50);
const period = d => d.slice(0,7);
const revenue = n => Math.round(570000 + 165000*Math.sin(n*.32) + 122000*Math.cos(n*1.6) + 49000*Math.sin(n*3.5));

async function createSimulation() {
  const db = await openLocalDb();
  const { market:{id} } = await e.createMarket(db,op,{
    round_id:'CF-001',name:'Arcflow AI', share_bps:1000, repayment_cap_cents:24000000,
    matures_on:e.addDays(end,540), reconcile_day:1,
    investments:['Alice','Evan','Zoey'].map((account_id,i)=>({account_id,paid_cents:[10000000,6000000,4000000][i]})),
  });
  const dt = new Date(start);
  for(let i=3;i>=0;i--) await e.recordReconciliation(db,op,id,{
    period:period(new Date(Date.UTC(dt.getUTCFullYear(),dt.getUTCMonth()-i,1)).toISOString()), paid:true,amount_cents:1750000,
  });
  await e.openPool(db,op,id,{pool_size_cents:6000000,first_loss_cents:1200000});
  await e.lpRegister(db,op,id,{contributions:[
    {account_id:'Loka',tranche:'junior',amount_cents:1200000},
    {account_id:'Atlas',tranche:'senior',amount_cents:4800000},
  ]});
  for (const account_id of ['Noah','Iris']) await e.depositSimulatedCash(db,op,id,{account_id,amount_cents:15000000});
  for(let n=-29;n<0;n++) await e.recordRevenue(db,op,id,{day:e.addDays(start,n),amount_cents:revenue(n),source:'fixture'});
  const sim = {db,id,history:[]};
  for(let n=0;n<30;n++) await advance(sim,'normal');
  return sim;
}

async function advance({db,id,history}, scenario) {
  const n=history.length, day=e.addDays(start,n);
  if(day>end) throw Error('END');
  if (n && period(day)!==period(history.at(-1).day)) {
    await e.recordReconciliation(db,op,id,{period:period(day),paid:true,amount_cents:1400000});
  }
  if(scenario!=='missing') await e.recordRevenue(db,op,id,{
    day,amount_cents:scenario==='drop'? 1000 : revenue(n),source:'simulation',
  });
  await e.recordRiskObservation(db,op,id,{day,signals:scenario==='stress'?stress:normal});
  const sellers = ['Alice','Evan','Zoey'];
  const qty = scenario==='rush'? 9000 : n===29?3000 : 1500+(n*371)%1500;
  const demand = scenario==='rush'?350 : scenario==='demand'?6500 : n===29?1000 : 1100+(n*727)%2100;
  const orders = [];
  async function place(name, side, amount, twin=false) {
    const data = {side,face_cents:amount*100,limit_e4:side==='sell'?6500:9700,client_key:day+name};
    const trader=user(name);
    if(twin) {
      const {grant}=await e.grantOrder(db,trader,id,{...data,twin_id:'Twin',ttl_seconds:600});
      await e.useGrant(db,{role:'twin',actorId:'Twin'},id,grant.id,'execute');
    } else await e.placeOrder(db,trader,id,data);
  }
  for(let i=0;i<3;i++) await place(sellers[i],'sell',[Math.ceil(qty*.5),Math.floor(qty*.3),qty-Math.ceil(qty*.5)-Math.floor(qty*.3)][i]);
  await place('Noah','buy',Math.floor(demand*.6));
  await place('Iris','buy',demand-Math.floor(demand*.6),true);
  const { run, trades }=await e.runDay(db,op,id,{day,monitor:revenueDropMonitor});
  const {market,pool,halt}=await e.getMarketView(db,op,id);
  const {reports:[report]}=await e.riskReports(db,op,id);
  const {rows}=await db.query(`SELECT o.id,o.account_id,side,face_cents,filled_face_cents,limit_e4,status,
    EXISTS(SELECT 1 FROM pool_twin_grants g WHERE g.order_id=o.id) AS twin
    FROM pool_orders o WHERE o.market_id=$1 AND run_day=$2 ORDER BY seq`,[id,day]);
  for(const order of rows) orders.push({...order, fills:(await e.orderDetails(db,user(order.account_id),order.id)).order.fills});
  const verified=await e.verifyMarket(db,id);
  if(!verified.ok) throw Error('LEDGER');
  const lp=await e.lpStatement(db,op,id);
  history.push({day,scenario,run,trades,market,pool,halt,report,orders,lp,balanced:verified.ok});
}

let sim=await createSimulation();
let busy=false;
const staticFiles={'/':['index.html','text/html'],'/style.css':['style.css','text/css'],'/app.js':['app.js','text/javascript']};
createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
  const send=(code,data)=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(data));};
  if(req.headers.host!==address) return send(403,{});
  try {
    if(req.method==='GET') {
      const icon=req.url.match(/^\/icons\/([a-z0-9-]+\.svg)$/);
      if(icon || Object.hasOwn(staticFiles,req.url)){
        const [path,type]=icon?['../node_modules/lucide-static/icons/'+icon[1],'image/svg+xml']:staticFiles[req.url];
        const file=await readFile(new URL('../dashboard/'+path,import.meta.url));
        res.writeHead(200,{'Content-Type':type+'; charset=utf-8'});return res.end(file);
      }
      if(req.url==='/state') return send(200,{end,history:sim.history});
    }
    if(req.method!=='POST'||req.headers.origin!=='http://'+address||req.headers['x-simulation']!=='1') return send(403,{});
    if(busy) return send(409,{});
    const action=req.url.slice(1);
    if(!['reset','normal','drop','stress','rush','missing','demand','halt','resume','redeem'].includes(action)) return send(404,{});
    busy=true;
    try {
      if(action==='reset'){
        const old=sim; sim=await createSimulation(); await old.db.end();
      } else {
        const {db,id,history}=sim;
        const last=history.at(-1);
        if(req.headers['if-match']!==last.day) return send(409,{});
        if(action==='halt'||action==='resume'||action==='redeem'){
          if(action==='halt') await e.raiseHalt(db,op,id,{reason:'manual simulation'});
          if(action==='resume') await e.liftHalt(db,op,id);
          if(action==='redeem') await e.lpRedeem(db,user('Atlas'),id,{units:100000,client_key:'exit-'+last.day});
          last.currentHalt=(await e.getMarketView(db,op,id)).halt;
          last.currentLp=await e.lpStatement(db,op,id);
        } else await advance(sim,action);
      }
      return send(200,{end,history:sim.history});
    }finally {busy=false;}
  }catch(err){console.error(err); send(400,{code:err.code||err.message});}
}).listen(port,'127.0.0.1',()=>console.log('Simulation console http://'+address));
