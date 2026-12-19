/* 面板重排原型:首页、事项、事项详情、消息、设置。按「事项统一模型」组织,回放评估见 ../eval/。 */
const P = window.PANEL
const view = document.getElementById('view')
const layer = document.getElementById('layer')
const esc = value => String(value ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

/* 事项状态:互斥、覆盖全部,每个都说明在等谁、要什么。 */
const STATES = {
  countdown: { label: '先说后做', tone: 'warn', group: 'you', wait: '你可以拦' },
  answer: { label: '待回答', tone: 'warn', group: 'you', wait: '等你回答' },
  review: { label: '待验收', tone: 'warn', group: 'you', wait: '等你验收' },
  acceptance_failed: { label: '验收未通过', tone: 'fail', group: 'you', wait: '等你确认或补证' },
  blocked: { label: '受阻', tone: 'warn', group: 'you', wait: '等你帮一把' },
  failed: { label: '执行失败', tone: 'fail', group: 'you', wait: '等你处理' },
  working: { label: '在做', tone: '', group: 'working', wait: 'Codex 在做' },
  waiting: { label: '在等别人', tone: '', group: 'waiting', wait: '等别人或外部变化' },
  others: { label: '别人在做', tone: 'line', group: 'watch', wait: '只留意，不动手' },
  done: { label: '已结束', tone: '', group: 'done', wait: '' },
}
const GROUPS = [['active', '进行中'], ['you', '要你'], ['working', '在做'], ['waiting', '在等别人'], ['watch', '在留意'], ['done', '已结束']]
const tag = state => `<span class="tag ${STATES[state].tone}">${esc(STATES[state].label)}</span>`
const sources = w => w.sources.map(s => `${esc(s.icon)} · ${esc(s.where)} · ${esc(s.who)}`).join('　')
const state = { tab: 'home', id: null, group: 'active', result: 'all', settings: 'source' }

function go(next) {
  layer.innerHTML = ''; Object.assign(state, next)
  const hash = state.tab === 'work' ? `work/${state.id}` : state.tab
  if (location.hash.slice(1) !== hash) history.replaceState(null, '', `#${hash}`)
  document.querySelectorAll('[data-tab]').forEach(a => a.classList.toggle('on', a.dataset.tab === (state.tab === 'work' ? 'works' : state.tab)))
  view.innerHTML = { home, works, work, messages, collection, settings }[state.tab](); window.scrollTo(0, 0)
}

function workRow(w) {
  const s = STATES[w.state]
  const actions = w.state === 'countdown' ? '<button class="btn sm primary">等等</button>'
    : w.state === 'review' ? '<button class="btn sm primary">完成验收</button><button class="btn sm">打开 Codex</button>'
    : w.state === 'acceptance_failed' ? '<button class="btn sm">人工确认完成</button><button class="btn sm">让 Codex 补证</button>'
    : w.state === 'answer' ? '<button class="btn sm primary">回答</button>' : ''
  return `<li class="item ${s.group === 'you' ? (s.tone === 'fail' ? 'fail' : 'attn') : ''}">
    <div><span class="title" data-work="${w.id}">${esc(w.title)}</span> ${tag(w.state)}</div>
    <div class="actions">${actions}</div>
    <div class="meta"><span>${sources(w)}</span>${w.chats[0] ? `<span>Codex · ${esc(w.chats[0].title)}</span>` : ''}<span>${esc(w.at)}</span></div>
    ${w.step ? `<div class="step"><span class="clock">${Math.floor(w.step.left / 60)}:${String(w.step.left % 60).padStart(2, '0')}</span>${esc(w.step.quote)}。之后我${esc(w.step.text)}。</div>`
      : `<div class="next">${esc(w.summary ?? (w.next ? `${s.wait ? s.wait + '：' : ''}${w.next}` : s.wait))}</div>`}
  </li>`
}

/* 首页:只回答「现在要不要我」。健康时不占地方,出问题才出现。 */
function home() {
  const you = P.works.filter(w => STATES[w.state].group === 'you')
  const counting = you.filter(w => w.state === 'countdown'), rest = you.filter(w => w.state !== 'countdown')
  const g = P.evalGate
  return `
    <div class="spread"><div><h1>现在要你的</h1><p class="lead">先说后做的可以拦；待回答、待验收、受阻的等你处理。没有要你的时候，这里只剩一行。</p></div></div>
    ${g.fail ? `<div class="banner error" style="margin-top:16px"><span class="grow">回放评估：<span class="mono">${esc(g.code)}</span> 有 ${g.fail} 项未通过，不能上线。</span><a class="btn sm" href="../eval/index.html">看结果</a></div>` : ''}
    ${counting.length ? `<div class="section"><div class="spread"><h2>马上要做<span class="count">${counting.length}</span></h2><span class="caption">倒计时结束就发给 Codex，点「等等」拦下</span></div>
      <div class="card"><ul class="list">${counting.map(workRow).join('')}</ul></div></div>` : ''}
    <div class="section"><div class="spread"><h2>等你处理<span class="count">${rest.length}</span></h2></div>
      <div class="card"><ul class="list">${rest.map(workRow).join('') || '<li class="quiet-line">没有等你处理的。</li>'}</ul></div></div>
    <div class="section"><div class="card"><div class="stat-line">
      <span>在做<b>${P.works.filter(w => w.state === 'working').length}</b></span>
      <span>在等别人<b>${P.works.filter(w => w.state === 'waiting').length}</b></span>
      <span>在留意<b>${P.works.filter(w => w.state === 'others').length}</b></span>
      <span class="muted">今天收到 ${P.flow.received} 条消息：归入事项 ${P.flow.attached}，新事项 ${P.flow.created}，没找你 ${P.flow.ignored}${P.flow.failed ? `，<a data-tab-go="messages">${P.flow.failed} 条没判出来</a>` : ''}</span>
      <span style="flex:1"></span><a data-tab-go="works">全部事项</a>
    </div></div></div>`
}

/* 事项:一件事一行。工单、事项、你自己的 Codex 会话都在这里。 */
function works() {
  const pick = w => state.group === 'active' ? STATES[w.state].group !== 'done' : STATES[w.state].group === state.group
  const list = P.works.filter(pick)
  return `
    <div class="spread"><div><h1>事项</h1><p class="lead">一件事一个事项，挂着它的钉钉对话、Codex 会话和授权。<span class="help" title="工单就是有 Codex 会话、有授权的事项。">?</span></p></div>
      <div class="row"><span class="caption">Codex 执行中 1 / 3，排队 0</span><button class="btn sm">暂停处理</button></div></div>
    <div class="filters">${GROUPS.map(([id, label]) => {
      const n = P.works.filter(w => id === 'active' ? STATES[w.state].group !== 'done' : STATES[w.state].group === id).length
      return `<span class="choice ${state.group === id ? 'on' : ''}" data-group="${id}">${label} ${n}</span>`
    }).join('')}</div>
    <div class="card"><ul class="list">${list.map(workRow).join('') || '<li class="quiet-line">没有。</li>'}</ul></div>`
}

/* 事项详情:左边是这件事的完整经过,右边是它的事实和为什么能做。 */
function work() {
  const w = P.works.find(x => x.id === state.id)
  const kind = { new: ['line', '新事项'], start: ['line', '开工'], record: ['', '只记下'], link: ['line', '关联会话'], step: ['warn', '先说后做'],
    ask: ['warn', '问你'], review: ['warn', '待验收'] }
  const events = w.timeline.map(e => `<div class="ev ${e.k}">
    <div class="mono muted">${esc(e.t)}</div>
    <div><div class="who">${e.k === 'codex' ? `Codex · ${esc(e.chat)} · ${esc(e.who)}发起` : `钉钉 · ${esc(e.who)}`}${e.card ? ' <span class="tag dash">机器人卡片</span>' : ''}</div>
      <div>${esc(e.text)}</div>${e.reply ? `<div class="reply">${esc(e.reply)}</div>` : ''}
      ${e.dsh ? `<div class="dsh"><span class="tag ${kind[e.dsh.kind][0]}">DSH · ${kind[e.dsh.kind][1]}</span><span>${esc(e.dsh.text)}</span>${e.dsh.end ? `<span class="end">· ${esc(e.dsh.end)}</span>` : ''}</div>` : ''}
      ${e.dsh ? `<div class="row wrong" style="margin-top:4px"><button class="btn ghost sm" data-wrong>判错了，加入评估集</button></div>` : ''}
    </div></div>`).join('')
  return `
    <span class="back" data-tab-go="works">← 事项</span>
    <div class="spread"><div><h1>${esc(w.title)} ${tag(w.state)}</h1><p class="lead">${esc(STATES[w.state].wait)}${w.next ? `：${esc(w.next)}` : ''}</p></div>
      <div class="row">${w.state === 'countdown' ? '<button class="btn primary">等等</button>' : ''}${w.chats[0] ? '<button class="btn">打开 Codex</button>' : ''}<button class="btn">不用跟了</button></div></div>
    ${w.step ? `<div class="step" style="margin-top:12px"><span class="clock">1:42</span>${esc(w.step.quote)}。之后我${esc(w.step.text)}。不用回我，要拦就点等等。</div>` : ''}
    <div class="side" style="margin-top:16px">
      <div class="card"><div class="card-head"><h3>经过</h3></div><div class="flow">${events || '<div class="quiet-line">原型里只画了前两个事项的经过。</div>'}</div></div>
      <div class="card"><div class="card-body"><dl class="kv facts">
        <dt>来源</dt><dd>${w.sources.map(s => `${esc(s.icon)} · ${esc(s.where)} · ${esc(s.who)}`).join('<br>')}</dd>
        <dt>Codex 会话</dt><dd>${w.chats.length ? w.chats.map(c => `${esc(c.title)}<div class="caption">${esc(c.who)} · <span class="mono">${esc(c.id)}</span></div>`).join('') : '<span class="muted">还没有</span>'}</dd>
        <dt>谁的事</dt><dd>${esc(w.owner)}</dd>
        <dt>为什么能做</dt><dd class="why-box">${esc(w.mandate)}<div class="caption">明确请求直接开工；DSH 自己判断出的一步先说后做；合并、发布只提醒。</div></dd>
      </dl></div></div>
    </div>`
}

/* 消息:每条进来的消息和 DSH 怎么处理它。取代原来的来源、触发、评估三页。 */
function messages() {
  const results = { all: '全部', new: '新事项', attach: '归入事项', ignore: '没找你', failed: '没判出来' }
  const list = P.messages.filter(m => state.result === 'all' || m.result === state.result).sort((a, b) => b.t.localeCompare(a.t))
  const work = id => P.works.find(w => w.id === id)
  return `
    <div class="spread"><div><h1>消息</h1><p class="lead">进来的每条消息，以及 DSH 把它归到了哪件事、为什么。</p></div>
      <div class="row"><span class="caption">钉钉监听中</span><button class="btn sm">来源设置</button></div></div>
    ${P.flow.filtered ? `<div class="banner warn" style="margin-top:12px"><span class="grow">${P.flow.filtered} 条消息因为会话不在监听范围内被过滤。</span><button class="btn sm">查看</button></div>` : ''}
    <div class="filters">${Object.entries(results).map(([id, label]) => `<span class="choice ${state.result === id ? 'on' : ''}" data-result="${id}">${label}</span>`).join('')}</div>
    <div class="card"><table><thead><tr><th style="width:80px">时间</th><th>消息</th><th>处理</th><th></th></tr></thead><tbody>
      ${list.map(m => `<tr><td class="mono">${esc(m.t)}</td>
        <td><div>${esc(m.text)}${m.card ? ' <span class="tag dash">机器人卡片</span>' : ''}</div><div class="caption">钉钉 · ${esc(m.where)} · ${esc(m.from)}</div></td>
        <td>${m.result === 'failed' ? '<span class="tag fail">没判出来</span>' : m.result === 'ignore' ? '<span class="tag">没找你</span>' : `<span class="tag line">${m.result === 'new' ? '新事项' : '归入'}</span> <a class="title" data-work="${m.work}">${esc(work(m.work).title)}</a>`}
          <div class="caption">${esc(m.why)}</div></td>
        <td style="white-space:nowrap">${m.result === 'failed' ? '<button class="btn sm">再判一次</button>' : '<button class="btn ghost sm" data-wrong>判错了</button>'}</td></tr>`).join('')}
    </tbody></table></div>`
}

/* 设置:分组不变,只是排在左侧。 */
function settings() {
  const groups = { source: '来源', judge: '判断', execution: '执行', connection: '连接', prompts: '提示词', deployment: '部署' }
  const body = {
    source: '钉钉账号、监听范围、机器人名单。',
    judge: '团队规则、评估模型和超时。先说后做的倒计时（2 分钟）和每个事项每天的上限在这里调。',
    execution: '并发、禁止的命令、暂停处理和保存历史。',
    connection: 'Codex Desktop 连接方式、授权目录、被事项占用的 Codex 会话。',
    prompts: '团队段落、内置部分和技能。',
    deployment: '启动问题、状态目录和机器限制。',
  }
  return `<h1>设置</h1><p class="lead">分组和现在一样，改成左侧导航。</p><div style="height:16px"></div>
    <div class="settings-grid"><nav class="settings-nav">${Object.entries(groups).map(([id, label]) => `<a class="${state.settings === id ? 'on' : ''}" data-settings="${id}">${label}</a>`).join('')}</nav>
      <div class="card"><div class="card-head"><h3>${groups[state.settings]}</h3></div><div class="card-body"><p class="muted">${body[state.settings]}</p></div></div></div>`
}

document.addEventListener('click', event => {
  const el = event.target.closest('[data-tab],[data-tab-go],[data-work],[data-group],[data-result],[data-settings],[data-wrong],[data-close]')
  if (!el) return
  if (el.dataset.tab) go({ tab: el.dataset.tab })
  else if (el.dataset.tabGo) go({ tab: el.dataset.tabGo })
  else if (el.dataset.work) go({ tab: 'work', id: el.dataset.work })
  else if (el.dataset.group) go({ group: el.dataset.group })
  else if (el.dataset.result) go({ result: el.dataset.result })
  else if (el.dataset.settings) go({ settings: el.dataset.settings })
  else if (el.dataset.close !== undefined) layer.innerHTML = ''
  else if (el.dataset.wrong !== undefined) layer.innerHTML = `<div class="dialog"><div class="card-head"><h3>加入评估集</h3><button class="btn ghost" data-close>关闭</button></div>
    <div class="card-body"><p>取这条消息前一小时到后十分钟的对话和相关 Codex 会话，建成回放案例。下一步在时间线上写正确结论。</p></div>
    <div class="foot"><button class="btn" data-close>取消</button><a class="btn primary" href="../eval/index.html#case/zhongzhuan">建案例</a></div></div>`
})
const [route, id] = location.hash.slice(1).split('/')
go(route === 'work' && P.works.some(w => w.id === id) ? { tab: 'work', id } : ['works', 'messages', 'collection', 'settings'].includes(route) ? { tab: route } : { tab: 'home' })
