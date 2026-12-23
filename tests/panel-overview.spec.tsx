// @vitest-environment jsdom
// The overview.
import { expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, all, find, tab, click, type, text, under } from './fixtures/panel.tsx'
import { server, droppedReply, threadSummary } from './fixtures/panel-server.ts'

usePanel()
it('shows a stopped DingTalk listener with its start action, and takes no space once it listens', async () => {
  server.dingTalk = { listener: { state: 'stopped' } }
  await mount()
  expect(text()).toContain(zh['dingTalkListener.stopped'])
  expect(server.requests.some(request => request.method === 'POST' && request.path.startsWith('dingtalk/listener'))).toBe(false)
  await click(zh.dingTalkListenerStart)
  expect(text()).not.toContain(zh.dingTalkListener)
  expect(server.requests.filter(request => request.method === 'POST').map(request => request.path))
    .toEqual(['dingtalk/listener/start'])
})
it('keeps a listening DingTalk listener off the overview', async () => {
  server.dingTalk = { listener: { state: 'listening', detail: 'Event needs review: missing_request' } }
  await mount()
  expect(text()).not.toContain(zh.dingTalkListener)
  expect(text()).not.toContain('Event needs review: missing_request')
})
it('shows the reason when the operator cannot start a stopped listener', async () => {
  server.dingTalk = { listener: { state: 'stopped' } }
  server.listenerStartProblem = 'Add an authorized DingTalk sender before starting the listener.'
  await mount()
  await click(zh.dingTalkListenerStart)
  expect(document.querySelector('.dt-toast')?.textContent).toBe(server.listenerStartProblem)
  expect(text()).toContain(zh['dingTalkListener.stopped'])
})
it('shows problems, work waiting on the operator and one section of counts, each linking to its page', async () => {
  await mount()
  expect(tab(zh['tab.overview']).getAttribute('aria-selected')).toBe('true')
  expect(all('[role="tab"]').map(tab => tab.textContent)).toEqual(['首页', '事项', '消息', '消息中心', '评测', '设置'])
  expect(all('.dt-section-title').map(title => title.textContent)).toEqual(['系统问题2', '等你处理2', '其余全部事项 全部消息'])
  expect(all('.dt-cards .dt-ticket-stage').map(item => item.textContent)).toEqual(['待回答', '执行失败'])
  expect(all('.dt-cards .dt-att-what').map(item => item.textContent)).toEqual(['飞书 来源异常', '评估未完成：这个文案好奇怪'])
  // Actions sit below the title and Threads, apart from the stage, each with its icon.
  expect(all('.dt-ticket').every(row => row.querySelector('.dt-ticket-stage button, .dt-ticket-stage a') === null
    && [...row.querySelectorAll('.dt-ticket-actions button, .dt-ticket-actions a')].every(action => action.querySelector('svg')))).toBe(true)
  expect(text()).toContain('来源会在每次轮询时自动重试')
  expect(text()).toContain('需要确认按钮颜色')
  expect(all('.dt-stat').map(stat => stat.textContent)).toEqual(['在做0', '在等别人0', '在留意0', '执行中2 / 3', '排队0', '过去 24 小时', '到达12', '被过滤2', '已评估5', '接单或续做1'])
  expect(all('.dt-chip').map(chip => chip.textContent)[0]).toBe('GitHub#42CI 失败1')
  expect(document.querySelector('.dt-chip-problem')?.textContent).toBe('CI 失败1')
  expect(document.querySelector<HTMLAnchorElement>('a.dt-chip-link')?.href).toBe('https://github.com/acme/widgets/pull/42')
  await click(zh['home.allWork'])
  expect(tab(zh['tab.execution']).getAttribute('aria-selected')).toBe('true')
})

it('re-evaluates or dismisses an unjudged Eval from the problem list', async () => {
  await mount()
  await click(zh.requeue)
  expect(server.requests.some(request => request.path === 'triggers/e3/requeue' && request.method === 'POST')).toBe(true)
  await click(zh.dismiss)
  expect(server.requests.some(request => request.path === 'decisions/u1/dismiss' && request.method === 'POST')).toBe(true)
  expect(server.requests.filter(request => request.path === 'overview').length).toBeGreaterThan(2)
})

it('opens the Thread of an unjudged Eval at its Trigger from the problem list', async () => {
  await mount()
  await click('评估未完成：这个文案好奇怪')
  expect(server.requests.some(request => request.path.startsWith('threads/feishu:oc_1:om_root'))).toBe(true)
  expect(document.querySelector('.dt-highlight')?.textContent).toContain('message e3')
})

it('follows the last day\'s counts to the status of each stage', async () => {
  await mount()
  // Arrived Triggers include filtered ones, which have no Thread, so no list has that count to link to.
  expect(all('.dt-stat button').map(button => button.textContent)).toEqual(['0', '0', '0', '2', '1'])
  await click(all('.dt-stat button')[3]!)
  expect(find(zh['tab.source'], '.dt-subtab').getAttribute('aria-selected')).toBe('true')
  await click(zh.sourceFilteredTitle)
  expect(text()).toContain('looks wrong')
  expect(text()).toContain(zh['reason.source_disabled'])
})

it('offers each Ticket that needs a person its actions on the overview: answer in its Channel, retry or open a failed worker, and stop',
  async () => {
  await mount()
  expect(all('.dt-ticket-actions a').map(link => [link.textContent, link.getAttribute('href')])).toEqual([['去飞书回答',
    'https://applink.feishu.cn/client/chat/open?openChatId=oc_1']])
  expect(all('.dt-ticket-note').map(note => note.textContent)).toContain('LlmError: no adapter registered for provider "provider-a"')
  await click(zh.retry)
  await click(zh.confirm)
  expect(server.requests.some(request => request.path === 'tickets/t4/retry' && request.method === 'POST')).toBe(true)
  await click(all('.dt-ticket-actions button').find(button => button.textContent === '打开 Session')!)
  expect(server.opened).toEqual(['worker-t4'])
  await click(all('.dt-ticket-actions button').filter(button => button.textContent === '停止').at(-1)!)
  await click(zh.confirm)
  expect(server.requests.some(request => request.path === 'tickets/t4/stop' && request.method === 'POST')).toBe(true)
  expect(text()).not.toContain('截图工具')
})

it('shows paused processing as a system problem with its resume action, and says so on the Policy records', async () => {
  server.settings = { ...server.settings, paused: true }
  await mount()
  expect(text()).toContain(zh.problemPaused)
  await under(zh['tab.eval'])
  expect(text()).toContain(zh.evalRecordsPaused)
  await click(zh.resumeWhere)
  expect(tab(zh['tab.execution']).getAttribute('aria-selected')).toBe('true')
  await click(zh['tab.overview'])
  await click(find(zh.resumeProcessing, '.dt-att button'))
  await click(zh.confirm)
  expect(server.requests.find(request => request.path === 'executor/pause')).toMatchObject({ method: 'POST', body: { paused: false } })
})

it('offers the step that fixes a settings problem as a button on the overview', async () => {
  server.settings = { ...server.settings, policy: { ...server.settings.policy, sources: { feishu: { allowed: [], admission: {} },
    github: { allowed: [], admission: {} } } } }
  await mount()
  expect(text()).toContain(zh.problemNoAllowed)
  await click(zh.actionAddAllowed)
  expect(tab(zh['tab.settings']).getAttribute('aria-selected')).toBe('true')
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['term.eval'])
})

it('counts the messages not sent in the last day, linking to the Source status, and shows nothing when there are none', async () => {
  await mount()
  expect(all('.dt-stat-label').map(label => label.textContent)).not.toContain(zh.flowDroppedLabel)
  server.dropped = [droppedReply('m2', 1, 'feishu', 'channelGone'), droppedReply('m1', 2, 'github', 'channelIgnored'), droppedReply('m0',
    30, 'feishu', 'channelGone')]
  await remount()
  const stat = all('.dt-stat').find(item => item.querySelector('.dt-stat-label')?.textContent === zh.flowDroppedLabel)!
  expect(stat.textContent).toBe(`${zh.flowDroppedLabel}2`)
  await click(stat.querySelector('button')!)
  expect(tab(zh['tab.source'])?.getAttribute('aria-selected')).toBe('true')
})

it('names a failing part of dsh-superagent itself by its label', async () => {
  server.health = { launch: { state: 'error', detail: 'spawn failed' }, relay: { state: 'ready', detail: 'Nothing waiting' } }
  await mount()
  expect(all('.dt-cards .dt-att-what').map(item => item.textContent)).toContain(zh.problemRuntime.replace('{name}', zh['health.launch']))
  expect(text()).toContain('spawn failed')
})

it('words a refused retry in the interface language by its code', async () => {
  await mount()
  // Simulate another user retrying the ticket after the overview loaded.
  server.person = server.person.map(ticket => ticket.id === 't4' ? { ...ticket, actions: { ...ticket.actions, retry: false } } : ticket)
  await click(find(zh.retry, '.dt-ticket-actions button'))
  await click(zh.confirm)
  expect(document.querySelector('.dt-toast')?.textContent).toBe(zh['userError.notRetryable'])
  expect(text()).not.toContain('Only an open ticket can be retried, and only when its worker last reported failed or blocked and no person has sent a message since, or when delivering an Input to its worker failed')
})

it('shows the overview in English', async () => {
  await mount(en)
  expect(all('.dt-section-title').map(title => title.textContent)).toEqual([`${en.problems}2`, `${en.pendingTickets}2`,
    `${en['home.rest']}${en['home.allWork']} ${en['home.allMessages']}`])
  expect(all('.dt-cards .dt-ticket-stage').map(item => item.textContent)).toEqual([en['stage.answer'], en['stage.failed']])
  expect(all('.dt-stat-label').map(label => label.textContent)).toEqual([en['work.group.working'], en['work.group.waiting'], en['work.group.watch'],
    en.executingLabel, en.queuedLabel, en.lastDay, en.flowReceivedLabel, en.flowFilteredLabel, en.flowJudgedLabel, en.flowAcceptedLabel])
})

it('lists the unavailable Evals one by one, without the health entry that counts them as a failure of dsh-superagent', async () => {
  server.health.evals = { state: 'error', detail: '1 Eval(s) unavailable in the last hour without a later judgement' }
  await mount()
  expect(all('.dt-cards .dt-att-what').map(item => item.textContent)).toEqual(['飞书 来源异常', '评估未完成：这个文案好奇怪'])
  expect(text()).not.toContain(zh['health.evals'])
})

it('says when no Source is on, an Eval is past its deadline or a message keeps failing, each with the way to it', async () => {
  for (const kind of ['feishu']) server.settings.sources[kind] = { ...server.settings.sources[kind]!, enabled: false }
  server.threads = [threadSummary({ key: 'github:9', title: '#9 迟迟未决', stage: 'evaluating',
    evaluating: { id: 'v9', triggers: 1, strength: 'inferred', startedAt: '2026-08-31T23:58:00Z', deadline: '2026-09-01T00:00:00Z' } })]
  server.failing = [{ id: 'm1', channel: { source: 'github', thread: 'github:42', address: { number: '42' } },
    text: '已修复', attempts: 4,
    error: 'HTTP 502 from GitHub' }]
  await mount()
  const titles = () => all('.dt-cards .dt-att-what').map(item => item.textContent)
  // The Feishu Source is off, so its error is no problem any more.
  expect(titles()).toEqual([zh.problemNoSource, '评估超时未决定：#9 迟迟未决', '评估未完成：这个文案好奇怪', 'GitHub 回复发送失败（已重试 4 次）'])
  expect(text()).toContain('HTTP 502 from GitHub')
  await click(zh.actionOpenSources)
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['settingsGroup.source'])
  await click(tab(zh['tab.overview']))
  await click('评估超时未决定：#9 迟迟未决')
  expect(server.requests.some(request => request.path.startsWith('threads/github:9'))).toBe(true)
})
it('puts steps about to run first with their hold, and a failing replay as a banner linking to its result', async () => {
  const step = { id: 's1', text: '在「中转站流水线」里重试主机部署', quote: '原会话里对方说「放开了」', dueAt: new Date(Date.now() + 90_000).toISOString() }
  server.matters = [{ kind: 'matter', id: 'm1', title: '中转站接入流水线', at: '2026-09-22T00:00:00Z', action: 'act', next: '重试主机部署',
    messages: 3, people: 1, chats: [], group: 'you', step }]
  server.evals.overview = { cases: [], running: null, runs: [{ id: 'r1', at: '2026-09-22T00:00:00Z', status: 'done', code: 'abc1234', prompt: 1,
    model: 'm', messages: { pass: 40, total: 41, drafts: 0, unlabeled: 0, flaky: 0 }, severe: 1, checks: { pass: 3, fail: 0, pending: 0 }, extraChats: 0,
    fields: {} as never, categories: {}, confusion: {}, calls: 100, failedCases: [], releasable: false, cases: {} }] }
  await mount()
  expect(text()).toContain('回放评估：代码 abc1234 有 1 个严重错误或未通过的检查，不能上线。')
  expect(all('.dt-section-title').map(title => title.textContent)[1]).toBe(`${zh['home.now']}1`)
  expect(text()).toContain('原会话里对方说「放开了」')
  await click(find(zh['work.hold']))
  expect(server.requests.find(request => request.path === 'mate/steps/hold')).toMatchObject({ body: { workId: 'm1', stepId: 's1' } })
  await click(zh['replay.openRun'])
  expect(tab(zh['tab.replay']).getAttribute('aria-selected')).toBe('true')
})

it('opens one matter from home with two linked tickets and readable evidence',async()=>{
  const at='2026-12-19T03:00:00Z'
  server.matters=[{kind:'matter',id:'mix',title:'混剪排查',group:'you',at,action:'wait',next:'核对编号',ticketCount:2,people:1,messages:1,chats:[]}]
  server.works.mix={kind:'matter',id:'mix',title:'混剪排查',group:'you',events:[{kind:'message',id:'m',at,actor:{source:'dingtalk',id:'li'},operator:false,
      origin:{conversationId:'c',messageId:'m',senderId:'li'},senderName:'小李',conversationName:'产品讨论',direct:false,text:'1.1.13'}],chats:[],
    matter:{at,action:'wait',progress:'正在查',next:'等原片',background:'',reason:''},
    aggregate:{execution:[
      {id:'ready',thread:'session',turn:'inspect',at,kind:'工单报告',state:'ready',text:'就绪'},
      {id:'drop',thread:'session',turn:'other',at,kind:'工单报告',state:'dropped',text:'结束跟踪'},
      {id:'direct',thread:'session',turn:'repair',at,kind:'你在 Codex 推进',state:'running',text:'修复切片'},
      {id:'delegated',thread:'session',turn:'inspect',at,kind:'已委托 Codex',state:'completed',text:'核对原片'},
      {id:'accept',thread:'session',turn:'inspect',at,kind:'工单验收',state:'accept',text:'复现依据已核对',proof:'proof-v1'}
    ],worker:{sessionId:'worker-mix',delivered:true},workers:[{id:'failed-1',input:'新消息',excerpt:'补充样本',entered:at,visible:at,decided:undefined,ticket:undefined,fragment:undefined,state:'需手动重试',at,attempts:3,actions:[],reason:'等待恢复会话',next:undefined}],mine:false,sources:[{source:'DingTalk',group:'dm',reference:'m2',at,direct:true,senderName:'小李',conversationName:'李工',imageStatus:'unavailable'},
      {source:'Codex',group:'session',reference:'session',at,conversationName:'下载检查'}],primary:'0',version:1,id:'mix',title:'混剪排查',revision:1,progress:'正在查',next:'等原片',paused:false,closed:false,
      tickets:['排查上传','复核切片'].map((title,i)=>({id:String(i),title,updatedAt:at,action:undefined,stage:'working',retry:false,scope:i?undefined:{actions:['dispatch'],workspace:'/fixture',environment:'local',level:'ask',version:3,reason:'等待确认',evidence:['上传记录'],doneWhen:['提交排查报告']},summary:'已开始',question:undefined})),
      entries:[{id:'fact1',type:'fact',latest:{id:'v1',text:'机型已核实',at,sources:[]}}],
      changes:[{revision:1,progress:'正在查',next:'等原片',at,reason:'收到机型'}],evidence:[],actions:[],turns:[],decisions:[]}}
  await mount()
  expect(text().match(/混剪排查/g)).toHaveLength(1)
  await click(find('混剪排查'))
  await click('打开 Worker 会话')
  expect(server.opened).toContain('worker-mix')
  expect(text()).not.toContain('还没有关联会话')
  expect(text()).toContain('正在查')
  expect(text()).toContain('事项处理失败')
  expect(text()).toContain('等待恢复会话')
  await click(find('新消息 · 查看处理记录','summary'))
  for(const label of ['模型读到','送达会话','补充样本','增量编号 failed-1'])expect(text()).toContain(label)
  expect(find('重试这条进展')).toBeTruthy()
  expect(text()).toContain('钉钉群聊 · 产品讨论 · 小李')
  await click('关联信息')
  expect(text()).toContain('钉钉私聊 · 李工 · 小李 · 图片未能识别')
  expect(text()).toContain('Codex · 下载检查')
  await click('认知与记忆')
  expect(text()).toContain('机型已核实')
  await click('执行与工单 2')
  for(const label of ['你在 Codex 推进','已委托 Codex','复现依据已核对','验收通过','已就绪','无需处理'])expect(text()).toContain(label)
  expect(document.querySelectorAll('.detailContent a[href="codex://threads/session"]')).toHaveLength(1)
  for(const label of ['排查上传','复核切片','暂停跟进','上传记录','提交排查报告','规则 v3','等待确认']) expect(text()).toContain(label)
  await click(find('暂停跟进'))
  expect(server.requests.find(r=>r.path==='matters/mix/change')?.body).toMatchObject({revision:1,action:'pause'})
})

it('shows an empty execution timeline without suggesting a ticket exists',async()=>{
  const at='2026-12-19T03:00:00Z'
  server.matters=[{kind:'matter',id:'empty',title:'待核对资料',group:'waiting',at,action:'wait',next:'等资料',ticketCount:0,people:0,messages:0,chats:[]}]
  server.works.empty={kind:'matter',id:'empty',title:'待核对资料',group:'waiting',events:[],chats:[],
    matter:{at,action:'wait',progress:'',next:'等资料',background:'',reason:''},
    aggregate:{execution:[],worker:{sessionId:'worker-empty',delivered:false},workers:[],mine:false,sources:[],primary:undefined,version:2,id:'empty',title:'待核对资料',revision:1,
      progress:'',next:'等资料',paused:false,closed:false,tickets:[],entries:[],changes:[],evidence:[],actions:[],turns:[],decisions:[]}}
  await mount()
  await click(find('待核对资料'))
  expect(text()).toContain('已绑定，等待首次投递')
  expect(text()).not.toContain('打开 Worker 会话')
  await click('执行与工单 0')
  expect(text()).toContain('还没有关联的 Codex 执行记录')
})

it('answers the exact pending ticket, reviews a different ticket and focuses matter search',async()=>{
  const at='2026-12-19T03:00:00Z'
  const row={kind:'matter' as const,id:'m1',title:'混剪排查',group:'you' as const,at,action:'wait' as const,
    next:'缺少编号',ticketCount:1,people:1,messages:1,chats:[]}
  server.matters=[
    {...row,primary:{id:'one',action:'answer',updatedAt:at,threadId:'12345678-1234-1234-1234-123456789012',summary:undefined}},
    {...row,id:'m2',title:'导出',primary:{id:'two',action:'review',updatedAt:at,threadId:undefined,summary:'样例已验证'}}]
  await mount()
  expect(find('打开 Codex').getAttribute('href')).toBe('codex://threads/12345678-1234-1234-1234-123456789012')
  await click('回答')
  await type(document.querySelector<HTMLInputElement>('[placeholder="补充给这张工单"]')!,'A-123')
  await click('发送回答')
  expect(server.requests.find(r=>r.path==='mate/tickets/one/answer')?.body).toEqual({updatedAtMs:Date.parse(at),text:'A-123'})
  await click('查看验收')
  expect(text()).toContain('样例已验证')
  await click('验收通过')
  expect(server.requests.find(r=>r.path==='mate/tickets/two/accept-review')?.body).toEqual({updatedAtMs:Date.parse(at)})
  // The stretched hit area of a row link would intercept clicks on the entire panel.
  expect(document.querySelector('.dt-navigation .dt-open')).toBeNull()
  await click(document.querySelector<HTMLElement>('.dt-navigation > .dt-search-matters')!)
  expect(document.activeElement).toBe(document.querySelector('.dt-matter-search'))
})
