const $ = id => document.getElementById(id)
const tabs = ['消息','事项','来源','评估','执行']
const labels = ['全部','待评估','待补上下文','新建事项','归入已有','忽略','异常']
const works = [
  ['移动端 Mate 方案与 ColorOS 17 调研','仅记录','手机上只保留事项和主会话。已确认手机使用 ColorOS 17，桌面组件和流体云还没有做真机验证。'],
  ['官网扫码下载页更新至 iOS 1.1.13','已完成','生产接口已返回 Build 32，下载链接指向中国区 App Store。'],
  ['商户入网超时排查','等待反馈','沙箱环境已复现，正在等支付团队核对网关日志。']
]
// 示例时钟固定在 02:26，编号为原始消息在本样本中的稳定位置。
const seed = [
  ['02:25','Codex','移动端方案','你','我都 17 了',4,0,'前一条在讨论 OPPO 系统适配。这里的“17”补充了手机系统版本，我把验证范围更新为 ColorOS 17。',[5,4,3],'最初缺少前一轮的主题，补读后确认是设备版本。'],
  ['02:24','钉钉','支付技术群','李珊','网关那边还在查，明早给你日志。',4,2,'这条消息引用了商户入网超时的复现记录。李珊承诺明早提供日志，更新等待对象。',[9,8]],
  ['02:23','钉钉','私聊','陈晨','还是之前那个，明天再试一次。',2,null,'最近同时讨论了下载链接和入网超时。这条私聊没有引用原消息，暂时无法确定指哪一个。',[9,10]],
  ['02:22','Codex','移动端方案','你','调研一下 OPPO ColorOS 的桌面组件、锁屏组件和实时提醒。',4,0,'同一目标下新增三个调研方向，沿用移动端 Mate 事项。',[6,5,4]],
  ['02:21','Codex','移动端方案','你','桌面组件会不会更融入日常？',4,0,'延续移动端入口的讨论，记录为备选方案，尚未决定开发。',[6,5]],
  ['02:19','Codex','移动端方案','你','在手机上我只想看到事项和主会话。',3,0,'远程入口的讨论有了明确产品边界，建立一件调研事项。没有要求执行，先静默记录。',[7,6]],
  ['02:18','Codex','移动端方案','你','调研一下 ntfy 和小布助手。',4,0,'后续明确了手机端的范围，这两种接入方式是同一调研的备选项。',[7,5],'等待明确调研范围，后续回复补全了目标。'],
  ['02:16','Codex','移动端方案','你','远程提醒放在哪里比较合适？',4,0,'后续两轮明确要研究移动端入口，将最初的问题补回同一事项。',[6,5],'原先只知道在讨论渠道，暂未形成可识别的工作目标。'],
  ['02:15','Codex','入网问题','你','入网超时在沙箱复现了，请核对网关日志。',4,2,'与钉钉中的报错编号和接口一致，补充了复现环境。',[9]],
  ['02:14','钉钉','支付技术群','李珊','商户入网请求超时，帮忙排查下，编号 M-218。',3,2,'明确提出排查请求，并提供了可跟踪的问题编号。',[]],
  ['02:12','Codex','下载页验证','助手','下载接口已返回 1.1.13，Build 32，链接指向中国区。',4,1,'发布版本与钉钉补充的信息一致。该消息更新进展，结案另由验收记录确认。',[12,11]],
  ['02:10','钉钉','私聊','陈晨','刚刚审核通过的是 1.1.13，二维码不用换。',4,1,'复用了官网扫码页的下载配置，版本号与已有事项一致。',[12]],
  ['02:06','钉钉','发布群','陈晨','帮忙把官网扫码下载页切到最新审核通过的 iOS 版本。',3,1,'对象和更新目标已明确，未找到同一工作。',[]],
  ['02:02','钉钉','发布群','周宁','收到，谢谢。',5,null,'仅确认收到，没有新的事实、承诺或待处理问题。',[]],
  ['02:26','Codex','消息中心','你','顺便看一下首次打开的耗时。',1,null,'已收到完整输入，正在等待同批上下文，预计 20 秒后评估。',[]],
  ['01:17','钉钉','发布群','周宁','昨天的发布还需要再验证吗？',6,null,'评估服务超时，已保留原始消息，可以重新评估。',[]],
  ['昨天 16:10','Codex','项目维护','你','push 一下',5,null,'一次性操作已经完成，没有需要持续跟进的目标。',[]],
  ['周五 10:00','钉钉','支付技术群','李珊','周会改到下午。',5,null,'日程变更没有涉及当前跟进的事项。',[]]
]
let rows, tab, filter, active, selection, mode, toastId, history, undo, folded
const chip=(text)=>`<span class="tag" data-state="${text}">${text}</span>`
const src=r=>srcChip(r[1]==='Codex'?'codex':'dingtalk',r[2],r[3])
const title=r=>works[r[6]]?.[0] || ''
const act=(action,label,cls='link')=>`<button class="${cls}" data-do="${action}">${label}</button>`
const count=(list,f)=>list.filter(f).length
const byWork=id=>rows.filter(r=>r[6]===id)
const sourceName=r=>r[1]+' · '+r[2]
const baseRows=()=>rows.filter(r=>{
  const range=$('period').selectedIndex
  return (!$('source').selectedIndex||$('source').value===r[1]) &&
    (range===2||(!r[0].startsWith('周')&&(!range||r[0].startsWith('02:')))) &&
    [...r.slice(1,5),title(r)].join(' ').toLowerCase().includes($('search').value.toLowerCase().trim())
})
function tell(t){
  $('toast').textContent=t
  clearTimeout(toastId)
  toastId=setTimeout(()=>$('toast').textContent='',2600)
}
function reset(){
  clearTimeout(toastId);$('toast').textContent=''
  rows=seed.map((r,id)=>Object.assign([...r],{id}))
  rows.sort((a,b)=>a.id===14?-1:b.id===14?1:a.id-b.id)
  history={};undo=null;folded=false
  $('search').value='';$('source').selectedIndex=$('period').selectedIndex=0
  active=0;selection=0;filter=0;go(0)
}
function go(n,reading=false){
  tab=n;document.body.classList.toggle('reading',reading)
  $('nav').innerHTML=tabs.map((name,i)=>`<button data-do="tab:${i}" ${i===n?'aria-current="page"':''}>${name}</button>`).join('')
  $('controls').hidden=!!n
  render()
}
function render(){
  const all=baseRows()
  $('status').textContent='12 月 20 日 · 02:26 更新'
  if(tab===0){
    $('count').textContent=all.length+' 条消息 · '+new Set(all.map(r=>r[6]).filter(i=>i!=null)).size+' 件事项'
    $('chips').innerHTML=labels.map((text,i)=>`<button aria-pressed="${filter===i}" data-do="filter:${i}">${text}<span>${i?count(all,r=>r[5]===i):all.length}</span></button>`).join('')+
      '<span class="spacer"></span>'+act('fold',icon('queue')+(folded?'按时间看':'按会话看'))
    const list=all.filter(r=>!filter||r[5]===filter)
    if(!list.some(r=>active===r.id))active=list[0]?.id
    if(!list.length){
      $('view').innerHTML='<div class="panel empty">没有符合条件的消息'+act('clear','清除筛选')+'</div>';return
    }
    const row=r=>`<button class="row" data-do="row:${r.id}" ${r.id===active?'aria-current="true"':''}>
      <span class="bar">${src(r)}<span class="spacer"></span>${history[r.id]?.manual?'<small>已订正</small>':r[9]||history[r.id]?'<small>已补全</small>':''}<time>${r[0]}</time></span>
      <span class="body ellipsis">${r[4]}</span><span class="bar route">${chip(labels[r[5]])}<span class="ellipsis">${title(r)||r[7]}</span></span></button>`
    const groups=Object.groupBy(list,sourceName)
    const html=folded?Object.entries(groups).map(([k,group])=>`<details ${group.some(r=>r.id===active)?'open':''}><summary class="plain">${k} · ${group.length} 条</summary>${group.map(row).join('')}</details>`).join(''):list.map(row).join('')
    split(html,inspect(list.find(r=>r.id===active)))
  }else if(tab===1)showWorks()
  else overview()
}
function split(list,info){
  const scroll=document.querySelector('.list')?.scrollTop||0
  $('view').innerHTML=`<div class="split" style="${tab?'margin-top:20px':''}"><div class="list panel">${list}</div>
    <aside class="panel inspector"><div class="bar"><h2>${tab?'事项详情':'评估详情'}</h2>${act('back','返回列表','link back')}${act('close','×','close')}</div>${info}</aside></div>`
  const container=document.querySelector('.list')
  container.scrollTop=scroll
  const selected=container.querySelector('[aria-current]')
  if(selected && (selected.getBoundingClientRect().top<container.getBoundingClientRect().top||selected.getBoundingClientRect().bottom>container.getBoundingClientRect().bottom)) container.scrollTop=selected.getBoundingClientRect().top-container.getBoundingClientRect().top+scroll-1
  document.querySelector('.close').setAttribute('aria-label','收起详情')
}
function timeline(items){
  return '<div class="timeline">'+items.map(r=>act('msg:'+r.id,`<small>${r[0]}　${sourceName(r)}</small>${r[4]}`,'event'+(active===r.id?' active':''))).join('')+'</div>'
}
function inspect(r){
  const id=r.id,changed=history[id]
  const target=title(r)
  const context=r[8].map(i=>rows.find(m=>m.id===i))
  const other= r[5]===2&&r.id===2? [1,2] : []
  return `<div class="quote">${src(r)}${r[4]}</div>
    <section class="block"><div class="bar"><h3 style="margin:0">消息去向</h3>${chip(labels[r[5]])}${target?'<small>· '+works[r[6]][1]+'</small>':''}</div>
    ${target?act('work:'+r[6],icon('matter')+target+'　›','link target'):''}
    <p style="margin-top:7px">${r[7]}</p>
    ${other.map(w=>act('work:'+w,icon('matter')+works[w][0],'link target')).join('')}</section>
    ${context.length?`<section class="block"><h3>判断依据 <small>　${context.length} 条上下文</small></h3>${timeline(context)}</section>`:''}
    ${r[9]||changed?`<section class="block"><h3>判断变化</h3><p>${changed?.from||'待补上下文'}　→　${labels[r[5]]}</p><p>${changed?.manual?'已通过原型手动订正，未触发执行。':r[9]||'重新评估后仍需补充信息。'}</p></section>`:''}
    <details class="block"><summary>查看归一化消息与处理记录</summary>
    <p>来源　${sourceName(r)}<br>发送者　${r[3]}<br>消息引用　M-${1000+id}<br>正文　${r[4]}<br>采集　${r[0]} · 已入队<br>候选事项　${[target,...other.map(w=>works[w][0])].filter(Boolean).join('、')||'暂无'}<br>当前结果　${labels[r[5]]} · ${r[7]}</p></details>
    <div class="actions">${r[5]===2&&r.id===2?act('supplement','模拟补来引用','btn primary'):r[5]===6||r[5]===1?act('retry',r[5]===6?'重试评估':'模拟评估完成','btn primary'):''}
    ${act('edit','订正归属','btn')}${undo?.id===id?act('undo','撤销订正'):''}</div>`
}
function showWorks(){
  const w=works[selection],related=byWork(selection)
  split(works.map(([name,state,summary],i)=>`<button class="row" data-do="work:${i}" ${selection===i?'aria-current="true"':''}>
    <span class="bar">${chip(state)}<small>${byWork(i).length} 条消息</small></span><span class="body">${name}</span><p>${summary}</p></button>`).join(''),
    `<div class="block">${chip(w[1])}<h2 class="target">${w[0]}</h2><p>${w[2]}</p>
     ${!selection?'<p>暂不派工，也不提醒你。</p>':''}</div>
    <div class="block"><h3>关联消息 · ${related.length} 条</h3>${timeline(related)}</div>`)
}
function overview(){
  const list=rows.filter(r=>!r[0].startsWith('周'))
  const stat=(label,n,action)=>act(action,`<small>${label}</small><b>${n}</b>`,'')
  const line=(name,hint,link,action)=>act(action,`<div><h3>${name}</h3><p>${hint}</p></div><span class="link">${link}　›</span>`,'plain')
  let body=''
  if(tab===2){
    body='<h2>来源采集 · 最近 24 小时</h2><section class="panel">'+['Codex','钉钉'].map((name,i)=>{
      const a=list.filter(r=>r[1]===name)
      return line(srcChip(i?'dingtalk':'codex','',''),`已采集 ${a.length} 条消息 · ${new Set(a.map(sourceName)).size} 个会话 · 最近一条 ${a[0][0]}`,'查看消息','source:'+(i+1))
    }).join('')+'</section><h2>关联证据</h2><section class="panel">'+line('Jenkins · 测试环境','构建结果作为事项证据，不单独创建待办。','查看执行','tab:4')+'</section>'
  }else if(tab===3){
    const n=i=>count(list,r=>r[5]===i)
    body='<h2>事项发现 · 最近 24 小时</h2><div class="panel stats">'+stat('已入队',list.length,'filter:0')+stat('待评估',n(1),'filter:1')+stat('待补上下文',n(2),'filter:2')+stat('异常',n(6),'filter:6')+'</div>'+
      '<h2>评估去向</h2><section class="panel">'+[3,4,5].map(i=>line(labels[i],list.filter(r=>r[5]===i).map(r=>r[1]).filter((s,j,a)=>a.indexOf(s)===j).join('、'),n(i)+' 条消息','filter:'+i)).join('')+'</section>'+
      '<h2>事项跟进</h2><section class="panel">'+line('正在跟进 1 件事','另有 1 件仅记录，1 件已完成。发现队列和跟进队列分别统计。','查看事项','tab:1')+'</section>'
  }else{
    body='<h2>执行与验收</h2><section class="panel">'+line(works[1][0],'验收通过 · 生产下载接口返回 1.1.13 与 Build 32，事项已静默归档。','查看依据','msg:10')+
    line(works[2][0],'等待反馈 · Jenkins 测试环境构建通过，仍需核对网关日志。','查看事项','work:2')+'</section><h2>未派工</h2><section class="panel">'+line(works[0][0],'仅记录 · 已保存调研边界和设备版本。','查看事项','work:0')+'</section>'
  }
  $('view').innerHTML='<div class="section">'+body+'</div>'
}
function focusMessage(id){
  $('search').value='';$('source').selectedIndex=0;$('period').selectedIndex=id===17?2:0
  active=id;filter=0;go(0,true)
  document.querySelector('.row[aria-current]')?.scrollIntoView({block:'nearest'})
}
function change(r,next,reason,manual=true){
  undo={id:r.id,row:r.slice(),last:history[r.id]}
  history[r.id]={manual,from:labels[r[5]]+(title(r)?' · '+title(r):'')}
  Object.assign(r,{5:next===-1?5:next===-2?2:4,6:next<0?null:next,7:reason})
  focusMessage(r.id);tell('示例已更新，可撤销')
}
document.addEventListener('click',e=>{
  const button=e.target.closest('[data-do]')
  if(!button)return
  const [doWhat,value]=button.dataset.do.split(':'),n=Number(value)
  const r=rows.find(x=>x.id===active)
  switch(doWhat){
    case 'tab': go(n);break
    case 'fold': folded=!folded;render();break
    case 'filter':
      if(tab){$('source').selectedIndex=$('period').selectedIndex=0;$('search').value=''}
      filter=n;go(0);break
    case 'source':$('source').selectedIndex=n;$('period').selectedIndex=0;$('search').value='';filter=0;go(0);break
    case 'clear':$('source').selectedIndex=$('period').selectedIndex=filter=0;$('search').value='';go(0);break
    case 'row':active=n;go(0,true);break
    case 'work':selection=n;go(1,true);break
    case 'msg':focusMessage(n);break
    case 'back':go(tab);break
    case 'close':
      document.body.classList.remove('reading')
      document.querySelector('.split').classList.add('full');break
    case 'edit':
      $('modal').innerHTML=`<h2 id="modalTitle">订正消息归属</h2><p>${r[4]}</p>
      <select id="choose" aria-label="改归到">${works.map((w,i)=>`<option value="${i}" ${r[6]===i?'selected':''}>${w[0]}</option>`).join('')}
      <option value="-2" ${r[5]===2?'selected':''}>等待更多上下文</option><option value="-1" ${r[5]===5?'selected':''}>忽略这条消息</option></select>
      <p>只修改示例中的消息关联，不自动派工或变更验收结果。</p>
      <div class="actions">${act('cancel','取消','btn')}${act('confirm','确认订正','btn primary')}</div>`
      $('modal').showModal();break
    case 'cancel':$('modal').close();break
    case 'confirm':{
      const choice=Number($('choose').value)
      $('modal').close()
      if(choice===r[6]||choice===-1&&r[5]===5||choice===-2&&r[5]===2){tell('归属未变化');break}
      change(r,choice,choice<0?'你调整了这条消息的处理方式。':'你已确认这条消息所属的事项。');break
    }
    case 'undo':
      r.splice(0,r.length,...undo.row);history[r.id]=undo.last;undo=null;focusMessage(r.id);tell('已恢复原判断');break
    case 'supplement':
      if(r.id!==2){tell('此示例没有新的引用');break}
      change(r,2,'陈晨补充引用了编号 M-218 的超时记录，已找到唯一对应事项。',false)
      r[8]=[9];r[9]='新的引用消除了两个候选事项之间的歧义。';render();break
    case 'retry':
      change(r,-2,r.id===15?'重试成功，缺少发布项目和具体版本，等待后续消息。':'缺少首次打开的页面名称，等待后续消息。',false);break
  }
})
for(const name of ['search','period','source'])$(name).oninput=()=>{filter=0;go(0)}
$('brand').innerHTML=mateSVG('idle',24)+'SuperAgent'
$('reset').onclick=reset
reset()
