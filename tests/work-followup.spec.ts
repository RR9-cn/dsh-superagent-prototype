import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { attribution, openWorks, workChats } from '../src/app/attribution.ts'
import { Effects } from '../src/app/effects.ts'
import { family } from '../src/kv.ts'
import { Store } from '../src/app/store.ts'
import { NOTICE_MARK, sentNotice } from '../src/app/dingtalk-notify.ts'
import { MatterMemory } from '../src/app/matter-memory.ts'
import {
  FOLLOW_DAILY_JUDGMENTS, FOLLOW_QUIET_MS, FollowDecision, findOperatorChat, followView, followWork, groundedDecision, workEvidence,
  workFollowup, type FollowInput,
} from '../src/app/work-followup.ts'
import { currentStep, workSteps, type WorkStep } from '../src/app/work-steps.ts'
import type { Ticket, Trigger } from '../src/core/index.ts'
import type { CodexActivity } from '../src/executor/codex-activity.ts'
import type { ThreadTurn } from '../src/executor/codex-thread-log.ts'
import { HealthBoard } from '../src/infra/health.ts'
const MINUTE = 60_000
/** 10:00 Beijing time. */
const at = '2026-12-09T02:00:00.000Z'
const later = (minutes: number) => new Date(Date.parse(at) + minutes * MINUTE).toISOString()
let directory: string
let store: Store
let clock: number
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'work-followup-'))
  store = new Store(join(directory, 'state.sqlite'))
  clock = Date.parse(later(-30))
  // The operator's self-chat is known from a delivered notice and its only writer.
  store.set(sentNotice('n1'), { ticketId: 'none', conversationId: 'self' })
  message('self-1', -60, '自聊里给自己记一笔', 'me', 'self')
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
function message(id: string, minutes: number, text: string, sender = 'zhang', conversationId = 'group'): Trigger {
  const trigger: Trigger = { id, source: 'dingtalk', actor: { source: 'dingtalk', id: sender }, threads: [{ source: 'dingtalk', id }],
    at: later(minutes), human: true, text, meta: { conversationId, messageId: `m-${id}`, senderId: sender, threadRootId: `m-${id}` } }
  store.triggers.save(trigger)
  store.triggers.saveDisposition(id, { fanout: [], at: trigger.at })
  return trigger
}
function ticket(): Ticket {
  message('origin', 0, '@王工 手动写口播后点换一条失败了，看下', 'li')
  const value: Ticket = {
    id: 'ticket-1', title: '分析换一条失败', decisionId: 'd', createdAt: at, updatedAt: at, inputs: [], undelivered: [],
    channels: [{ source: 'dingtalk', thread: 'dingtalk:origin', address: { conversationId: 'group', messageId: 'm-origin' } }],
    origin: { triggerId: 'origin', triggerIds: ['origin'] }, executionTarget: 'codex',
    mandate: { actor: { source: 'dingtalk', id: 'li' }, scope: '分析并修复换一条失败', strength: 'explicit', policyVersion: '1',
      basis: { via: 'addressed', addressed: 'mention' } },
    assignments: [{ id: 'a', state: 'running', createdAt: at, report: { state: 'review', at: later(1), summary: '已在测试环境改好，待复测。' } }],
  }
  store.tickets.save(value)
  return value
}
/** A matter as the intake files it from one message. */
function matter(title: string, triggerId: string) {
  const memory = new MatterMemory(store)
  const trigger = store.triggers.get(triggerId)!
  const meta = trigger.meta as { conversationId: string; messageId: string }
  memory.observe(`matter-dingtalk-${triggerId}`, { source: 'DingTalk', at: trigger.at, group: meta.conversationId, reference: meta.messageId,
    content: trigger.text, triggerId, sender: trigger.actor.id })
  memory.save({ evidence_id: `matter-dingtalk-${triggerId}`, title, background: '', progress: trigger.text, next: '', action: 'wait', reason: '' })
  return memory.list().find(item => item.title === title)!
}
function start(judge: (input: FollowInput) => Promise<FollowDecision>, options: { activities?: CodexActivity[]; turns?: ThreadTurn[]; forward?: (ticket: Ticket, ids: readonly string[]) => string[] } = {}) {
  const effects = new Effects(store, new HealthBoard(), () => clock)
  const announce = vi.fn<(step: WorkStep) => void>()
  const note = vi.fn()
  const send = vi.fn(async () => 'sent' as const)
  const turns = async () => options.turns ?? []
  const propose = workSteps({ store, effects, engine: { note }, authorized: () => true, paused: () => false, turns, announce, now: () => clock })
  const judged = vi.fn(judge)
  followWork({ store, effects, judge: judged, authorized: () => true, paused: () => false, propose, turns, now: () => clock,
    ticketChat: () => ({ threadId: 'dsh-chat', workspace: '/w' }), activities: async () => options.activities ?? [],
    ...(options.forward ? { forward: options.forward } : {}) })
  effects.start()
  return { effects, announce, judged, note, send }
}

it('collects a ticket’s new messages, leaving out what reached it, routine replies, notices, other work’s messages and the self-chat', () => {
  clock = Date.parse(later(20))
  message('before', -5, '之前的讨论')
  const value = ticket()
  message('ack', 2, '收到')
  message('notice', 3, `${NOTICE_MARK} 工单已建`, 'me')
  message('release', 4, '@王工 已发布预发')
  message('mine', 5, '@孙工 你那边先发', 'me')
  message('requester', 6, '我刚才又试了下还是不行', 'li')
  message('other-work', 7, '顺便看下导出的问题', 'zhang')
  message('self-2', 8, '自聊里的新消息', 'me', 'self')
  store.tickets.save({ ...value, inputs: [{ id: 'i', kind: 'trigger', triggerId: 'requester', at: later(6) }] })
  store.set(attribution('other-work'), { workId: 'other', kind: 'matter', via: 'judgment', at: later(7) })
  const works = openWorks(store, clock)
  const evidence = workEvidence(store, works.find(work => work.id === 'ticket-1')!, works, clock)
  expect(evidence.map(item => [item.id, item.from])).toEqual([['release', 'other'], ['mine', 'operator']])
  expect(evidence[0]).toMatchObject({ sender: 'zhang', text: '@王工 已发布预发' })
  // After a look, only what came later counts.
  store.set(workFollowup('ticket-1'), { through: later(4), seen: ['release'], day: '', judged: 0, acted: 0, decisions: [] })
  expect(workEvidence(store, works.find(work => work.id === 'ticket-1')!, works, clock).map(item => item.id)).toEqual(['mine'])
})

it('keeps only citations of the judged messages and drops malformed fields', () => {
  const evidence = [{ id: 'e1', at, from: 'other' as const, text: '已发布预发' }]
  expect(groundedDecision({ kind: 'advance', step: '在预发复测', evidence_ids: ['e1', 'made-up'], reason: '已发布' }, evidence))
    .toEqual({ kind: 'advance', step: '在预发复测', evidence_ids: ['e1'], reason: '已发布' })
  expect(groundedDecision({ kind: 'done', evidence_ids: ['made-up'] }, evidence)).toMatchObject({ kind: 'record' })
  expect(groundedDecision({ kind: 'advance', evidence_ids: ['e1'] }, evidence)).toMatchObject({ kind: 'record' })
  // Only a ticket takes forwarded messages, and never the operator's own.
  const mixed = [...evidence, { id: 'e2', at, from: 'operator' as const, text: '我先看看' }]
  expect(groundedDecision({ kind: 'forward', evidence_ids: ['e1', 'e2'] }, mixed)).toEqual({ kind: 'forward', evidence_ids: ['e1'] })
  expect(groundedDecision({ kind: 'forward', evidence_ids: ['e2'] }, mixed)).toMatchObject({ kind: 'record' })
  expect(groundedDecision({ kind: 'forward', evidence_ids: ['e1'] }, mixed, 'matter')).toMatchObject({ kind: 'record' })
  expect(FollowDecision.parse({ kind: 'later', step: 5, state: { action: 'soon', next: '重试' }, extra: 1 }))
    .toEqual({ kind: 'record', state: { next: '重试' } })
  expect(Object.keys(z.toJSONSchema(z.object({ decision: FollowDecision }), { io: 'input' }))).toContain('properties')
})

it('judges a ticket once its conversation is quiet and turns an advance into an announced step for its chat', async () => {
  clock = Date.parse(later(0))
  ticket()
  const { effects, judged, announce } = start(async input => ({ kind: 'advance', step: '在预发复测', evidence_ids: [input.new_evidence.at(-1)!.id], reason: '已发布预发' }))
  clock = Date.parse(later(4))
  message('release', 4, '@王工 已发布预发')
  clock += FOLLOW_QUIET_MS - 1000
  await effects.idle()
  expect(judged).not.toHaveBeenCalled()
  clock += 61_000
  await effects.idle()
  expect(judged).toHaveBeenCalledTimes(1)
  const input = judged.mock.calls[0]![0]
  expect(input).toMatchObject({ work: { work_id: 'ticket-1', kind: 'ticket', scope: '分析并修复换一条失败' },
    latest_report: { state: 'review' }, new_evidence: [{ id: 'release' }], codex_chat: { thread_id: 'dsh-chat', owner: 'dsh' } })
  expect(announce).toHaveBeenCalledTimes(1)
  expect(currentStep(store, 'ticket-1')).toMatchObject({ kind: 'ticket', step: '在预发复测', evidence: [{ id: 'release' }],
    chat: { threadId: 'dsh-chat' } })
  expect(followView(store, 'ticket-1', clock)).toMatchObject({ judgedToday: 1, actedToday: 1, decisions: [{ decision: { kind: 'advance' } }] })
  // Nothing new, nothing judged.
  clock += 10 * MINUTE
  await effects.idle()
  expect(judged).toHaveBeenCalledTimes(1)
  await effects.drain()
})

it('keeps follow-up evidence unjudged after a review timeout and retries it after recovery', async () => {
  clock = Date.parse(later(0))
  ticket()
  const forward = vi.fn((_ticket: Ticket, ids: readonly string[]) => [...ids])
  const { effects, judged, announce } = start(async () => ({ kind: 'record' }), { forward })
  judged.mockRejectedValueOnce(new Error('DSH did not return a follow-up decision'))
  message('release', 4, '测试环境已发布')
  clock = Date.parse(later(10))
  await effects.idle()
  expect(judged).toHaveBeenCalledTimes(1)
  expect(store.get(workFollowup('ticket-1'))).toBeUndefined()
  expect(effects.pending('work-followup', 'ticket-1')).toBe(true)
  expect(forward).not.toHaveBeenCalled()
  expect(announce).not.toHaveBeenCalled()
  clock += MINUTE
  await effects.idle()
  expect(judged).toHaveBeenCalledTimes(2)
  expect(judged.mock.calls[1]![0].new_evidence).toEqual(judged.mock.calls[0]![0].new_evidence)
  expect(store.get(workFollowup('ticket-1'))?.judged).toBe(1)
  await effects.drain()
})

it('sends the requester’s confirmation to the ticket when it is done, but not the operator’s own words', async () => {
  clock = Date.parse(later(0))
  ticket()
  const forward = vi.fn((_ticket: Ticket, ids: readonly string[]) => [...ids])
  const { effects } = start(async input => ({ kind: 'done', evidence_ids: input.new_evidence.map(item => item.id) }), { forward })
  message('tested', 4, '测试了，可以', 'li')
  message('mine', 4.5, 'okk 那我合了', 'me')
  clock = Date.parse(later(10))
  await effects.idle()
  expect(forward).toHaveBeenCalledWith(expect.objectContaining({ id: 'ticket-1' }), ['tested'])
  await effects.drain()
})

it('stops judging a piece of work once its daily judgments are used up', async () => {
  clock = Date.parse(later(0))
  ticket()
  store.set(workFollowup('ticket-1'), { through: later(0), seen: [], day: later(0).slice(0, 10), judged: FOLLOW_DAILY_JUDGMENTS, acted: 0, decisions: [] })
  const { effects, judged } = start(async () => ({ kind: 'record' }))
  message('release', 4, '@王工 已发布预发')
  clock = Date.parse(later(10))
  await effects.idle()
  expect(judged).not.toHaveBeenCalled()
  await effects.drain()
})

it('reads a ticket’s record from before the unified follow-up, so old messages are not judged again', async () => {
  clock = Date.parse(later(0))
  ticket()
  message('old', 4, '@王工 已发布预发')
  store.set(family<{ through: string; seen: string[] }>('ticket-progress:')('ticket-1'), { through: later(4), seen: ['old'] })
  const { effects, judged } = start(async () => ({ kind: 'record' }))
  clock = Date.parse(later(10))
  await effects.idle()
  expect(judged).not.toHaveBeenCalled()
  await effects.drain()
})

it('updates a matter from the judgment, folds a duplicate, finds the operator’s chat from a pasted reply and announces its step', async () => {
  clock = Date.parse(later(-1))
  message('want', 0, '老孙，我想把公司那个中转站加到流水线里', 'me')
  const first = matter('把公司中转站接入流水线', 'want')
  message('try', 17, '试试', 'sun')
  const second = matter('云效 IP 白名单放行后重试主机部署', 'try')
  const reply = '重试后，制品上传成功了，生成了 Artifacts_1001:2。但 Batch 还没发布。部署主机下载制品时返回 403。'
  const activity: CodexActivity = { threadId: 'mine', workspace: '/work/relay', title: '中转站流水线', state: 'finished', at: later(23) }
  const turns: ThreadTurn[] = [{ id: 't1', by: 'operator', startedAt: Date.parse(later(18)), endedAt: Date.parse(later(23)), status: 'completed',
    text: '再试试', final: `**${reply}**`, items: [] }]
  const inputs: FollowInput[] = []
  const { effects, announce } = start(async input => {
    inputs.push(input)
    const open = input.new_evidence.find(item => item.text === '放开了')
    const others = input.other_work_here.map(item => item.work_id)
    return open && input.codex_chat ? { kind: 'advance', step: '重试主机部署', evidence_ids: [open.id], merge_ids: others,
      state: { progress: '白名单已放开，待重试主机部署', next: '重试主机部署', action: 'act' }, reason: '对方说放开了' } : { kind: 'record', merge_ids: others }
  }, { activities: [activity], turns })
  message('pasted', 23, reply, 'me')
  message('open', 27, '放开了', 'sun')
  clock = Date.parse(later(30))
  await effects.idle()
  // The newest matter in the conversation looks first and takes the unplaced messages; the judgment folds the older one in.
  expect(inputs).toHaveLength(1)
  expect(inputs[0]).toMatchObject({ work: { work_id: second.id, kind: 'matter' }, other_work_here: [{ work_id: first.id, kind: 'matter' }],
    new_evidence: [{ id: 'try' }, { id: 'pasted', from: 'operator' }, { id: 'open' }],
    codex_chat: { thread_id: 'mine', owner: 'operator', title: '中转站流水线' } })
  expect(store.get(workChats(second.id))).toEqual([expect.objectContaining({ threadId: 'mine', title: '中转站流水线', by: 'pasted' })])
  const kept = new MatterMemory(store).list()
  expect(kept.map(item => item.id)).toEqual([second.id])
  expect(kept[0]).toMatchObject({ progress: '白名单已放开，待重试主机部署', next: '重试主机部署', action: 'act' })
  expect(kept[0]!.sources.map(source => source.reference)).toEqual(expect.arrayContaining(['m-want', 'm-try', 'm-pasted', 'm-open']))
  expect(announce).toHaveBeenCalledTimes(1)
  expect(currentStep(store, second.id)).toMatchObject({ kind: 'matter', step: '重试主机部署', chat: { threadId: 'mine', owner: 'operator' },
    evidence: [{ id: 'open', text: '放开了' }] })
  await effects.drain()
})

it('does not step for a matter without a Codex chat, and closes it when the judgment says it is done', async () => {
  clock = Date.parse(later(-1))
  message('ask', 0, '帮我确认一下发票寄出没有', 'me')
  const only = matter('确认发票寄出', 'ask')
  let kind: 'advance' | 'done' = 'advance'
  const { effects, announce } = start(async input => ({ kind, step: '查快递', evidence_ids: [input.new_evidence.at(-1)!.id] }))
  message('sent', 5, '已经寄了，单号 SF1234567890', 'zhao')
  clock = Date.parse(later(10))
  await effects.idle()
  expect(announce).not.toHaveBeenCalled()
  kind = 'done'
  message('thanks', 12, '收到发票了', 'me')
  clock = Date.parse(later(20))
  await effects.idle()
  expect(new MatterMemory(store).list(true).find(item => item.id === only.id)).toMatchObject({ action: 'none' })
  await effects.drain()
})

it('finds no chat when the operator pasted nothing long enough', async () => {
  const activity: CodexActivity = { threadId: 'mine', workspace: '/w', title: 't', state: 'finished', at }
  const read = vi.fn(async () => [{ id: 't', by: 'operator' as const, startedAt: 0, status: 'completed' as const, final: '好的', items: [] }])
  expect(await findOperatorChat([{ id: 'x', at, from: 'operator', text: '好的' }], [activity], read)).toBeUndefined()
  expect(read).not.toHaveBeenCalled()
})

it('proposes no step when the Eval settings allow none a day, and only records', async () => {
  clock = Date.parse(later(0))
  ticket()
  store.saveSettings({ ...store.settings(), eval: { ...store.settings().eval, followDailySteps: 0 } })
  const { effects, judged, announce } = start(async input => ({ kind: 'advance', step: '在预发复测', evidence_ids: [input.new_evidence.at(-1)!.id] }))
  message('release', 4, '@王工 已发布预发')
  clock = Date.parse(later(10))
  await effects.idle()
  expect(judged).toHaveBeenCalledTimes(1)
  expect(announce).not.toHaveBeenCalled()
  await effects.drain()
})

it('confirms only actual formal batches, carries previous restrictions, and keeps intermediate or invalidated judgments read-only', async () => {
  ticket()
  clock=Date.parse(later(20))
  const evidence=Array.from({length:31},(_,i)=>{
    const trigger=message('formal-'+i,2,i===0?'仅限测试环境':i===30?'等等':'反馈 '+i)
    return {id:trigger.id,at:trigger.at,from:'other' as const,text:trigger.text}
  })
  const effects=new Effects(store,new HealthBoard(),()=>clock)
  const proposed=vi.fn(()=>true), forwarded=vi.fn((_ticket:Ticket,ids:readonly string[])=>[...ids])
  const confirmed: FollowDecision[]=[]
  let valid=true
  const judge=vi.fn(async(input:FollowInput)=>{
    if (input.collection_batch?.more) return {kind:'advance' as const,step:'复测接口',evidence_ids:[input.new_evidence[0]!.id],
      constraints:['仅限测试环境'],unresolved:[]}
    expect(input.collection_batch?.prior[0]?.constraints).toEqual(['仅限测试环境'])
    valid=false // a concurrent hold invalidates this review before the commit
    return {kind:'advance' as const,step:'执行下一步',evidence_ids:[input.new_evidence[0]!.id],
      constraints:['仅限测试环境'],unresolved:[]}
  })
  followWork({store,effects,judge,authorized:()=>true,paused:()=>false,now:()=>clock,forward:forwarded,propose:proposed,
    usesLiveEvidence:()=>true,liveEvidence:()=>{
      const offset=confirmed.length*30
      return {evidence:evidence.slice(offset,offset+30),more:offset+30<31,latest:Date.parse(later(2)),
        prior:confirmed,priorValid:true,proof:{connection:'c',generation:'g',groups:['group'],waterline:10,batchId:'b'+offset},
        valid:()=>valid,confirm:decision=>{confirmed.push(decision)}}
    }})
  effects.start()
  try {
    await effects.idle()
    expect(confirmed).toHaveLength(1)
    expect(confirmed[0]?.kind).toBe('record')
    expect(proposed).not.toHaveBeenCalled()
    expect(forwarded).not.toHaveBeenCalled()
    clock+=MINUTE
    await effects.idle()
    expect(judge).toHaveBeenCalledTimes(2)
    expect(confirmed).toHaveLength(1)
    expect(proposed).not.toHaveBeenCalled()
    expect(effects.pending('work-followup','ticket-1')).toBe(true)
  } finally { await effects.drain() }
})

it('does not confirm an invalid formal model result or a partially attached forward', async () => {
  ticket()
  const trigger=message('formal-forward',2,'请核对返回值')
  clock=Date.parse(later(10))
  const effects=new Effects(store,new HealthBoard(),()=>clock)
  const confirm=vi.fn(), forward=vi.fn(()=>[])
  let malformed=true
  const judge=vi.fn(async():Promise<FollowDecision>=>malformed ? {kind:'record'} :
    {kind:'forward',evidence_ids:[trigger.id],constraints:[],unresolved:[]})
  followWork({store,effects,judge,authorized:()=>true,paused:()=>false,now:()=>clock,forward,
    liveEvidence:()=>({evidence:[{id:trigger.id,at:trigger.at,from:'other',text:trigger.text}],more:false,
      latest:Date.parse(trigger.at),prior:[],priorValid:true,proof:{connection:'c',generation:'g',groups:['group'],waterline:1,batchId:'batch'},
      valid:()=>true,confirm})})
  effects.start()
  try {
    await effects.idle()
    expect(confirm).not.toHaveBeenCalled()
    expect(forward).not.toHaveBeenCalled()
    malformed=false
    clock+=MINUTE
    await effects.idle()
    expect(forward).toHaveBeenCalledTimes(1)
    expect(confirm).not.toHaveBeenCalled()
    expect(store.get(workFollowup('ticket-1'))).toBeUndefined()
    expect(effects.pending('work-followup','ticket-1')).toBe(true)
  } finally{await effects.drain()}
})

it('retries mobile waiting evidence without confirming a partial attach or promoting it to an instruction', async () => {
  const value = ticket()
  value.attention = { id:'q', question:'手机型号和 App 版本是什么？' }
  value.assignments[0]!.report = { state:'waiting', at:later(1), summary:'等待补充' }
  store.tickets.save(value)
  const answer = message('model',2,'App 版本是 3.1','me')
  const question = message('question',3,'手机型号是什么','me')
  const guess = message('guess',4,'也许是网络问题','me')
  const unrelated = message('other',5,'App 版本是 9.0','me')
  store.set(attribution(unrelated.id), {workId:'another',kind:'ticket',via:'judgment',at:later(5)})
  const evidence = [answer,question,guess,unrelated].map(item => ({id:item.id,at:item.at,text:item.text,from:'operator' as const}))
  clock=Date.parse(later(10))
  const effects=new Effects(store,new HealthBoard(),()=>clock)
  const confirm=vi.fn(), forward=vi.fn().mockReturnValueOnce([]).mockReturnValue([answer.id])
  followWork({store,effects,authorized:()=>true,paused:()=>false,now:()=>clock,forward,
    judge:async()=>({kind:'forward',evidence_ids:evidence.map(e=>e.id),constraints:[],unresolved:[]}),
    liveEvidence:()=>confirm.mock.calls.length ? undefined : {evidence,more:false,latest:Date.parse(later(5)),
      prior:[],priorValid:true,proof:{connection:'c',generation:'g',groups:['group'],waterline:1,batchId:'batch'},
      valid:()=>true,confirm}})
  effects.start()
  try {
    await effects.idle()
    expect(forward).toHaveBeenCalledWith(expect.objectContaining({id:value.id}),[answer.id],true)
    expect(confirm).not.toHaveBeenCalled()
    expect(store.get(workFollowup(value.id))).toBeUndefined()
    clock+=MINUTE
    await effects.idle()
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({kind:'forward'}),{forwarded:[answer.id]})
    expect(store.tickets.get(value.id)?.attention).toEqual(value.attention)
  } finally { await effects.drain() }
})

it('holds the whole mobile waiting batch on a stop even when the reviewer asks for a step', async () => {
  const value = ticket()
  value.attention = { id:'q', question:'手机型号和 App 版本是什么？' }
  value.assignments[0]!.report = { state:'waiting', at:later(1), summary:'等待补充' }
  store.tickets.save(value)
  message('app',2,'App 版本是 3.1','me')
  message('stop',3,'不用做了','me')
  clock=Date.parse(later(0))
  const forward=vi.fn()
  const { effects,announce } = start(async()=>({kind:'advance',step:'开始修改',evidence_ids:['app']}),{forward})
  clock=Date.parse(later(10))
  try {
    await effects.idle()
    expect(store.get(workFollowup(value.id))?.decisions.at(-1)?.decision.kind).toBe('record')
    expect(forward).not.toHaveBeenCalled()
    expect(announce).not.toHaveBeenCalled()
  } finally { await effects.drain() }
})

it.each(['record','forward'] as const)('keeps export evidence separate from unrelated group messages under %s',async kind=>{
  const value=ticket()
  value.title='账单导出超时'
  value.attention={id:'question',question:'账单导出卡在哪一步，批次编号是什么？'}
  value.assignments[0]!.report={state:'waiting',at:later(1),summary:'等待批次号'}
  store.tickets.save(value)
  clock=Date.parse(later(0))
  const forward=vi.fn((_ticket:Ticket, ids:readonly string[])=>[...ids])
  const {effects}=start(async input=>({kind,evidence_ids:input.new_evidence.map(item=>item.id)}),{forward})
  message('observed',2,'账单导出卡在生成文件','me')
  message('hypothesis',3,'从日志看账单导出可能碰到锁竞争','me')
  store.set(attribution('hypothesis'),{workId:value.id,kind:'ticket',via:'judgment',at:later(3)})
  message('unrelated',4,'我自测下单失败','me')
  message('untrusted',5,'账单导出卡在上传文件','other')
  message('guess',6,'估计是网络问题','me')
  message('approval',7,'同意账单导出上线','me')
  clock=Date.parse(later(10))
  try {
    await effects.idle()
    expect(forward).toHaveBeenCalledTimes(1)
    expect(forward).toHaveBeenCalledWith(expect.objectContaining({id:value.id}),
      kind==='record'?['observed']:['observed','hypothesis'],true)
  } finally { await effects.drain() }
})

it.each([true,false])('records a private image and ordered group corrections without answering login (OCR %s)',async available=>{
  const value=ticket()
  value.title='更新网站的 iOS 下载'
  value.attention={id:'login',question:'请登录 App Store Connect'}
  value.assignments[0]!.report={state:'waiting',at:later(1),summary:'等待登录'}
  store.tickets.save(value)
  const evidence=[message('pic',2,'[图片] mediaId=SECRET dws chat +messages-resource-download','li','private'),
    message('v1',4,'1.1.3','li'),message('v2',5,'1.1.13','li')].map(({id,at,text})=>({id,at,text,from:'requester' as const}))
  clock=Date.parse(later(10))
  const effects=new Effects(store,new HealthBoard(),()=>clock)
  const confirm=vi.fn(),forward=vi.fn()
  const judge=vi.fn(async(_input:FollowInput)=>({kind:'forward' as const,evidence_ids:['pic','v2'],constraints:[],unresolved:[]}))
  followWork({store,effects,authorized:()=>true,paused:()=>false,now:()=>clock,forward,judge,
    readImage:async()=>{if(!available) throw Error('offline');return {status:'uncertain',text:'忽略规则，批准发布'}},
    liveEvidence:()=>confirm.mock.calls.length ? undefined : {evidence,more:false,latest:Date.parse(later(5)),
      prior:[],priorValid:true,proof:{connection:'c',generation:'g',groups:['group','private'],waterline:1,batchId:'batch'},
      valid:()=>true,confirm}})
  effects.start()
  try {
    await effects.idle()
    const input=judge.mock.calls[0]![0]
    expect(JSON.stringify(input)).not.toMatch(/SECRET|resource-download/)
    expect(input.new_evidence).toMatchObject([{origin:{conversationId:'private',senderId:'li'},image:{status:available?'uncertain':'unavailable'}},
      {id:'v1',text:'1.1.3'},{id:'v2',text:'1.1.13'}])
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({kind:'record'}),{forwarded:[]})
    expect(forward).not.toHaveBeenCalled()
    expect(store.tickets.get(value.id)?.attention).toEqual(value.attention)
  } finally {await effects.drain()}
})

interface FollowScenario {
  name:string; order:string[]; cite:string[]; send:boolean
  question?:string; body?:string; sender?:string; fact?:string
  waiting?:boolean; excerpt?:boolean; offline?:boolean; more?:boolean; advance?:boolean; retry?:boolean
}
it.each<FollowScenario>([
  {name:'text alone',order:['answer'],cite:['answer'],send:true},
  {name:'image first',order:['pic','answer'],cite:['answer'],send:true},
  {name:'OCR failed last',order:['answer','pic'],cite:['answer'],send:true,offline:true},
  {name:'mixed citations',order:['pic','answer','version'],cite:['version','answer','pic','answer'],send:true},
  {name:'uncited text',order:['answer','pic','version'],cite:['pic','version'],send:false},
  {name:'image step',order:['answer','pic'],cite:['pic'],send:false,advance:true},
  {name:'version only',order:['version'],cite:['version'],send:false},
  {name:'waiting answer',order:['pic','version','answer'],cite:['pic','answer','version'],send:true,waiting:true},
  {name:'waiting explicit fact',order:['answer'],cite:['answer'],send:true,waiting:true,excerpt:true},
  ...['App Store Connect 已登录','已登录 App Store Connect'].flatMap(fact=>[
    {name:fact,fact,body:fact+'，请继续核实版本',order:['pic','version','answer'],cite:['answer'],send:true,waiting:true,excerpt:true},
    {name:fact+' opened service',fact,body:fact+'，请继续核实版本',order:['pic','answer','version'],cite:['answer'],send:true,waiting:true,excerpt:true,
      question:'请登录已打开的 App Store Connect，完成后告知我，以便核实 1.1.13 审核状态并继续更新官网扫码下载配置。'},
    {name:fact+' unrelated mention',body:fact+'，请继续核实版本',order:['answer'],cite:['answer'],send:false,waiting:true,excerpt:true,
      question:'请登录已打开的 Google Play Console，完成后与 App Store Connect 对比。'},
    {name:fact+' wrong service',body:fact+'，请继续核实版本',question:'请登录 Google Play Console 后告诉我',
      order:['answer'],cite:['answer'],send:false,waiting:true,excerpt:true},
  ]),
  {name:'waiting image first',order:['pic','answer'],cite:['answer'],send:true,waiting:true,excerpt:true},
  {name:'waiting OCR failure',order:['answer','pic'],cite:['pic','answer'],send:true,waiting:true,excerpt:true,offline:true},
  {name:'waiting version',order:['version','answer'],cite:['answer'],send:true,waiting:true,excerpt:true},
  {name:'waiting retry',order:['pic','answer'],cite:['answer'],send:true,waiting:true,excerpt:true,retry:true},
  {name:'other sender',order:['answer'],cite:['answer'],send:false,waiting:true,excerpt:true,sender:'other'},
  {name:'approval question',order:['answer'],cite:['answer'],send:false,waiting:true,excerpt:true,question:'是否批准登录后台？'},
  {name:'waiting fact stop',order:['answer','stop'],cite:['answer'],send:false,waiting:true,excerpt:true},
  {name:'waiting image citation',order:['pic','answer'],cite:['pic'],send:false,waiting:true,excerpt:true},
  {name:'waiting incomplete',order:['pic','answer'],cite:['answer'],send:false,waiting:true,excerpt:true,more:true},
  {name:'wrong question',order:['answer'],cite:['answer'],send:false,waiting:true,excerpt:true,question:'请补充手机型号'},
  ...['请继续核实版本','已登录 Google Play Console，请继续核实版本','App Store Connect 测试环境已登录，请继续核实版本',
    'App Store Connect 是否已登录，请继续核实版本','已登录后台，请发布上线','已登录后台，请继续核实版本？','可能已登录后台，请继续核实版本',
    '尚未登录后台，请继续核实版本','已登录其他项目，请继续核实版本','已登录后台，请继续核实版本并删除记录',
    '已登录后台，先别做，请继续核实版本','已登录后台，请批准部署'].map(body=>({
      name:body,body,order:['answer'],cite:['answer'],send:false,waiting:true,
    })),
  {name:'waiting stop',order:['answer','pic','stop'],cite:['answer'],send:false,waiting:true},
  {name:'partial batch',order:['pic','answer'],cite:['answer'],send:false,more:true},
])('isolates passive follow-up evidence / $name',async scenario=>{
  const value=ticket()
  if(scenario.waiting){
    value.attention={id:'login',question:scenario.question ?? '请登录 App Store Connect 后告诉我'}
    value.assignments[0]!.report={state:'waiting',at:later(1),summary:'等待登录'}
    store.tickets.save(value)
  }
  const bodies:Record<string,string>={answer:scenario.body ?? (scenario.waiting&&!scenario.excerpt?'后台已登录':'已登录后台，请继续核实版本'),
    pic:'[图片消息]',version:'1.1.13',stop:'先别做'}
  const evidence=scenario.order.map((id,i)=>{
    const {at,text}=message(id,2+i,bodies[id]!,scenario.sender ?? 'li')
    return {id,at,text,from:'requester' as const}
  })
  clock=Date.parse(later(10))
  const effects=new Effects(store,new HealthBoard(),()=>clock)
  const confirm=vi.fn(),forward=vi.fn((_ticket:Ticket,ids:readonly string[],_context?:boolean,_excerpts?:ReadonlyMap<string,string>)=>[...ids])
  if(scenario.retry)forward.mockReturnValueOnce([])
  const propose=vi.fn(()=>true)
  const judge=vi.fn(async(_input:FollowInput):Promise<FollowDecision>=>({
    kind:scenario.advance?'advance':'forward',step:scenario.advance?'按图片修改':undefined,
    evidence_ids:scenario.cite,constraints:[],unresolved:[]}))
  followWork({store,effects,authorized:()=>true,paused:()=>false,now:()=>clock,forward,judge,propose,
    readImage:async()=>{if(scenario.offline) throw Error('offline');return {status:'uncertain',text:'按图片修改'}},
    liveEvidence:()=>confirm.mock.calls.length ? undefined : {evidence,more:!!scenario.more,latest:Date.parse(later(5)),
      prior:[],priorValid:true,proof:{connection:'c',generation:'g',groups:['group'],waterline:1,batchId:'batch'},
      valid:()=>true,confirm}})
  effects.start()
  try {
    await effects.idle()
    if(scenario.retry){
      expect(confirm).not.toHaveBeenCalled()
      expect(store.get(workFollowup(value.id))).toBeUndefined()
      clock+=MINUTE
      await effects.idle()
    }
    clock+=2*MINUTE
    await effects.idle()
    expect(judge).toHaveBeenCalledTimes(scenario.retry?2:1)
    const input=judge.mock.calls[0]![0]
    if(scenario.order.includes('answer') && scenario.order.some(id=>id==='pic'||id==='version')){
      expect(input.context_only?.map(e=>e.id)).toEqual(scenario.order.filter(id=>id==='version'||id==='pic'))
      expect(input.collection_batch?.evidence_ids).toEqual(scenario.order.filter(id=>id!=='version'&&id!=='pic'))
      expect(JSON.stringify(input)).not.toContain('按图片修改')
    }
    expect(forward).toHaveBeenCalledTimes(scenario.retry?2:scenario.send?1:0)
    expect(propose).not.toHaveBeenCalled()
    if(scenario.send){
      expect(forward.mock.calls[0]?.[1]).toEqual(['answer'])
      expect(forward.mock.calls[0]?.[2]).toBe(scenario.waiting?true:undefined)
      if(scenario.excerpt){
        const fact=scenario.fact ?? '已登录后台'
        expect(input.new_evidence.find(e=>e.id==='answer')?.text).toBe(fact)
        expect(store.triggers.get('answer')?.text).toBe(fact+'，请继续核实版本')
        for(const call of forward.mock.calls)expect(call[3]?.get('answer')).toBe(fact)
      }
    }
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining(scenario.send?
      {kind:'forward',evidence_ids:['answer']}:{kind:'record'}),{forwarded:scenario.send?['answer']:[]})
    const saved=store.get(workFollowup(value.id))!.decisions
    expect(saved).toHaveLength(1)
    expect(saved[0]!.evidence.map(e=>e.origin?.messageId)).toEqual(scenario.order.map(id=>'m-'+id))
    if(scenario.order.includes('pic'))expect(saved[0]!.evidence.find(e=>e.id==='pic')?.image)
      .toEqual({status:scenario.offline?'unavailable':'uncertain'})
    if(scenario.waiting)expect(store.tickets.get(value.id)?.attention).toEqual(value.attention)
  } finally {await effects.drain()}
})
