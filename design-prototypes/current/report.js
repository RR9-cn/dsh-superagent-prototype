/* 对照报告的运行时:在页面里现场渲染目标原型(用 assets.js 的同一批函数),挂载捕获到的真实面板页面,并加编号标注。 */
const $ = (s, r = document) => r.querySelector(s)
const $$ = (s, r = document) => [...r.querySelectorAll(s)]
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const DIFFS = JSON.parse($('#diffs-data').textContent)
const META = JSON.parse($('#meta-data').textContent)
const byId = Object.fromEntries(DIFFS.map((d, i) => [d.id, { ...d, n: i + 1 }]))
const CAT = { missing: '缺失', differ: '偏差', match: '一致', design: '按设计不同' }
const SURFACE = { panel: 'DSH 面板', mate: 'Mate 桌面伴侣', both: '两处共有' }
const diff = id => { const d = byId[id]; if (!d) throw new Error(`unknown diff id: ${id}`); return d }

/* ---------- 标注 ---------- */
// pos: 'tr' 右上角(默认)、'tl' 左上角、'r' 元素右侧。小元素用 tl 或 r,避免圆点盖住文字。
function pin(el, id, pos = 'tr') {
  if (!el) throw new Error(`pin target missing for ${id}`)
  const d = diff(id)
  if (getComputedStyle(el).position === 'static') el.style.position = 'relative'
  const mark = document.createElement('i')
  mark.className = `r-pin ${pos}`; mark.dataset.cat = d.cat; mark.textContent = d.n; mark.title = `${d.n}. ${d.area}(${CAT[d.cat]})`
  el.append(mark)
}
function marks(list, ids) {
  list.innerHTML = [...new Set(ids)].map(id => { const d = diff(id)
    return `<li><i class="r-pin" data-cat="${d.cat}" style="position:static">${d.n}</i><div><b>${esc(d.area)}</b><span class="r-chip" data-cat="${d.cat}">${CAT[d.cat]}</span>
      <br><span>${esc(d.note)}</span> <a href="#d-${d.id}" class="r-link">查看总表 ↓</a></div></li>` }).join('')
}
function annotate(frame, list, pairs) {
  const ids = []
  for (const [selector, id, nth = 0, pos] of pairs) { pin($$(selector, frame)[nth], id, pos); ids.push(id) }
  if (list) marks(list, ids)
}

/* ---------- 当前面板:挂载捕获到的真实页面 ---------- */
$$('[data-page]').forEach(slot => { slot.append($(`#page-${slot.dataset.page}`).content.cloneNode(true)) })

/* ---------- 目标:概览面板(按 design-prototypes/mate 的面板还原,并使用同样的工单) ---------- */
const WORK = [['重建搜索索引', 'codex', 'search-index-rebuild', '2/4 重建 3/5 分片'], ['缓存 TTL 调优', 'hifox', 'cache-ttl-tuning', '3/4 跑测试']]
const NEED = [['登录页回调是否保留原始 query', 'answer', ['dingtalk', '前端组', '王静']], ['订单导出按月拆分', 'review', ['codex', 'export-monthly-split']],
  ['同步钉钉成员', 'blocked', ['hifox', '任务 #8812']], ['截图工具兼容性', 'failed', ['codex', 'screenshot-compat']],
  ['发布说明 0.2', 'acceptance_failed', ['codex', 'release-notes-0.2']], ['数据看板导出', 'undelivered', ['hifox', '任务 #8830']]]
function targetPanel() {
  const li = (t, tag, chip, btn) => `<li><span class="ttl">${t}</span>${btn || tag}<span class="sub">${btn ? tag : ''}${chip}</span></li>`
  const need = NEED.map(([t, k, c]) => li(t, stageTag(k), srcChip(...c), '<button class="btn">处理</button>')).join('')
  const doing = WORK.map(([t, e, slug, step]) => `<li><span class="ttl">${t}</span>${stageTag('working')}<span class="sub">${srcChip(e, slug)}<span>${step}</span></span></li>`).join('')
  return `<div class="tp"><div class="p-head">${mateSVG('wants', 32)}<div><b>超级助手</b><small>6 件要你拍板</small></div><button class="btn">${icon('dnd', 'sm')}勿扰</button></div>
    <section data-s="need"><h4>${icon('why', 'sm')}要你 <span class="mono">6</span></h4><ul>${need}</ul></section>
    <section data-s="doing"><h4>${icon('ticket', 'sm')}手上在做 <span class="mono">2</span></h4><ul>${doing}</ul></section>
    <section data-s="watch"><h4>${icon('waiting', 'sm')}替你盯着 <span class="mono">1</span></h4><ul><li><span class="ttl">李想:0.2 验收</span>${stageTag('idle')}<span class="sub">${srcChip('feishu', '发布群')}<span>14:00 还没动静就去问</span></span></li></ul></section>
    <section data-s="matter"><h4>${icon('matter', 'sm')}在留意的事 <span class="mono">3</span></h4><ul>
      <li><span class="ttl">订单导出按月拆分</span>${judgeTag('act')}<span class="sub">${icon('codex', 'sm')}${icon('dingtalk', 'sm')}<span>只差测试和 PR</span></span></li>
      <li><span class="ttl">周五发布 0.2</span>${judgeTag('wait')}<span class="sub">${icon('feishu', 'sm')}<span>等李想验收</span></span></li>
      <li><span class="ttl">钉钉通讯录权限</span>${judgeTag('none')}<span class="sub">${icon('dingtalk', 'sm')}<span>你在找管理员</span></span></li></ul></section>
    <section data-s="queue"><h4>${icon('queue', 'sm')}攒着等你空</h4><ul><li><span class="ttl" style="color:var(--n-500);font-size:12px">没有攒着的。</span></li></ul></section>
    <section data-s="auto"><h4>${icon('autonomy', 'sm')}我可以主动到哪一步</h4><div class="auto"><span>补测试、开 PR</span><span>${autoTag('sayDo')}</span><span>替你催同事</span><span>${autoTag('do')}</span>
      <span>合并、发布</span><span><span class="tag" data-t="line" style="opacity:.6">${icon('rule')}团队规则:只提醒</span></span></div></section>
    <form class="talk" data-s="talk" onsubmit="return false"><input placeholder="跟它说一句,比如“导出那件先别动”"><button class="btn go">说</button></form></div>`
}
$('#tgt-overview').innerHTML = targetPanel()

annotate($('#cur-overview'), $('#marks-overview'), [
  ['.dt-tabs', 'matter-ui'],
  ['.dt-cards .dt-ticket:nth-child(1) .dt-stage', 'stage-tag', 0, 'r'],
  ['.dt-cards .dt-ticket:nth-child(1) .dt-chip', 'source-chip', 0, 'tl'],
  ['.dt-cards .dt-ticket:nth-child(1) .dt-ticket-note', 'voice', 0, 'tl'],
  ['.dt-cards .dt-ticket:nth-child(1) .dt-ticket-actions .dt-btn', 'radius', 0, 'tl'],
  ['.dt-section-title', 'sections', 1],
])
{ const t = $('#tgt-overview')
  pin($('[data-s=need] h4', t), 'sections'); pin($('[data-s=need] li .tag', t), 'stage-tag', 'r'); pin($('[data-s=need] li .src', t), 'source-chip')
  pin($('[data-s=matter] h4', t), 'matter-ui'); pin($('[data-s=queue] h4', t), 'hold'); pin($('[data-s=auto] h4', t), 'autonomy'); pin($('[data-s=talk]', t), 'talk') }

/* ---------- 阶段标记对照 ---------- */
{
  const exec = $('#page-execution').content
  const cur = label => { const el = $$('.dt-ticket-stage .dt-stage', exec).find(e => e.textContent.trim() === label); return el ? el.outerHTML : '<span class="r-ink3">(未捕获)</span>' }
  const rows = [
    ['待回答', 'answer', 'match', '要你:当前警告橙、目标柿橙,语义一致'], ['待验收', 'review', 'match', '同上'], ['受阻', 'blocked', 'match', '同上'],
    ['执行失败', 'failed', 'match', '失败:都是红色'], ['验收未通过', 'acceptance_failed', 'match', '同上(已合并进失败色)'], ['输入未送达', 'undelivered', 'match', '要你:警告橙。目标图标是"失败"圈,当前是收件箱'],
    ['执行中', 'working', 'differ', '当前:宿主业务蓝 + 旋转;目标:苔绿 + 进展图标'], ['排队中', 'queued', 'match', '都是中性灰'],
    ['等待新触发', 'idle', 'differ', '当前:灰色时钟;目标:雾蓝沙漏,表示"在等别人"'],
  ]
  $('#stageRows').innerHTML = rows.map(([label, key, cat, why]) => `<tr><td class="r-stagecell"><span class="cur">${cur(label)}</span></td><td>${stageTag(key)}</td>
    <td><span class="r-chip" data-cat="${cat}">${CAT[cat]}</span></td><td style="color:var(--r-ink2)">${why}</td></tr>`).join('')
}

/* ---------- 工单详情 ---------- */
{
  const cur = $('#cur-ticket')
  const bub = `<div class="bub">
    <header><b>超级助手</b><span>09:02</span>${lvTag('heavy')}</header>
    <p>6 秒后我开始补导出测试。不用回我,要拦就点“等等”。</p>
    <div class="meta"><div class="srcs">${srcChip('codex', '导出重构', '停在等你确认')}${srcChip('dingtalk', '数据组', '王磊')}</div>
      <div class="scopes">${scopeChip('只改 export 模块')}${scopeChip('开 PR')}${scopeChip('合并', true)}${scopeChip('动数据库', true)}</div></div>
    <dl class="mandate"><dt>强度</dt><dd><span class="tag mono" data-t="line">推断</span> 从你的 Codex 会话和数据组消息长出来</dd><dt>团队规则</dt><dd>${icon('rule', 'sm')} R3 可复现的缺陷可以先说后做</dd>
      <dt>你的设置</dt><dd>${autoTag('sayDo')}</dd><dt>策略版本</dt><dd class="mono">v17</dd></dl>
    <div class="acts"><button class="btn stop">${icon('stop', 'sm')}等等</button><button class="btn">现在就做</button><button class="why">${icon('why', 'sm')} 为什么能做</button></div><i class="bar cd"></i></div>`
  $('#tgt-ticket').innerHTML = `<div class="tgt-stack">${bub}</div>`
  const kv = $$('.dt-kv', cur)[0]
  annotate(cur, $('#marks-ticket'), [['.dt-status-line .dt-stage', 'color-panel', 0, 'tl'], ['.dt-section-title', 'why', 0, 'r'], ['.dt-kv', 'scope'], ['.dt-danger-zone .dt-btn', 'radius']])
  pin($('.bub header .lv', $('#tgt-ticket')), 'levels', 'tl'); pin($('.bub .mandate', $('#tgt-ticket')), 'why'); pin($('.bub .scopes', $('#tgt-ticket')), 'scope'); pin($('.bub .acts .stop', $('#tgt-ticket')), 'countdown', 'tl')
  marks($('#marks-ticket'), ['color-panel', 'why', 'scope', 'radius', 'levels', 'countdown'])
  void kv
}

/* ---------- Mate:按 Views.swift 的尺寸和颜色还原 ---------- */
const SW = { body: '#24272C', eyes: '#F2EFE8', attn: '#E2683C', work: '#4C9A6A' }
function swiftFace(mood, s = 54) {
  const ew = s * .12, eh = mood === 'quiet' ? s * .07 : s * .24, gap = s * .16
  const dy = mood === 'working' ? s * .09 : mood === 'asking' ? -s * .08 : 0
  const cy = s / 2 + dy, x1 = s / 2 - gap / 2 - ew, x2 = s / 2 + gap / 2
  const hw = s * .13, hh = s * .27, hx = s - hw + s * .03, hy = -s * .09
  const hand = mood === 'asking' ? `<rect x="${hx}" y="${hy}" width="${hw}" height="${hh}" rx="${hw / 2}" fill="${SW.attn}" transform="rotate(-18 ${hx + hw / 2} ${hy + hh / 2})"/>` : ''
  return `<svg width="${s}" height="${s}" viewBox="0 0 ${s} ${s}" aria-hidden="true"><rect width="${s}" height="${s}" rx="${s * .29}" fill="${SW.body}"/>
    <g opacity="${mood === 'disconnected' ? .5 : 1}" fill="${SW.eyes}"><rect x="${x1}" y="${cy - eh / 2}" width="${ew}" height="${eh}" rx="${ew / 2}"/><rect x="${x2}" y="${cy - eh / 2}" width="${ew}" height="${eh}" rx="${ew / 2}"/></g>${hand}</svg>`
}
{
  const impl = [['idle', '在旁边', 'idle'], ['working', '在干活', 'working'], ['asking', '要你(含受阻)', 'asking'], ['quiet', '勿扰', 'quiet'], ['disconnected', '未连接 DSH', 'disconnected']]
  $('#swFaces').innerHTML = impl.map(([m, name, code]) => `<div class="sw-face">${swiftFace(m)}<b>${name}</b><small>${code}</small></div>`).join('')
  const target = [['idle', '在旁边', 0], ['working', '在干活', 0], ['wants', '要开口', 0], ['countdown', '先说后做', 1], ['listening', '在听', 1], ['done', '做完了', 1], ['blocked', '卡住了', 1], ['holding', '憋着', 0], ['sleeping', '下班', 1]]
  $('#tgtFaces').innerHTML = target.map(([s, name, miss]) => `<div class="st ${miss ? 'miss' : ''}">${mateSVG(s, 54)}<b>${name}</b><small>${s}${miss ? ' · 当前缺' : ''}</small></div>`).join('')
  pin($$('#tgtFaces .st')[3], 'states'); pin($$('.sw-face')[2], 'hand'); pin($$('#tgtFaces .st')[2], 'hand'); pin($$('.sw-face')[1], 'eyes'); pin($$('#tgtFaces .st')[6], 'states')
  marks($('#marks-faces'), ['states', 'hand', 'eyes', 'blink'])
}
{
  const ring = `<svg viewBox="0 0 76 76" style="position:absolute;inset:0;width:76px;height:76px;transform:rotate(-90deg)"><circle cx="38" cy="38" r="35" fill="none" stroke="rgba(255,255,255,.12)" stroke-width="3"/><circle cx="38" cy="38" r="35" fill="none" stroke="#4C9A6A" stroke-width="3" stroke-linecap="round" stroke-dasharray="220" stroke-dashoffset="95"/></svg>`
  $('#swCompanion').innerHTML = `<div class="sw sw-companion"><div class="ring"></div><div class="face">${swiftFace('working')}</div></div>
    <div class="sw sw-companion"><div class="face">${swiftFace('asking')}</div><span class="sw-badge">2</span></div>`
  $('#tgtCompanion').innerHTML = `<div style="position:relative;width:76px;height:76px;display:grid;place-items:center">${ring}${mateSVG('working', 56)}</div>
    <div style="position:relative;width:76px;height:76px;display:grid;place-items:center">${mateSVG('holding', 56)}<span style="position:absolute;top:4px;right:4px;min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:#fff;color:#1f2124;font:600 11px/18px 'SF Mono',Menlo,monospace;text-align:center">2</span></div>`
  pin($('#swCompanion .sw-companion'), 'ring', 'tl'); pin($('#swCompanion .sw-badge'), 'hold', 'r'); pin($('#tgtCompanion > div'), 'ring', 'tl')
  pin($$('#tgtCompanion > div')[1], 'hold', 'r')
  marks($('#marks-companion'), ['ring', 'hold', 'blink'])
}
{
  $('#swNotice').innerHTML = `<div class="sw sw-notice"><div><div class="top">${swiftFace('asking', 20)}<span>待回答</span><span class="x">✕</span></div>
    <h5>登录页回调是否保留原始 query</h5><div class="row"><p>旧版 SSO 只回传 state,保留的话要多跳一次</p><span class="sw-btn">查看工单</span></div></div></div>`
  $('#tgtNotice').innerHTML = `<div class="tgt-stack" style="padding:26px 22px 22px 26px"><div class="bub"><header><b>超级助手</b><span>09:35</span>${lvTag('heavy')}</header>
    <p>你在看登录回调。王静上午问要不要保留 query,还没回她。按“只保留 state”回她?</p>
    <div class="meta"><div class="srcs">${srcChip('dingtalk', '前端组', '王静 · 08:47')}${srcChip('codex', 'auth/callback.ts')}</div><div class="scopes">${scopeChip('我会发:只保留 state,其余参数去掉。')}</div></div>
    <div class="acts"><button class="btn go">${icon('reply', 'sm')}这样回</button><button class="btn">我自己回</button><button class="why">${icon('why', 'sm')} 为什么</button></div></div></div>`
  // 目标气泡和外框都有 overflow:hidden,右侧和外沿的圆点会被裁掉,所以标注放在内侧(tl 贴着元素左上、in 放在容器内)。
  pin($('#swNotice .sw-notice > div'), 'bubble', 'tl'); pin($('#swNotice h5'), 'source-chip', 'r'); pin($('#swNotice .sw-btn'), 'voice', 'r'); pin($('#swNotice .top'), 'levels', 'r')
  pin($('#tgtNotice .tgt-stack'), 'bubble', 'pad'); pin($('#tgtNotice .srcs'), 'source-chip', 'tl'); pin($('#tgtNotice .scopes'), 'scope', 'tl'); pin($('#tgtNotice .why'), 'why', 'tl')
  marks($('#marks-notice'), ['bubble', 'source-chip', 'voice', 'levels', 'scope', 'why', 'motion'])
}
{
  $('#swNote').innerHTML = `<div class="sw sw-note"><div class="top"><span>09/23 10:59</span><em style="background:#E2683C">待验收</em></div>
    <h5><span>订单导出按月拆分</span><span>↗</span></h5><p>PR #1302 已就绪,测试全部通过</p><div class="foot"><span>打开 Codex</span><span class="go">✓ 完成验收</span></div></div>`
  $('#tgtNote').innerHTML = `<div class="tgt-stack" style="padding:6px 10px"><button class="note"><span class="k">${icon('pr', 'sm')}放你桌上 · 10:59</span><b>PR #1302 · 等你看</b><small>导出按月拆分 · 3 个测试全过</small></button></div>`
  pin($('#swNote .sw-note'), 'note', 'tl'); pin($('#swNote .foot .go'), 'note', 'r'); pin($('#tgtNote .note'), 'note', 'tl')
  marks($('#marks-note'), ['note', 'motion'])
}
{
  $('#swMenu').innerHTML = `<div class="sw sw-menu"><div class="dim">已连接 DSH</div><div>当前工单 <span>▸</span></div><div>最近成果 <span>▸</span></div><hr><div>勿扰</div><div>隐藏桌面角色</div><div>隐藏桌面便签</div><hr><div>退出 Mate</div></div>
    <div class="sw sw-detail"><div><header>${swiftFace('idle', 26)}工单详情<span class="x">✕</span></header><div class="b"><h5>订单导出按月拆分</h5><div class="sub">待验收 · 飞书 · Codex</div><div class="t">09/23 10:59</div>
    <p>PR #1302 已就绪,测试全部通过</p><a>打开 Codex 会话</a></div></div></div>`
  pin($('#swMenu .sw-menu'), 'menu'); pin($('#swMenu .sw-detail'), 'menu', 'tl')
  marks($('#marks-menu'), ['menu', 'talk', 'matter-ui', 'proxy'])
}

/* ---------- 其余页面(只有当前实现,目标未定义) ---------- */
// 这些页面不需要标注,只确认它们沿用同一套宿主令牌。

/* ---------- 总表 ---------- */
const state = { cat: 'all', surface: 'all', impact: 'all' }
function renderTable() {
  $('#diffBody').innerHTML = DIFFS.map((d, i) => `<tr id="d-${d.id}" data-cat="${d.cat}" data-surface="${d.surface}" data-impact="${d.impact}">
    <td class="n">${i + 1}</td><td class="area"><b>${esc(d.area)}</b><small>${SURFACE[d.surface]}</small></td>
    <td class="what">${esc(d.cur)}</td><td class="what">${esc(d.tgt)}</td>
    <td><span class="r-chip" data-cat="${d.cat}">${CAT[d.cat]}</span><br><span class="r-chip" data-impact="${d.impact}" style="margin-top:4px">影响 ${d.impact}</span></td>
    <td class="remark">${esc(d.note)}<span class="src">${esc(d.source)}</span></td></tr>`).join('')
  applyFilter()
}
function applyFilter() {
  let shown = 0
  $$('#diffBody tr').forEach(tr => {
    const ok = (state.cat === 'all' || tr.dataset.cat === state.cat) && (state.surface === 'all' || tr.dataset.surface === state.surface || (state.surface !== 'both' && tr.dataset.surface === 'both'))
      && (state.impact === 'all' || tr.dataset.impact === state.impact)
    tr.hidden = !ok; if (ok) shown++
  })
  $('#shown').textContent = `${shown} / ${DIFFS.length}`
  $$('.r-filters button').forEach(b => b.setAttribute('aria-pressed', String(state[b.dataset.k] === b.dataset.v)))
}
$('.r-filters').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; state[b.dataset.k] = b.dataset.v; applyFilter() })
$$('.r-score button').forEach(b => b.addEventListener('click', () => { state.cat = b.dataset.cat; state.surface = 'all'; state.impact = 'all'; applyFilter(); $('#table').scrollIntoView() }))
for (const c of Object.keys(CAT)) $(`.r-score [data-cat=${c}] .n`).textContent = DIFFS.filter(d => d.cat === c).length
$('#diffCount').textContent = DIFFS.length
renderTable()
window.addEventListener('hashchange', flash); flash()
function flash() {
  const el = location.hash.startsWith('#d-') && $(location.hash); if (!el) return
  state.cat = state.surface = state.impact = 'all'; applyFilter()
  el.classList.remove('r-flash'); void el.offsetWidth; el.classList.add('r-flash')
}
$('#metaCommit').textContent = META.commit
$('#metaDirty').textContent = META.dirty
