import assert from 'node:assert/strict';
import {openDatabase} from '../src/db.mjs';
import * as e from '../src/service.mjs';
import {normal} from './risk-fixtures.mjs';
import {revenueDropMonitor} from '../src/risk.mjs';

const db=process.argv.includes('--preview') ? await (await import('./local-db.mjs')).openLocalDb() : openDatabase(process.env.DATABASE_URL);
const op={role:'operator',actorId:'month-demo'};
const today=new Date().toISOString().slice(0,10);
const end=process.argv.find(arg=>arg.startsWith('--end='))?.slice(6) ?? today;

const round='AMM-DEMO-'+end;
try {
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(end) && end<=today && e.addDays(end,0)===end,'Use a valid UTC end date no later than today');
  const first=e.addDays(end,-29);
  assert.equal((await db.query("SELECT value FROM engine_settings WHERE key='mode'")).rows[0].value,'simulated');
  assert.equal((await db.query('SELECT id FROM pool_markets WHERE round_id=$1',[round])).rows.length,0,'Already seeded');
  const {market:{id}}=await e.createMarket(db,op,{
    round_id:round,name:'澄海云 · AMM 30 日模拟',share_bps:1000,repayment_cap_cents:24000000,
    matures_on:e.addDays(end,540),investments:['Alice','Cora','Evan','Jade'].map(account_id=>({account_id,paid_cents:5000000}))
  });
  const start=new Date(first);
  for(let i=3;i>=0;i--){
    const period=new Date(Date.UTC(start.getUTCFullYear(),start.getUTCMonth()-i,1)).toISOString().slice(0,7);
    await e.recordReconciliation(db,op,id,{period,paid:true,amount_cents:1750000});
  }
  await e.openPool(db,op,id,{pool_size_cents:6000000,first_loss_cents:1200000});
  await e.lpRegister(db,op,id,{contributions:[
    {account_id:'Loka',tranche:'junior',amount_cents:1200000},
    {account_id:'Atlas',tranche:'senior',amount_cents:4800000}]});
  const buyers=['Bob','Dina','Finn','Iris'];
  for(const account_id of buyers)await e.depositSimulatedCash(db,op,id,{account_id,amount_cents:4000000});
  const excess=[2100,1500,980,2600,1270,1640,-1150,-2830,-1720,0,1900,2450,950,1680,-2200,-1700,-2650,-1450,1180,1740,2600,1520,-1200,1350,1690,2100,-2300,-1760,-950,-1300];
  for(let i=-29;i<30;i++){
    const day=e.addDays(first,i);
    const amount_cents=Math.round(566667*(1+0.055*Math.sin(i*1.7)+(i<0?0:i<7?-0.14:i<17?0.18:i<24?-0.09:0.12)));
    await e.recordRevenue(db,op,id,{day,amount_cents,source:'demo'});
    if(i<0)continue;
    await e.recordRiskObservation(db,op,id,{day,signals:normal});
    const shared=600+(i*367)%1450;
    const sell=shared+Math.max(0,excess[i]),buy=shared+Math.max(0,-excess[i]);
    for(const [actorId,side,qty,limit_e4] of [
      [['Alice','Cora','Evan','Jade'][i%4],'sell',sell,7400],
      [buyers[(i+1)%4],'buy',buy,9600]
    ])await e.placeOrder(db,{role:'trader',actorId},id,{side,face_cents:qty*100,limit_e4,client_key:day});
    await e.runDay(db,op,id,{day,monitor:revenueDropMonitor});
    const lp=await e.lpStatement(db,op,id);
    const {rows:[a]}=await db.query(`SELECT cash_cents-pool_held_cents AS cash,face_cents AS face,pool_held_cents AS held
      FROM pool_accounts JOIN pool_markets ON market_id=id WHERE market_id=$1 AND account_key='pool'`,[id]);
    const close={...a,sell,buy,nav:lp.nav_cents,lp:lp.accounts.map(h=>({name:h.account_id,capital:h.amount_cents,equity:h.equity_cents}))};
    assert.equal(close.lp.reduce((s,h)=>s+h.equity,0),close.nav);
    assert.ok((await e.verifyMarket(db,id)).ok);
    await db.query('INSERT INTO demo_closes VALUES ($1,$2,$3)',[id,day,JSON.stringify(close)]);
    const {rows:[r]}=await db.query('SELECT buy_e4,pool_bought_cents,pool_sold_cents FROM pool_runs WHERE market_id=$1 AND day=$2',[id,day]);
    assert.equal(a.cash+Math.floor(a.face*r.buy_e4/10000),close.nav);
    console.log(day,r.pool_bought_cents/100,r.pool_sold_cents/100,a.cash/100,close.nav/100);
  }
  const totals=(await db.query(`SELECT sum(matched_cents) AS matched, sum(pool_bought_cents) AS bought,
    sum(pool_sold_cents) AS sold FROM pool_runs WHERE market_id=$1`,[id])).rows[0];
  const final=await e.lpStatement(db,op,id);
  console.log({id,face_cents:totals,nav_cents:final.nav_cents,lp:final.accounts.map(h=>[h.account_id,h.equity_cents])});
}finally{await db.end()}
