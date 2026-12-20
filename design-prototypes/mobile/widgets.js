const scenarios={now:'当前',more:'5 件',next:'有进展',done:'已处理',offline:'离线',empty:'无事项'}
let theme='dark',stack=[]
const mark=(state='idle')=>mateSVG(state,22)
const heading=()=>offline()?'离线 · 10:26 的记录':(scene==='more'?'10:26':time())+' 更新'
function brief(items){
 const m=items[0]
 const lead=!m?'暂无跟进事项':m.stage==='need'?'视频已切好，<em>等你定修复范围</em>':m.id===0?'弹窗已修改，正在复测': '扫码下载只剩一款机型待测'
 function group(stage){
   const part=items.filter(x=>x.stage===stage)
   const pick=part.find(x=>x!==m)||part[0]
   return btn('group:'+stage,icon(stages[stage][1])+'<span><b>'+part.length+' 件'+stages[stage][0]+'</b><small>'+(pick?.title||'暂无事项')+'</small></span>',stage)
 }
 return '<article class="brief">'+btn('group:all',mark(!m?'idle':m.stage==='need'?'wants':'working')+'今日简报<time>'+heading()+'</time>','cap')+
 btn(m?'open:'+m.id:'group:all',lead,'lead')+'<div class="strip">'+group('work')+group('wait')+'</div></article>'
}
function row(m){
 return btn('open:'+m.id,'<i></i><span><b>'+m.title+'</b><time>'+m.at+'</time><small>'+m.brief+'</small></span>','task '+m.stage)
}
function board(items){
 return '<article class="board n'+items.length+'">'+btn('group:all',mark()+'事项看板<time>'+heading()+'</time>','cap')+
 '<div class="tasks">'+(items.slice(0,4).map(row).join('')||'<div class="rest">'+mateSVG('idle',38)+'<b>手上没有待跟进的事</b>有新进展时，我会放在这里。</div>')+'</div>'+
 '<div class="base">'+btn('group:all','全部 '+items.length+' 件　›')+
 (items.some(x=>x.stage==='need')?btn('group:need','1 件需要你　›','need'):'')+'</div></article>'
}
function pop(items){
 const [key,id]=stack.at(-1).split(':')
 const m=items.find(x=>x.id===Number(id))
 const group=items.filter(x=>id==='all'||x.stage===id)
 return '<div class="pane"><div class="bar">'+btn('back','‹','back','返回')+(key==='open'?'事项详情':stages[id]?.[0]||'全部事项')+btn('home',mark(),'','回到桌面')+'</div><div class="scroll">'+
 (key==='open'?
 '<div class="'+m.stage+' status">'+icon(stages[m.stage][1])+stages[m.stage][0]+'<time>'+heading()+'</time></div><h2>'+m.title+'</h2><p>'+m.summary+'</p><div class="next '+m.stage+'"><b>'+(m.stage==='need'?'等你在电脑上决定':'下一步')+'</b><p>'+m.next+'</p></div><h3>进展时间线</h3>'+m.events.map(([at,t,who],i)=>'<div class="event"><time>'+at+'</time>'+(who||(i===m.events.length-1?srcChip('dingtalk',m.group,m.person):'SuperAgent'))+'<p>'+t+'</p></div>').join(''):
 '<div class="status">共 '+group.length+' 件<time>'+heading()+'</time></div>'+group.map(row).join('')+(group.length?'':'<p>暂无事项</p>'))+'</div>'+btn('home','返回桌面','return')+'</div>'
}
function render(){
 const items=snapshot()
 if(scene==='more')items.push({id:4,stage:'wait',title:'商户对账差异',brief:'已发出差异清单，等财务复核',at:'09:41',summary:'已找出两笔退款的入账时间差异，清单已交给财务。',next:'等财务核对退款入账日期。',group:'结算群',person:'小陈',events:[['09:41','已把两笔退款的记录发给财务。'],['09:21','日结金额与退款报表不一致。']]})
 document.querySelector('h1').innerHTML=mark()+'Mate <span>桌面组件</span>'
 document.querySelector('nav').innerHTML=Object.entries(scenarios).map(([k,t])=>btn('scene:'+k,t,k===scene?'on':'')).join('')
 document.querySelector('main').innerHTML=['dark','light'].map(t=>'<section class="'+t+(theme===t?' chosen':'')+'">'+btn('theme:'+(t==='dark'?'light':'dark'),t==='dark'?'深色':'浅色','mode')+
 '<div class="screen"><div class="sys">'+(offline()?'11:08':scene==='more'?'10:26':time())+'<span>'+(offline()?'离线':'5G')+' ▰</span></div>'+
 (stack.length?pop(items):'<div class="widgets">'+brief(items)+'<label>Mate 简报</label>'+board(items)+'<label>Mate 事项看板</label></div><div class="dock">'+['dingtalk','calendar','doc','dnd'].map(id=>'<span>'+icon(id)+'</span>').join('')+'</div>')+'</div></section>').join('')
}
document.addEventListener('click',e=>{
 const a=e.target.closest('[data-do]')?.dataset.do
 if(!a)return
 const [key,value]=a.split(':')
 if(key==='theme')theme=value
 else if(key==='scene'){scene=value;stack=[]}
 else if(key==='home')stack=[]
 else if(key==='back')stack.pop()
 else stack.push(a)
 render()
})
document.addEventListener('keydown',e=>{if(e.key==='Escape'){stack.pop();render()}})
render()
