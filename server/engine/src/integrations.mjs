import { ApiError } from './errors.mjs';

function unavailable(code) { throw new ApiError(503,'Integration unavailable.',code); }

const INSTRUCTIONS='Explain this simulated company monitoring snapshot in concise Chinese. Include missing evidence and next checks. Never recommend trades, change limits, or give a default probability.';

/** Any service with OpenAI's chat completions format works. All three settings are needed; otherwise commentary is off. */
export function riskModel(env=process.env) {
  const {RISK_MODEL_URL:url,RISK_MODEL_KEY:key,RISK_MODEL_NAME:model}=env;
  return url&&key&&model?{url:url.replace(/\/+$/,'')+'/chat/completions',key,model}:null;
}

// On-demand commentary only. No raw text, identifiers, secrets or order history.
export async function explainRisk(report, env=process.env, request=fetch) {
  const chosen=riskModel(env);
  if(!chosen) unavailable('RISK_MODEL_DISABLED');
  if(!chosen.url.startsWith('https://')) unavailable('RISK_MODEL_URL_NOT_HTTPS'); // the key travels with the request
  if(!report.verified) unavailable('UNVERIFIED_REPORT');
  const { signals, selling, recentLate }=report.input;
  const input={ signals, recentLate, seller_count:selling.sellers, concentration_bps:selling.top_bps,
    baseline:report.prediction.baseline_halt, evidence:report.prediction.evidence,
    missing:report.prediction.missing, recommendation:report.prediction.recommendation };
  let status=0;
  try {
    const response=await request(chosen.url,{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(60000),
      headers:{Authorization:'Bearer '+chosen.key,'Content-Type':'application/json'},
      body:JSON.stringify({model:chosen.model,stream:false,
        messages:[{role:'system',content:INSTRUCTIONS},{role:'user',content:JSON.stringify(input)}]}),
    });
    status=response.status;
    if(!response.ok) throw Error();
    const result=await response.json();
    const [choice]=result.choices;
    const text=choice.finish_reason==='stop'&&choice.message.content?.trim();
    if(!text) throw Error();
    return {day:report.day,model:result.model||chosen.model,commentary:text,executed:false};
  }catch{
    unavailable({400:'RISK_MODEL_CHECK_URL_AND_NAME',401:'RISK_MODEL_KEY_REJECTED',402:'RISK_MODEL_NO_CREDIT',
      404:'RISK_MODEL_CHECK_URL_AND_NAME',429:'RISK_MODEL_LIMIT_REACHED'}[status]||'RISK_MODEL_UNAVAILABLE');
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
