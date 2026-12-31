import test from 'node:test';
import assert from 'node:assert/strict';
import { explainRisk,walletAdapter } from '../src/integrations.mjs';
import { startAlerts } from '../src/operations.mjs';

test('risk commentary uses the configured service, is opt-in and redacted, and failures say why',async()=>{
 const report={verified:true,market_id:'private-id',day:'2026-12-10',
   input:{selling:{sellers:5,top_bps:3000},signals:null,dailyRevenue:[987654321]},
   prediction:{baseline_halt:false,evidence:[],missing:['operating_signals'],recommendation:'insufficient_data'}};
 const env={RISK_MODEL_URL:'https://model.example/v1/',RISK_MODEL_KEY:'secret-key',RISK_MODEL_NAME:'some-model'};
 const never=async()=>assert.fail('not sent');
 for(const name of Object.keys(env)) await assert.rejects(explainRisk(report,{...env,[name]:''},never),{code:'RISK_MODEL_DISABLED'});
 await assert.rejects(explainRisk(report,{...env,RISK_MODEL_URL:'http://model.example'},never),{code:'RISK_MODEL_URL_NOT_HTTPS'});
 await assert.rejects(explainRisk({...report,verified:false},env,never),{code:'UNVERIFIED_REPORT'});
 const answer=(finish_reason,content)=>Response.json({choices:[{finish_reason,message:{content}}]});
 const result=await explainRisk(report,env,async(url,opts)=>{
   assert.equal(url,'https://model.example/v1/chat/completions');
   assert.equal(opts.headers.Authorization,'Bearer secret-key');
   assert.equal(JSON.parse(opts.body).model,'some-model');
   assert.doesNotMatch(opts.body,/private-id|987654321|secret-key/);
   return answer('stop','缺少经营指标');
 });
 assert.deepEqual(result,{day:'2026-12-10',model:'some-model',commentary:'缺少经营指标',executed:false});
 const status=n=>()=>new Response('{}',{status:n});
 for(const [reply,code] of [[()=>answer('length','cut'),'RISK_MODEL_UNAVAILABLE'],[()=>answer('stop','  '),'RISK_MODEL_UNAVAILABLE'],
   [()=>Response.json({}),'RISK_MODEL_UNAVAILABLE'],[()=>{throw Error('secret-key')},'RISK_MODEL_UNAVAILABLE'],
   [status(401),'RISK_MODEL_KEY_REJECTED'],[status(402),'RISK_MODEL_NO_CREDIT'],[status(404),'RISK_MODEL_CHECK_URL_AND_NAME'],[status(429),'RISK_MODEL_LIMIT_REACHED']]){
   await assert.rejects(explainRisk(report,env,async()=>reply()),e=>e.code===code&&!/secret-key/.test(e.message));
 }
});

test('wallet commands remain isolated and require matching receipt keys',async()=>{
 await assert.rejects(walletAdapter().freeze({}),{code:'WALLET_DISABLED'});
 const cmd={market_id:'m',account_id:'a',order_id:'o',client_key:'request',amount_cents:100};
 await assert.rejects(walletAdapter(async()=>({status:'settled'})).settle(cmd),{code:'WALLET_UNCONFIRMED'});
 for(const action of ['freeze','release','settle','status']){
   const wallet=walletAdapter(async(path,body)=>{
     assert.equal(path,'/v1/wallet/'+action);
     assert.equal(body.mode,'simulated');
     return {client_key:body.client_key,status:'pending'};
   });
   assert.equal((await wallet[action](cmd)).status,'pending');
 }
});

test('monitor sends a sanitized database failure alert via mock HTTPS',async()=>{
 const sent=[];
 const stop=startAlerts({query:async()=>{throw Error('secret text');}},null,{
   url:'https://example.invalid',log:()=>{},send:async (_,options)=>{sent.push(JSON.parse(options.body));return {ok:true};}
 });
 await stop();
 assert.deepEqual(sent[0].counts,{database_error:1});
 assert.ok(!JSON.stringify(sent).includes('secret text'));
});

test('Compose must not choose a provider for a standalone model key', async () => {
  const {readFile} = await import('node:fs/promises');
  const compose = await readFile(new URL('../compose.yaml', import.meta.url), 'utf8');
  for (const field of ['URL', 'NAME', 'KEY']) {
    const key = 'RISK_MODEL_' + field;
    assert.ok(compose.split('\n').some(line => line.trim() === key + ': ${' + key + ':-}'));
  }
});
