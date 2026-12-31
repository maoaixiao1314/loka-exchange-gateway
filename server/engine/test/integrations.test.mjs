import test from 'node:test';
import assert from 'node:assert/strict';
import { explainRisk,walletAdapter } from '../src/integrations.mjs';
import { startAlerts } from '../src/operations.mjs';

test('OpenAI responses request is opt-in, redacted, and commentary only',async()=>{
 const report={verified:true,market_id:'private-id',day:'2026-12-10',
   input:{selling:{sellers:5,top_bps:3000},signals:null,dailyRevenue:[987654321]},
   prediction:{baseline_halt:false,evidence:[],recommendation:'observe'}};
 await assert.rejects(explainRisk(report,{}),{code:'RISK_MODEL_DISABLED'});
 const response=await explainRisk(report,{OPENAI_RISK_ENABLED:'true',OPENAI_API_KEY:'test',OPENAI_MODEL:'configured'},
   async (url,opts)=>{
     assert.equal(url,'https://api.openai.com/v1/responses');
     assert.equal(JSON.parse(opts.body).store,false);
     assert.doesNotMatch(opts.body,/private-id|987654321/);
     return Response.json({status:'completed',output:[{content:[{type:'output_text',text:'Check records'}]}]});
   });
 assert.equal(response.executed,false);
 assert.equal(response.commentary,'Check records');
});

test('DeepSeek is used once its key is set, and failures say why without leaking anything',async()=>{
 const report={verified:true,market_id:'private-id',day:'2026-12-10',
   input:{selling:{sellers:5,top_bps:3000},signals:null,dailyRevenue:[987654321]},
   prediction:{baseline_halt:false,evidence:[],missing:['operating_signals'],recommendation:'insufficient_data'}};
 const env={DEEPSEEK_API_KEY:'secret-key',OPENAI_RISK_ENABLED:'true',OPENAI_API_KEY:'o',OPENAI_MODEL:'m'};
 const answer=(finish_reason,content)=>Response.json({model:'deepseek-flash',choices:[{finish_reason,message:{content}}]});
 const result=await explainRisk(report,env,async(url,opts)=>{
   assert.equal(url,'https://api.deepseek.com/chat/completions');
   assert.equal(opts.headers.Authorization,'Bearer secret-key');
   const body=JSON.parse(opts.body);
   assert.deepEqual([body.model,body.stream,body.thinking],['deepseek-flash',false,{type:'disabled'}]);
   assert.doesNotMatch(opts.body,/private-id|987654321|secret-key/);
   return answer('stop','缺少经营指标');
 });
 assert.deepEqual(result,{day:'2026-12-10',model:'deepseek-flash',commentary:'缺少经营指标',executed:false});
 for(const [reply,code] of [[()=>answer('length','cut'),'RISK_MODEL_UNAVAILABLE'],[()=>answer('stop','  '),'RISK_MODEL_UNAVAILABLE'],
   [()=>new Response('{}',{status:401}),'RISK_MODEL_KEY_REJECTED'],[()=>new Response('{}',{status:402}),'RISK_MODEL_NO_CREDIT'],
   [()=>{throw Error('secret-key')},'RISK_MODEL_UNAVAILABLE']]){
   await assert.rejects(explainRisk(report,env,async()=>reply()),e=>e.code===code&&!/secret-key/.test(e.message));
 }
 await assert.rejects(explainRisk({...report,verified:false},env,async()=>assert.fail('not sent')),{code:'UNVERIFIED_REPORT'});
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
