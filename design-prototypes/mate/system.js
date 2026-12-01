/* 规范页渲染:所有示例都直接用 assets.js 里的素材,保证规范和原型是同一份东西。 */
const $ = s => document.querySelector(s)
$('#heroMate').innerHTML = mateSVG('idle', 120)

const STATE_DOC = [
  ['idle', '在旁边', '平视,6 秒眨一次眼。', '没有要做的事,也没有要说的话。'],
  ['working', '在干活', '眼睛往下看,外圈绿色进度环。', '手上有工单在执行。'],
  ['wants', '要开口', '往上看,举起柿橙色的手,跳一下。', '有“要你”档的事等你拍板。'],
  ['countdown', '先说后做', '往上看举手,外圈柿橙倒计时环。', '几秒后它就开始,你可以拦。'],
  ['listening', '在听', '眼睛放大,朝你偏一点。', '你点开它、跟它说话的时候。'],
  ['done', '做完了', '眼睛弯成弧线,轻跳一下。', '一件事刚完成,持续约 2 秒。'],
  ['blocked', '卡住了', '一只眼眯起来,举手。', '工单受阻或失败,需要你帮一把。'],
  ['holding', '憋着', '眼睛眯成线,右上角显示攒着的件数。', '你在开会或勿扰,它不打断你。'],
  ['sleeping', '下班', '闭眼,身体变淡,头顶一个 z。', '工作时间之外。只记录,不推进。'],
]
$('#states').innerHTML = STATE_DOC.map(([s, name, look, when]) => {
  const ring = s === 'working' ? `<svg class="ring" viewBox="0 0 84 84"><circle cx="42" cy="42" r="39" stroke="rgba(255,255,255,.12)"/><circle cx="42" cy="42" r="39" stroke="var(--work)" stroke-dasharray="245" stroke-dashoffset="110"/></svg>`
    : s === 'countdown' ? `<svg class="ring" viewBox="0 0 84 84"><circle cx="42" cy="42" r="39" stroke="rgba(255,255,255,.12)"/><circle cx="42" cy="42" r="39" stroke="var(--attn)" stroke-dasharray="245" stroke-dashoffset="70"/></svg>` : ''
  const badge = s === 'holding' ? '<span class="tag" data-t="" style="position:absolute;top:18px;right:58px;background:#fff;color:var(--n-900);border-radius:9px;font-family:var(--mono)">2</span>' : ''
  return `<div class="card state"><div class="pad">${ring}${mateSVG(s, 64)}${badge}</div><b>${name}<code>${s}</code></b><p>${look}</p><small>${when}</small></div>`
}).join('')
$('#sizes').innerHTML = [[16, '菜单栏'], [24, '替你发的消息头像'], [56, '桌面右下角'], [120, '介绍页']].map(([n, t]) =>
  `<figure><div style="padding:${n > 30 ? 0 : 6}px;background:var(--n-100);border-radius:6px">${mateSVG('idle', n)}</div><figcaption>${n}px · ${t}</figcaption></figure>`).join('')

const SW = [
  ['炭灰 · 它自己', '--mate-body', '#24272C', '它的身体、主按钮。界面里最重的颜色只属于它。', ['--mate-body', '--mate-eye']],
  ['柿橙 · 要你', '--attn', '#E2683C', '举手、倒计时、要你拍板、“等等”按钮。', ['--attn', '--attn-soft', '--attn-ink']],
  ['苔绿 · 它在干活', '--work', '#4C9A6A', '进度环、执行中的工单。不用来表示“成功”。', ['--work', '--work-soft', '--work-ink']],
  ['雾蓝 · 在等', '--wait', '#5C7CA3', '在等别人、等新消息、等变化。', ['--wait', '--wait-soft', '--wait-ink']],
  ['砖红 · 失败', '--fail', '#B83A2E', '只用于工单失败和输入未送达。受阻用柿橙,因为要的是你。', ['--fail', '--fail-soft', '--fail-ink']],
  ['便签黄 · 成果', '--note', '#F6E7A8', '它放到你桌上的东西:PR、草稿、汇总。', ['--note', '--note-ink']],
]
$('#swatches').innerHTML = SW.map(([name, v, hex, use, set]) => `<div class="card sw"><div class="chip" style="background:var(${v})">${set.slice(1).map(x => `<i style="background:var(${x})"></i>`).join('')}</div>
  <div class="info"><b>${name}</b><code>${v} · ${hex}</code><p>${use}</p></div></div>`).join('')
$('#neutrals').innerHTML = ['0', '50', '100', '150', '200', '300', '500', '600', '800', '900'].map(k =>
  `<div style="background:var(--n-${k});color:${+k >= 500 ? '#fff' : 'var(--n-600)'}">n-${k}</div>`).join('')

$('#typeScale').innerHTML = [[24, 600, '今天我推进了 4 件'], [18, 600, '超级助手'], [15, 400, '你在看登录回调。'], [13, 400, '王静上午问要不要保留 query,还没回她。'],
  [12, 400, '只改 export 模块 · 开 PR 不合并'], [11, 500, '钉钉 · 数据组 · 王磊']].map(([s, w, t]) =>
  `<div class="row"><code>${s} / ${w}</code><span style="font-size:${s}px;font-weight:${w}">${t}</span></div>`).join('')

const GROUPS = [['它从哪里知道', ['dingtalk', 'feishu', 'codex', 'hifox', 'calendar']], ['业务概念', ['trigger', 'matter', 'ticket', 'assign', 'mandate', 'subscribe', 'rule']],
  ['报告状态', ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped']], ['它的动作', ['stop', 'take', 'chase', 'reply', 'desk', 'queue', 'dnd', 'autonomy', 'why', 'pr', 'doc', 'check']]]
$('#iconGroups').innerHTML = GROUPS.map(([g, ids]) => `<h3>${g}</h3><div class="grid icons">${ids.map(id =>
  `<div class="card icon-cell">${icon(id)}<span>${ICONS[id][0]}</span><code>${id}</code></div>`).join('')}</div>`).join('')

const fig = (html, cap) => `<figure>${html}${cap ? `<figcaption>${cap}</figcaption>` : ''}</figure>`
$('#tags').innerHTML = [
  ['工单阶段', Object.keys(STAGES).map(k => fig(stageTag(k), k)).join(''), '按 docs/003 的阶段表,从上到下第一条匹配的生效。前四个是“要你”,统一用柿橙。'],
  ['事项判断', Object.keys(JUDGE).map(k => fig(judgeTag(k), k)).join(''), '事项是从你的行为里长出来的,还不是工单,所以用描边。'],
  ['主动程度', Object.keys(AUTO).map(k => fig(autoTag(k), k)).join('') + fig('<span class="tag" data-t="line" style="opacity:.55">' + icon('rule') + '团队规则锁定</span>', 'locked'), '刻度越满,它越不需要你点头。个人设置只能比团队规则更保守。'],
  ['打扰档位', ['light', 'medium', 'heavy'].map(l => fig(lvTag(l), l)).join(''), '轻:几秒后自己消失。中:没理就进“攒着”。要你:一直等你回答。'],
  ['来源', [srcChip('dingtalk', '数据组', '王磊'), srcChip('feishu', '发布群', '李想'), srcChip('codex', '导出重构'), srcChip('hifox', '任务 #8812'), srcChip('calendar', '周会')].map(h => fig(h)).join(''), '它为什么这么说,永远带上出处。'],
  ['范围', [scopeChip('只改 export 模块'), scopeChip('开 PR'), scopeChip('合并', true), scopeChip('动数据库', true)].map(h => fig(h)).join(''), '虚线框是授权的边界,带删除线的是它不会做的。'],
  ['强度与替你', fig('<span class="tag mono" data-t="line">明确</span>', 'explicit') + fig('<span class="tag mono" data-t="line">推断</span>', 'inferred') + fig('<span class="tag" data-t="">' + mateSVG('idle', 12) + '替你</span>', '它在别人那里说话时'), '强度来自授权;“替你”贴在它以你的名义发出的每条消息上。'],
].map(([t, items, note]) => `<div class="row-t"><b>${t}</b><div><div class="items">${items}</div><p style="margin:6px 0 0;font-size:11px;color:var(--n-500)">${note}</p></div></div>`).join('')

const head = (l, t = '10:31') => `<header><b>超级助手</b><span>${t}</span>${lvTag(l)}</header>`
$('#comps').innerHTML = [
  ['轻 · 自己消失', `<div class="bub light">回了王静。</div>`],
  ['中 · 带消失进度,没理会就攒着', `<div class="bub">${head('medium', '10:40')}<p>导出的 PR 开好了,测试全过。放你桌上了。</p><i class="bar"></i></div>`],
  ['要你 · 写清范围和依据', `<div class="bub">${head('heavy', '09:35')}<p>你在看登录回调。王静上午问要不要保留 query,还没回她。按“只保留 state”回她?</p>
    <div class="meta"><div class="srcs">${srcChip('dingtalk', '前端组', '王静')}${srcChip('codex', 'auth/callback.ts')}</div></div>
    <div class="acts"><button class="btn go">${icon('reply', 'sm')}这样回</button><button class="btn">我自己回</button><button class="why">${icon('why', 'sm')} 为什么</button></div></div>`],
  ['先说后做 · 倒计时', `<div class="bub">${head('heavy', '09:02')}<p>6 秒后我开始补导出测试。不用回我,要拦就点“等等”。</p>
    <div class="meta"><div class="scopes">${scopeChip('只改 export 模块')}${scopeChip('开 PR')}${scopeChip('合并', true)}</div></div>
    <div class="acts"><button class="btn stop">${icon('stop', 'sm')}等等</button><button class="btn">现在就做</button></div><i class="bar cd"></i></div>`],
  ['卡住了 · 受阻', `<div class="bub blocked">${head('heavy', '13:30')}<p>钉钉成员同步卡住了:缺 contact:user.base:readonly 权限。开好我接着做。</p>
    <div class="meta">${stageTag('blocked')}</div><div class="acts"><button class="btn go">我去开</button><button class="btn plain">先停下</button></div></div>`],
  ['依据展开 · 授权', `<div class="bub">${head('heavy', '09:02')}<p>6 秒后我开始补导出测试。</p>
    <dl class="mandate"><dt>强度</dt><dd>推断 · 从你的 Codex 会话和数据组消息长出来</dd><dt>团队规则</dt><dd>R3 可复现的缺陷可以先说后做</dd><dt>你的设置</dt><dd>${autoTag('sayDo')}</dd><dt>策略版本</dt><dd class="mono">v17</dd></dl></div>`],
].map(([cap, html]) => `<div class="comp"><span>${cap}</span>${html}</div>`).join('')
$('#notesDemo').innerHTML = [['pr', 'PR #1302 · 等你看', '导出按月拆分 · 3 个测试全过', '-1.6deg'], ['doc', '0.2 发布说明草稿', '新增 4 项 · 修复 7 项 · 1 处待定', '1.2deg'],
  ['queue', '开会时攒的 2 件', '王磊评论已改 · 王静已回复', '-.8deg']].map(([i, t, s, r]) =>
  `<button class="note" style="--r:${r}"><span class="k">${icon(i, 'sm')}放你桌上</span><b>${t}</b><small>${s}</small></button>`).join('')

const MOTIONS = [
  ['眨眼', '6s 一次,单次 360ms', 'linear', '让它看起来醒着。下班、憋着、在听时不眨。'],
  ['注意力转移', '350ms', '--ease', '眼睛看向它在意的方向:往下是手上的活,往上是你。'],
  ['举手', '350ms', '--spring', '有“要你”档的事。只出现,不循环晃动。'],
  ['跳一下', '900ms,只一次', '--ease', '刚举手时引起注意。之后保持安静。'],
  ['开心一跳', '600ms', '--spring', '一件事做完。'],
  ['气泡冒出 / 回收', '350ms / 300ms', '--ease', '从它身边冒出,消失时滑回它身上。'],
  ['消失进度线', '中档 8 到 12s', 'linear', '告诉你这句话还会停留多久。'],
  ['倒计时环', '6s', 'linear', '先说后做的否决窗口。'],
  ['便签落下 / 拿起', '600ms / 350ms', '--spring / --ease', '成果放到你桌上;你看过后拿走。'],
]
$('#motionTable').innerHTML = `<tr><th>名称</th><th>时长</th><th>曲线</th><th>什么时候</th></tr>` + MOTIONS.map(r => `<tr>${r.map((c, i) => `<td>${i === 2 ? `<code>${c}</code>` : c}</td>`).join('')}</tr>`).join('')
const live = document.createElement('div'); live.style.cssText = 'width:96px;height:96px;border-radius:12px;background:var(--desk);display:grid;place-items:center'
live.innerHTML = mateSVG('idle', 56)
$('#motionDemo').append(live)
STATE_DOC.forEach(([s, name]) => {
  const b = document.createElement('button'); b.className = 'btn'; b.textContent = name
  b.onclick = () => { const m = live.querySelector('.mate-svg'); m.dataset.s = 'idle'; void m.getBoundingClientRect(); m.dataset.s = s }
  $('#motionDemo').append(b)
})
