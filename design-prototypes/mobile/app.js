const main=document.querySelector('main')
let size=3,page=0,selected=0,offset=0,filter="all",origin=0
const sync=()=>btn('sync',offline()?'离线 · '+time():'核验 '+time()+'　↻','sync','刷新服务器快照')
const badge=m=>`<span class="row ${m.stage}">${icon(stages[m.stage][1])}${stages[m.stage][0]}</span>`
const empty=()=>`<div class="empty">${mateSVG('idle',36)}<b>暂时没有跟进中的事项</b><small>电脑上有新进展时，这里会更新。</small></div>`
function home(items){
  const need=items.filter(x=>x.stage==='need').length
  const visible=items.slice(offset,offset+size)
  return `<div class="clock">${offline()?'11:08':time()}</div><div class="date">12 月 20 日　星期日</div>
    <div class="widget ${size===1?'compact':''}">
      <div class="row between">${btn('list',mateSVG(need?'wants':items.length?'working':'idle',29)+'事项进展','head')}${sync()}</div>
      ${items.length?visible.map(m=>btn('widget:'+m.id,`<i class="dot ${m.stage}"></i><div><div class="row between"><b>${m.title}</b><time>${m.at}</time></div><p>${m.brief}</p></div>`,'entry')).join(''):empty()}
      <div class="row between foot">${btn('list',`全部 ${items.length} 件  ›`,'all')}${need?btn('need',''+need+' 件需要你','need'):''}
      ${items.length>size?btn('cycle',`${Math.floor(offset/size)+1} / ${Math.ceil(items.length/size)}　下一页 ›`,'cycle','切换组件事项'):''}</div>
    </div>
    <div class="dock" aria-hidden="true">${['dingtalk','calendar','doc','dnd'].map(x=>'<span>'+icon(x)+'</span>').join('')}</div>`
}
const topbar=(label,back)=>`<div class="bar">${btn(back,'‹','back','返回')}<b>${label}</b>${btn('home',mateSVG('idle',24),'','回到桌面')}</div>${offline()?'<div class="notice">手机离线 · 以下为 10:26 的记录</div>':''}`
function list(items){
  const shown=items.filter(m=>filter==='all'||filter===m.stage)
  return topbar('全部事项','home')+`<div class="scroll">
    <div class="row between"><h1>跟进中 <em>${items.length}</em></h1>${sync()}</div>
    <div class="filters">${['all','need','work','wait'].map(k=>btn('filter:'+k,(stages[k]?.[0]||'全部')+' '+items.filter(x=>k==='all'||k===x.stage).length,filter===k?'active':'')).join('')}</div>
    ${shown.map(m=>btn('item:'+m.id,`<div class="row between">${badge(m)}<time>${m.at}</time></div><strong>${m.title} <span>›</span></strong><p>${m.brief}</p>`,'item '+(selected===m.id?'current':''))).join('')||(items.length?'<div class="empty">没有符合条件的事项</div>':empty())}
    </div>`
}
function detail(m){
  const bar=topbar('事项详情',origin?'page:1':'home')
  if(!m)return bar+empty()
  return bar+`<div class="scroll">
    <div class="row between">${badge(m)}<time>今天 ${m.at} 更新</time></div>
    <h1>${m.title}</h1><p class="summary">${m.summary}</p>
    <div class="question ${m.stage}"><b>${m.stage==='need'?'等你在电脑上决定':'下一步'}</b><p>${m.next}</p></div>
    <h3>进展时间线</h3><div class="events">${m.events.map(([at,text,source],i)=>`<div class="event"><div class="source">${source||(i===m.events.length-1?srcChip('dingtalk',m.group,m.person):'SuperAgent')}<time>${at}</time></div><p>${text}</p></div>`).join('')}</div>
    </div><div class="bottom">${btn('list',icon('queue')+'查看全部事项','row')}<small>仅查看 · Mac 核验于 ${time()}</small></div>`
}
function render(){
  const items=snapshot()
  if(offset>=items.length)offset=0
  if(!items.some(m=>m.id===selected))selected=items[0]?.id
  const nav=(key,choices,current)=>document.querySelector('#'+key).innerHTML=choices.map(([v,t])=>btn(key+':'+v,t,current===v?'on':'')).join('')
  nav('sizes',[[3,'4 × 4'],[1,'4 × 2']],size)
  nav('scenes',[['now','当前'],['next','有进展'],['done','已处理'],['offline','离线'],['empty','无事项']],scene)
  main.innerHTML=['桌面组件','事项列表','进展详情'].map((n,i)=>`
    <section class="${i===page?'selected':''}">${btn('page:'+i,'<b>0'+(i+1)+'</b>'+n,'caption')}
    <div class="phone ${['home','list','detail'][i]}">
    <div class="status">${offline()?'11:08':time()}<div class="signal">${offline()?'离线':'5G <i></i>'}<b></b></div></div>
    ${[home(items),list(items),detail(items.find(x=>x.id===selected))][i]}</div></section>`).join('')
}
document.querySelector('#brand').innerHTML=mateSVG('idle',28)+'SuperAgent <span>Mate 　/　 事项进展</span>'
document.addEventListener('click',e=>{
  const b=e.target.closest('[data-do]');if(!b)return
  const [a,v]=b.dataset.do.split(':')
  switch(a){
    case 'page':page=+v;break
    case 'sizes':size=+v;offset=page=0;break
    case 'scenes':scene=v;offset=0;filter='all';selected=scene==='done'?1:0;break
    case 'sync':
      if(!['now','next'].includes(scene)){
        b.textContent=offline()?'离线 · 仍显示缓存':'没有新进展'
        clearTimeout(b.timer)
        b.timer=setTimeout(()=>b.outerHTML=sync(),1600)
        return
      }
      scene=scene==='now'?'next':'done';filter='all';offset=0;break
    case 'cycle':offset+=size;page=0;break
    case 'list':case 'need':page=1;if(a==='need')selected=snapshot()[0]?.id;filter=a==='need'?'need':'all';break
    case 'home':page=0;break
    case 'filter':filter=v;page=1;selected=snapshot().find(m=>v==='all'||v===m.stage)?.id??selected;break
    case 'item':case 'widget':selected=+v;page=2;origin=+(a==='item');if(!origin)filter='all';break
  }
  render()
})
render()
