import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Effects } from '../src/app/effects.ts'
import { Store } from '../src/app/store.ts'
import { noticeText } from '../src/app/dingtalk-notify.ts'
import { MatterMemory } from '../src/app/matter-memory.ts'
import { mateSnapshot } from '../src/app/mate.ts'
import {
  STEP_COUNTDOWN_MS, STEP_STALE_MS, announcedSteps, currentStep, holdRequest, holdStep, stepNotice, stepText, workStep, workSteps,
  type WorkChat, type WorkStep,
} from '../src/app/work-steps.ts'
import type { Ticket } from '../src/core/index.ts'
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
  directory = mkdtempSync(join(tmpdir(), 'work-steps-'))
  store = new Store(join(directory, 'state.sqlite'))
  clock = Date.parse(at)
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
function ticket(id = 'ticket-1'): Ticket {
  store.triggers.save({ id: `origin-${id}`, source: 'dingtalk', actor: { source: 'dingtalk', id: 'li' }, threads: [{ source: 'dingtalk', id }],
    at, human: true, text: '换一条失败了，看下', meta: { conversationId: 'group', messageId: `m-${id}`, senderId: 'li', threadRootId: `m-${id}` } })
  const value: Ticket = {
    id, title: '分析换一条失败', decisionId: 'd', createdAt: at, updatedAt: at, inputs: [], undelivered: [],
    channels: [{ source: 'dingtalk', thread: `dingtalk:${id}`, address: { conversationId: 'group', messageId: `m-${id}` } }],
    origin: { triggerId: `origin-${id}`, triggerIds: [`origin-${id}`] }, executionTarget: 'codex',
    mandate: { actor: { source: 'dingtalk', id: 'li' }, scope: '分析并修复换一条失败', strength: 'explicit', policyVersion: '1',
      basis: { via: 'addressed', addressed: 'mention' } },
    assignments: [{ id: 'a', state: 'running', createdAt: at, report: { state: 'review', at: later(1), summary: '已改好，待预发复测。' } }],
  }
  store.tickets.save(value)
  return value
}
const evidence = [{ id: 'release', at: later(4), from: 'other' as const, sender: 'zhang', text: '@王工 已发布预发' }]
const ticketStep = (id: string, workId = 'ticket-1') => ({ id, workId, kind: 'ticket' as const, title: '分析换一条失败',
  chat: { threadId: 'dsh-chat', workspace: '/w', title: '分析换一条失败', owner: 'dsh' as const },
  step: '在预发复测「手动写口播 → 换一条」', reason: '对方说已发布预发', evidence })
const chat: WorkChat = { threadId: 'mine', workspace: '/w', title: '中转站流水线', owner: 'operator' }
function start(options: { active?: () => boolean; turns?: () => ThreadTurn[]; send?: () => Promise<'sent' | 'busy'> } = {}) {
  const effects = new Effects(store, new HealthBoard(), () => clock)
  const note = vi.fn((ticketId: string, text: string) => {
    const value = store.tickets.get(ticketId)!
    store.tickets.save({ ...value, inputs: [...value.inputs, { id: `note-${value.inputs.length}`, kind: 'note', text, at: new Date(clock).toISOString() }] })
  })
  const send = vi.fn(options.send ?? (async () => 'sent' as const))
  const announce = vi.fn<(step: WorkStep) => void>()
  const propose = workSteps({ store, effects, engine: { note }, authorized: () => true, paused: () => false,
    turns: async () => options.turns?.() ?? [], ...(options.active ? { operatorActive: options.active } : {}), announce, now: () => clock })
  effects.start()
  return { effects, note, send, announce, propose }
}
it('takes only a short hold for 「等等」', () => {
  for (const text of ['等等', '等一下', '先别', '先别发', '等等！', 'wait', '别动']) expect(holdRequest(text)).toBe(true)
  for (const text of ['等等，先查日志', '不用做了', '等你忙完', '好']) expect(holdRequest(text)).toBe(false)
})
it('announces a ticket step, then sends it to Codex as a note once the countdown ends', async () => {
  const value = ticket()
  const { effects, note, announce, propose } = start()
  expect(propose(ticketStep('step-1'))).toBe(true)
  expect(propose({ ...ticketStep('step-2'), step: '再来一步' })).toBe(false)
  expect(announce).toHaveBeenCalledTimes(1)
  expect(currentStep(store, 'ticket-1')).toMatchObject({ id: 'step-1', state: 'announced', dueAt: new Date(clock + STEP_COUNTDOWN_MS).toISOString() })
  expect(noticeText(store, value, 'step')).toBe('【SuperAgent】「分析换一条失败」原会话里对方说「@王工 已发布预发」。2 分钟后我让 Codex 接着做：'
    + '在预发复测「手动写口播 → 换一条」\n不用回我，要拦就回复「等等」。')
  expect(mateSnapshot(store, clock).tickets[0]).toMatchObject({ step: { id: 'step-1', quote: '原会话里对方说「@王工 已发布预发」' } })
  clock += STEP_COUNTDOWN_MS - 1000
  await effects.idle()
  expect(note).not.toHaveBeenCalled()
  clock += 1000
  await effects.idle()
  expect(note).toHaveBeenCalledTimes(1)
  expect(note.mock.calls[0]![1]).toBe(stepText(store.get(workStep('ticket-1'))!))
  expect(note.mock.calls[0]![1]).toContain('- 12-09 10:04 对方：「@王工 已发布预发」')
  expect(store.get(workStep('ticket-1'))).toMatchObject({ state: 'sent' })
  expect(mateSnapshot(store, clock).tickets[0]).not.toHaveProperty('step')
  await effects.drain()
})
it('sends nothing for a held step, and holds only the step still counting down', async () => {
  const value = ticket()
  const { effects, note, propose } = start()
  propose(ticketStep('step-1'))
  expect(holdStep(store, 'ticket-1', 'other', 'Mate')).toBeUndefined()
  expect(holdStep(store, 'ticket-1', 'step-1', 'Mate')).toMatchObject({ state: 'held', why: 'Mate' })
  expect(noticeText(store, value, 'held')).toBe('【SuperAgent】好，「分析换一条失败」这一步先不做：在预发复测「手动写口播 → 换一条」')
  clock += STEP_COUNTDOWN_MS
  await effects.idle()
  expect(note).not.toHaveBeenCalled()
  expect(propose(ticketStep('step-2'))).toBe(true)
  await effects.drain()
})
it('drops a ticket step when a person gave new direction, Codex started a turn, the operator continued, or it went stale', async () => {
  const value = ticket()
  let turns: ThreadTurn[] = []
  const { effects, note, propose } = start({ turns: () => turns })
  propose(ticketStep('step-1'))
  store.tickets.save({ ...value, inputs: [{ id: 'i', kind: 'trigger', triggerId: 't', human: true, at: later(1) }] })
  clock += STEP_COUNTDOWN_MS
  await effects.idle()
  expect(store.get(workStep('ticket-1'))).toMatchObject({ state: 'dropped', why: '倒计时期间有人给了新的指示' })
  store.tickets.save({ ...value, assignments: [{ id: 'b', state: 'running', createdAt: at }] })
  propose(ticketStep('step-2'))
  clock += STEP_COUNTDOWN_MS
  await effects.idle()
  expect(store.get(workStep('ticket-1'))).toMatchObject({ id: 'step-2', state: 'dropped', why: 'Codex 已在做新的一轮' })
  store.tickets.save(value)
  propose(ticketStep('step-3'))
  turns = [{ id: 'o', by: 'operator', startedAt: clock + 1000, endedAt: clock + 2000, status: 'completed', items: [] }]
  clock += 30 * MINUTE
  await effects.idle()
  expect(store.get(workStep('ticket-1'))).toMatchObject({ id: 'step-3', state: 'dropped', why: '你已经在这个 Codex 会话里接着做了' })
  turns = []
  propose(ticketStep('step-4'))
  clock += STEP_STALE_MS + MINUTE
  await effects.idle()
  expect(store.get(workStep('ticket-1'))).toMatchObject({ id: 'step-4', state: 'dropped', why: '等了太久，这一步可能已不合适' })
  expect(note).not.toHaveBeenCalled()
  await effects.drain()
})
it('waits while the operator works in the ticket chat', async () => {
  ticket()
  let active = true
  const { effects, note, propose } = start({ active: () => active })
  propose(ticketStep('step-1'))
  clock += STEP_COUNTDOWN_MS
  await effects.idle()
  clock += 30 * MINUTE
  await effects.idle()
  expect(note).not.toHaveBeenCalled()
  active = false
  clock += MINUTE
  await effects.idle()
  expect(note).toHaveBeenCalledTimes(1)
  await effects.drain()
})
it('never sends to an operator chat without an authorized ticket', async () => {
  const memory = new MatterMemory(store)
  memory.observe('e1', { source: 'DingTalk', at, group: 'chat', reference: 'm1', content: '中转站接入流水线' })
  memory.save({ evidence_id: 'e1', title: '中转站接入流水线', background: '', progress: '等白名单', next: '', action: 'wait', reason: '' })
  const matter = memory.list()[0]!
  let busy = true
  const { effects, send, note, propose } = start({ send: async () => busy ? 'busy' : 'sent' })
  const step = { id: 'step-m', workId: matter.id, kind: 'matter' as const, title: matter.title, chat, step: '重试主机部署', reason: '白名单已放开',
    evidence: [{ id: 'open', at: later(1), from: 'other' as const, text: '放开了' }] }
  expect(propose(step)).toBe(true)
  expect(announcedSteps(store).map(item => item.id)).toEqual(['step-m'])
  expect(stepNotice(currentStep(store, matter.id)!)).toBe('【SuperAgent】「中转站接入流水线」原会话里对方说「放开了」。'
    + '2 分钟后我在你的 Codex 会话「中转站流水线」里接着做：重试主机部署\n不用回我，要拦就回复「等等」。')
  expect(mateSnapshot(store, clock).matters[0]).toMatchObject({ step: { id: 'step-m', workId: matter.id, chat: '中转站流水线' } })
  clock += STEP_COUNTDOWN_MS
  await effects.idle()
  expect(currentStep(store,matter.id)).toBeUndefined()
  expect(send).not.toHaveBeenCalled()
  expect(store.get(workStep(matter.id))?.state).toBe('dropped')
  expect(note).not.toHaveBeenCalled()
  store.tickets.save({...ticket('ticket-x'),matterId:matter.id})
  propose({ ...step, id: 'step-n' })
  clock += STEP_COUNTDOWN_MS
  await effects.idle()
  expect(store.get(workStep(matter.id))).toMatchObject({ id: 'step-n', state: 'dropped', why: '事项已结束或已转成工单' })
  await effects.drain()
})
it('counts a step down for as long as the Eval settings say, and its announcement says so', async () => {
  const value = ticket()
  store.saveSettings({ ...store.settings(), eval: { ...store.settings().eval, stepCountdownSeconds: 300 } })
  const { effects, note, propose } = start()
  propose(ticketStep('step-1'))
  expect(currentStep(store, 'ticket-1')).toMatchObject({ dueAt: new Date(clock + 300_000).toISOString() })
  expect(noticeText(store, value, 'step')).toContain('5 分钟后我让 Codex 接着做')
  clock += STEP_COUNTDOWN_MS
  await effects.idle()
  expect(note).not.toHaveBeenCalled()
  clock += 180_000
  await effects.idle()
  expect(note).toHaveBeenCalledTimes(1)
  await effects.drain()
})

it('drops a formal action when there is no authorized ticket and never sends on retry', async () => {
  const memory=new MatterMemory(store)
  const id=memory.applyFollowup(undefined,{title:'导出回归',progress:'待复测',next:'复测',action:'wait'},
    [{evidenceId:'seed',source:'DingTalk',group:'group',reference:'m1',at,content:'测试环境已修复'}])!
  store.db.exec('CREATE TABLE follow_action(intent_id TEXT PRIMARY KEY,batch_id TEXT,work_id TEXT,kind TEXT,ref TEXT,state TEXT,updated_at INTEGER)')
  store.db.prepare('INSERT INTO follow_action VALUES(?,?,?,?,?,?,?)').run('s1','b1',id,'step','s1','pending',clock)
  const effects=new Effects(store,new HealthBoard(),()=>clock)
  const send=vi.fn(async()=>{throw new Error('response lost')})
  const propose=workSteps({store,effects,engine:{note:vi.fn()},authorized:()=>true,paused:()=>false,collectionValid:()=>true,
    now:()=>clock})
  effects.start()
  try {
    expect(propose({id:'s1',workId:id,kind:'matter',title:'导出回归',chat,step:'复测接口',reason:'已修复',evidence,
      collectionProof:{connection:'c',generation:'g',groups:['group'],waterline:10,batchId:'b1'}})).toBe(true)
    clock+=STEP_COUNTDOWN_MS
    await effects.idle()
    expect(send).not.toHaveBeenCalled()
    expect(store.db.prepare("SELECT state FROM follow_action WHERE intent_id='s1'").get()?.state).toBe('dropped')
    expect(store.get(workStep(id))).toMatchObject({state:'dropped',why:'没有受权工单，保留建议'})
    clock+=MINUTE
    await effects.idle()
    expect(send).not.toHaveBeenCalled()
  } finally {await effects.drain()}
})
