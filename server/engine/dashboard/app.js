const $=q=>document.querySelector(q);
const blue='#3169fa', green='#0ba78f', purple='#8256ed', orange='#ee9438';
const pages=[
 ['运行总览','layout-dashboard'],['订单与成交','arrow-left-right'],['AMM 底池','layers'],
 ['LP 资金','wallet'],['AI 风控','shield-check'],['批次历史','receipt-text']
];
const scenarios={normal:'正常交易',rush:'集中抛售',demand:'买盘增加',stress:'经营异常',drop:'收入骤降',missing:'收入缺失'};
const why={company_late:'企业漏付',risk_halt:'底池暂停',quiet_period:'对账前只卖不收',loss_stop:'亏损达到上限',limit_reached:'可收额度不足',revenue_unavailable:'无法获取收入',cannot_repay_before_maturity:'预计无法按期还清',lp_redemptions_pending:'赎回排队中，暂停收购'};
const signals={refund_spike:'退款率突增',churn_spike:'客户流失增加',channel_changed:'收款渠道变更',founder_departure:'创始人离职',sale_talks:'公司出售谈判',revenue_drop:'收入下降',recent_late_payment:'近期延迟付款',concentrated_selling:'卖盘集中'};
const riskNames={observe:'常规观察',insufficient_data:'数据不足',suggest_halt:'建议暂停',review:'建议复核'};
let historyDays=[],index=0,page=0,range=30,scenario='normal',end,busy=false,timer;
const icon=name=>'<i style="--i:url(/icons/'+name+'.svg)"></i>';
const tile=(name,color)=>'<span class="tile" style="--tone:'+color+'">'+icon(name)+'</span>';
const fmt=n=>n==null?'—':n.toLocaleString('en-US',{maximumFractionDigits:2});
const money=n=>n==null?'—':'$'+(n/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const face=n=>n==null?'—':fmt(n/100);
const price=n=>n==null?'—':'$'+(n/10000).toFixed(4);
const tag=(t,c='')=>'<span class="tag '+c+'">'+t+'</span>';
const button=(act,label,cls='btn',disabled=false)=>'<button class="'+cls+'" data-act="'+act+'" '+(disabled?'disabled':'')+'>'+label+'</button>';
const link=(act,t)=>button(act,t+icon('chevron-right'),'link');
const box=(title,html,extra='')=>'<section class="panel"><div class="between"><h2>'+title+'</h2>'+extra+'</div>'+html+'</section>';
const row=(label,value)=>'<div class="between"><span class="muted">'+label+'</span><b>'+value+'</b></div>';
const details=items=>'<div class="details">'+items.map(x=>row(...x)).join('')+'</div>';
const note=t=>'<div class="note">'+t+'</div>';
const grid=(a,b)=>'<div class="grid">'+a+b+'</div>';
const table=(heads,items,acts)=>'<div class="scroll"><table><thead><tr>'+heads.map(h=>'<th>'+h+'</th>').join('')+'</tr></thead><tbody>'+items.map((r,i)=>'<tr '+(acts?'data-act="'+acts[i]+'"':'')+'>'+r.map(c=>'<td>'+c+'</td>').join('')+'</tr>').join('')+'</tbody></table>'+(!items.length?'<div class="empty">暂无记录</div>':'')+'</div>';
const latest=()=>index===historyDays.length-1;
const selected=()=>historyDays[index];
const traded=d=>d.trades.reduce((n,t)=>n+t.cash_cents,0);
const volume=d=>d.run.matched_cents+d.run.pool_bought_cents+d.run.pool_sold_cents;
const haltOf=d=>'currentHalt' in d?d.currentHalt:d.halt;
const lpOf=d=>d.currentLp||d.lp;
const reason=d=>d.run.reasons.map(s=>why[s]||s).join('、');
const days=()=>historyDays.slice(Math.max(0,index-range+1),index+1);
function spark(key,color){
 const values=historyDays.slice(Math.max(0,index-13),index+1).map(key);
 const max=Math.max(...values),min=Math.min(...values);
 const pts=values.map((v,i)=>[i*98/(values.length-1||1),31-(v-min)*27/(max-min||1)]);
 const id='spark'+color.slice(1);
 return '<svg class="spark" viewBox="0 0 100 36" preserveAspectRatio="none"><defs><linearGradient id="'+id+'" x2="0" y2="1"><stop stop-color="'+color+'" stop-opacity=".2"/><stop offset="1" stop-color="'+color+'" stop-opacity="0"/></linearGradient></defs><path d="M'+pts.join(' L')+' V36 H0 Z" fill="url(#'+id+')"/><polyline points="'+pts.join(' ')+'" stroke="'+color+'" fill="none" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>';
}
function metrics(d){
 const m=d.market,p=d.pool;
 const rows=[
 ['底池可用现金','wallet',blue,money(p.cash_cents-m.pool_held_cents),'已扣除押款',x=>x.pool.cash_cents-x.market.pool_held_cents],
 ['当日成交额','chart-no-axes-combined',green,money(traded(d)),d.trades.length+' 笔成交',traded],
 ['底池持仓','layers',purple,face(p.face_cents)+' 份','成本 '+money(m.pool_cost_cents),x=>x.pool.face_cents],
 ['当日成交份额','arrow-left-right',orange,face(volume(d))+' 份',d.orders.length+' 笔订单',volume]];
 return '<div class="cards">'+rows.map(([title,ic,c,n,sub,key])=>'<div class="metric"><div class="row">'+tile(ic,c)+title+'</div><div class="number">'+n+'</div><small>'+sub+'</small>'+spark(key,c)+'</div>').join('')+'</div>';
}
const legend=(color,name,value)=>'<span><span class="swatch" style="background:'+color+'"></span>'+name+'<b>'+value+'</b></span>';
function chartBox(d){
 const keys=[['sell_e4',blue,'底池卖价'],['buy_e4',green,'底池收购价']];
 return box('AMM 报价走势','<div class="legend">'+keys.map(([k,c,t])=>legend(c,t,price(d.run[k]))).join('')+'</div><div class="chart"></div>',
 '<div class="switch">'+[7,14,30].map(n=>button('range:'+n,n+' 天',range===n?'on':'')).join('')+'</div>');
}
function draw(){
 const el=$('.chart');if(!el)return;
 const a=days(),w=el.clientWidth,h=el.clientHeight;
 const low=Math.min(8000,...a.flatMap(d=>d.run.buy_e4==null?[]:[d.run.buy_e4]));
 const high=Math.max(9300,...a.map(d=>d.run.sell_e4||0));
 const min=Math.floor(low/200)*200-200,max=Math.ceil(high/200)*200;
 const X=i=>45+(w-61)*i/Math.max(1,a.length-1),Y=n=>10+(h-40)*(max-n)/(max-min);
 let s='<svg viewBox="0 0 '+w+' '+h+'" role="img" aria-label="底池买卖报价历史"><g font-size="11" fill="#8794aa">';
 for(let j=0;j<=4;j++){
   const v=min+(max-min)*j/4,y=Y(v);
   s+='<text x="0" y="'+(y+4)+'">'+(v/10000).toFixed(2)+'</text><path d="M39 '+y+' H'+(w-12)+'" stroke="#e7ebf3" stroke-dasharray="4 4"/>';
 }
 const ticks=Math.min(w<490?4:7,a.length);
 for(let j=0;j<ticks;j++){
   const i=Math.round((a.length-1)*j/(ticks-1||1));
   s+='<text x="'+X(i)+'" y="'+(h-5)+'" text-anchor="middle">'+a[i].day.slice(5).replace('-','/')+'</text>';
 }
 s+='</g>';
 for(const [k,c] of [['sell_e4',blue],['buy_e4',green]]){
   s+='<defs><linearGradient id="'+k+'" x2="0" y2="1"><stop stop-color="'+c+'" stop-opacity=".12"/><stop offset="1" stop-color="'+c+'" stop-opacity=".005"/></linearGradient></defs>';
   let pts=[];
   a.forEach((d,i)=>{
    if(d.run[k]!=null)pts.push([X(i),Y(d.run[k])]);
    if(pts.length&&(i===a.length-1||d.run[k]==null)){
     const last=pts.at(-1);
     s+='<path d="M'+pts.join(' L')+' V'+(h-30)+' H'+pts[0][0]+' Z" fill="url(#'+k+')"/><polyline points="'+pts.join(' ')+'" stroke="'+c+'" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/><circle cx="'+last[0]+'" cy="'+last[1]+'" r="4.5" fill="'+c+'" stroke="white" stroke-width="2"/>';
     pts=[];
    }
   });
 }
 el.innerHTML=s+'<line id="cursor" y1="7" y2="'+(h-29)+'" stroke="#70829e" stroke-dasharray="4 4" opacity="0"/></svg><div class="tip" hidden></div>';
 const tip=$('.tip'),line=$('#cursor');
 function hover(ev){
   const i=Math.max(0,Math.min(a.length-1,Math.round((ev.clientX-el.getBoundingClientRect().left-45)/(w-61)*(a.length-1))));
   const d=a[i];
   tip.innerHTML=d.day+'<br>卖价　'+price(d.run.sell_e4)+'<br>收价　'+price(d.run.buy_e4)+'<br>成交　'+money(traded(d));
   tip.hidden=false;tip.style.left=(X(i)>w-165?X(i)-tip.offsetWidth-10:X(i)+10)+'px';
   line.setAttribute('x1',X(i));line.setAttribute('x2',X(i));line.setAttribute('opacity',1);
 }
 el.onpointermove=hover;el.onpointerdown=hover;el.onpointerleave=()=>{tip.hidden=true;line.setAttribute('opacity',0)};
}
function pipeline(d){
 const r=d.run,ai=d.report?.prediction;
 const steps=[
  ['database',blue,'收入采集','近 30 天收入',money(r.month_revenue_cents)],
  ['shield-check',green,'风险检查',ai?'AI 影子判断 · '+riskNames[ai.recommendation]:'未生成影子报告',tag(d.halt?'底池暂停':r.sell_e4==null?'缺少数据':'已通过',d.halt?'bad':r.sell_e4==null?'warn':'good')],
  ['chart-spline',purple,'公式定价',r.months_to_repay?'预计 '+r.months_to_repay.toFixed(2)+' 个月还清':'数据不足',price(r.buy_e4)],
  ['arrow-left-right',blue,'集中撮合','用户优先，底池接余单',face(volume(d))+' 份'],
  ['circle-check',green,'清算与对账',d.trades.length+' 笔成交已入账',tag('账本平衡','good')]];
 return box('引擎运行流程','<div class="pipeline">'+steps.map(([ic,c,t,sub,v],i)=>'<div class="step" data-act="replay:'+i+'">' +tile(ic,c)+'<div><b>'+t+'</b><small>'+sub+'</small></div><strong>'+v+'</strong></div>').join('')+'</div>',button('batch',icon('circle-play')+'逐步回放','link'));
}
function flow(d){
 const r=d.run,other=r.offered_cents-r.matched_cents-r.pool_bought_cents;
 const parts=[[blue,'用户撮合',r.matched_cents],[green,'底池收购',r.pool_bought_cents],['#c5d0e2','未成交',other]];
 return box('卖单去向','<div class="flowbar">'+parts.map(([c,,v])=>v?'<div style="background:'+c+';flex:'+v+'"></div>':'').join('')+'</div><div class="parts">'+parts.map(([c,t,v])=>'<div>'+legend(c,t,'')+'<strong>'+face(v)+'</strong></div>').join('')+'</div>'+note((reason(d)?reason(d)+'。':'')+(other?'剩余 '+face(other)+' 份留在卖方账户，订单当日失效。':'卖单已全部成交。')+(r.pool_sold_cents?'底池另售出 '+face(r.pool_sold_cents)+' 份。':'')),tag('共 '+face(r.offered_cents)+' 份','neutral'));
}
const who=n=>n==='pool'?'AMM 底池':n;
function trades(d,short=false){
 const data=d.trades.map(t=>[tag(t.buyer_key==='pool'?'底池收购':t.seller_key==='pool'?'底池售出':'用户撮合',t.buyer_key==='pool'?'good':''),who(t.seller_key)+' → '+who(t.buyer_key),face(t.face_cents),price(t.price_e4),money(t.cash_cents)]);
 if(!short)data.forEach((r,i)=>r.push(money(d.trades[i].holdback_cents)));
 return box('成交明细',table(['成交方式','卖方 → 买方','份额','成交价','成交金额',...short?[]:['押款']],data),short?link('page:1','全部订单'):tag(d.trades.length+' 笔','neutral'));
}
function orders(d){
 return box('当日订单',table(['账户','来源','方向','限价','委托份额','已成交','状态',''],d.orders.map((o,i)=>[
  o.account_id,o.twin?'AI 分身':'用户',tag(o.side==='buy'?'买入':'卖出',o.side==='buy'?'good':'bad'),price(o.limit_e4),face(o.face_cents),face(o.filled_face_cents),
  {filled:'全部成交',partial:'部分成交',unfilled:'未成交'}[o.status],link('order:'+i,'详情')]),d.orders.map((_,i)=>'order:'+i)),tag(d.orders.length+' 笔订单','neutral'));
}
function poolPage(d){
 const r=d.run,m=d.market,p=d.pool;
 const meter=(t,a,b)=>row(t,face(a)+' / '+face(b))+'<div class="bar"><div style="width:'+Math.min(100,100*a/b)+'%"></div></div>';
 return grid(chartBox(d),box('底池状态',details([
  ['当前净资产',money(lpOf(d).nav_cents)],['现金余额',money(p.cash_cents)],['待释放押款',money(m.pool_held_cents)],['库存成本',money(m.pool_cost_cents)],['当前本金',money(m.pool_size_cents)],['预计还清时间',r.months_to_repay?r.months_to_repay.toFixed(2)+' 个月':'—']]),
  button(haltOf(d)?'resume':'halt',haltOf(d)?'恢复底池':'暂停底池','btn',!latest())))+
  grid(box('做市额度','<br>'+meter('今日收购额度（份）',r.pool_bought_cents,Math.floor(m.unpaid_cents*.01))+meter('库存成本（美元）',m.pool_cost_cents,m.pool_size_cents*.25)+note('每日收购上限为剩余面值的 1%，库存成本不得超过当前底池本金的 25%。'+reason(d))),flow(d));
}
function lpPage(d){
 const lp=lpOf(d);
 return '<div class="stack">'+box('出资账户',table(['持有人','层级','初始出资','持有份额','排队份额','已兑付','当前权益'],lp.accounts.map(a=>[a.account_id,tag(a.tranche==='junior'?'劣后级':'优先级'),money(a.amount_cents),face(a.units),face(a.locked_units),money(a.paid_cents),money(a.equity_cents)])),tag('净资产 '+money(lp.nav_cents),'good'))+
 box('赎回队列',note('每个模拟日可为 Atlas 申请一次 1,000 份赎回。下一批按净值结算，现金不足时继续排队。Loka 的第一损失资金保持锁定。')+table(['顺序','账户','申请份额','待付份额','已支付','状态'],lp.requests.map((r,i)=>[i+1,r.account_id,face(r.units),face(r.queued_units),money(r.paid_cents),{paid:'已支付',queued:'排队中',partial:'部分支付'}[r.status]])),button('redeem','申请模拟赎回','btn primary',!latest()||d.day===end||!!haltOf(d)||lp.requests.some(x=>x.client_key==='exit-'+d.day)))+'</div>';
}
function riskPage(d){
 const r=d.report,a=r?.prediction,s=r?.input.signals;
 return grid(box('AI 影子判断',details([['建议',riskNames[a?.recommendation]||'未运行'],['风险分值',a?.score==null?'—':a.score+' / 10000'],['预测范围','未来 30 天'],['收入规则',a?.baseline_halt?'建议暂停':'未触发'],['证据校验',r?.verified?'通过':'—']])+note('分数用于模拟风险排序，不代表真实违约概率。影子模型没有暂停交易的权限。'),tag('SHADOW')),
 box('风险信号',details([['退款率',s?s.refund_bps/100+'%':'—'],['退订率',s?s.churn_bps/100+'%':'—'],['最大卖家占比',r?r.input.selling.top_bps/100+'%':'—']])+note(a?.evidence?.map(t=>signals[t]).join('、')||(a?.missing?'收入或经营数据不足':'未发现显著异常'))))+
 box('每日预测记录',table(['批次日期','风险分值','固定规则','AI 建议','证据摘要'],historyDays.slice(0,index+1).reverse().map(x=>[x.day,x.report?.prediction.score??'—',x.report?.prediction.baseline_halt?'暂停':'未触发',riskNames[x.report?.prediction.recommendation]||'—',x.report?.digest.slice(0,16)||'—'])));
}
function render(){
 const d=selected(),h=haltOf(d);
 $('nav').innerHTML=pages.map(([t,ic],i)=>(i===0?'<small>交易管理</small>':i===4?'<small>监控与审计</small>':'')+button('page:'+i,icon(ic)+t,i===page?'selected':'')).join('');
 $('.health').innerHTML='<span class="dot"></span>引擎已连接<small>本地模拟 · PGlite</small>';
 $('#crumb').textContent=pages[page][0];
 const list=historyDays.map((x,i)=>[i,x.day]).reverse();
 const picker=(id,ic,label,options,val)=>'<label class="picker">'+icon(ic)+label+icon('chevron-down')+'<select id="'+id+'" aria-label="'+(id==='day'?'批次日期':'下一日场景')+'">'+options.map(([k,t])=>'<option value="'+k+'" '+(k===val?'selected':'')+'>'+t+'</option>').join('')+'</select></label>';
 const title='<div class="between heading"><div><div class="row"><h1>'+pages[page][0]+'</h1>'+tag(!latest()?'历史回看':h?'底池暂停':'运行正常',!latest()?'neutral':h?'bad':'good')+'</div><div class="sub">Arcflow AI　/　CF-001　·　'+scenarios[d.scenario]+'　·　USD</div></div><div class="tools">'+
 picker('day','calendar-days',d.day,list,index)+(latest()?picker('scene','flask-conical',scenarios[scenario],Object.entries(scenarios),scenario)+button('next',icon('play')+(d.day===end?'已到最后一天':'运行下一日'),'btn primary',d.day===end):button('latest','返回最新批次','btn primary'))+'</div></div>';
 const body=[
 ()=>metrics(d)+grid(chartBox(d),pipeline(d))+grid(trades(d,true),flow(d)),
 ()=>'<div class="stack">'+orders(d)+trades(d)+'</div>',
 ()=>metrics(d)+poolPage(d),()=>lpPage(d),()=>riskPage(d),
 ()=>box('历史批次',table(['模拟日期','场景','收购价','卖价','用户撮合（份）','底池收购（份）','成交额',''],list.map(([i,date])=>{
 const x=historyDays[i];return [date,scenarios[x.scenario],price(x.run.buy_e4),price(x.run.sell_e4),face(x.run.matched_cents),face(x.run.pool_bought_cents),money(traded(x)),link('view:'+i,'回看')]}),list.map(([i])=>'view:'+i)))
 ];
 $('main').innerHTML=title+body[page]();
 $('#day').onchange=ev=>{index=Number(ev.target.value);render()};
 if($('#scene'))$('#scene').onchange=ev=>{scenario=ev.target.value;render()};
 draw();
}
function playBatch(d,i){
 const r=d.run,a=d.report?.prediction;
 const buys=d.orders.filter(x=>x.side==='buy').reduce((t,o)=>t+o.face_cents,0);
 const held=d.trades.reduce((n,t)=>n+t.holdback_cents,0);
 const stages=[
 ['订单与收入','本批次有 '+d.orders.length+' 笔限价单。先截单，再根据企业收入和剩余应付款估算还款时间。',[
  ['用户卖出',face(r.offered_cents)+' 份'],['用户买入（含分身）',face(buys)+' 份'],['近 30 天收入',money(r.month_revenue_cents)],['剩余应还',money(d.market.unpaid_cents)]]],
 ['风险检查','固定规则决定底池能否参与。影子模型只提供预警，即使建议暂停也不会直接阻止交易。',[
  ['本批底池限制',reason(d)||'无'],['收入下降规则',a?.baseline_halt?'触发':'未触发'],['影子模型',riskNames[a?.recommendation]||'未运行'],['异常信号',a?.evidence?.map(x=>signals[x]).join('、')||'—']]],
 ['公式定价','底池卖价 = 折价系数的 t 次方。收购价取未舍入卖价的平方，最高为 $0.90。暂停中的报价仅供参考。',[
  ['预计月回款（收入 × 10%）',money(r.month_revenue_cents==null?null:Math.round(r.month_revenue_cents/10))],['预计还清时间 t',r.months_to_repay?r.months_to_repay.toFixed(2)+' 个月':'—'],['折价系数',r.trust_e4/10000],['卖价 / 收购价',price(r.sell_e4)+' / '+price(r.buy_e4)]]],
 ['先撮合用户，再撮合底池','用户以统一价格成交。剩余订单由底池按报价和额度承接。未成交的份额继续留在原账户。',[
  ['用户之间成交',face(r.matched_cents)+' 份 · '+price(r.match_e4)],['底池收购',face(r.pool_bought_cents)+' 份'],['底池卖出',face(r.pool_sold_cents)+' 份'],['卖单剩余 / 买单剩余',face(r.offered_cents-r.matched_cents-r.pool_bought_cents)+' / '+face(buys-r.matched_cents-r.pool_sold_cents)+' 份']]],
 ['资金结算','底池收购时保留 15% 货款 45 天。已核对资金流水、份额总量和押款余额。',[
  ['成交总额',money(traded(d))],['本批新增押款',money(held)],['卖方合计实收（含底池）',money(traded(d)-held)],['对账结果',tag('账本平衡','good')]]]
 ];
 const [title,description,items]=stages[i];
 modal('批次回放 · '+d.day,'<div class="segments">'+stages.map((x,j)=>button('replay:'+j,(j+1)+' '+['截单','风控','定价','撮合','结算'][j],i===j?'active':'')).join('')+'</div><h2>'+title+'</h2><p>'+description+'</p>'+details(items)+'<br><div class="between">'+button('replay:'+(i-1),'上一步','btn',!i)+button(i===4?'close':'replay:'+(i+1),i===4?'完成回放':'下一步 '+icon('arrow-right'),'btn primary')+'</div>');
}
function modal(title,content){
 $('#modal').innerHTML='<div class="between"><h2>'+title+'</h2>'+button('close',icon('x'),'')+'</div>'+content;
 if(!$('dialog').open)$('dialog').showModal();
}
function toast(t){
 clearTimeout(timer);$('#toast').textContent=t;$('#toast').style.display='block';
 timer=setTimeout(()=>$('#toast').style.display='none',4000);
}
async function request(action='state'){
 if(busy)return;
 busy=true;document.body.classList.add('busy');
 try{
 const response=await fetch('/'+action,action==='state'?{}:{method:'POST',headers:{'X-Simulation':'1','If-Match':selected().day}});
 const data=await response.json();
 if(!response.ok)throw Error(data.code==='LP_WINDOW_CLOSED'?'赎回窗口关闭，请等待风险解除或有效报价。':'操作失败，请刷新页面确认最新批次。');
 historyDays=data.history;end=data.end;index=historyDays.length-1;
 if(action==='reset'){page=0;scenario='normal'}
 render();
 if(action!=='state')toast(({halt:'已暂停底池，用户仍可撮合',resume:'底池暂停已解除',redeem:'赎回已排队，下一批尝试结算',reset:'演示已重置'})[action]||selected().day+' 已结算 · '+(reason(selected())||'账本平衡'));
 }catch(e){toast(e.message)}
 finally{busy=false;document.body.classList.remove('busy')}
}
document.addEventListener('click',ev=>{
 const target=ev.target.closest('[data-act]');
 if(!target){if(innerWidth<=1030&&!ev.target.closest('aside'))document.body.classList.remove('fold');return}
 const [act,arg]=target.dataset.act.split(':'),d=selected();
 if(act==='menu'){document.body.classList.toggle('fold');draw();return}
 if(innerWidth<=1030)document.body.classList.remove('fold');
 if(act==='page'){page=Number(arg);window.scrollTo(0,0);render()}
 if(act==='range'){range=Number(arg);render()}
 if(act==='view'||act==='latest'){index=arg===undefined?historyDays.length-1:Number(arg);page=0;window.scrollTo(0,0);render()}
 if(act==='close')$('dialog').close();
 if(act==='next')request(scenario);
 if(['halt','resume','redeem'].includes(act))request(act);
 if(act==='reset')modal('重置演示？','<p>本地模拟交易、风控和赎回将恢复到初始的 30 个批次。所有打开的演示窗口共用这些数据。</p><br>'+button('confirm','确认重置','btn primary'));
 if(act==='confirm'){$('dialog').close();request('reset')}
 if(act==='help')modal('如何观察交易引擎','<h3>01　选择场景，运行下一日</h3><p>每次提交 3 笔卖单和 2 笔买单，其中 Iris 由 AI 分身下单。当前日期是模拟日。最多向前推进 21 天，可随时重置。</p><h3>02　观察订单去向</h3><p>集中抛售会测试收购上限。买盘增加会消耗库存。用户先互相成交，底池再承接剩余订单。</p><h3>03　比较两种风控</h3><p>经营异常会模拟退款、退订和人事变动。连续多日收入骤降可能触发正式暂停。收入缺失时底池不报价。AI 只提供建议。</p><h3>04　核对资金</h3><p>订单详情可查看成交金额和押款。底池现金扣除了待释放押款。所有数据都来自内存模拟，重启会清空。</p>');
 if(act==='batch'||act==='replay')playBatch(d,Number(arg||0));
 if(act==='order'){
   const o=d.orders[Number(arg)];
   modal(o.account_id+' · '+(o.side==='sell'?'卖出':'买入')+'订单',details([['委托份额',face(o.face_cents)],['订单限价',price(o.limit_e4)],['未成交',face(o.face_cents-o.filled_face_cents)],['订单来源',o.twin?'AI 分身':'用户']])+table(['对手方','份额','价格','金额','卖方押款'],o.fills.map(f=>[f.pool_trade?'底池':'用户',face(f.face_cents),price(f.price_e4),money(f.cash_cents),money(f.holdback_cents)]))+note('卖给底池时押款 15%，保留 45 天。用户之间成交不押款。'));
 }
});
window.addEventListener('resize',draw);
request();
