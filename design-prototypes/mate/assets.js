/* 超级助手 · 素材:图标、形象、标签。原型和规范页共用。 */
const ICONS = {
  // 来源
  dingtalk: ['钉钉', 'M2.5 3.5h11v7H7l-3.5 3v-3h-1z'],
  feishu: ['飞书', 'M2 8.5L14 2.5l-3 11-3-3.5zM8 10l1.5-3.5'],
  codex: ['Codex', 'M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5'],
  hifox: ['HiFox', 'M2.5 3l3 3.5h5l3-3.5v6.5L8 13.5 2.5 9.5zM6 9h.01M10 9h.01'],
  calendar: ['日历', 'M2.5 4h11v9.5h-11zM2.5 7h11M5.5 2.5v3M10.5 2.5v3'],
  // 领域
  trigger: ['触发', 'M8 2.5v3M8 10.5v3M2.5 8h3M10.5 8h3M8 8h.01'],
  matter: ['事项', 'M8 14V7.5M8 9.5C5 9.5 3.5 8 3.5 5.5 6.5 5.5 8 7 8 9.5zM8 7.5c0-2.6 1.6-4 4.5-4 0 2.6-1.8 4-4.5 4z'],
  ticket: ['工单', 'M2 4.5h12V7a1.2 1.2 0 0 0 0 2.4v2.1H2V9.4A1.2 1.2 0 0 0 2 7zM10 4.5v7'],
  assign: ['派工', 'M2.5 8h7M7 5l3 3-3 3M12 3v10'],
  mandate: ['授权', 'M8 2.5a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM5.5 9.5L4.5 14 8 12.5l3.5 1.5-1-4.5'],
  subscribe: ['订阅', 'M6.5 9.5l3-3M7 4.5l1-1a2.8 2.8 0 0 1 4 4l-1 1M9 11.5l-1 1a2.8 2.8 0 0 1-4-4l1-1'],
  rule: ['团队规则', 'M4 2.5h8v11H4zM6.5 6h3M6.5 8.5h3M6.5 11h1.5'],
  // 报告状态
  progress: ['进展', 'M8 2.5a5.5 5.5 0 1 0 5.5 5.5M8 8V2.5'],
  waiting: ['等待', 'M4.5 2.5h7M4.5 13.5h7M5 2.5c0 3 6 4.5 6 11M11 2.5c0 3-6 4.5-6 11'],
  ready: ['就绪', 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM5.5 8.2l1.8 1.8 3.2-3.6'],
  blocked: ['受阻', 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM5.5 8h5'],
  failed: ['失败', 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM6 6l4 4M10 6l-4 4'],
  dropped: ['无需处理', 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11z" stroke-dasharray="2 2.2'],
  // 它的动作
  stop: ['等等', 'M5.5 8V4a1 1 0 0 1 2 0v3.5M7.5 7V3a1 1 0 0 1 2 0v4M9.5 7V4a1 1 0 0 1 2 0v5c0 2.5-1.5 4.5-4 4.5S4 12 3.5 10.5L2.8 8.6a1 1 0 0 1 1.8-.8L5.5 9'],
  take: ['交给它', 'M2.5 9.5v4h11v-4M8 2.5v7M5 6.5l3 3 3-3'],
  chase: ['替你催', 'M4 7a4 4 0 0 1 8 0v3l1.5 2h-11L4 10zM6.5 14h3'],
  reply: ['替你回', 'M6.5 4L3 7.5 6.5 11M3 7.5h6.5a3.5 3.5 0 0 1 3.5 3.5v1'],
  desk: ['放你桌上', 'M3 3h10v7l-3 3H3zM10 13v-3h3'],
  queue: ['攒着', 'M3 5h10M3 8h10M3 11h6'],
  dnd: ['勿扰', 'M12.5 9.5A5 5 0 0 1 6.5 3.5a5 5 0 1 0 6 6z'],
  autonomy: ['主动程度', 'M3 4.5h10M3 11.5h10M6 3v3M10 10v3'],
  why: ['依据', 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 7.5v3.5M8 5h.01'],
  pr: ['PR', 'M5 3.5a1.3 1.3 0 1 0 0 .1M5 4.8v6.4M5 12.5a1.3 1.3 0 1 0 0 .1M11 12.5a1.3 1.3 0 1 0 0 .1M11 11.2V7a2 2 0 0 0-2-2H7.5M8.5 3.8L7.2 5l1.3 1.2'],
  doc: ['文档', 'M4 2.5h5.5l2.5 2.5v8.5H4zM9.5 2.5V5H12M6 8h4M6 10.5h4'],
  check: ['好了', 'M3 8.5l3 3 7-7'],
}
;(function injectSprite() {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('style', 'position:absolute;width:0;height:0'); svg.setAttribute('aria-hidden', 'true')
  svg.innerHTML = Object.entries(ICONS).map(([id, [, d]]) => `<symbol id="i-${id}" viewBox="0 0 16 16"><path d="${d}"/></symbol>`).join('')
  document.body.prepend(svg)
})()

const icon = (id, cls = '') => `<svg class="ic ${cls}" aria-hidden="true"><use href="#i-${id}"/></svg>`
const mateSVG = (state = 'idle', size = 56) => `<svg class="mate-svg" data-s="${state}" width="${size}" height="${size}" viewBox="0 0 56 56" aria-hidden="true">
  <rect class="m-body" width="56" height="56" rx="16"/>
  <g class="m-eyes"><rect class="m-eye" x="19" y="20" width="6" height="12" rx="3"/><rect class="m-eye" x="31" y="20" width="6" height="12" rx="3"/></g>
  <g class="m-happy"><path d="M18.5 29q3.5-6 7 0M30.5 29q3.5-6 7 0"/></g>
  <g class="m-worry"><rect x="19" y="21" width="6" height="11" rx="3"/><rect x="31" y="25" width="6" height="6" rx="3"/></g>
  <circle class="m-hand" cx="47" cy="9" r="5"/>
  <path class="m-z" d="M42 5h6l-6 6h6"/>
</svg>`

/* 业务状态到标签的唯一映射:同一个意思在哪里都长一样 */
const STAGES = {
  undelivered: ['输入未送达', 'attn', 'failed'], answer: ['待回答', 'attn', 'why'], review: ['待验收', 'attn', 'ready'],
  blocked: ['受阻', 'attn', 'blocked'], failed: ['执行失败', 'fail', 'failed'],
  acceptance_failed: ['验收未通过', 'fail', 'failed'], queued: ['排队中', '', 'queue'],
  idle: ['等待新触发', 'wait', 'waiting'], working: ['执行中', 'work', 'progress'],
}
const JUDGE = { act: ['可推进', 'line-attn'], wait: ['等变化', 'line-wait'], none: ['你在推进', 'line'] }
const AUTO = { remind: ['只提醒', 1], ask: ['先问我', 2], sayDo: ['先说后做', 3], do: ['直接做', 4] }
const LEVELS = { light: '轻', medium: '中', heavy: '要你' }
const stageTag = k => { const [t, c, i] = STAGES[k]; return `<span class="tag" data-t="${c}">${icon(i)}${t}</span>` }
const judgeTag = k => { const [t, c] = JUDGE[k]; return `<span class="tag" data-t="${c}">${t}</span>` }
const meter = v => `<span class="meter" data-v="${AUTO[v][1]}"><i></i><i></i><i></i><i></i></span>`
const autoTag = v => `<span class="tag" data-t="line">${meter(v)}${AUTO[v][0]}</span>`
const lvTag = l => `<span class="lv" data-l="${l}">${LEVELS[l]}</span>`
const srcChip = (s, place, who) => `<span class="src">${icon(s, 'sm')}<b>${ICONS[s][0]}</b>${place ? ` · ${place}` : ''}${who ? ` · ${who}` : ''}</span>`
const scopeChip = (text, no) => `<span class="scope ${no ? 'no' : ''}">${no ? '<span>' + text + '</span>' : text}</span>`
