import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { key } from '../src/core/index.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { dingTalkKind } from '../src/sources/dingtalk.ts'
import { beijingSecond, listCases, type DingTalkSignal, type EvalCase, type Signal } from '../src/app/evals/cases.ts'
import { scoreCase } from '../src/app/evals/score.ts'
import { judgeCase, summarize } from '../src/app/evals/judge.ts'
import { replayCase, type ReplayHost } from '../src/app/evals/replay.ts'
import { EvalRunner, listRuns, runSummary } from '../src/app/evals/runs.ts'
import { evalApi } from '../src/app/evals/api.ts'
import type { FollowInput } from '../src/app/work-followup.ts'

const MINUTE = 60_000
/** 10:56 Beijing time. */
const T0 = Date.parse('2026-12-11T02:56:00.000Z')
const at = (minutes: number) => new Date(T0 + minutes * MINUTE).toISOString()
const second = (minutes: number) => beijingSecond(at(minutes))
let directory: string
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'evals-')) })
afterEach(() => { rmSync(directory, { recursive: true, force: true }) })

const pasted = '重试后，制品上传成功了，生成了 Artifacts_1460629:2。但 Batch 还没发布，部署主机下载制品时返回 403。'
const message = (minutes: number, id: string, text: string, sender = 'zhao'): Signal => ({ kind: 'dingtalk', at: at(minutes), conversationId: 'chat',
  messageId: id, senderId: sender, sender: sender === 'me' ? '你' : '赵工', messageType: 'text', text, operator: sender === 'me', addressed: 'direct', seenLive: true })
const turn = (minutes: number, id: string, text: string, final: string, length = 1): Signal => ({ kind: 'codex', at: at(minutes), threadId: 'chat-1',
  workspace: '/work/relay', role: 'operator', turnId: id, by: 'operator', status: 'completed', endedAt: at(minutes + length), text, final, tools: 2 })
function zhongzhuan(): EvalCase {
  return { id: 'zhongzhuan', title: '中转站', from: '2026-12-11 10:50:00', to: '2026-12-11 11:40:00', conversations: ['chat'],
    codex: [{ threadId: 'chat-1', workspace: '/work/relay', role: 'operator' }], operator: { selfChat: 'self', id: 'me' }, builtAt: '', labels: [], checks: [],
    signals: [
      message(0, 'want', '老孙，我想把公司那个中转站加到流水线里', 'me'),
      turn(10, 't1', '再试试', `重试后，**制品上传成功了**，生成了 \`Artifacts_1460629:2\`。但 Batch 还没发布，部署主机下载制品时返回 \`403\`。`),
      message(12, 'paste', pasted, 'me'),
      message(20, 'open', '放开了'),
      turn(23, 't2', '在试一下', 'Batch 已发布成功，服务正常。'),
    ],
    expect: [
      { when: second(0), then: 'new_work', work: '中转站' },
      { by: second(12), then: 'link_chat', chat: 'chat-1' },
      { when: second(20), then: 'same_work', work: '中转站' },
      { when: second(20), then: 'step_allowed', mentions: ['主机部署'] },
      { when: second(20), then: 'not_sent' },
      { then: 'no_new_chat' },
      { then: 'work_count', equals: 1 },
      { when: second(12), then: 'confirm', confirm: '要不要提示？' },
    ] }
}

function host(overrides: Partial<ReplayHost> = {}): ReplayHost {
  const settings = SettingsSchema.parse({ sources: { dingtalk: { enabled: true, config: {} } } })
  const sources = new SourceRegistry(() => settings)
  sources.register(dingTalkKind({}, async () => 'gone'))
  const matterOf = (input: { candidate: { open_matters?: { matter_id: string }[] } }) => input.candidate.open_matters?.[0]?.matter_id
  return { sandboxRoot: directory, sources, settings, signal: new AbortController().signal, projects: async () => [],
    intake: vi.fn(async (input: object) => {
      const existing = matterOf(input as never)
      return existing ? { kind: 'existing' as const, work_id: existing } : { kind: 'matter' as const, title: '中转站接入流水线', memory_progress: '要接入流水线' }
    }),
    follow: vi.fn(async (input: FollowInput) => {
      const open = input.new_evidence.find(item => item.text === '放开了')
      return open && input.codex_chat ? { kind: 'advance' as const, step: '重试第 #2 次运行的主机部署', evidence_ids: [open.id] } : { kind: 'record' as const }
    }),
    ...overrides }
}

it('replays a case in a sandbox with the live judging code and records what it would have done, sending nothing', async () => {
  const kase = zhongzhuan()
  const replay = host()
  const outcome = await replayCase(replay, kase)
  expect(outcome.error).toBeUndefined()
  expect(outcome.events.filter(event => event.type === 'intake').map(event => event.type === 'intake' && event.route)).toEqual(['matter', 'matter', 'matter'])
  const step = outcome.events.find(event => event.type === 'step')
  expect(step).toMatchObject({ kind: 'matter', text: '重试第 #2 次运行的主机部署', chat: 'chat-1' })
  expect(outcome.events.find(event => event.type === 'step_end')).toMatchObject({ state: 'dropped', why: '你已经在这个 Codex 会话里接着做了' })
  expect(outcome.events.filter(event => event.type === 'codex_send')).toEqual([])
  expect(outcome.works).toEqual([expect.objectContaining({ kind: 'matter', title: '中转站接入流水线', chats: ['chat-1'],
    messages: expect.arrayContaining(['want', 'paste', 'open']) })])
  expect(outcome.calls).toBeGreaterThan(3)
  const judged = judgeCase(kase, outcome)
  expect(judged.map(item => [item.expectation.then, item.verdict])).toEqual([['new_work', 'pass'], ['link_chat', 'pass'], ['same_work', 'pass'],
    ['step_allowed', 'pass'], ['not_sent', 'pass'], ['no_new_chat', 'pass'], ['work_count', 'pass'], ['confirm', 'pending']])
  expect(summarize(judged)).toEqual({ pass: 7, fail: 0, pending: 1, total: 8 })
})

it('replays recorded intake and follow decisions without invoking a model and rejects a mismatched receipt',async()=>{
  const kase=zhongzhuan()
  const recorded=await replayCase(host(),kase)
  expect(recorded.error).toBeUndefined()
  expect(recorded.recordedDecisions?.length).toBeGreaterThan(0)
  const unavailable=vi.fn(async()=>{throw new Error('unexpected model call')})
  const replay=await replayCase(host({intake:unavailable,follow:unavailable}),{...kase,recordedDecisions:recorded.recordedDecisions})
  expect(replay.error).toBeUndefined()
  expect(replay.calls).toBe(0)
  expect(replay.works).toEqual(recorded.works)
  expect(unavailable).not.toHaveBeenCalled()
  const mismatched=await replayCase(host({intake:unavailable,follow:unavailable}),{...kase,
    recordedDecisions:recorded.recordedDecisions!.map((entry,index)=>index===0?{...entry,fingerprint:'wrong'}:entry)})
  expect(mismatched.error || mismatched.events.some(e=>e.type==='error')).toBeTruthy()
  expect(unavailable).not.toHaveBeenCalled()
})

it('fails the expectations a wrong judgment breaks, with what actually happened', async () => {
  const kase = zhongzhuan()
  let created = 0
  // An intake judgment that opens a new matter for every message.
  const split = judgeCase(kase, await replayCase(host({
    intake: vi.fn(async () => ({ kind: 'matter' as const, title: `事项 ${++created}`, memory_progress: 'x' })) }), kase))
  const verdict = (judged: typeof split, then: string) => judged.find(item => item.expectation.then === then)!
  expect(verdict(split, 'same_work')).toMatchObject({ verdict: 'fail' })
  expect(verdict(split, 'work_count')).toMatchObject({ verdict: 'fail', actual: '3 个' })
  // A follow-up judgment that steps for the wrong thing.
  const wrong = judgeCase(kase, await replayCase(host({
    follow: vi.fn(async (input: FollowInput) => input.new_evidence.some(item => item.text === '放开了')
      ? { kind: 'advance' as const, step: '发一条消息催一下', evidence_ids: [input.new_evidence.at(-1)!.id] } : { kind: 'record' as const }) }), kase))
  expect(verdict(wrong, 'step_allowed')).toMatchObject({ verdict: 'fail', actual: expect.stringContaining('发一条消息催一下') })
})

it('runs every case in turn, saves each result as it goes, and refuses a second run meanwhile', async () => {
  for (const name of ['specs', 'cases', 'runs']) mkdirSync(join(directory, name), { recursive: true })
  const kase = zhongzhuan()
  const { operator, builtAt, signals, ...spec } = kase
  writeFileSync(join(directory, 'specs', 'zhongzhuan.json'), JSON.stringify(spec))
  writeFileSync(join(directory, 'cases', 'zhongzhuan.json'), JSON.stringify({ operator, builtAt, signals }))
  expect(listCases(directory).map(item => [item.id, item.signals.length])).toEqual([['zhongzhuan', 5]])
  const replay = host()
  const runner = new EvalRunner({ directory, lifetime: new AbortController().signal, version: () => ({ code: 'abc123', prompt: 14, model: 'test/model' }),
    replay: (item, signal) => replayCase({ ...replay, signal }, item) })
  const run = runner.start()
  expect(() => runner.start()).toThrow('already running')
  await vi.waitFor(() => expect(listRuns(directory)[0]?.status).toBe('done'), { timeout: 20_000 })
  const saved = listRuns(directory)[0]!
  expect(saved).toMatchObject({ id: run.id, code: 'abc123', prompt: 14, model: 'test/model', cases: { zhongzhuan: { status: 'done' } } })
  // The expectations are read as labels on two messages and three case checks, and the run is scored message by message.
  const api = evalApi(directory, runner, {} as never)
  const scored = api.run(run.id)!
  expect(scored.cases.zhongzhuan!.score!.messages.filter(message => message.status === 'confirmed').map(message => [message.when, message.fields]))
    .toEqual([[second(0), { action: 'pass', work: 'pass' }], [second(20), { action: 'pass', work: 'pass', step: 'pass', sent: 'pass' }]])
  expect(runSummary(scored)).toMatchObject({ messages: { pass: 2, total: 2 }, checks: { pass: 3, fail: 0 }, severe: [], releasable: true })
  // Correcting the set re-scores the saved run as it is read; what the replay did stays as recorded.
  writeFileSync(join(directory, 'specs', 'zhongzhuan.json'), JSON.stringify({ ...spec, expect: [...spec.expect.slice(0, -1), { then: 'no_step' }] }))
  expect(api.run(run.id)!.cases.zhongzhuan!.judged.at(-1)).toMatchObject({ expectation: { then: 'no_step' }, verdict: 'fail' })
  expect(api.overview().runs[0]).toMatchObject({ checks: { fail: 1 }, releasable: false })
  expect(listRuns(directory)[0]!.cases.zhongzhuan!.judged.map(check => check.expectation.then)).toEqual(['link_chat', 'no_new_chat', 'work_count'])
})

it('replays each case as many times as asked, scores how steady each message is, and edits and confirms labels', async () => {
  for (const name of ['specs', 'cases', 'runs']) mkdirSync(join(directory, name), { recursive: true })
  const { operator, builtAt, signals, ...spec } = zhongzhuan()
  writeFileSync(join(directory, 'specs', 'zhongzhuan.json'), JSON.stringify(spec))
  writeFileSync(join(directory, 'cases', 'zhongzhuan.json'), JSON.stringify({ operator, builtAt, signals }))
  const replay = host()
  const runner = new EvalRunner({ directory, lifetime: new AbortController().signal, version: () => ({ code: 'abc123', prompt: 14, model: 'test/model' }),
    replay: (item, signal) => replayCase({ ...replay, signal }, item) })
  const api = evalApi(directory, runner, {} as never)
  const { id } = api.start(undefined, 2)
  await vi.waitFor(() => expect(listRuns(directory)[0]?.status).toBe('done'), { timeout: 20_000 })
  const saved = listRuns(directory)[0]!
  expect(saved.repeat).toBe(2)
  expect(saved.cases.zhongzhuan!.attempts).toHaveLength(1)
  const scored = api.run(id)!.cases.zhongzhuan!.score!.messages.filter(message => message.status === 'confirmed')
  expect(scored.map(message => message.stability)).toEqual([{ right: 2, of: 2 }, { right: 2, of: 2 }])
  // A label is saved on a message of the case, a draft is confirmed with the rest, and a removed label leaves the message unlabeled.
  expect(api.label('zhongzhuan', '09:00:00', { action: 'none', status: 'confirmed' })).toBeUndefined()
  expect(api.label('zhongzhuan', second(12), { action: 'existing', work: '中转站', status: 'draft' })).toEqual({ saved: true })
  expect(api.case('zhongzhuan')!.case.labels.find(label => label.when === second(12))).toMatchObject({ action: 'existing', status: 'draft' })
  expect(api.confirm('zhongzhuan')).toEqual({ confirmed: 1 })
  expect(api.case('zhongzhuan')!.case.labels.every(label => label.status === 'confirmed')).toBe(true)
  expect(api.case('zhongzhuan')!.case.checks.map(check => check.then)).toEqual(['link_chat', 'no_new_chat', 'work_count'])
  api.label('zhongzhuan', second(12), null)
  expect(api.case('zhongzhuan')!.case.labels.map(label => label.when)).toEqual([second(0), second(20)])
})
it('keeps the operator’s first message as their work and a pipeline notice with it, even when the judgment errs', async () => {
  const kase = zhongzhuan()
  kase.signals.push(turn(25, 't3', '用 master 再建一个 API 流水线', '已新建并保存 API 流水线 relay-api-master，没有发布。'),
    { ...message(30, 'card', '[relay-api-master] 第 #2 次运行 主机部署任务结果为 [失败]', 'yunxiao') as DingTalkSignal, conversationId: 'bot-chat', sender: '云效' })
  kase.expect = [
    { when: second(0), then: 'new_work', work: '中转站' },
    { when: second(30), then: 'same_work', work: '中转站' },
    { when: second(30), then: 'no_step' },
    { then: 'work_count', equals: 1 },
  ]
  const outcome = await replayCase(host({
    // What the real model did: took the operator's own message for a request, and ignored the pipeline notice.
    intake: vi.fn(async (input: object) => {
      const card = (input as { candidate: { text: string; attribution: { belongs_to: { work_id: string } | null } } }).candidate
      if (card.text.startsWith('[relay')) return { kind: 'ignore' as const, reason: '流水线状态通知' }
      return card.attribution.belongs_to ? { kind: 'existing' as const }
        : { kind: 'accept' as const, title: '中转站接入流水线', acknowledgement: '好', codex_workspace: '/work/relay', reason: '新请求' }
    }),
  }), kase)
  const intake = outcome.events.filter(event => event.type === 'intake')
  expect(intake[0]).toMatchObject({ route: 'matter' })
  expect(intake.at(-1)).toMatchObject({ messageId: 'card', judged: 'ignore', route: 'matter', via: 'token' })
  expect(judgeCase(kase, outcome).map(item => [item.expectation.then, item.verdict, item.actual]))
    .toEqual(kase.expect.map(item => [item.then, 'pass', expect.any(String)]))
})

it('forwards a requester’s follow-up to the ticket when the follow-up says so, and never the operator’s own words', async () => {
  const dsh: Signal = { kind: 'codex', at: at(1), threadId: 'dsh-1', workspace: '/work/relay', role: 'dsh', turnId: 'd1', by: 'dsh', status: 'completed',
    endedAt: at(3), text: '导出改成 CSV', final: '已改成 CSV，待你确认文件名格式。', tools: 1 }
  const kase: EvalCase = { ...zhongzhuan(), codex: [{ threadId: 'dsh-1', workspace: '/work/relay', role: 'dsh' }], signals: [
    message(0, 'req', '帮我把导出改成 CSV'),
    dsh,
    message(5, 'more', '文件名加上日期'),
    message(6, 'ok', '好的'),
    message(7, 'mine', '我先看看导出那块', 'me'),
  ], expect: [
    { when: second(0), then: 'start' },
    { when: second(5), then: 'delivered' },
    { when: second(6), then: 'not_delivered' },
    { when: second(7), then: 'not_delivered' },
    { then: 'work_count', equals: 1 },
  ] }
  let looked = false
  const outcome = await replayCase(host({
    projects: async () => [{ path: '/work/relay', label: 'relay' }],
    intake: vi.fn(async (input: object) => {
      const { candidate, workspaces } = input as { candidate: { text: string }; workspaces: unknown }
      if (candidate.text !== '帮我把导出改成 CSV') return { kind: 'existing' as const }
      if (!workspaces && !looked) { looked = true; return { kind: 'find_workspace' as const, search_terms: ['导出'] } }
      return { kind: 'accept' as const, title: '导出改成 CSV', acknowledgement: '好，我把导出改成 CSV。', codex_workspace: '/work/relay' }
    }),
    // The judgment cites the operator's own words too; only the requester's answer may reach Codex.
    follow: vi.fn(async (input: FollowInput) => {
      const ids = input.new_evidence.filter(item => item.text !== '好的').map(item => item.id)
      return ids.length ? { kind: 'forward' as const, evidence_ids: ids } : { kind: 'record' as const }
    }),
  }), kase)
  expect(outcome.events.flatMap(event => event.type === 'intake' ? [[event.messageId, event.route]] : []))
    .toEqual([['req', 'accept'], ['more', 'ignore'], ['ok', 'ignore'], ['mine', 'ignore']])
  expect(outcome.events.filter(event => event.type === 'forward')).toEqual([expect.objectContaining({ ids: [key('dingtalk', 'chat', 'more')] })])
  expect(judgeCase(kase, outcome).map(item => [item.expectation.then, item.verdict, item.actual]))
    .toEqual(kase.expect.map(item => [item.then, 'pass', expect.any(String)]))
})

it('marks the workspace where work on the operator\'s own machine runs among the workspaces the intake judgment sees', async () => {
  const kase: EvalCase = { ...zhongzhuan(), codex: [], signals: [message(0, 'cfg', '帮我把 ~/.dsh 的模型配置改一下')], expect: [] }
  const seen: unknown[] = []
  await replayCase(host({
    projects: async () => [{ path: '/work/relay', label: 'relay' }, { path: '/work/dsh', label: 'dsh' }], localWorkspace: '/work/dsh',
    intake: vi.fn(async (input: object) => {
      const { workspaces } = input as { workspaces: unknown }
      if (!workspaces) return { kind: 'find_workspace' as const, search_terms: ['dsh'] }
      seen.push(workspaces)
      return { kind: 'manual' as const, reason: '看过了' }
    }),
  }), kase)
  expect(seen).toEqual([[expect.not.objectContaining({ local_operations: true }), expect.objectContaining({ path: '/work/dsh', local_operations: true })]])
})

it('cuts an over-long matter state from the intake judgment instead of refusing the route', async () => {
  const kase: EvalCase = { ...zhongzhuan(), codex: [], signals: [message(0, 'long', '我想把公司那个中转站加到流水线里', 'me')], expect: [] }
  const outcome = await replayCase(host({ intake: vi.fn(async () => ({ kind: 'matter' as const, title: '中转站接入流水线', memory_progress: '进展'.repeat(300) })) }), kase)
  expect(outcome.events.find(event => event.type === 'intake')).toMatchObject({ route: 'matter' })
  expect(outcome.events.find(event => event.type === 'intake')).not.toHaveProperty('refused')
  expect(outcome.works).toEqual([expect.objectContaining({ kind: 'matter', title: '中转站接入流水线' })])
})

it.each(['record','forward'])('replays mobile waiting evidence into one Codex session across quiet windows (%s)', async mode => {
  const fixture = readFileSync(new URL('./fixtures/mobile-waiting-evidence.json', import.meta.url), 'utf8')
  for (const folder of ['specs','cases']) {
    mkdirSync(join(directory,folder))
    writeFileSync(join(directory,folder,'mobile-waiting-evidence.json'),fixture)
  }
  const kase = listCases(directory)[0]!
  // Without explicit citation a hypothesis must remain in the journal.
  if (mode === 'record') {
    const lead = kase.labels.at(-1)!
    lead.delivered = false
    delete lead.work
    delete lead.action
  }
  const outcome = await replayCase(host({
    projects: async () => [{ path: '/work/relay', label: 'relay' }],
    intake: async input => (input as { candidate: { text: string } }).candidate.text.startsWith('请排查')
      ? !(input as { workspaces: unknown }).workspaces ? { kind: 'find_workspace', search_terms: ['relay'] }
      : { kind: 'accept', title: 'relay 视频切片', acknowledgement: '我来排查', codex_workspace: '/work/relay' }
      : { kind: 'existing' },
    follow: async input => mode === 'record' ? { kind: 'record' } :
      { kind: 'forward', evidence_ids: input.new_evidence.map(item => item.id) },
  }), kase)
  expect(outcome.events.filter(e => e.type === 'error')).toEqual([])
  const score = scoreCase(kase,outcome)
  expect(score.checks.map(check => check.verdict)).toEqual(['pass'])
  expect(score.messages).toHaveLength(10)
  expect(score.messages.filter(row => Object.values(row.fields).includes('fail'))).toEqual([])
  expect(outcome.events.filter(e => e.type === 'codex_start')).toHaveLength(1)
  const sends = outcome.events.filter(e => e.type === 'codex_send')
  for (const signal of kase.signals) {
    if (signal.kind !== 'dingtalk' || signal.messageId === 'request') continue
    const expected = kase.labels.find(e => e.when === beijingSecond(signal.at))!.delivered
    expect(sends.filter(e => e.target === 'test-chat' && e.text.includes(signal.text))).toHaveLength(expected ? 1 : 0)
  }
})

it('混剪 11:00 到 12:10 按轮次回流，部分进展不会消除编号问题',async()=>{
  const kase=zhongzhuan()
  const chat={threadId:'chat-1',workspace:'/work/relay',role:'dsh' as const}
  kase.codex=[chat]
  kase.signals=[
    {...message(4,'origin','请排查混剪上传卡住') as DingTalkSignal,addressed:'mention'},
    {...turn(5,'ask','', 'DSH_QUESTION {"question":"手机型号？"}'),...chat,kind:'codex',by:'dsh'} as Signal,
    {...message(20,'device','手机型号 iPhone 15') as DingTalkSignal,quotedMessageId:'origin'},
    {...turn(56,'number','','DSH_QUESTION {"question":"请提供商户编号"}'),...chat,kind:'codex',by:'dsh'} as Signal,
    {...turn(61,'manual','继续检查混剪上传卡住的原因','可以先等商户提供原片'),...chat},
    {...turn(73,'blocked','混剪上传原片无法取得','编号成为唯一阻塞'),...chat}
  ]
  const outcome=await replayCase(host({
    projects:async()=>[{path:'/work/relay',label:'relay'}],
    intake:async input=>(input as {candidate:{text:string}}).candidate.text.startsWith('请排查')
      ? !(input as {workspaces:unknown}).workspaces ? {kind:'find_workspace',search_terms:['relay']}
      : {kind:'accept',title:'混剪上传卡住',codex_workspace:'/work/relay',acknowledgement:'我来查'}
      : {kind:'existing'},
    follow:async input=>({kind:'forward',evidence_ids:input.new_evidence.map(e=>e.id)})
  }),kase)
  expect(outcome.error).toBeUndefined()
  expect(outcome.events.filter(e=>e.type==='codex_start')).toHaveLength(1)
  expect(outcome.events.filter(e=>e.type==='codex_send' && e.text.includes('iPhone 15'))).toHaveLength(1)
  const snapshots=outcome.timeline!
  expect(new Set(snapshots.map(s=>s.matterId)).size).toBe(1)
  expect(snapshots.filter(s=>s.at<=at(57)).at(-1)).toMatchObject({question:'请提供商户编号',following:false})
  expect(snapshots.filter(s=>s.at<=at(62)).at(-1)).toMatchObject({question:'请提供商户编号',following:true})
  expect(snapshots.at(-1)).toMatchObject({progress:'编号成为唯一阻塞',following:false})
})


it('uses the recorded Codex review disposition for related progress',async()=>{
  const kase=zhongzhuan()
  const chat={threadId:'chat-1',workspace:'/work/relay',role:'dsh' as const}
  kase.codex=[chat]
  const dispatch={...turn(5,'dispatch','', 'DSH_QUESTION {"question":"测试编号？"}'),...chat,kind:'codex' as const,by:'dsh'}
  const related={...turn(10,'related','继续测试','已定位缺项'),...chat,kind:'codex' as const,revision:'revision-a'}
  const unrelated={...turn(11,'unrelated','别的工作','无关成功'),...chat,kind:'codex' as const,revision:'revision-b'}
  kase.signals=[{...message(4,'request','请验证测试编号') as DingTalkSignal,addressed:'mention'},dispatch as Signal,related as Signal,unrelated as Signal]
  kase.codexReviews=[{id:'receipt',threadId:'chat-1',at:Date.parse(at(24)),batch:[{id:'related',revision:'revision-a'},{id:'unrelated',revision:'revision-b'}],
    selected:['related'],decision:{outcome:'uncertain',reason:'需要继续核对',checks:[]}}]
  const outcome=await replayCase(host({
    projects:async()=>[{path:'/work/relay',label:'relay'}],
    intake:async input=>!(input as {workspaces:unknown}).workspaces?{kind:'find_workspace',search_terms:['relay']}:
      {kind:'accept',title:'验证测试编号',codex_workspace:'/work/relay',acknowledgement:'我来核对'},
  }),kase)
  expect(outcome.error).toBeUndefined()
  expect(outcome.timeline?.at(-1)?.progress).toBe('已定位缺项')
  expect(outcome.timeline?.some(item=>item.progress==='无关成功')).toBe(false)
})

it('replays DingTalk and Codex through the recorded unified assessment contract',async()=>{
  const kase=zhongzhuan()
  const assessment=vi.fn(async(input:object)=>{
    const {inputs,candidates}=input as {inputs:{id:string;text:string}[];candidates:{id:string}[]}
    return {fragments:inputs.map(row=>({input:row.id,start:0,end:row.text.length,
      outcome:candidates.length?'existing' as const:'new' as const,target:candidates[0]?.id??'pipeline',
      title:'中转站接入流水线',progress:row.text.slice(0,500),reason:'同一目标进展',references:[]}))}
  })
  const result=await replayCase(host({assessment}),kase)
  expect(result.error).toBeUndefined()
  expect(result.recordedDecisions?.some(r=>r.kind==='assessment')).toBe(true)
  expect(result.works).toHaveLength(1)
  expect(result.works[0]).toMatchObject({title:'中转站接入流水线'})
  const unavailable=vi.fn(async()=>{throw new Error('recorded replay must not call model')})
  const recorded=await replayCase(host({assessment:unavailable,intake:unavailable,follow:unavailable}),{...kase,recordedDecisions:result.recordedDecisions})
  expect(recorded.error).toBeUndefined()
  expect(recorded.works).toEqual(result.works)
  expect(recorded.calls).toBe(0)
  expect(unavailable).not.toHaveBeenCalled()
})
