(() => {
const $=s=>document.querySelector(s)
const sources=['钉钉','Codex','SuperAgent','Jenkins']
const names=['dingtalk','codex','trigger','pr']
const data=[
[32,41,44,36,19,26,22,8,6,12,3,7,2,4,1,0,0,1,0,0,0,0,0,0,0,0,0,1,3,7,10,24,36,53,41,33,52,56,31,23,14,11,32,44,30,48,38,26],
[4,11,9,6,7,3,4,2,1,6,8,5,0,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,4,3,7,12,16,9,6,4,2,1,0,11,4,6,8,10,5],
[6,8,10,12,8,4,3,4,2,6,4,2,1,0,0,0,0,1,0,0,0,0,0,0,0,0,0,0,0,1,0,3,5,11,7,12,17,19,8,4,3,4,9,12,10,14,12,9]]
const arrow='<span class="arrow">›</span>'
let mode='gap',fixed=false
const gap=()=>mode==='gap'&&!fixed
const total=i=>data[i]?.reduce((a,b)=>a+b,0)-(i===0&&gap()?12:0)
const at=j=>String((16+Math.floor(j/2))%24).padStart(2,'0')+':'+(j%2?'30':'00')
function meter(i){
 if(i===3)return '<span class="empty meta">未启用采集</span>'
 return '<span class="meter">'+data[i].map((v,j)=>{
 const affected=i===0&&j===34,filled=affected&&!gap()||i===1&&j===9
 const value=v-(affected&&gap()?12:0)
 const state=filled?'已补回':affected?'待补读':'检查正常'
 return `<i title="${at(j)}–${at(j+1)} · 新增 ${value} 条 · ${state}" style="--h:${value/Math.max(...data[i])*76}%;--tone:var(--${filled?'blue':affected?'orange':'green'})"></i>`
 }).join('')+'</span>'
}
function render(){
 const warn=gap(),shadow=mode==='shadow'
 document.querySelectorAll('[data-mode]').forEach(b=>b.setAttribute('aria-pressed',b.dataset.mode===mode))
 $('#summary').innerHTML=`<div class="note" style="--tone:var(--${warn?'orange':'green'})">${icon(warn?'waiting':'ready')}<b>${warn?'钉钉有 14 分钟待补读':'3 个已启用来源均正常'}</b><p>${warn?'09:12–09:26 监听中断，现已恢复。16:05 自动重试。':fixed?'已补回 12 条消息，跳过 5 条重复记录。':'近 24 小时没有已知的采集缺口。'}</p><button data-open="${warn?'0':'logs'}">${warn?'查看缺口':'查看检查记录'} ›</button></div>`
 $('#sources').innerHTML='<div class="label"><span>来源</span><span>当前状态</span><span class="axis"><span>昨天 16:00</span><span>00:00</span><span>08:00</span><span>现在</span></span><span class="right">新增</span><span class="right">其中补回</span><span class="right">最近检查</span><span></span></div>'+sources.map((s,i)=>`<button class="src" data-open="${i}"><span class="identity"><span class="mark">${icon(names[i])}</span><b>${s}</b></span><span class="badge" style="--tone:var(--${i===3?'dim':'green'})">${['监听中','对账中','记录中','未启用'][i]}</span>${meter(i)}<b class="right">${i===3?'—':total(i).toLocaleString()}</b><span class="right">${[warn?0:12,3,0,'—'][i]}</span><span class="right meta">${['15:59:58','15:59:51','15:59:59','—'][i]}</span>${arrow}</button>`).join('')
 $('#mode').textContent=shadow?'旁路对照':'正式运行'
 const line=(key,name,desc,fields)=>`<button class="consume" data-open="${key}"><div><div class="identity">${icon(key==='new'?'matter':'subscribe')}${name}</div><div class="sub">${desc}</div></div>${Object.entries(fields).map(([k,v])=>`<span class="metric" style="color:${k==='研判失败'&&v?'var(--red)':'inherit'}"><small>${k}</small>${v}</span>`).join('')}${arrow}</button>`
 $('#consumer').innerHTML=line('new','新事项发现',shadow?'只记录候选':'近 24 小时 · 按消息去重',shadow?{'已读取':total(0),'候选':38,'待补证':2,'读取失败':0}:{'已读取':total(0),'新增事项':7,'关联已有':31,'研判失败':mode==='gap'?2:0})+
 line('follow','已有事项跟进',shadow?'对照旧路径':'当前订阅 · 按事项统计',shadow?{'订阅中':18,'入选':15,'待对照':3,'差异':0}:{'订阅中':18,'已跟进':15,'待判断':3,'动作待核实':0})+
 `<div class="line foot"><b>最近推送 15:59:58</b><span>最近补查 15:59:00</span><span>${shadow?'旁路不触发研判和动作':'本次运行补查找回 4 条'}</span><button class="link" data-open="sync">Push / Pull 详情 ›</button></div>`
}
const dlg=$('dialog'),body=$('#body')
const entry=(title,sub,to)=>to?`<button class="entry" data-open="${to}">${arrow}${title}<small>${sub}</small></button>`:`<div class="entry">${title}<small>${sub}</small></div>`
const logs=()=>[[2,'15:59:59','记录 1 条跟进决定'],[0,'15:59:58','实时监听正常'],[1,'15:59:51','核对 8 个会话，新增 2 个轮次'],[0,'15:59:00','补查完成，已追平最新记录'],[0,fixed?'16:00:00':'15:55:00',gap()?'历史补读超时，16:05 再试':'历史补读完成，补回 12 条'],[0,'09:26:00','监听已恢复'],[0,'09:12:00','连接中断，进入重连'],[1,'昨天 20:51','补回 3 条会话记录']]
const messages=[['D-0281','15:56','研发群','新事项 · 导出超时'],['D-0280','15:54','交付群','关联已有 · 测试环境联调'],['D-0279','15:50','私聊','仅作背景'],['D-0278','15:48','项目组','关联已有 · 结算报表'],['D-0277','15:45','私聊','仅作背景']]
function traces(){
 return messages.map(([id,t,room,state],i)=>[id,t,room,mode==='shadow'?'旁路候选':mode==='gap'&&i>=3?'研判失败':state])
}
function show(key){
 let title='',html=''
 if(/^\d$/.test(key)){
 const i=Number(key)
 title=sources[i]
 html=i===3?'<p>测试环境未启用。停用期间不统计覆盖率和缺口。</p>':`<p>近 24 小时新增 ${total(i)} 条，包含补回 ${[gap()?0:12,3,0][i]} 条。</p>${meter(i)}<div class="axis"><span>昨天 16:00</span><span>现在</span></div>`
 if(i===0)html+=gap()?'<h3>09:12–09:26 · 待补读</h3><p>连接中断了 14 分钟。监听已恢复，实时消息仍在接收。上次补读超时，下一次自动重试在 16:05。</p><button class="action" id="repair">模拟立即补读</button>':'<p>09:12–09:26 已补回 12 条，5 条重复记录已跳过。</p>'
 if(i===1)html+='<p>每 15 秒核对一次。已删除目录对应的会话已失效，不计入缺口。</p>'+entry('委托关系 · 3 个会话','主会话 → 接入开发 → 验收测试')
 if(i===2)html+='<p>记录研判和动作回执，仅用于对账，不会再次触发新事项。</p>'
 if(i!==3)html+='<h3>最近记录</h3>'+logs().filter(r=>r[0]===i).map(r=>entry(r[2],r[1])).join('')+'<button class="link" data-open="logs">全部采集日志 ›</button>'
 }else if(key==='logs'){
 title='采集日志'
 html='<p>近 24 小时 · 关键事件</p><select aria-label="日志来源" id="filter"><option value="-1">全部来源</option>'+sources.map((s,i)=>`<option value="${i}">${s}</option>`).join('')+'</select><div id="list"></div>'
 }else if(key==='sync'){
 title='推送和补查'
 html='<p>推送唤醒消费者，补查按已保存的进度找回遗漏。两条路径共用同一份进度。</p>'+entry('Push · 15:59:58','本次运行唤醒 216 次，一次可合并多条消息。')+entry('Pull · 15:59:00','每分钟补查，本次运行找回 4 条。')+entry('首次读取 · 08:00:00','读取 62 条历史记录，单独统计。')
 }else if(key==='follow'){
 title='已有事项跟进'
 html='<p>18 个订阅中有 3 个等待判断。'+(mode==='shadow'?'当前只对照入选记录。':'同一条消息可供多件事项参考。')+'</p>'+['测试环境联调','导出超时','接口联调'].map((s,i)=>entry(s,['2 条未读 · 等待群聊结束','1 条未读 · 等待研判','1 条未读 · 等待研判'][i],'work'+i)).join('')+entry('最近确认批次','15:52 · 30 条已确认，未派工')
 }else if(key.startsWith('work')){
 const n=+key.slice(-1)
 title=['测试环境联调','导出超时','接口联调'][n]
 html='<p>订阅来自事项所关联的钉钉会话。</p>'+entry(['交付群','研发群','联调群'][n],'最新证据 · '+['D-0280','D-0281','D-0282'][n],n===2?null:'msg'+[1,0][n])+'<button class="link" data-open="follow">返回跟进列表</button>'
 }else if(key.startsWith('msg')){
 const row=traces()[+key.slice(-1)]
 title=row[0]
 html='<p>钉钉 · '+row[2]+' · '+row[1]+'</p>'+entry('已采集','版本 1 · 消息身份已确认')+entry('发现已读取','通过可信入口校验')+entry(row[3],row[3]==='研判失败'?'模型请求超时，未创建事项或工单。':mode==='shadow'?'只做对照，不执行动作。':'已记录处置结果。')+'<button class="link" data-open="trace">返回消息追踪</button>'
 }else{
 title=key==='new'?'新事项发现':'追踪消息'
 html='<p>'+(mode==='shadow'?'旁路只记录候选，不写入正式决定。':mode==='gap'?'2 条消息已采集，模型研判超时。补读历史不会重试研判。':'所有已读取消息均有处置记录。')+'</p><h3>消息样本</h3><input id="query" aria-label="搜索消息" placeholder="搜索消息编号、会话或结果"><div id="list"></div>'
 }
 $('#drawerTitle').textContent=title
 body.innerHTML=html
 if(!dlg.open)dlg.showModal()
 dlg.scrollTop=0
 if($('#filter')){
 const filter=$('#filter')
 filter.onchange=()=>$('#list').innerHTML=logs().filter(r=>+filter.value<0||r[0]===+filter.value).map(r=>entry(r[2],r[1]+' · '+sources[r[0]],String(r[0]))).join('')||'<p>未启用，无采集日志。</p>'
 filter.onchange()
 }
 if($('#query')){
 const q=$('#query')
 q.oninput=()=>$('#list').innerHTML=traces().map((r,i)=>r.join(' ').toLowerCase().includes(q.value.trim().toLowerCase())?entry(r[3],r.slice(0,3).join(' · '),'msg'+i):'').join('')||'<p>没有匹配的样本</p>'
 q.oninput()
 }
}
document.addEventListener('click',e=>{
 const b=e.target.closest('button')
 if(e.target===dlg&&e.clientX<dlg.getBoundingClientRect().left||b?.id==='close')dlg.close()
 if(!b)return
 if(b.dataset.mode){mode=b.dataset.mode;fixed=false;render()}
 if(b.dataset.open)show(b.dataset.open)
 if(b.id==='repair'){fixed=true;render();show('0')}
})
render()
})()
