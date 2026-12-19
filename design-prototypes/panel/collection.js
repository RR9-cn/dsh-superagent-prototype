// 本地演示，所有来源和时间均为样例。无网络请求。
const collection = (() => {
  const sources = [
    ['钉钉','实时监听','15:59:58',1248,38,'群聊、单聊、@ 我','三路实时监听正常。每 5 分钟按消息 ID 核对历史。','消息'],
    ['Codex','本机日志','15:59:51',186,4,'12 个授权工作区','每 15 秒检查会话日志。已读到最后一条完整记录。','对话与轮次'],
    ['SuperAgent','本地记录','16:00:00',94,0,'判断、派工、回执及验收','随本地事务记录。自身通知不会再次触发请求。','行为记录'],
    ['Jenkins','定时轮询','15:59:32',36,2,'18 个任务 · 2 个构建中','运行中每 30 秒核对。构建结果与钉钉通知分别保留。','构建变化']
  ]
  const logs = [
    [0,'15:59:58','实时接收','群聊与 @ 流命中同一条消息，合并为 1 条。'],
    [1,'15:59:51','增量读取','3 个会话新增 8 条记录，读取进度已保存。'],
    [3,'15:59:32','轮询完成','检查 2 个运行中的构建，1 个状态发生变化。'],
    [2,'15:58:12','写入完成','已记录工单的执行报告和验收结果。'],
    [0,'15:55:00','等待补读','09:12–09:26 的历史请求超时，实时接收正常。'],
    [3,'15:45:00','补读完成','补回 2 条构建变化，未触发新构建。'],
    [1,'15:21:06','补读完成','重启后从上次位置恢复，补回 4 条记录。'],
    [0,'14:50:00','补读完成','对照单聊和群聊历史，补回 38 条消息。'],
    [0,'09:26:00','恢复监听','三路监听重新连接，开始核对中断时段。'],
    [0,'09:12:00','监听中断','连接断开，已记下最后一次成功接收的位置。']
  ]
  let selected = -1, filter = -1, start = 0, mode = 'gap', checked = false, repairTime='16:00:04'
  const number = n => n.toLocaleString('en-US')
  const repaired = () => mode === 'ok'
  function render() {
    const ok = repaired(), busy = mode === 'running'
    const fixedTime = repairTime
    const summary = [['接入来源','4 / 4'],['新增记录',number(ok?1576:1564)],['其中补回',ok?56:44],['待核对时段',ok?'0 段':'1 段']]
    const rows = sources.map(([name,method,last,count,back,scope,note,unit],i)=>{
      const extra = !i && ok ? 12 : 0
      const open = selected===i
      const bars = Array.from({length:48},(_,k)=>{
        const gap = !i && k===34
        const fixed = (gap && ok) || (!i && k===45) || (i===1 && k===46) || (i===3 && k===47)
        const time = String((16+Math.floor(k/2))%24).padStart(2,'0')+ (k%2?':30':':00')
        return '<i class="'+(fixed?'fixed':gap?'gap':'')+'" title="'+time+' · '+(fixed?'已补回':gap?'含待核对时段':'正常')+'"></i>'
      }).join('')
      return `<button type="button" class="cx-grid cx-source" data-src="${i}" aria-expanded="${open}">
        <span><b>${name}</b><small>${method}</small></span>
        <span class="cx-health"><i></i>${['监听中','读取中','运行中','轮询中'][i]}</span>
        <span class="cx-strip" aria-label="${!i&&!ok?'09:12 至 09:26 待核对':'无已知缺口'}">${bars}</span>
        <span class="cx-n">${number(count+extra)}</span><span class="cx-n">${back+extra}</span>
        <span class="cx-n">${checked?'16:00:08':last}</span><span class="cx-arrow">${open?'−':'+'}</span></button>
        ${open?`<div class="cx-info"><b>${scope}</b><p>${note}</p><p>已收录 ${number(count+extra)} 条${unit}，其中补回 ${back+extra} 条。${!i&&!ok?'09:12–09:26 尚未核对，缺失条数未知。':'当前没有待核对时段。'}</p><button class="btn ghost" data-only="${i}">只看${name}日志 ↓</button></div>`:''}`
    }).join('')
    const events = [...logs]
    if(ok) events.unshift([0,fixedTime,'补读完成','核对 09:12–09:26，新增 12 条，跳过 5 条重复消息。'])
    if(checked) events.unshift([-1,'16:00:08','检查完成','4 个来源均已连接。连接检查不改变历史补读进度。'])
    events.sort((a,b)=>b[1].localeCompare(a[1]))
    const shown = events.filter(e=>filter===-1||e[0]===filter)
    return `<div class="cx">
      <div class="cx-head"><h1>采集状态</h1><span class="cx-demo">模拟数据</span><span class="cx-updated">12 月 16 日 ${[ok?fixedTime:'16:00:00',checked?'16:00:08':'16:00:00'].sort().at(-1)} · 近 24 小时</span><button class="btn" data-cx="check" ${busy||checked?'disabled':''}>${checked?'4 个来源均在线':'检查连接'}</button></div>
      <div class="cx-summary">${summary.map(([k,v],i)=>`<div><small>${k}</small><strong class="${i===3&&!ok?'cx-warn':''}">${v}</strong></div>`).join('')}</div>
      <div class="cx-call ${ok?'solved':''}" role="status"><div><b>${ok?'钉钉已补回 12 条消息':busy?'正在补读钉钉消息…':'钉钉已恢复监听，14 分钟的历史消息待核对'}</b>
      <p>今天 09:12–09:26 · ${ok?'跳过 5 条重复消息，未触发新工单。':busy?'正在按消息 ID 去重，实时接收不受影响。':'上次补读超时，16:05 自动重试。无需手动处理。'}</p></div>
      <button class="btn" data-cx="${ok?'reset':'retry'}" ${busy?'disabled':''}>${ok?'重置演示':busy?'补读中…':'立即补读'}</button></div>
      <div class="cx-head"><h2>来源与覆盖情况</h2><div class="cx-key"><span>正常</span><span>已补回</span><span>待核对</span></div></div>
      <div class="cx-table"><div class="cx-grid cx-label"><span>来源</span><span>当前状态</span><span class="cx-scale"><span>昨天 16:00</span><span>00:00</span><span>08:00</span><span>现在</span></span><span>新增</span><span>补回</span><span>最近检查</span><span></span></div>${rows}</div>
      <p class="cx-caption">每格 30 分钟，显示采集覆盖情况。新增按来源去重，包含补回记录。点击来源查看详情。</p>
      <div class="cx-head" id="cx-log"><h2>采集日志</h2><select aria-label="筛选来源"><option value="-1">全部来源</option>${sources.map(([n],i)=>`<option value="${i}" ${filter===i?'selected':''}>${n}</option>`).join('')}</select></div>
      <div class="cx-log">${shown.slice(start,start+5).map(([i,t,k,msg])=>`<div><time>${t}</time><b>${sources[i]?.[0]??'全部来源'}</b><span class="${['等待补读','监听中断'].includes(k)?'cx-warn':''}">${k}</span><p>${msg}</p></div>`).join('')}</div>
      <div class="cx-foot"><small>共 ${shown.length} 条 · 第 ${start/5+1} / ${Math.ceil(shown.length/5)} 页</small><button class="btn sm" data-cx="prev" ${!start?'disabled':''}>上一页</button><button class="btn sm" data-cx="next" ${start+5>=shown.length?'disabled':''}>下一页</button></div>
    </div>`
  }
  function refresh(focus) {
    if(!document.querySelector('.cx')) return
    view.innerHTML = render()
    if(focus) view.querySelector(focus)?.focus({preventScroll:true})
  }
  document.addEventListener('change',e=>{
    if(!e.target.matches('.cx select')) return
    filter=Number(e.target.value); start=0;refresh('.cx select')
  })
  document.addEventListener('click',e=>{
    const el=e.target.closest('.cx button')
    if(!el) return
    const {src,only,cx}=el.dataset
    if(src!==undefined) selected=selected===+src?-1:+src
    if(only!==undefined){filter=+only;start=0}
    if(cx==='next') start+=5
    if(cx==='prev') start-=5
    if(cx==='reset'){mode='gap';checked=false;start=0;filter=-1;selected=-1}
    if(cx==='check'){checked=true;start=0;filter=-1}
    if(cx==='retry'){
      mode='running';repairTime=checked?'16:00:12':'16:00:04'
      setTimeout(()=>{mode='ok';filter=-1;start=0;refresh('[data-cx=reset]')},1100)
    }
    refresh(src!==undefined?'[data-src="'+src+'"]':only!==undefined?'.cx select':'[data-cx="'+cx+'"]')
    if(only!==undefined) document.getElementById('cx-log').scrollIntoView({block:'start'})
  })
  return render
})()
