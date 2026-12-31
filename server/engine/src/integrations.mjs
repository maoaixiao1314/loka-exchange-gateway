import { ApiError } from './errors.mjs';

function unavailable(code) { throw new ApiError(503,'Integration unavailable.',code); }

// On-demand commentary only. No raw text, identifiers, secrets or order history.
export async function explainRisk(report, env=process.env, request=fetch) {
  if(env.OPENAI_RISK_ENABLED!=='true'||!env.OPENAI_API_KEY||!env.OPENAI_MODEL) unavailable('OPENAI_DISABLED');
  if(!report.verified) unavailable('UNVERIFIED_REPORT');
  const { signals, selling, recentLate }=report.input;
  const input={ signals, recentLate, seller_count:selling.sellers, concentration_bps:selling.top_bps,
    baseline:report.prediction.baseline_halt, evidence:report.prediction.evidence,
    missing:report.prediction.missing, recommendation:report.prediction.recommendation };
  try {
    const response=await request('https://api.openai.com/v1/responses',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{Authorization:'Bearer '+env.OPENAI_API_KEY,'Content-Type':'application/json'},
      body:JSON.stringify({model:env.OPENAI_MODEL,store:false,max_output_tokens:1000,
        instructions:'Explain this simulated company monitoring snapshot in concise Chinese. Include missing evidence and next checks. Never recommend trades, change limits, or give a default probability.',
        input:JSON.stringify(input)}),
    });
    if(!response.ok) throw Error();
    const result=await response.json();
    const text=result.output?.flatMap(x=>x.content||[]).filter(x=>x.type==='output_text').map(x=>x.text).join('\n');
    if(result.status!=='completed'||!text) throw Error();
    return {day:report.day,model:result.model,commentary:text,executed:false};
  }catch{ unavailable('OPENAI_UNAVAILABLE'); }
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
