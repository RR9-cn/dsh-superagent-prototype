// 生成 index.html:当前 UI 实现与目标原型的对照报告(单文件,离线可开)。
// 用法:先跑 npx vitest run --config design-prototypes/current/capture.config.ts 生成 captured.json,再 node design-prototypes/current/build.mjs
import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { DIFFS } from './diffs.mjs'

const root = new URL('../../', import.meta.url)
const read = path => readFileSync(new URL(path, root), 'utf8')
const captured = JSON.parse(read('design-prototypes/current/captured.json'))
const json = value => JSON.stringify(value).replace(/</g, '\\u003c')

// 目标原型的令牌只取 :root 变量,去掉它的全局规则,避免影响"当前实现"的渲染。
const targetTokens = (css => css.slice(0, css.indexOf('* { box-sizing')))(read('design-prototypes/mate/tokens.css'))
const targetScope = `.tgt, .tgt * { box-sizing: border-box; } .tgt { font: 13px/1.5 var(--sans); color: var(--n-900); }
.tgt button, .tgt input, .tp button, .tp input, .bub button { font: inherit; color: inherit; } .mono, .tp .mono { font-family: var(--mono); font-variant-numeric: tabular-nums; }`
// 宿主令牌的估计值只作用在 .cur 里。
const hostTokens = read('design-prototypes/current/host-tokens.css').split('html, body {')[0].replace(':root {', '.cur {')
const curScope = `.cur { background: #fff; color: var(--dsw-alias-label-primary); font: 14px/1.5 -apple-system, "PingFang SC", "Hiragino Sans GB", system-ui, sans-serif; }
.cur button { font-family: inherit; }`

const git = command => { try { return execSync(command, { cwd: new URL(root).pathname, encoding: 'utf8' }).trim() } catch { return '' } }
const meta = { commit: git('git rev-parse --short HEAD') || '未知',
  dirty: (n => n ? `工作区另有 ${n} 个未提交文件` : '工作区干净')(git('git status --porcelain').split('\n').filter(line => line && !line.includes('design-prototypes/current')).length) }

const slot = (id, page, extra = '') => `<div class="r-frame cur cur-frame ${extra}" id="${id}" data-page="${page}"></div>`
const pages = Object.entries(captured).map(([name, html]) => `<template id="page-${name}">${html}</template>`).join('\n')
const others = ['trigger', 'eval', 'source', 'settings'].map(name => `<h3 class="r-h3">${{ trigger: '触发', eval: '评估', source: '来源', settings: '设置' }[name]}</h3>${slot(`cur-${name}`, name, 'short')}`).join('')

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>当前 UI 实现 vs 目标原型 · 差异标注</title>
<style>
${targetTokens}
${read('design-prototypes/mate/components.css')}
${targetScope}
${read('src/client/client.css')}
${hostTokens}
${curScope}
${read('design-prototypes/current/report.css')}
</style>
</head>
<body class="r-body">
<div class="r-top"><div class="r-wrap"><b>UI 对照</b><a href="#summary">总览</a><a href="#panel">DSH 面板</a><a href="#mate">Mate 桌面伴侣</a><a href="#table">差异总表</a><a href="#next">建议顺序</a><a href="#notes" class="opt">说明与局限</a></div></div>
<div class="r-wrap">

<header class="r-head" id="summary">
  <h1>当前 UI 实现 vs 目标原型</h1>
  <p>左边是仓库里已经实现的界面,右边是 <code>design-prototypes/mate</code> 里的目标。每处差异用编号标在画面上,编号和下面的"差异总表"一一对应。</p>
  <div class="r-meta"><span><b>提交</b> <span id="metaCommit" class="r-mono"></span></span><span><b>工作区</b> <span id="metaDirty"></span></span>
    <span><b>对照项</b> <span id="diffCount"></span> 条</span><span><b>生成于</b> ${new Date().toLocaleString('zh-CN')}</span></div>
  <div class="r-score">
    <button data-cat="missing"><span class="n"></span><b>缺失</b><small>目标有,当前没有</small></button>
    <button data-cat="differ"><span class="n"></span><b>偏差</b><small>两边都有,做法不同</small></button>
    <button data-cat="match"><span class="n"></span><b>一致</b><small>已与目标对齐</small></button>
    <button data-cat="design"><span class="n"></span><b>按设计不同</b><small>面板沿用宿主令牌(AGENTS.md)</small></button>
  </div>
  <div class="r-find">
    <div><b>最大的差距是"主动"本身</b>当前的提醒只在工单状态变化时出现,没有先说后做、没有倒计时、没有个人主动程度、也不看用户此刻在做什么。目标的核心(它自己往前推、到点提醒)在界面上还没有对应物。</div>
    <div><b>"从行为里长出来的事"在前台完全不可见</b>后端已经有事项记忆,并写进 Obsidian。面板和 Mate 都不展示它,用户既看不到它在留意什么,也没法纠正它。</div>
    <div><b>已经对齐的部分</b><ul><li>Mate 的六个颜色值与目标完全一致</li><li>九个工单阶段的名称一致,"要你"与"失败"的配色分工一致</li><li>桌面便签的概念、颜色、2px 圆角、6 秒眨眼与减少动效处理已落地</li></ul></div>
    <div><b>形象和动效差一截</b>Mate 只有 5 种状态(目标 9 种),待回答和受阻不可区分;进度环不表示进度;举手形状不同;除眨眼外没有任何动画。</div>
  </div>
</header>

<h2 class="r-h2" id="panel">一、DSH 面板 <small>src/client · 真实组件渲染</small></h2>
<p class="r-lead">下面左侧是真实的面板组件,用测试夹具数据渲染,样式用的是仓库里的 <code>client.css</code>。右侧是目标原型里的面板,使用<strong>同样的工单</strong>,所以能看出结构和表达上的差别。按 AGENTS.md,面板继续用宿主令牌,所以圆角、字号这类标成"按设计不同";颜色含义、标签映射和说话方式则应该借用。</p>

<h3 class="r-h3">1. 概览页</h3>
<div class="r-cmp">
  <div class="r-side"><header><span class="r-tagcur">当前实现</span><i>概览 · 待处理工单 6 件,每种阶段一件</i></header>${slot('cur-overview', 'overview')}</div>
  <div class="r-side"><header><span class="r-tagtgt">目标原型</span><i>展开面板 · 同样的工单</i></header><div class="r-frame tgt cur-frame" style="overflow:auto;background:#3d4249;padding:14px;display:flex;justify-content:center"><div id="tgt-overview" style="width:100%"></div></div></div>
</div>
<ul class="r-marks" id="marks-overview"></ul>

<h3 class="r-h3">2. 阶段标记逐项对照</h3>
<p class="r-lead">左列是面板里真实渲染的标记,右列是目标的同名标签。</p>
<table class="r-t"><thead><tr><th>当前(真实渲染)</th><th>目标</th><th>判定</th><th>差别</th></tr></thead><tbody id="stageRows"></tbody></table>

<h3 class="r-h3">3. 工单详情:"为什么能做"</h3>
<div class="r-cmp wide">
  <div class="r-side"><header><span class="r-tagcur">当前实现</span><i>工单页(授权详情在页面中部)</i></header>${slot('cur-ticket', 'ticket')}</div>
  <div class="r-side"><header><span class="r-tagtgt">目标原型</span><i>"要你"档气泡:范围 + 依据 + 倒计时,在决策发生的地方展开</i></header><div class="r-frame tgt dark" style="min-height:300px" id="tgt-ticket"></div></div>
</div>
<ul class="r-marks" id="marks-ticket"></ul>

<details class="r-more"><summary>其余页面(触发、评估、来源、设置)· 当前实现</summary><div class="body">
  <p class="r-lead">目标原型没有定义这些管理页,它们保持 DSH 原生风格,与概览、执行页共用同一套组件。放在这里是为了完整记录现状。</p>${others}
</div></details>

<h2 class="r-h2" id="mate">二、Mate 桌面伴侣 <small>desktop/mate · SwiftUI,按源码还原</small></h2>
<div class="r-note"><b>这一部分不是截图。</b>Mate 是原生 macOS 应用,需要运行中的 DSH 和一块真实桌面,截图会带入用户屏幕上的其他内容,所以我没有运行它。下面是按 <code>Views.swift</code> 和 <code>MateApp.swift</code> 里的尺寸、颜色、字号、圆角、阴影逐项还原的 HTML,用来对照形态。阴影和系统控件(按钮、菜单)是近似值。</div>

<h3 class="r-h3">1. 形象:5 种 vs 9 种</h3>
<div class="r-rowhead"><span class="r-tagcur">当前实现</span> Face.Mood · 54pt</div><div class="sw-faces" id="swFaces"></div>
<div class="r-rowhead"><span class="r-tagtgt">目标原型</span> 橙框的是当前没有的状态</div><div class="r-states" id="tgtFaces"></div>
<ul class="r-marks" id="marks-faces"></ul>

<h3 class="r-h3">2. 常驻角色:进度环与角标</h3>
<div class="r-cmp eq">
  <div class="r-side"><header><span class="r-tagcur">当前实现</span><i>干活 · 要你(2 件)</i></header><div class="r-frame sw-desk" style="min-height:130px"><span class="sw-label">桌面(示意)</span><div id="swCompanion" style="display:flex;gap:28px"></div></div></div>
  <div class="r-side"><header><span class="r-tagtgt">目标原型</span><i>干活(弧线进度) · 憋着(角标=攒着的件数)</i></header><div class="r-frame sw-desk tgt" style="min-height:130px"><span class="sw-label">桌面(示意)</span><div id="tgtCompanion" style="display:flex;gap:28px"></div></div></div>
</div>
<ul class="r-marks" id="marks-companion"></ul>

<h3 class="r-h3">3. 气泡</h3>
<p class="r-lead">同一件事:登录页回调是否保留原始 query。左边是当前通知会显示的内容,右边是目标会怎么说。</p>
<div class="r-cmp eq">
  <div class="r-side"><header><span class="r-tagcur">当前实现</span><i>NoticeView 338×128 · 12 秒后自动消失</i></header><div class="r-frame sw-desk" style="min-height:190px"><span class="sw-label">桌面(示意)</span><div id="swNotice"></div></div></div>
  <div class="r-side"><header><span class="r-tagtgt">目标原型</span><i>要你档 · 来源、范围、为什么</i></header><div class="r-frame dark tgt" id="tgtNotice"></div></div>
</div>
<ul class="r-marks" id="marks-notice"></ul>

<h3 class="r-h3">4. 桌面便签</h3>
<div class="r-cmp eq">
  <div class="r-side"><header><span class="r-tagcur">当前实现</span><i>260×128 · 可拖动 · 待验收的工单</i></header><div class="r-frame sw-desk" style="min-height:170px"><span class="sw-label">桌面(示意)</span><div id="swNote"></div></div></div>
  <div class="r-side"><header><span class="r-tagtgt">目标原型</span><i>放的是成果 · 倾斜 · 点开拿走</i></header><div class="r-frame sw-desk tgt" style="min-height:170px"><span class="sw-label">桌面(示意)</span><div id="tgtNote"></div></div></div>
</div>
<ul class="r-marks" id="marks-note"></ul>

<h3 class="r-h3">5. 点开之后:菜单与详情窗</h3>
<div class="r-cmp wide">
  <div class="r-side"><header><span class="r-tagcur">当前实现</span><i>点角色弹系统菜单;点工单开 388×400 详情窗</i></header><div class="r-frame sw-desk" style="min-height:430px"><span class="sw-label">桌面(示意)</span><div id="swMenu" style="display:flex;gap:24px;align-items:flex-start"></div></div></div>
  <div class="r-side"><header><span class="r-tagtgt">目标原型</span><i>它转过身来展开面板(见上面 1. 概览页的右侧)</i></header>
    <div class="r-note" style="margin-top:0">目标里点开它是一个面板,而不是菜单:要你、手上在做、替你盯着、在留意的事、攒着等你空、主动程度,底部可以直接跟它说话。当前的菜单只有"当前工单""最近成果"两个子菜单和三个开关。</div></div>
</div>
<ul class="r-marks" id="marks-menu"></ul>

<h2 class="r-h2" id="table">三、差异总表 <small>共 <span id="shown"></span> 条</small></h2>
<p class="r-lead">每一行都能在"出处"里写的文件或函数里核对。"影响"指对"它主动推进、主动提醒"这条核心的影响。</p>
<div class="r-filters">
  <button data-k="cat" data-v="all">全部</button><button data-k="cat" data-v="missing">缺失</button><button data-k="cat" data-v="differ">偏差</button><button data-k="cat" data-v="match">一致</button><button data-k="cat" data-v="design">按设计不同</button><span class="sp"></span>
  <button data-k="surface" data-v="all">全部位置</button><button data-k="surface" data-v="panel">DSH 面板</button><button data-k="surface" data-v="mate">Mate</button><span class="sp"></span>
  <button data-k="impact" data-v="all">全部影响</button><button data-k="impact" data-v="高">高</button><button data-k="impact" data-v="中">中</button><button data-k="impact" data-v="低">低</button>
</div>
<table class="r-t" id="diffTable"><thead><tr><th>#</th><th>项目</th><th>当前实现</th><th>目标原型</th><th>判定</th><th>说明与出处</th></tr></thead><tbody id="diffBody"></tbody></table>

<h2 class="r-h2" id="next">四、建议的补齐顺序</h2>
<p class="r-lead">按"对核心的影响"和"改动成本"排,不是全部都要做。</p>
<ol class="r-prio">
  <li><div><b>补全 Mate 的状态机</b><span>先加 blocked、done 两个状态,再加 countdown。待回答和受阻已经能从 <code>action</code> 区分,"刚完成"可以从 <code>results</code> 得到,数据都在,只改 <code>Views.swift</code>。顺手把举手改成同一种形状、进度环改成真进度。</span></div></li>
  <li><div><b>把事项送到前台</b><span><code>mateSnapshot</code> 增加事项,Mate 菜单和面板加"在留意的事",每项带来历和"不是我的事 / 已经结束"。这是"从我的行为里长出来"的唯一可见入口。</span></div></li>
  <li><div><b>让通知说清楚</b><span>在气泡里带上来源(谁、哪个群)、范围(能做什么、不会做什么)和一句第一人称的话。需要后端把 report 摘要和授权范围结构化后传出来。</span></div></li>
  <li><div><b>先说后做,以及个人主动程度</b><span>后端要新增一种接单方式和个人设置(只能比团队规则更保守),前端加倒计时和设置面板。动手前先对照 docs/000 和 docs/002,确认不违反"没人要求的工作先只记录"。</span></div></li>
  <li><div><b>此刻信号与自动勿扰</b><span>读取 Codex 当前文件、读日历,使"在对的时刻开口"和"开会时憋着,会后一次说完"成立。再往后才是在群里替用户发消息。</span></div></li>
</ol>

<h2 class="r-h2" id="notes">说明与局限</h2>
<ul style="color:var(--r-ink2);max-width:860px;padding-left:20px">
  <li><b>面板是真实渲染,令牌是估计值。</b>面板的 <code>--dsw-alias-*</code> 取自宿主,仓库里没有它的真实数值。我用了常见的中性灰、状态色和 DeepSeek 品牌蓝(<code>#4D6BFE</code>)代替,见 <code>host-tokens.css</code>。所以面板里的具体色相不可当真,结构、间距、形状、文案可以。</li>
  <li><b>面板数据是测试夹具。</b>工单、线程和计数来自 <code>tests/fixtures/panel-server.ts</code> 加上我补的几张不同阶段的工单,不是真实运行数据。</li>
  <li><b>Mate 是按源码还原,不是截图,也没有运行。</b>SwiftUI 的阴影半径、系统按钮和菜单的外观是近似的。</li>
  <li><b>目标原型是现场渲染的。</b>用的是 <code>design-prototypes/mate</code> 里同一份 <code>tokens.css</code>、<code>components.css</code>、<code>assets.js</code>,规范改了,重新生成即可。</li>
  <li><b>重新生成:</b><code>npx vitest run --config design-prototypes/current/capture.config.ts</code>,然后 <code>node design-prototypes/current/build.mjs</code>。</li>
</ul>
</div>

${pages}
<script type="application/json" id="diffs-data">${json(DIFFS)}</script>
<script type="application/json" id="meta-data">${json(meta)}</script>
<script>
${read('design-prototypes/mate/assets.js')}
</script>
<script>
${read('design-prototypes/current/report.js')}
</script>
</body>
</html>
`
writeFileSync(new URL('design-prototypes/current/index.html', root), html)
console.log(`index.html ${(html.length / 1024).toFixed(0)} KB, ${DIFFS.length} diffs`)
