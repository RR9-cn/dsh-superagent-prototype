/* 回放评估原型:评估集、案例时间线与预期、回放运行、结果对比、回放历史、从判断记录加案例。 */
const D = window.EVAL
const view = document.getElementById('view')
const layer = document.getElementById('layer')
const state = { view: 'cases', caseId: null, runId: null, filter: 'all', confirmed: new Set(), added: {} }

const esc = value => String(value ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
const kind = id => D.expectKinds[id] ?? { label: id, hint: '' }
const latest = () => D.runs[0]
const previous = () => D.runs[1]
const expectations = c => [...(c.whole ?? []), ...c.signals.flatMap(s => s.exp ?? []), ...(state.added[c.id] ?? [])]
const pending = e => !!e.pending && !state.confirmed.has(e.id)
const outcome = (run, c, e) => run?.results[c.id]?.[e.id] ?? ['none', '尚未回放']
const tally = (run, c) => {
  const list = expectations(c).map(e => outcome(run, c, e)[0])
  return { pass: list.filter(s => s === 'pass').length, fail: list.filter(s => s === 'fail').length, total: list.length }
}
const changes = (run, before, c) => expectations(c).flatMap(e => {
  const now = outcome(run, c, e)[0], then = outcome(before, c, e)[0]
  return now === then || then === 'none' ? [] : [{ e, now, then }]
})
const statusTag = s => s === 'pass' ? '<span class="tag pass">通过</span>' : s === 'fail' ? '<span class="tag fail">未通过</span>' : '<span class="tag">未回放</span>'
const bar = t => `<span class="bar"><i class="pass" style="width:${t.total ? t.pass / t.total * 100 : 0}%"></i><i class="fail" style="width:${t.total ? t.fail / t.total * 100 : 0}%"></i></span>`

function go(next) {
  layer.innerHTML = ''; Object.assign(state, next)
  const hash = state.view === 'case' ? `case/${state.caseId}` : state.view === 'run' ? `run/${state.runId}` : state.view
  if (location.hash.slice(1) !== hash) history.replaceState(null, '', `#${hash}`)
  render(); window.scrollTo(0, 0)
}
function close() { layer.innerHTML = '' }
function dialog(title, body, foot) {
  layer.innerHTML = `<div class="dialog" role="dialog" aria-label="${esc(title)}"><div class="card-head"><h3>${esc(title)}</h3>
    <button class="btn ghost" data-close>关闭</button></div><div class="card-body">${body}</div><div class="foot">${foot}</div></div>`
}

/* 评估集首页:能不能上线、待确认的预期、各案例最近一次结果。 */
function casesView() {
  const run = latest(), before = previous()
  const all = D.cases.map(c => ({ c, t: tally(run, c), d: changes(run, before, c), p: expectations(c).filter(pending).length }))
  const fail = all.reduce((n, x) => n + x.t.fail, 0), total = all.reduce((n, x) => n + x.t.total, 0)
  const regress = all.reduce((n, x) => n + x.d.filter(d => d.now === 'fail').length, 0)
  const fixed = all.reduce((n, x) => n + x.d.filter(d => d.now === 'pass').length, 0)
  const waiting = all.reduce((n, x) => n + x.p, 0)
  const rows = all.filter(x => state.filter === 'all' || (state.filter === 'fail' ? x.t.fail : x.p)).map(({ c, t, d, p }) => `
    <tr class="click" data-case="${c.id}">
      <td><div>${esc(c.title)}</div><div class="caption">${esc(c.sources.join(' · '))}</div></td>
      <td class="mono">${esc(c.window)}</td>
      <td>${c.counts.dingtalk} 条消息${c.counts.codex ? ` · ${c.counts.codex} 轮 Codex` : ''}${c.counts.missed ? `<div class="caption">${c.counts.missed} 条当时未进 DSH</div>` : ''}</td>
      <td><div class="row">${bar(t)}<span class="mono">${t.pass}/${t.total}</span></div></td>
      <td>${d.filter(x => x.now === 'fail').length ? `<span class="tag fail">回归 ${d.filter(x => x.now === 'fail').length}</span> ` : ''}${d.filter(x => x.now === 'pass').length ? `<span class="tag pass">新通过 ${d.filter(x => x.now === 'pass').length}</span>` : ''}${d.length ? '' : '<span class="muted">无变化</span>'}</td>
      <td>${p ? `<span class="tag warn">待确认 ${p}</span>` : ''}</td>
    </tr>`).join('')
  const gate = fail
    ? `<div class="banner error"><span class="grow"><b>${esc(run.code)} 有 ${fail} 项预期未通过，不能上线。</b> 日常 DSH 仍是 <span class="mono">${esc(D.version.deployed)}</span>。</span>
        <button class="btn sm" data-run="${run.id}">看结果</button></div>`
    : `<div class="banner ok"><span class="grow"><b>${esc(run.code)} 全部 ${total} 项通过，可以上线。</b></span></div>`
  return `
    <div class="spread"><div><h1>回放评估</h1><p class="lead">改完判断逻辑、提示词或归属规则后，用真实会话按时间重放，模型真实调用，钉钉和 Codex 的发送只记录不执行。<span class="help" title="评估集只存在本机，含同事消息，不进仓库。">?</span></p></div>
      <div class="row"><button class="btn" data-go="runs">回放历史</button><button class="btn" data-new>新建案例</button><button class="btn primary" data-start>回放全部</button></div></div>
    <div style="height:16px"></div>
    ${gate}
    ${waiting ? `<div class="banner warn"><span class="grow">${waiting} 条预期待你确认。没确认的预期照常判定，但不计入能否上线。</span><button class="btn sm" data-filter="pending">只看待确认</button></div>` : ''}
    <div class="card">
      <div class="card-head spread"><div class="row"><h3>评估集</h3><span class="caption">${D.cases.length} 个案例 · ${total} 项预期 · 最近一次 ${esc(run.at)}（${esc(run.code)}，对比 ${esc(before.code)}：回归 ${regress}，新通过 ${fixed}）</span></div>
        <div class="row">${['all', 'fail', 'pending'].map(f => `<span class="choice ${state.filter === f ? 'on' : ''}" data-filter="${f}">${{ all: '全部', fail: '有未通过', pending: '待确认' }[f]}</span>`).join('')}</div></div>
      <table><thead><tr><th>案例</th><th>时间窗</th><th>信号</th><th>最近一次</th><th>与上次比</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="6" class="muted">没有符合的案例。</td></tr>'}</tbody></table>
    </div>
    <p class="note">在「消息」或事项的经过里遇到判错的，点「判错了」，那段对话和正确结论会成为新案例。</p>`
}

/* 案例详情:时间线左边是信号,右边钉着这条消息上的预期和最近两次的结果。 */
function caseView() {
  const c = D.cases.find(x => x.id === state.caseId)
  const run = latest(), before = previous(), t = tally(run, c)
  const pin = e => {
    const [s, actual] = outcome(run, c, e), [was] = outcome(before, c, e)
    const k = kind(e.kind)
    return `<div class="pin ${pending(e) ? 'pending' : s === 'fail' ? 'fail' : ''}">
      <div class="row"><span class="tag line" title="${esc(k.hint)}">${esc(k.label)}${e.equals ? ` = ${e.equals}` : ''}${e.by ? ' · 最晚此时' : ''}</span>${statusTag(s)}
        ${was !== 'none' && was !== s ? `<span class="caption">上次${was === 'pass' ? '通过' : '未通过'}</span>` : ''}
        ${pending(e) ? '' : `<span style="flex:1"></span><button class="btn ghost sm" data-edit="${e.id}">改</button>`}</div>
      ${e.why ? `<div class="why">${esc(e.why)}</div>` : ''}
      ${actual ? `<div class="actual">实际：<b>${esc(actual)}</b></div>` : ''}
      ${pending(e) ? `<div class="actual">待你确认：${esc(e.pending)}</div><div class="row" style="margin-top:6px"><button class="btn sm" data-confirm="${e.id}">预期对</button><button class="btn sm" data-edit="${e.id}">改预期</button></div>`
        : ''}
    </div>`
  }
  const lines = c.signals.map((s, i) => `
    <div class="t">${esc(s.t)}</div>
    <div class="sig ${s.k === 'codex' ? 'codex' : ''}" data-row="${i}">
      <div class="who">${s.k === 'codex' ? `Codex · ${esc(s.by)}发起` : `钉钉 · ${esc(s.chat)}${s.from === s.chat ? '' : ` · ${esc(s.from)}`}`}${s.card ? '<span class="tag dash flag">机器人卡片</span>' : ''}${s.missed ? '<span class="tag warn flag">当时未进 DSH</span>' : ''}</div>
      <div>${esc(s.text)}</div>${s.reply ? `<div class="reply">${esc(s.reply)}</div>` : ''}
    </div>
    <div class="pins" data-row="${i}">${(s.exp ?? []).map(pin).join('')}${(state.added[c.id] ?? []).filter(e => e.at === i).map(pin).join('')}
      ${s.k === 'ding' ? `<span class="add-pin" data-add="${i}">＋ 在这条加预期</span>` : ''}</div>`).join('')
  return `
    <span class="back" data-go="cases">← 评估集</span>
    <div class="spread"><div><h1>${esc(c.title)}</h1><p class="lead">${esc(c.added)}</p></div>
      <div class="row"><button class="btn" data-refetch>重新抓取信号</button><button class="btn" data-delete>删除案例</button><button class="btn primary" data-start="${c.id}">只回放这个案例</button></div></div>
    <div style="height:16px"></div>
    <div class="card"><div class="card-body"><dl class="kv">
      <dt>时间窗</dt><dd class="mono">${esc(c.window)}</dd>
      <dt>来源</dt><dd>${c.sources.map(esc).join('<br>')}</dd>
      <dt>Codex 会话</dt><dd>${c.chats.length ? c.chats.map(x => `${esc(x.title)} <span class="caption">${esc(x.who)} · <span class="mono">${esc(x.id)}</span></span>`).join('<br>') : '<span class="muted">无</span>'}</dd>
      <dt>最近一次</dt><dd><div class="row">${bar(t)}<span class="mono">${t.pass}/${t.total}</span><span class="caption">${esc(run.at)} · ${esc(run.code)}</span></div></dd>
    </dl></div></div>
    ${c.whole?.length ? `<h2>整段的预期</h2><div class="pins" style="max-width:560px">${c.whole.map(pin).join('')}</div>` : ''}
    <h2>时间线 <span class="caption">按原始时间排列；悬停一条钉钉消息可以在它上面加预期</span></h2>
    <div class="card"><div class="timeline">
      <div class="head">时间</div><div class="head">信号</div><div class="head">预期与结果</div>${lines}
    </div></div>`
}

/* 回放结果:先列和上次相比变了的,再按案例列全部。 */
function runView() {
  const run = D.runs.find(r => r.id === state.runId), index = D.runs.indexOf(run), before = D.runs[index + 1]
  const changed = D.cases.flatMap(c => before ? changes(run, before, c).map(x => ({ c, ...x })) : [])
    .sort((a, b) => Number(b.now === 'fail') - Number(a.now === 'fail'))
  const failing = D.cases.flatMap(c => expectations(c).flatMap(e => outcome(run, c, e)[0] === 'fail' ? [{ c, e, actual: outcome(run, c, e)[1] }] : []))
  const all = D.cases.map(c => ({ c, t: tally(run, c) }))
  const pass = all.reduce((n, x) => n + x.t.pass, 0), total = all.reduce((n, x) => n + x.t.total, 0)
  const item = (c, e, extra) => `<tr class="click" data-case="${c.id}"><td>${esc(c.title)}</td><td><span class="tag line">${esc(kind(e.kind).label)}</span> <span class="muted">${esc(e.why ?? '')}</span></td><td>${extra}</td></tr>`
  return `
    <span class="back" data-go="runs">← 回放历史</span>
    <div class="spread"><div><h1>回放 ${esc(run.at)}</h1><p class="lead">代码 <span class="mono">${esc(run.code)}</span> · ${esc(run.prompt)} · ${esc(run.model)} · ${run.calls} 次模型调用 · ${run.minutes} 分钟</p></div>
      <button class="btn primary" data-start>再回放一次</button></div>
    <div style="height:16px"></div>
    <div class="banner ${pass === total ? 'ok' : 'error'}"><span class="grow"><b>${pass}/${total} 项通过。</b>${pass === total ? '可以上线。' : '有未通过的，不能上线。'}</span></div>
    ${before ? `<h2>与上次（${esc(before.code)}）相比</h2><div class="card"><table><thead><tr><th>案例</th><th>预期</th><th>变化</th></tr></thead><tbody>
      ${changed.length ? changed.map(x => item(x.c, x.e, x.now === 'fail' ? `<span class="tag fail">回归</span> ${esc(outcome(run, x.c, x.e)[1] ?? '')}` : '<span class="tag pass">新通过</span>')).join('') : '<tr><td colspan="3" class="muted">没有变化。</td></tr>'}
      </tbody></table></div>` : ''}
    <h2>未通过</h2><div class="card"><table><thead><tr><th>案例</th><th>预期</th><th>实际</th></tr></thead><tbody>
      ${failing.length ? failing.map(x => item(x.c, x.e, esc(x.actual ?? ''))).join('') : '<tr><td colspan="3" class="muted">全部通过。</td></tr>'}
    </tbody></table></div>
    <h2>各案例</h2><div class="card"><table><tbody>${all.map(({ c, t }) => `<tr class="click" data-case="${c.id}"><td>${esc(c.title)}</td><td><div class="row">${bar(t)}<span class="mono">${t.pass}/${t.total}</span></div></td></tr>`).join('')}</tbody></table></div>`
}

function runsView() {
  return `
    <span class="back" data-go="cases">← 评估集</span>
    <h1>回放历史</h1><p class="lead">每次回放记录代码版本、提示词、模型和调用次数，同时写入 Obsidian 变更记录。</p>
    <div style="height:16px"></div>
    <div class="card"><table><thead><tr><th>时间</th><th>代码</th><th>提示词</th><th>模型</th><th>通过</th><th>调用</th><th>耗时</th></tr></thead><tbody>
      ${D.runs.map(run => {
        const t = D.cases.reduce((a, c) => { const x = tally(run, c); return { pass: a.pass + x.pass, fail: a.fail + x.fail, total: a.total + x.total } }, { pass: 0, fail: 0, total: 0 })
        return `<tr class="click" data-run="${run.id}"><td class="mono">${esc(run.at)}</td><td class="mono">${esc(run.code)}${run.code === D.version.deployed ? ' <span class="tag">已上线</span>' : ''}</td><td>${esc(run.prompt)}</td><td>${esc(run.model)}</td>
          <td><div class="row">${bar(t)}<span class="mono">${t.pass}/${t.total}</span></div></td><td class="mono">${run.calls}</td><td class="mono">${run.minutes} 分钟</td></tr>`
      }).join('')}
    </tbody></table></div>`
}

/* 判断记录(现有页面的简化),只为展示「加入评估集」的入口。 */
function decisionsView() {
  return `<h1>判断记录</h1><p class="lead">每条消息的判断和理由。判错的可以直接加入评估集。</p><div style="height:16px"></div>
    <div class="card"><table><thead><tr><th>时间</th><th>消息</th><th>判断</th><th></th></tr></thead><tbody>
      ${D.decisions.map((d, i) => `<tr><td class="mono">${esc(d.at)}</td><td><div>${esc(d.text)}</div><div class="caption">${esc(d.from)}</div></td>
        <td><span class="tag line">${esc(d.kind)}</span>${d.ticket ? `<div class="caption">工单：${esc(d.ticket)}</div>` : ''}</td>
        <td>${d.inCase ? `<button class="btn ghost sm" data-case="${d.inCase}">已在评估集 · 查看</button>` : `<button class="btn sm" data-new="${i}">判错了，加入评估集</button>`}</td></tr>`).join('')}
    </tbody></table></div>`
}

function render() {
  document.querySelectorAll('.subtabs a').forEach(a => a.classList.toggle('on', (a.dataset.go === 'decisions') === (state.view === 'decisions')))
  view.innerHTML = { cases: casesView, case: caseView, run: runView, runs: runsView, decisions: decisionsView }[state.view]()
}

/* 回放:确认范围和代价,然后逐个案例跑,跑完进结果页。 */
function startRun(only) {
  const cases = only ? D.cases.filter(c => c.id === only) : D.cases
  const calls = cases.reduce((n, c) => n + Math.ceil(c.counts.dingtalk / 3) + 2, 0)
  dialog(only ? '回放这个案例' : '回放全部案例', `
    <dl class="kv"><dt>代码</dt><dd class="mono">${esc(D.version.code)}（工作区，未提交改动也算）</dd><dt>提示词</dt><dd>${esc(D.version.prompt)}</dd>
      <dt>模型</dt><dd>${esc(D.version.model)}<span class="caption">（与主会话一致）</span></dd><dt>案例</dt><dd>${cases.length} 个</dd><dt>预计调用</dt><dd>约 ${calls} 次模型调用</dd></dl>
    <p class="note">在日常库的只读副本上按原始时间逐条送入。钉钉发送、Codex 发送和建会话只记录「会发什么、发给谁」，不实际执行。</p>`,
    '<button class="btn" data-close>取消</button><button class="btn primary" data-go-run>开始回放</button>')
  layer.querySelector('[data-go-run]').onclick = () => {
    dialog('正在回放', `${cases.map(c => `<div style="margin-bottom:10px"><div class="spread"><span>${esc(c.title)}</span><span class="caption" data-p="${c.id}">等待</span></div>
      <div class="progress"><i data-b="${c.id}" style="width:0"></i></div></div>`).join('')}<p class="note">可以关掉这个窗口，回放在后台继续，完成后评估集首页会更新。</p>`,
      '<button class="btn" data-close>在后台继续</button>')
    let i = 0
    const tick = () => {
      const c = cases[i]
      if (!c) { close(); go({ view: 'run', runId: latest().id }); return }
      const b = layer.querySelector(`[data-b="${c.id}"]`), p = layer.querySelector(`[data-p="${c.id}"]`)
      if (b) { b.style.width = '100%'; p.textContent = `${Math.ceil(c.counts.dingtalk / 3) + 2} 次调用 · 完成` }
      i++; setTimeout(tick, 500)
    }
    setTimeout(tick, 300)
  }
}

/* 新建案例:从判断记录或手动选会话,确认抓到的信号,再去时间线上标预期。 */
function newCase(from) {
  const d = from !== undefined ? D.decisions[from] : undefined
  const steps = i => `<div class="steps">${['选来源', '确认信号', '标预期'].map((s, j) => `<span class="${i === j ? 'on' : ''}">${j + 1}. ${s}</span>`).join('<span>›</span>')}</div>`
  dialog('新建案例', `${steps(0)}
    ${d ? `<div class="banner"><span class="grow">来自判断记录：${esc(d.at)} · ${esc(d.from)}<br>「${esc(d.text)}」 判为 <b>${esc(d.kind)}</b></span></div>` : ''}
    <div class="field"><label>案例名</label><input value="${esc(d ? d.from.split(' · ').pop() + ' · ' + d.text.slice(0, 16) : '')}" placeholder="例如：测试单聊 · 新模型接入"></div>
    <div class="field"><label>钉钉会话</label><input value="${esc(d ? d.from : '')}" placeholder="搜索群名或人名，可以选多个"></div>
    <div class="row"><div class="field" style="flex:1"><label>开始</label><input value="${d ? '12-11 ' + d.at.slice(6, 11).replace(/(\d+):(\d+)/, (m, h, mm) => `${String(Math.max(0, h - 1)).padStart(2, '0')}:${mm}`) : ''}"></div>
      <div class="field" style="flex:1"><label>结束</label><input value="${d ? '12-11 ' + d.at.slice(6, 11) : ''}"></div></div>
    <p class="note">默认取这条消息前一小时到它之后十分钟。Codex 会话下一步自动找。</p>`,
    '<button class="btn" data-close>取消</button><button class="btn primary" data-step2>抓取信号</button>')
  layer.querySelector('[data-step2]').onclick = () => {
    dialog('新建案例', `${steps(1)}
      <dl class="kv"><dt>钉钉</dt><dd>14 条消息，其中你发的 5 条、机器人卡片 2 条；<span class="tag warn">1 条当时未进 DSH</span></dd>
        <dt>Codex 会话</dt><dd>
          <label class="row"><input type="checkbox" checked> 中转站流水线 <span class="caption">你自己的会话 · 你贴过它 11:19 的回复</span></label>
          <label class="row"><input type="checkbox" checked> DSH 工单 · 排查流水线部署失败 <span class="caption">DSH 建的会话 · 这条消息开的工单</span></label>
          <label class="row"><input type="checkbox"> relay 发布脚本 <span class="caption">同一工作区，2 小时内有更新</span></label></dd></dl>
      <p class="note">只读：经 DWS 读钉钉历史，从本机 rollout 读 Codex 轮次，存到本机评估集目录。</p>`,
      '<button class="btn" data-close>取消</button><button class="btn primary" data-step3>生成案例</button>')
    layer.querySelector('[data-step3]').onclick = () => { close(); go({ view: 'case', caseId: d?.inCase ?? 'zhongzhuan' }) }
  }
}

function editExpectation(c, target) {
  const e = target.existing
  dialog(e ? '改预期' : '加预期', `
    ${target.signal ? `<div class="banner"><span class="grow"><span class="mono">${esc(target.signal.t)}</span> ${esc(target.signal.from)}：「${esc(target.signal.text)}」</span></div>` : ''}
    <div class="field"><label>这条消息之后，应该</label><div class="choices">${Object.entries(D.expectKinds).filter(([id]) => !['work_count'].includes(id))
      .map(([id, k]) => `<span class="choice ${e?.kind === id ? 'on' : ''}" data-kind="${id}" title="${esc(k.hint)}">${esc(k.label)}</span>`).join('')}</div></div>
    <div class="field"><label>步骤里要提到（可选）</label><input placeholder="例如：主机部署、日志"></div>
    <div class="field"><label>为什么</label><textarea rows="2" placeholder="一句话，写给以后看这条预期的人">${esc(e?.why ?? '')}</textarea></div>`,
    '<button class="btn" data-close>取消</button><button class="btn primary" data-save>保存</button>')
  layer.querySelectorAll('[data-kind]').forEach(x => { x.onclick = () => { layer.querySelectorAll('[data-kind]').forEach(y => y.classList.remove('on')); x.classList.add('on') } })
  layer.querySelector('[data-save]').onclick = () => {
    const picked = layer.querySelector('[data-kind].on')?.dataset.kind
    if (!picked) return
    const why = layer.querySelector('textarea').value.trim()
    if (e) { e.kind = picked; e.why = why; delete e.pending } else (state.added[c.id] ??= []).push({ id: `n${Date.now()}`, kind: picked, why, at: target.index })
    close(); render()
  }
}

document.addEventListener('click', event => {
  const el = event.target.closest('[data-go],[data-case],[data-run],[data-start],[data-new],[data-filter],[data-close],[data-confirm],[data-edit],[data-add],[data-refetch],[data-delete]')
  if (!el) return
  const c = D.cases.find(x => x.id === state.caseId)
  if (el.dataset.go) go({ view: el.dataset.go })
  else if (el.dataset.close !== undefined) close()
  else if (el.dataset.case) go({ view: 'case', caseId: el.dataset.case })
  else if (el.dataset.run) go({ view: 'run', runId: el.dataset.run })
  else if (el.dataset.start !== undefined) startRun(el.dataset.start || undefined)
  else if (el.dataset.new !== undefined) newCase(el.dataset.new === '' ? undefined : Number(el.dataset.new))
  else if (el.dataset.filter) go({ filter: el.dataset.filter })
  else if (el.dataset.confirm) { state.confirmed.add(el.dataset.confirm); render() }
  else if (el.dataset.edit) editExpectation(c, { existing: expectations(c).find(e => e.id === el.dataset.edit) })
  else if (el.dataset.add) editExpectation(c, { signal: c.signals[Number(el.dataset.add)], index: Number(el.dataset.add) })
  else if (el.dataset.refetch !== undefined) dialog('重新抓取信号', '<p>按同样的会话和时间窗重新读钉钉和 Codex。已标的预期按消息时间保留；对不上的会列出来让你处理。</p>', '<button class="btn" data-close>取消</button><button class="btn primary" data-close>重新抓取</button>')
  else if (el.dataset.delete !== undefined) dialog('删除这个案例？', '<p>案例的信号和预期会从本机评估集删除，回放历史里的结果保留。</p>', '<button class="btn" data-close>取消</button><button class="btn primary" data-go="cases">删除</button>')
})
document.querySelectorAll('.subtabs a').forEach(a => { a.onclick = () => go({ view: a.dataset.go === 'decisions' ? 'decisions' : 'cases' }) })
const [route, id] = location.hash.slice(1).split('/')
go(route === 'case' && D.cases.some(c => c.id === id) ? { view: 'case', caseId: id } : route === 'run' && D.runs.some(r => r.id === id)
  ? { view: 'run', runId: id } : ['runs', 'decisions'].includes(route) ? { view: route } : { view: 'cases' })
