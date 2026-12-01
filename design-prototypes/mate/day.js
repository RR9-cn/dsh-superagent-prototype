/* 它的一天:业务数据和剧本。依赖 assets.js 和 mate.js。 */
Object.assign(rooms, {
  data: { name: '数据组', msgs: [{ who: '王磊', text: '导出又超时了,月底对账要用', at: '昨天 18:12' }] },
  fe: { name: '前端组', msgs: [{ who: '王静', text: '@你 回调要不要保留原始 query?旧版 SSO 只回传 state', at: '08:47' }] },
  release: { name: '发布群', msgs: [{ who: '李想', text: '下午验', at: '昨天 17:30' }] },
})
Object.assign(files, {
  export: [['c', '// 超过 10 万行时按月拆分'], ['k', 'export function splitByMonth(rows: Row[]) {'], ['', '  if (rows.length <= LIMIT) return [rows]'],
    ['', '  const groups = groupBy(rows, r => r.month)'], ['', '  return Object.values(groups)'], ['', '}'], ['', ''], ['c', '// TODO: 测试']],
  auth: [['k', 'export function callbackUrl(req: Request) {'], ['', '  const url = new URL(req.url)'], ['hl', '  // 旧版 SSO 只回传 state,其余 query 会丢'],
    ['hl', '  const keep = url.searchParams'], ['', '  return `${BASE}/login/callback?${keep}`'], ['', '}']],
})
S.watch = [{ id: 'lx', who: '李想', what: '0.2 验收', src: 'feishu', place: '发布群', next: '14:00 还没动静就去问' }]
S.matters = [
  { id: 'export', title: '订单导出按月拆分', judge: 'act', trail: ['codex', 'codex', 'dingtalk'], now: '只差测试和 PR' },
  { id: 'sso', title: '登录回调保留 query', judge: 'act', trail: ['dingtalk'], now: '王静在等你回复' },
  { id: 'release', title: '周五发布 0.2', judge: 'wait', trail: ['feishu', 'dingtalk', 'feishu'], now: '等李想验收' },
  { id: 'contact', title: '钉钉通讯录权限', judge: 'none', trail: ['dingtalk', 'dingtalk'], now: '你在找管理员' },
  { id: 'proto', title: '面板设计原型', judge: 'none', trail: ['codex', 'codex', 'codex'], now: '你在 Codex 里改' },
]
const setMatter = (id, patch) => { const m = S.matters.find(x => x.id === id); if (m) Object.assign(m, patch); refresh() }
const dropMatter = id => { S.matters = S.matters.filter(x => x.id !== id); refresh() }
const say = text => bubble({ level: 'light', text })

/* 早上:今天会卡住你的三件事 */
function morning() {
  bubble({ level: 'medium', text: '早。今天有三件事可能会卡住你:', fade: 9,
    list: ['订单导出:数据组月底要用,只差测试', '登录回调:王静 08:47 问你的还没回', '周五发布:李想还没验收,发布说明没人写'] })
  setTimeout(offerExport, 1800)
}
const exportScope = [scopeChip('只改 export 模块'), scopeChip('开 PR'), scopeChip('在数据组回一句'), scopeChip('合并', true), scopeChip('动数据库', true)]
const exportWhy = [['强度', '<span class="tag mono" data-t="line">推断</span> 从你的 Codex 会话和数据组消息长出来'], ['团队规则', `${icon('rule', 'sm')} R3 可复现的缺陷可以先说后做`],
  ['你的设置', autoTag('sayDo')], ['策略版本', '<span class="mono">v17</span>']]
function offerExport() {
  const srcs = [srcChip('codex', '导出重构', '停在等你确认'), srcChip('dingtalk', '数据组', '王磊')]
  const mode = S.auto.tests
  if (mode === 'do') { startExport(); say('我先去补导出测试了。') }
  else if (mode === 'remind') bubble({ level: 'medium', text: '导出还差测试,记得补。', srcs, fade: 8 })
  else if (mode === 'ask') bubble({ level: 'heavy', text: '要我把导出的测试补上并开 PR 吗?', srcs, scopes: exportScope, mandate: exportWhy, need: { id: 'export', title: '补导出测试并开 PR', stage: 'answer' },
    acts: [{ label: '做吧', cls: 'go', icon: 'take', fn: startExport }, { label: '先不用', fn: () => say('好,下午再问你。') }] })
  else {
    countdown('补导出测试', 6)
    const el = bubble({ level: 'heavy', text: '6 秒后我开始补导出测试。不用回我,要拦就点“等等”。', srcs, scopes: exportScope, mandate: exportWhy, countdown: 6,
      acts: [{ label: '等等', cls: 'stop', icon: 'stop', fn: () => { endCountdown(); say('好,不动。导出那件我留着,下午再问你。') } },
        { label: '现在就做', fn: () => { endCountdown(); startExport() } }],
      onTimeout: () => { endCountdown(); startExport() } })
    onStopCountdown = () => { close(el); endCountdown(); say('好,先不动。') }
  }
}
function startExport() {
  // 交给它之后就是工单了,从“在留意的事”移到“手上在做”,一件事只出现在一处
  dropMatter('export')
  startJob({ id: 'export', slug: 'export-monthly-split', exec: 'codex', title: '补导出测试', steps: ['读你的改动', '补拆分测试', '跑全部测试', '开 PR'], per: 22,
    ack: ['data', '在弄了,上午给 PR。'], done: exportDone })
}
function exportDone() {
  post('data', 'bot', 'PR #1302 开好了:按月拆分,补了 3 个测试,全部通过。@王磊 帮忙看下。')
  note('pr', 'pr', 'PR #1302 · 等你看', '导出按月拆分 · 3 个测试全过')
  S.watch.unshift({ id: 'wl', who: '王磊', what: '评审 PR #1302', src: 'dingtalk', place: '数据组', next: '下午还没动静就提醒他' })
  S.log.push('导出按月拆分:开了 PR #1302')
  bubble({ level: 'medium', text: '导出的 PR 开好了,测试全过。放你桌上了。', fade: 8, stage: stageTag('review') })
}

/* 你切到某个文件:在那一刻提醒相关的事 */
let nudged = false
onOpenFile = f => {
  if (f !== 'auth' || nudged) return; nudged = true
  const answer = '只保留 state,其余参数去掉。今天下午修好。'
  const reply = () => { post('fe', 'bot', answer); dropMatter('sso'); S.log.push('替你回了王静登录回调的问题'); say('回了王静。') }
  const srcs = [srcChip('dingtalk', '前端组', '王静 · 08:47'), srcChip('codex', 'auth/callback.ts')]
  if (S.auto.reply === 'do') return reply()
  if (S.auto.reply === 'remind') return bubble({ level: 'medium', text: '你在看登录回调。王静上午问的还没回她。', srcs, fade: 8 })
  bubble({ level: 'heavy', text: '你在看登录回调。王静上午问要不要保留 query,还没回她。按“只保留 state”回她?', srcs,
    scopes: [scopeChip(`我会发:${answer}`)], need: { id: 'sso', title: '回王静:回调要不要保留 query', stage: 'answer' },
    acts: [{ label: '这样回', cls: 'go', icon: 'reply', fn: reply }, { label: '我自己回', fn: () => say('好。') },
      { label: '别再提这件', cls: 'plain', fn: () => { dropMatter('sso'); say('记住了,这件不再提醒。') } }] })
}

/* HiFox 上的同步任务卡住了 */
function startSync() {
  S.doing.push({ id: 'sync', slug: 'sync-dingtalk-members', exec: 'hifox', title: '同步钉钉成员', steps: ['拉取部门', '拉取成员', '写入名单', '校验'], per: 30,
    start: sim - 20, at: 0, blockAt: 2, onBlock: syncBlocked, done: () => { S.log.push('同步了钉钉成员:213 人'); say('成员同步好了,213 人。') } })
}
function syncBlocked() {
  bubble({ level: 'heavy', cls: 'blocked', text: '钉钉成员同步卡住了:缺 contact:user.base:readonly 权限。开好我接着做,不用重新交代。',
    stage: stageTag('blocked'), srcs: [srcChip('hifox', '任务 #8812')], need: { id: 'sync', title: '成员同步缺通讯录权限', stage: 'blocked', blocked: true },
    acts: [{ label: '我去开', cls: 'go', fn: () => {
      S.flags.perm = true
      S.watch.push({ id: 'perm', who: '你', what: '开通讯录读取权限', src: 'dingtalk', place: 'IT 支持', next: '开好我自动接着同步' })
      setMatter('contact', { judge: 'none', now: '你去开权限了,我等着' }); say('好,开好我接着做。')
    } }, { label: '先停下', cls: 'plain', fn: () => { stopJob('sync'); say('停了。已拉取的部门留着,下次接着用。') } }] })
}
function permissionGranted() {
  if (!S.flags.perm) return
  const job = S.doing.find(j => j.id === 'sync'); if (!job) return
  job.paused = false; S.watch = S.watch.filter(w => w.id !== 'perm'); dropMatter('contact')
  say('通讯录权限开好了,我接着同步。')
}

/* 你在开会:憋着,会后一次说完 */
function quietSay(text) { if (quiet()) { S.queue.push({ text, at: fmt(sim) }); refresh() } else say(text) }
onQuietEnd = () => {
  if (!S.queue.length) return
  const items = S.queue.splice(0)
  bubble({ level: 'medium', text: `你忙的时候攒了 ${items.length} 件,一次说完:`, list: items.map(i => `${i.at} ${i.text}`), fade: 12,
    acts: [{ label: '知道了', cls: 'go' }], onTimeout: () => {} })
}

/* 桌上的东西没人看 */
onNoteOpen = id => say(id === 'pr' ? '好,你看了。王磊那边我接着盯。' : '好。')
function prReminder() {
  if (!S.notes.some(n => n.id === 'pr')) return
  bubble({ level: 'medium', text: 'PR #1302 在你桌上两个多小时了。王磊说下午要用,你先过一眼?', fade: 9, stage: stageTag('review'),
    acts: [{ label: '这就看', cls: 'go', fn: () => { takeNote('pr'); onNoteOpen('pr') } }, { label: '等会儿' }] })
}

/* 替你去推别人 */
function chase() {
  const ask = '@李想 0.2 验收怎么样了?周四要发。'
  const doIt = () => { post('release', 'bot', ask); S.flags.chased = true; S.watch = S.watch.map(w => w.id === 'lx' ? { ...w, next: '问过了,等他回' } : w); S.log.push('替你催了李想验收'); refresh() }
  const srcs = [srcChip('feishu', '发布群', '李想 · 昨天 17:30 “下午验”')]
  if (S.auto.chase === 'do') { doIt(); say('李想两小时没动静,我在发布群问了一句。') }
  else if (S.auto.chase === 'ask') bubble({ level: 'heavy', text: '李想说下午验收,两小时没动静了。我去发布群问他一句?', srcs, scopes: [scopeChip(`我会发:${ask}`)],
    need: { id: 'chase', title: '要不要催李想验收', stage: 'answer' }, acts: [{ label: '问吧', cls: 'go', icon: 'chase', fn: doIt }, { label: '别催', fn: () => say('好,不催。') }] })
  else bubble({ level: 'medium', text: '李想还没验收,你要不要问问他?', srcs, fade: 8 })
}
function lixiangReplies() {
  post('release', '李想', '刚验完,通过了。周四发。')
  S.watch = S.watch.filter(w => w.id !== 'lx'); setMatter('release', { judge: 'act', trail: [...S.matters.find(m => m.id === 'release').trail, 'feishu'], now: '验收过了,发布说明没人写' })
  const go = () => { dropMatter('release'); startJob({ id: 'notes', slug: 'release-notes-0.2', exec: 'codex', title: '起草发布说明', steps: ['收集已合并 PR', '按功能分组', '写草稿'], per: 10, done: releaseDone }) }
  const scopes = [scopeChip('只写草稿'), scopeChip('打 tag', true), scopeChip('发布', true)]
  const mode = S.auto.draft
  if (mode === 'do') { go(); say('验收过了。发布说明还没人写,我先起草。') }
  else if (mode === 'ask') bubble({ level: 'heavy', text: '验收过了,发布说明还没人写。要我起草吗?', scopes, need: { id: 'notes', title: '要不要起草发布说明', stage: 'answer' }, acts: [{ label: '写吧', cls: 'go', fn: go }, { label: '不用' }] })
  else if (mode === 'remind') bubble({ level: 'medium', text: '验收过了,发布说明还没人写。', fade: 8 })
  else {
    countdown('起草发布说明', 6)
    const el = bubble({ level: 'heavy', text: '验收过了。6 秒后我开始起草发布说明。', countdown: 6, scopes,
      acts: [{ label: '等等', cls: 'stop', icon: 'stop', fn: () => { endCountdown(); say('好,不写。') } }], onTimeout: () => { endCountdown(); go() } })
    onStopCountdown = () => { close(el); endCountdown(); say('好,先不动。') }
  }
}
function releaseDone() {
  note('rn', 'doc', '0.2 发布说明草稿', '新增 4 项 · 修复 7 项 · 1 处措辞待定')
  S.log.push('起草了 0.2 发布说明')
  const send = () => { post('release', 'bot', '0.2 发布说明草稿:新增 4 项,修复 7 项。有问题直接回这里。'); say('发了。') }
  if (S.auto.reply === 'do') return send()
  bubble({ level: 'heavy', text: '发布说明草稿好了,放你桌上。要发到发布群吗?', scopes: [scopeChip('发到发布群'), scopeChip('打 tag', true), scopeChip('发布', true)],
    need: { id: 'rn', title: '发布说明要不要发到群里', stage: 'review' }, acts: [{ label: '发吧', cls: 'go', icon: 'reply', fn: send }, { label: '我先看看' }] })
}

/* 下班 */
function endOfDay() {
  S.dayOver = true
  const left = S.notes.length ? `桌上还有 ${S.notes.length} 样东西等你看。` : ''
  bubble({ level: 'medium', text: `今天我推进了 ${S.log.length} 件。${left}明早 9:00 我先去催王磊合 PR。`, list: S.log, fade: 14 })
  playing = false; $('#play').textContent = '已到下班'; $('#play').disabled = true
}

/* 跟它说话 */
$('#talk').addEventListener('submit', e => {
  e.preventDefault()
  const t = $('#talkIn').value.trim(); if (!t) return
  $('#talkIn').value = ''
  const j = S.doing.find(x => !x.paused)
  if (/别|先不|停/.test(t) && j) { stopJob(j.id); return say(`好,「${j.title}」停下了。做了一半的留在分支上。`) }
  if (/催/.test(t)) return say('好,我去催。')
  if (/在做什么|干嘛|进展/.test(t)) return say(statusText(mood()))
  S.matters.unshift({ id: 'said-' + Date.now(), title: t.length > 14 ? t.slice(0, 14) + '…' : t, judge: 'act', trail: ['check'], now: '你直接说的,我先看现状' })
  say('好,记下了。我先看看现在做到哪,有进展主动说。')
})

plan = [
  [540, morning],
  [541, startSync],
  [575, () => openFile('auth')],
  [660, () => { setQuiet('meeting', true); S.queue.push({ text: '日历:11:00 周会,我先不打扰你', at: '11:00' }) }],
  [668, () => quietSay(S.notes.some(n => n.id === 'pr') || S.log.length ? '王磊在 PR #1302 留了 2 条命名评论,我已经改好推上去了' : '数据组又问了一次导出,我回了“在弄”')],
  [690, () => quietSay('王静问登录修好没有,我回了“今天下午”')],
  [705, () => setQuiet('meeting', false)],
  [790, prReminder],
  [840, chase],
  [868, () => { if (S.flags.chased) lixiangReplies() }],
  [880, permissionGranted],
  [915, () => { if (!S.flags.chased) lixiangReplies() }],
  [1080, endOfDay],
]
renderRooms(); renderCode(); refresh()
// 地址加 #panel 时直接展开面板,方便截图和评审
if (location.hash === '#panel') togglePanel(true)
