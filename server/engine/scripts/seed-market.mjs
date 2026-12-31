import { openDatabase } from '../src/db.mjs';
import * as e from '../src/service.mjs';
import { normal } from './risk-fixtures.mjs';
import { revenueDropMonitor } from '../src/risk.mjs';
const db=openDatabase(process.env.DATABASE_URL);
const op={role:'operator',actorId:'seed'};
try {
  const {markets}=await e.listMarkets(db,op);
  if(markets.length)throw Error('Use a fresh, empty simulation database.');
  const now=new Date(), day=now.toISOString().slice(0,10);
  const {market:{id}}=await e.createMarket(db,op,{
    name:'Arcflow AI · Simulation',round_id:'SIM-001',share_bps:1000,repayment_cap_cents:24000000,
    matures_on:e.addDays(day,540),investments:[{account_id:'Alice',paid_cents:20000000}],
  });
  for(let i=3;i>=0;i--){
    const period=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-i,1)).toISOString().slice(0,7);
    await e.recordReconciliation(db,op,id,{period,paid:true,amount_cents:1750000});
  }
  for(let i=-29;i<=0;i++)await e.recordRevenue(db,op,id,{day:e.addDays(day,i),amount_cents:566667,source:'seed'});
  await e.recordRiskObservation(db,op,id,{day,signals:normal});
  await e.openPool(db,op,id,{pool_size_cents:6000000,first_loss_cents:1200000});
  await e.lpRegister(db,op,id,{contributions:[
    {account_id:'Loka',tranche:'junior',amount_cents:1200000},
    {account_id:'Atlas',tranche:'senior',amount_cents:4800000}]});
  await e.depositSimulatedCash(db,op,id,{account_id:'Bob',amount_cents:300000});
  for(const [actorId,side,face_cents,limit_e4] of [['Alice','sell',300000,7500],['Bob','buy',100000,9500]]){
    await e.placeOrder(db,{role:'trader',actorId},id,{side,face_cents,limit_e4,client_key:'seed'});
  }
  await e.runDay(db,op,id,{day,monitor:revenueDropMonitor});
  console.log(id,await e.verifyMarket(db,id));
}finally{await db.end();}
