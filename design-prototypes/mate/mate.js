/* 原型核心:状态、窗口、气泡、便签、手上的活、面板。剧本在 day.js。 */
const $ = s => document.querySelector(s)
const pad = n => String(n).padStart(2, '0')
const fmt = m => `${pad(Math.floor(m / 60))}:${pad(Math.floor(m % 60))}`
const MIN_PER_SEC = 4
let sim = 9 * 60, speed = 1, playing = true

const S = {
  auto: { tests: 'sayDo', draft: 'do', chase: 'do', reply: 'ask', ship: 'remind' },
  doing: [], need: [], queue: [], log: [], notes: [], watch: [], matters: [],
  meeting: false, dnd: false, countdown: null, flash: null, dayOver: false, fired: new Set(), flags: {},
}
const quiet = () => S.meeting || S.dnd

/* ---------- 钉钉窗口 ---------- */
const rooms = {}
let room = 'data'
function renderRooms() {
  $('#rooms').innerHTML = Object.entries(rooms).map(([k, r]) => `<div ${k === room ? 'aria-current="true"' : ''}>${r.name}</div>`).join('')
  $('#roomTitle').textContent = rooms[room].name
  $('#msgs').innerHTML = rooms[room].msgs.map(m => `<div class="m ${m.who === 'bot' ? 'bot' : ''} ${m.fresh ? 'in' : ''}">
    <span class="av ${m.who === 'bot' ? 'bot' : ''}">${m.who === 'bot' ? mateSVG('idle', 26) : m.who[0]}</span>
    <div><small>${m.who === 'bot' ? '超级助手 <span class="tag" style="height:16px;padding:0 5px">替你</span>' : m.who} · ${m.at}</small><p></p></div></div>`).join('')
  ;[...$('#msgs').querySelectorAll('p')].forEach((p, i) => { p.textContent = rooms[room].msgs[i].text })
  rooms[room].msgs.forEach(m => { m.fresh = false })
}
function post(k, who, text) { rooms[k].msgs.push({ who, text, at: fmt(sim), fresh: true }); room = k; renderRooms(); front('#wDing') }
function front(sel) { document.querySelectorAll('.win').forEach(w => w.classList.toggle('front', w.matches(sel))) }
document.querySelectorAll('.win').forEach(w => w.addEventListener('mousedown', () => front('#' + w.id)))

/* ---------- Codex 窗口 ---------- */
const files = {}
let file = 'export', onOpenFile = () => {}
function renderCode() {
  $('#code').innerHTML = files[file].map(([c, t]) => `<span class="${c === 'hl' ? 'hl' : ''}">${c === 'c' ? `<i class="c">${t}</i>` : c === 'k' ? t.replace(/^(export function)/, '<i class="k">$1</i>') : t}</span>`).join('')
  document.querySelectorAll('.tabs button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.file === file)))
}
function openFile(f) { file = f; renderCode(); front('#wCodex'); onOpenFile(f) }
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => openFile(b.dataset.file)))

/* ---------- 气泡 ---------- */
function bubble(o) {
  const { level = 'medium', text, list, srcs, scopes, mandate, stage, cls = '', acts = [], fade = 10, countdown, onTimeout, need } = o
  if (need && !S.need.some(n => n.id === need.id)) S.need.push({ ...need, opts: o })
  if (quiet() && countdown) { S.queue.push({ text: `你忙的时候我开始了:${S.countdown?.title ?? text}`, at: fmt(sim) }); setTimeout(() => onTimeout?.(), 0); return null }
  if (quiet() && level !== 'light') { if (!need) S.queue.push({ text, at: fmt(sim) }); refresh(); return null }
  if (quiet()) return null
  const el = document.createElement('div')
  el.className = `bub ${level === 'light' ? 'light' : ''} ${cls}`
  if (level === 'light') el.textContent = text
  else {
    el.innerHTML = `<header><b>超级助手</b><span>${fmt(sim)}</span>${lvTag(level)}</header><p></p>
      ${list ? `<ul>${list.map(x => `<li>${x}</li>`).join('')}</ul>` : ''}
      ${srcs || scopes || stage ? `<div class="meta">${stage ? `<div>${stage}</div>` : ''}${srcs ? `<div class="srcs">${srcs.join('')}</div>` : ''}${scopes ? `<div class="scopes">${scopes.join('')}</div>` : ''}</div>` : ''}
      ${mandate ? `<dl class="mandate" hidden>${mandate.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>` : ''}
      ${acts.length || mandate ? `<div class="acts">${acts.map((a, i) => `<button class="btn ${a.cls || ''}" data-i="${i}">${a.icon ? icon(a.icon, 'sm') : ''}${a.label}</button>`).join('')}${mandate ? `<button class="why" data-why>${icon('why', 'sm')} 为什么能做</button>` : ''}</div>` : ''}
      ${countdown ? `<i class="bar cd" style="--d:${countdown}s"></i>` : level === 'medium' ? `<i class="bar" style="--d:${fade}s"></i>` : ''}`
    el.querySelector('p').textContent = text
    el.querySelector('[data-why]')?.addEventListener('click', () => { const d = el.querySelector('.mandate'); d.hidden = !d.hidden })
    el.querySelectorAll('[data-i]').forEach(b => b.addEventListener('click', () => {
      close(el); if (need) S.need = S.need.filter(n => n.id !== need.id); acts[b.dataset.i].fn?.(); refresh()
    }))
  }
  $('#bubbles').prepend(el)
  while ($('#bubbles').children.length > 3) $('#bubbles').lastElementChild.remove()
  const life = level === 'light' ? 4.5 : level === 'medium' ? fade : countdown
  if (life) el._t = setTimeout(() => {
    if (!el.isConnected) return
    close(el)
    if (onTimeout) onTimeout()
    else if (level === 'medium' && acts.length) { S.queue.push({ text, at: fmt(sim) }); refresh() }
  }, life * 1000)
  refresh()
  return el
}
function close(el) { if (!el) return; clearTimeout(el._t); el.classList.add('out'); setTimeout(() => { el.remove(); refresh() }, 300) }
function closeAll() { document.querySelectorAll('.bub').forEach(close) }

/* ---------- 桌上的成果 ---------- */
let onNoteOpen = () => {}
function note(id, ic, title, sub) { S.notes.push({ id, ic, title, sub }); renderNotes(id) }
function renderNotes(fresh) {
  $('#notes').innerHTML = S.notes.map((n, i) => `<button class="note ${n.id === fresh ? 'in' : ''}" data-id="${n.id}" style="--r:${i % 2 ? '1.2deg' : '-1.6deg'}">
    <span class="k">${icon(n.ic, 'sm')}放你桌上 · ${fmt(sim)}</span><b>${n.title}</b><small>${n.sub}</small></button>`).join('')
}
function takeNote(id) { S.notes = S.notes.filter(n => n.id !== id); renderNotes() }
$('#notes').addEventListener('click', e => {
  const el = e.target.closest('.note'); if (!el) return
  el.classList.add('out'); setTimeout(() => { takeNote(el.dataset.id); onNoteOpen(el.dataset.id) }, 340)
})

/* ---------- 手上的活 ---------- */
function startJob(job) {
  job.start = sim; job.at = 0; S.doing.push(job)
  if (job.ack) post(job.ack[0], 'bot', job.ack[1])
  refresh()
}
function stopJob(id) { S.doing = S.doing.filter(j => j.id !== id); refresh() }
function tickJobs() {
  for (const job of [...S.doing]) {
    if (job.paused) { job.start += MIN_PER_SEC * speed * .1; continue }
    job.at = Math.min(job.steps.length, Math.floor((sim - job.start) / job.per))
    if (job.blockAt !== undefined && job.at >= job.blockAt && !job.blockedOnce) { job.blockedOnce = true; job.paused = true; job.onBlock(); continue }
    if (job.at >= job.steps.length) { S.doing = S.doing.filter(j => j !== job); S.flash = { s: 'done', until: Date.now() + 2200 }; job.done() }
  }
}
function countdown(title, secs) { S.countdown = { left: secs, total: secs, title }; refresh() }
function endCountdown() { S.countdown = null; refresh() }

/* ---------- 状态 ---------- */
function mood() {
  if (S.countdown) return 'countdown'
  if (S.flash && Date.now() < S.flash.until) return S.flash.s
  if (S.need.some(n => n.blocked)) return 'blocked'
  if (document.querySelector('.bub:not(.light):not(.out) .btn')) return 'wants'
  if ($('#panel').classList.contains('open')) return 'listening'
  if (quiet()) return 'holding'
  if (S.dayOver) return 'sleeping'
  if (S.doing.some(j => !j.paused)) return 'working'
  return 'idle'
}
function statusText(m) {
  const j = S.doing.find(x => !x.paused)
  const step = x => `${Math.min(x.at + 1, x.steps.length)}/${x.steps.length} ${x.steps[Math.min(x.at, x.steps.length - 1)]}`
  return {
    countdown: () => `${Math.ceil(S.countdown.left)} 秒后开始${S.countdown.title} · 点我可以拦`,
    done: () => '刚做完一件',
    blocked: () => `卡住了:${S.need.find(n => n.blocked).title}`,
    wants: () => '有件事要你拍板',
    listening: () => '在听你说',
    holding: () => `${S.meeting ? '你在开会' : '勿扰中'},我先攒着${S.queue.length ? ` ${S.queue.length} 件` : ''}`,
    sleeping: () => '下班了 · 明早 9:00 先催王磊合 PR',
    working: () => `在${j.title} · ${step(j)}`,
    idle: () => '在旁边',
  }[m]()
}
let lastMood = ''
function refresh() {
  const m = mood()
  if (m !== lastMood) {
    lastMood = m
    $('#dock').dataset.s = m; $('#mbMate').dataset.s = m
    document.querySelectorAll('#dockMate .mate-svg, #mbIcon .mate-svg').forEach(s => { s.dataset.s = m })
  }
  set('#mbText', statusText(m))
  const badge = $('#badge'); badge.textContent = S.queue.length; badge.classList.toggle('on', S.queue.length > 0)
  const j = S.doing.find(x => !x.paused)
  const p = m === 'countdown' ? S.countdown.left / S.countdown.total : j ? (j.at + Math.max(0, (sim - j.start) % j.per) / j.per) / j.steps.length : 0
  $('#arc').style.strokeDashoffset = 220 * (1 - Math.min(1, p))
  renderPanel(m)
}

/* ---------- 面板 ---------- */
const memo = {}
function set(sel, html) { if (memo[sel] !== html) { memo[sel] = html; $(sel).innerHTML = html } }
const KINDS = [['tests', '补测试、开 PR', ['remind', 'ask', 'sayDo', 'do']], ['draft', '起草文档', ['remind', 'ask', 'sayDo', 'do']],
  ['chase', '替你催同事', ['remind', 'ask', 'do']], ['reply', '替你回复别人', ['remind', 'ask', 'do']], ['ship', '合并、发布', ['remind']]]
function renderPanel(m) {
  if (!$('#panel').classList.contains('open')) return
  set('#pStatus', statusText(m))
  set('#dnd', `${icon('dnd', 'sm')}${S.dnd ? '勿扰中' : '勿扰'}`)
  const h = (ic, t, n) => `${icon(ic, 'sm')}${t}${n ? ` <span class="n">${n}</span>` : ''}`
  const none = t => `<li><span class="none">${t}</span></li>`
  set('#hNeed', h('why', '要你', S.need.length)); set('#hDoing', h('ticket', '手上在做', S.doing.length))
  set('#hWatch', h('waiting', '替你盯着', S.watch.length)); set('#hMatter', h('matter', '在留意的事', S.matters.length))
  set('#hQueue', h('queue', '攒着等你空', S.queue.length)); set('#hAuto', h('autonomy', '我可以主动到哪一步'))
  set('#pNeed', S.need.map(n => `<li><span class="ttl">${n.title}</span><button class="btn" data-need="${n.id}">处理</button><span class="sub">${stageTag(n.stage)}</span></li>`).join('') || none('没有要你拍板的。'))
  set('#pDoing', S.doing.map(j => `<li><span class="ttl">${j.title}</span>${stageTag(j.paused ? 'blocked' : 'working')}<span class="sub">${srcChip(j.exec, j.slug)}<span>${Math.min(j.at + 1, j.steps.length)}/${j.steps.length} ${j.steps[Math.min(j.at, j.steps.length - 1)]}</span></span></li>`).join('') || none('手上没活。'))
  set('#pWatch', S.watch.map(w => `<li><span class="ttl">${w.who}:${w.what}</span>${stageTag('idle')}<span class="sub">${srcChip(w.src, w.place)}<span>${w.next}</span></span></li>`).join('') || none('没有在等别人的。'))
  set('#pMatter', S.matters.map(x => `<li><span class="ttl">${x.title}</span>${judgeTag(x.judge)}<span class="sub">${x.trail.map(s => icon(s, 'sm')).join('')}<span>${x.now}</span></span></li>`).join('') || none('没在留意什么。'))
  set('#pQueue', S.queue.map(q => `<li><span class="ttl">${q.text}</span><span class="mono" style="font-size:11px;color:var(--n-500)">${q.at}</span></li>`).join('') || none('没有攒着的。'))
  set('#pAuto', KINDS.map(([k, label, opts]) => `<span>${label}</span><span class="seg">${opts.map(v => `<button type="button" data-k="${k}" data-v="${v}" aria-pressed="${S.auto[k] === v}" ${k === 'ship' ? 'disabled' : ''}>${meter(v)}${AUTO[v][0]}</button>`).join('')}</span>
    ${k === 'ship' ? `<span class="locked">${icon('rule', 'sm')}团队规则:合并和发布只能由人来做,我只会提醒。</span>` : ''}`).join(''))
}
$('#pAuto').addEventListener('click', e => {
  const b = e.target.closest('[data-k]'); if (!b || b.disabled) return
  S.auto[b.dataset.k] = b.dataset.v; refresh()
  bubble({ level: 'light', text: `好,${KINDS.find(x => x[0] === b.dataset.k)[1]}以后我${AUTO[b.dataset.v][0]}。` })
})
$('#pNeed').addEventListener('click', e => {
  const b = e.target.closest('[data-need]'); if (!b) return
  const n = S.need.find(x => x.id === b.dataset.need); if (!n) return
  togglePanel(false); const wasQuiet = [S.meeting, S.dnd]; S.meeting = S.dnd = false
  bubble(n.opts); [S.meeting, S.dnd] = wasQuiet; refresh()
})
function togglePanel(open = !$('#panel').classList.contains('open')) {
  $('#panel').classList.toggle('open', open); $('#dockBtn').setAttribute('aria-expanded', String(open)); refresh()
  if (open) setTimeout(() => $('#talkIn').focus({ preventScroll: true }), 200)
}
let onStopCountdown = () => {}
$('#dockBtn').addEventListener('click', () => { if (S.countdown) return onStopCountdown(); togglePanel() })
$('#mbMate').addEventListener('click', () => togglePanel())
document.addEventListener('keydown', e => { if (e.key === 'Escape') togglePanel(false) })
$('#dnd').addEventListener('click', () => { setQuiet('dnd', !S.dnd) })
let onQuietEnd = () => {}
function setQuiet(kind, on) {
  S[kind] = on; $('#meet').setAttribute('aria-pressed', String(S.meeting))
  if (on) closeAll(); else if (!quiet()) onQuietEnd()
  refresh()
}

/* ---------- 时钟 ---------- */
let plan = []
setInterval(() => {
  if (S.countdown) S.countdown.left = Math.max(0, Math.round((S.countdown.left - .1) * 10) / 10)
  if (playing) {
    sim += MIN_PER_SEC * speed * .1
    for (const [at, fn] of plan) if (sim >= at && !S.fired.has(at)) { S.fired.add(at); fn() }
    tickJobs()
  }
  $('#clock').textContent = fmt(sim); $('#demoT').textContent = fmt(sim)
  refresh()
}, 100)
$('#play').addEventListener('click', e => { playing = !playing; e.currentTarget.textContent = playing ? '暂停' : '继续'; e.currentTarget.setAttribute('aria-pressed', String(playing)) })
document.querySelectorAll('[data-speed]').forEach(b => b.addEventListener('click', () => {
  speed = Number(b.dataset.speed); document.querySelectorAll('[data-speed]').forEach(x => x.setAttribute('aria-pressed', String(x === b)))
}))
$('#meet').addEventListener('click', () => setQuiet('meeting', !S.meeting))
$('#restart').addEventListener('click', () => location.reload())
$('#dockMate').innerHTML = mateSVG('idle', 56)
$('#mbIcon').innerHTML = mateSVG('idle', 16)
$('#pAvatar').innerHTML = mateSVG('listening', 32)
