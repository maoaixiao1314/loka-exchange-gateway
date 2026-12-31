const $=q=>document.querySelector(q);
const esc=x=>String(x??'—').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const usd=x=>x==null?'—':(x/100).toLocaleString('en-US',{style:'currency',currency:'USD'});
const num=x=>x==null?'—':(x/100).toLocaleString('en-US');
const tabs=['做市回放','交易批次','资金流水','风险复核','LP 账户','审计记录','运行配置'];
let data,tab=0,loading=false;
const table=(heads,rows)=>'<table><thead><tr>'+heads.map(h=>'<th>'+h+'</th>').join('')+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map(x=>'<td>'+x+'</td>').join('')+'</tr>').join('')+'</tbody></table>'+(!rows.length?'<p>暂无记录</p>':'');
const btn=(a,t)=>data.role==='admin'?'<button data-action="'+a+'">'+t+'</button>':'';
const showTime=v=>new Date(v).toLocaleString('zh-CN',{hour12:false});
function draw(){
 const {role,stats,markets,pool:p,runs,ledger,audit,risk,checks,lp}=data;
 $('#user').textContent=(role==='admin'?'管理员':'只读')+' · PostgreSQL';
 $('#markets').innerHTML=markets.map(m=>'<option value="'+esc(m.id)+'" '+(m.id===p?.id?'selected':'')+'>'+esc(m.name)+'</option>').join('');
 const alerts={late:'企业漏付',halted:'底池暂停',overdue_halts:'暂停超时',delayed:'批次延迟',missing_revenue:'收入缺失',loss_stop:'亏损停收',unreviewed:'AI 预警待复核',shadow_errors:'风险记录失败'};
 const warnings=Object.entries(alerts).filter(([k])=>stats[k]).map(([k,v])=>v+' '+stats[k]);
 const metrics=[['市场总数',stats.markets],['已暂停',stats.halted],['延迟批次',stats.delayed],['未复核预警',stats.unreviewed]];
 if(p)metrics.push(['当前可用现金',usd(p.cash_cents-p.pool_held_cents)],['账本核对',checks.ok?'平衡':'异常']);
 $('#stats').innerHTML=metrics.map(([k,v])=>'<div>'+k+'<b>'+v+'</b></div>').join('');
 if(!p){$('nav').innerHTML='';$('article').textContent='暂无市场。引擎模式 '+stats.mode+'，请通过运营接口创建市场或导入模拟样例。';return}
 $('nav').innerHTML=tabs.map((n,i)=>'<button data-tab="'+i+'" class="'+(i===tab?'on':'')+'">'+n+'</button>').join('');
 const content=[replay,
 ()=>table(['交易日','底池收购价','卖价','用户撮合（份）','底池买入（份）','底池卖出（份）','限制'],
 runs.map(r=>[r.trade_day,...[r.buy_e4,r.sell_e4].map(x=>x==null?'—':(x/10000).toFixed(4)),num(r.matched_cents),num(r.pool_bought_cents),num(r.pool_sold_cents),esc(r.reasons.join(', ')||'无')])),
 ()=>table(['时间','账户','类型','金额变动','份额变动','流水关联号'],ledger.map(r=>[showTime(r.created_at),esc(r.account_key),esc(r.entry_type),usd(r.cash_delta),num(r.face_delta),esc(r.ref)])),
 ()=>table(['交易日','影子建议','依据','复核结论','操作'],risk.map(r=>[esc(r.day),esc(r.prediction.recommendation),esc(r.prediction.evidence.join(', ')),esc(r.finding),(!r.finding?btn('risk-reviews:'+r.day,'复核'):'')+btn('risk-explain:'+r.day,'模型解读')])),
 ()=>!lp?'<p>尚未登记出资。</p>':table(['账户','层级','追加出资','持有份额','排队中','累计兑付','权益'],lp.accounts.map(a=>[esc(a.account_id),a.tranche,usd(a.additional_cents||0),num(a.units),num(a.locked_units),usd(a.paid_cents),usd(a.equity_cents)]))+'<p>当前为模拟资金。追加金额含 Loka 配套出资，最终清算会结清全部 LP 权益。</p>'+(lp.liquidated?'已完成清算':btn('lp-subscribe','追加出资')+btn('lp-settle','结算队列')+(['defaulted','closed'].includes(p.status)?btn('lp-liquidate','最终清算'):'')),
 ()=>table(['时间','操作者','事件','记录'],audit.map(a=>[showTime(a.created_at),esc(a.actor_id),esc(a.action),esc(JSON.stringify(a.details))])),
 ()=>table(['项目','当前值'],[['引擎模式',stats.mode],['UTC 截单时间',data.cutoff||'手动模式'],['告警通知',data.webhook?'已配置 Webhook':'仅日志'],['模型解读',data.model?'已配置 '+esc(data.model):'关闭'],['模拟钱包','外部划转关闭'],['数据库','PostgreSQL']])+'<p>配置由部署环境管理，变更后重启服务。</p>'
 ];
 $('article').innerHTML=(warnings.length?'<div class="alert">全局提醒　'+warnings.join('　')+'</div>':'')+
 '<div class="row"><h2>'+tabs[tab]+'</h2>'+esc(p.status)+'　'+(p.reason?esc(p.reason)+btn('lift-halt','解除暂停'):btn('halt','暂停底池'))+'</div>'+content[tab]();
 bindReplay();
}
async function load(action){
 if(loading)return;
 loading=true;
 try{
  if(action){
   const [name,day]=action.split(':');
   const body={};
   if(name==='halt')body.reason=prompt('填写暂停原因');
   if(name==='risk-reviews'){body.day=day;body.finding=prompt('confirm / dismiss / investigate','investigate');body.note=prompt('复核说明')}
   if(name==='risk-explain')body.day=day;
   if(name.startsWith('lp-'))body.client_key=crypto.randomUUID();
   if(name==='lp-subscribe'){body.account_id=prompt('已有优先级出资账户');body.amount_cents=Math.round(Number(prompt('模拟追加总金额（美元）'))*100)}
   if(name==='lp-liquidate'){
     const value=prompt('输入底池库存实际模拟回收额（美元），正常结束请输入 0');
     if(!value?.trim())return;
     body.recovery_cents=Math.round(Number(value)*100);
   }
   if(Object.values(body).includes(null)||!confirm('确认执行 '+name+'？'+(name==='risk-explain'?'将向 '+(data.model||'模型服务')+' 发送汇总指标并产生 API 费用。':'')+'\n'+JSON.stringify(body)))return;
   const res=await fetch('/admin/'+data.pool.id+'/'+name,{method:'POST',headers:{'X-Admin-Action':'1','Content-Type':'application/json'},body:JSON.stringify(body)});
   const value=await res.json();
   if(!res.ok)throw Error(value.code||'请求被拒绝');
   $('#message').textContent=value.commentary||'操作完成';
  }else $('#message').textContent='';
  const r=await fetch('/admin/state?market='+encodeURIComponent($('#markets').value));
  if(!r.ok)throw Error('读取失败，请检查数据库及权限。');
  data=await r.json(); draw();
 }catch(e){$('#message').textContent=e.message}finally{loading=false}
}
document.addEventListener('click',e=>{
 const {action,tab:i}=e.target.dataset;
 if(i!=null){tab=Number(i);draw()}
 if(action)load(action);
});
$('#markets').onchange=$('#refresh').onclick=()=>load();

const signed=n=>(n>0?'+':'')+usd(n);
const pct=(p,c)=>(p>0?'+':'')+(100*p/c).toFixed(2)+'%';
const days=()=>data.runs.filter(r=>r.demo_close).reverse();
function replay(){
 const rows=days();
 if(!rows.length)return '<p>此市场没有模拟收盘快照。请选择「澄海云 · AMM 30 日模拟」或查看交易批次。</p>';
 const last=rows.at(-1).demo_close;
 const capital=last.lp.reduce((n,h)=>n+h.capital,0);
 const total=k=>num(rows.reduce((n,r)=>n+r[k],0));
 return '<div class="summary">'+[
  ['用户直接撮合',total('matched_cents')+' 份'],['底池累计买入',total('pool_bought_cents')+' 份'],
  ['底池累计卖出',total('pool_sold_cents')+' 份'],['期末 LP 盈亏',signed(last.nav-capital)+' · '+pct(last.nav-capital,capital)]
 ].map(([k,v])=>'<div>'+k+'<b>'+v+'</b></div>').join('')+'</div>'+
 '<div class="row"><h2>每日收盘 · 美元</h2><span class="blue">● 可用现金</span><span class="green">● 底池净值</span><span>虚线为初始本金</span></div>'+
 '<div id="plot"></div><div class="row"><button id="prev">前一天</button><input aria-label="选择模拟交易日" id="day" type="range" min="0" max="'+(rows.length-1)+'" value="'+(rows.length-1)+'"><button id="next">后一天</button></div><div id="detail"></div>';
}
function showDay(i){
 const rows=days(),r=rows[i],c=r.demo_close;
 const capital=c.lp.reduce((s,h)=>s+h.capital,0),profit=c.nav-capital;
 const low=Math.floor(Math.min(capital,...rows.map(v=>v.demo_close.cash))/100000)*100000;
 const high=Math.ceil(Math.max(capital,...rows.map(v=>v.demo_close.nav))/100000)*100000+10000;
 const x=j=>78+j*960/Math.max(1,rows.length-1),y=v=>15+167*(high-v)/(high-low);
 const line=(k,color)=>'<polyline fill="none" stroke="'+color+'" stroke-width="3" points="'+rows.map((v,j)=>x(j)+','+y(v.demo_close[k])).join(' ')+'"/><circle cx="'+x(i)+'" cy="'+y(c[k])+'" r="5" fill="'+color+'"/>';
 const grid=[0,.5,1].map(f=>{
   const v=low+(high-low)*f;
   return '<path d="M78 '+y(v)+'H1038" stroke="#e3eaf3"/><text x="4" y="'+(y(v)+4)+'">'+usd(v).split('.')[0]+'</text>';
 }).join('');
 $('#plot').innerHTML='<svg viewBox="0 0 1060 216" width="100%">'+grid+
 '<path d="M78 '+y(capital)+'H1038" stroke="#8896aa" stroke-dasharray="5 5"/><path d="M'+x(i)+' 8V187" stroke="#9eabc3"/>'+
 line('cash','#285de6')+line('nav','#008675')+
 rows.map((v,j)=>'<rect data-index="'+j+'" x="'+(x(j)-16)+'" y="0" width="33" height="213" fill="transparent"><title>'+v.trade_day+' · 现金 '+usd(v.demo_close.cash)+' · 净值 '+usd(v.demo_close.nav)+'</title></rect>'+
 (j%5===0||j===rows.length-1?'<text text-anchor="middle" x="'+x(j)+'" y="207">'+v.trade_day.slice(5)+'</text>':'')).join('')+'</svg>';
 $('#day').value=i;
 $('#prev').disabled=i===0;$('#next').disabled=i===rows.length-1;
 const qty=r.pool_bought_cents||r.pool_sold_cents;
 const action=r.pool_bought_cents?'按收购价买入':r.pool_sold_cents?'按卖价卖出':'未参与';
 const rest=Math.abs(c.sell-c.buy)-qty/100;
 const previous=rows[i-1]?.demo_close;
 $('#detail').innerHTML='<div class="story"><strong>'+r.trade_day+'</strong>　收购价 $'+(r.buy_e4/10000).toFixed(4)+'　卖价 $'+(r.sell_e4/10000).toFixed(4)+
 '<br>卖单 '+num(c.sell*100)+' 份，买单 '+num(c.buy*100)+' 份。用户先撮合 '+num(r.matched_cents)+' 份，底池'+action+(qty?' '+num(qty)+' 份':'')+'。'+
 (rest?(r.reasons.includes('quiet_period')?'对账静默期暂停收购':c.sell>c.buy?'达到每日收购上限':'可售库存耗尽')+'，剩余 '+num(rest*100)+' 份未成交。':'')+
 ' 当日可用现金变化 '+signed(c.cash-(previous?.cash??capital))+'，净值变化 '+signed(c.nav-(previous?.nav??capital))+'。</div>'+
 '<div class="summary">'+[['可用现金',usd(c.cash)],['库存估值 · '+num(c.face)+' 份',usd(c.nav-c.cash)],['底池净值',usd(c.nav)],['累计盈亏',signed(profit)]].map(([k,v])=>'<div>'+k+'<b>'+v+'</b></div>').join('')+'</div>'+
 '<p>净值 = 可用现金 + 库存按当日收购价估值。可用现金已扣除卖方暂扣款 '+usd(c.held)+'。</p>'+
 '<h2>LP 权益 · 截至 '+r.trade_day+'</h2>'+table(['账户','初始出资','收盘权益','累计盈亏','累计收益率'],c.lp.map(h=>[esc(h.name)+(h.name==='Loka'?' · 第一损失':' · 优先级'),usd(h.capital),usd(h.equity),signed(h.equity-h.capital),pct(h.equity-h.capital,h.capital)]))+
 '<p>模拟期间无出入金。收益包含库存浮动盈亏，未派发现金。流水和审计时间为导入时间，交易日以回放为准。</p>';
}
function bindReplay(){
 if(!$('#day'))return;
 const day=$('#day');
 day.oninput=()=>showDay(+day.value);
 $('#prev').onclick=()=>showDay(+day.value-1);
 $('#next').onclick=()=>showDay(+day.value+1);
 $('#plot').onclick=e=>{if(e.target.dataset.index!=null)showDay(+e.target.dataset.index)};
 showDay(+day.max);
}
load();
