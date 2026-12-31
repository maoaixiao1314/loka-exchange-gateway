import { ApiError } from './errors.mjs';

function unavailable(code) { throw new ApiError(503,'Integration unavailable.',code); }

const INSTRUCTIONS='Explain this simulated company monitoring snapshot in concise Chinese. Include missing evidence and next checks. Never recommend trades, change limits, or give a default probability.';
const PROVIDERS={
  DeepSeek:{
    url:'https://api.deepseek.com/chat/completions',
    body:(model,input)=>({model,max_tokens:1000,stream:false,thinking:{type:'disabled'},
      messages:[{role:'system',content:INSTRUCTIONS},{role:'user',content:input}]}),
    text:r=>r.choices?.[0]?.finish_reason==='stop'&&r.choices[0].message?.content?.trim(),
  },
  OpenAI:{
    url:'https://api.openai.com/v1/responses',
    body:(model,input)=>({model,store:false,max_output_tokens:1000,instructions:INSTRUCTIONS,input}),
    text:r=>r.status==='completed'&&r.output?.flatMap(x=>x.content||[]).filter(x=>x.type==='output_text').map(x=>x.text).join('\n'),
  },
};

/** The configured model, or null when commentary is off. DeepSeek is used first when both are set. */
export function riskModel(env=process.env) {
  if(env.DEEPSEEK_API_KEY) return {name:'DeepSeek',key:env.DEEPSEEK_API_KEY,model:env.DEEPSEEK_MODEL||'deepseek-flash'};
  if(env.OPENAI_RISK_ENABLED==='true'&&env.OPENAI_API_KEY&&env.OPENAI_MODEL) return {name:'OpenAI',key:env.OPENAI_API_KEY,model:env.OPENAI_MODEL};
  return null;
}

// On-demand commentary only. No raw text, identifiers, secrets or order history.
export async function explainRisk(report, env=process.env, request=fetch) {
  const chosen=riskModel(env);
  if(!chosen) unavailable('RISK_MODEL_DISABLED');
  if(!report.verified) unavailable('UNVERIFIED_REPORT');
  const { signals, selling, recentLate }=report.input;
  const input={ signals, recentLate, seller_count:selling.sellers, concentration_bps:selling.top_bps,
    baseline:report.prediction.baseline_halt, evidence:report.prediction.evidence,
    missing:report.prediction.missing, recommendation:report.prediction.recommendation };
  const provider=PROVIDERS[chosen.name];
  let status=0;
  try {
    const response=await request(provider.url,{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),
      headers:{Authorization:'Bearer '+chosen.key,'Content-Type':'application/json'},
      body:JSON.stringify(provider.body(chosen.model,JSON.stringify(input))),
    });
    status=response.status;
    if(!response.ok) throw Error();
    const result=await response.json();
    const text=provider.text(result);
    if(!text) throw Error();
    return {day:report.day,model:result.model||chosen.model,commentary:text,executed:false};
  }catch{
    unavailable({401:'RISK_MODEL_KEY_REJECTED',402:'RISK_MODEL_NO_CREDIT',429:'RISK_MODEL_BUSY'}[status]||'RISK_MODEL_UNAVAILABLE');
  }
}

// Outbound contract for the exchange wallet. No network transport is installed.
export function walletAdapter(transport) {
  return Object.fromEntries(['freeze','release','settle','status'].map(action=>[action,async command=>{
    if(!transport) unavailable('WALLET_DISABLED');
    if(!command?.client_key || !command.market_id || !command.order_id || !command.account_id ||
      (action!=='status' && (!Number.isSafeInteger(command.amount_cents)||command.amount_cents<=0))) {
      throw new ApiError(400,'Invalid wallet command.','INVALID_WALLET_COMMAND');
    }
    const reply=await transport('/v1/wallet/'+action,{...command,currency:'USD',mode:'simulated'});
    if(reply?.client_key!==command.client_key||!['reserved','settled','released','pending','rejected'].includes(reply.status)) unavailable('WALLET_UNCONFIRMED');
    return reply;
  }]));
}
