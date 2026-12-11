import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Effects } from '../src/app/effects.ts'
import { Store } from '../src/app/store.ts'
import { NOTICE_MARK, sentNotice } from '../src/app/dingtalk-notify.ts'
import {
  PROGRESS_DAILY_JUDGMENTS, PROGRESS_DAILY_LIMIT, PROGRESS_QUIET_MS, ProgressDecision, conversationEvidence, groundedDecision, progressView, replayProgress,
  ticketProgress, watchTicketProgress, type ProgressInput,
} from '../src/app/ticket-progress.ts'
import type { Ticket, Trigger } from '../src/core/index.ts'
import { HealthBoard } from '../src/infra/health.ts'

const MINUTE = 60_000
/** 10:00 Beijing time. */
const at = '2026-12-09T02:00:00.000Z'
const later = (minutes: number) => new Date(Date.parse(at) + minutes * MINUTE).toISOString()
let directory: string
let store: Store
let clock: number
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ticket-progress-'))
  store = new Store(join(directory, 'state.sqlite'))
  clock = Date.parse(at)
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

function message(id: string, minutes: number, text: string, sender = 'zhang', conversationId = 'group'): Trigger {
  const trigger: Trigger = { id, source: 'dingtalk', actor: { source: 'dingtalk', id: sender }, threads: [{ source: 'dingtalk', id }],
    at: later(minutes), human: true, text, meta: { conversationId, messageId: `m-${id}`, senderId: sender, threadRootId: `m-${id}` } }
  store.triggers.save(trigger)
  store.triggers.saveDisposition(id, { fanout: [], at: trigger.at })
  return trigger
}
function ticket(report: Ticket['assignments'][number]['report'] | null = { state: 'review', at: later(1), summary: '已在测试环境改好，待复测。' }): Ticket {
  message('origin', 0, '@陈俊杰 手动写口播后点换一条失败了，看下', 'kiwi')
  const value: Ticket = {
    id: 'ticket-1', title: '分析换一条失败', decisionId: 'd', createdAt: at, updatedAt: at, inputs: [], undelivered: [],
    channels: [{ source: 'dingtalk', thread: 'dingtalk:origin', address: { conversationId: 'group', messageId: 'm-origin' } }],
    origin: { triggerId: 'origin', triggerIds: ['origin'] }, executionTarget: 'codex',
    mandate: { actor: { source: 'dingtalk', id: 'kiwi' }, scope: '分析并修复换一条失败', strength: 'explicit', policyVersion: '1',
      basis: { via: 'addressed', addressed: 'mention' } },
    assignments: [{ id: 'a', state: 'running', createdAt: at, ...(report ? { report } : {}) }],
  }
  store.tickets.save(value)
  return value
}
/** The operator's self-chat is known from a delivered notice and its only writer. */
function operator() {
  store.set(sentNotice('n1'), { ticketId: 'ticket-1', conversationId: 'self' })
  message('self-1', 0, '自聊里给自己记一笔', 'me', 'self')
}

it('collects what the ticket conversation said after it started and did not reach the ticket', () => {
  operator()
  message('before', -5, '之前的讨论')
  const value = ticket()
  message('ack', 2, '收到')
  message('notice', 3, `${NOTICE_MARK} 工单已建`, 'me')
  message('release', 4, '@陈俊杰 已发布预发')
  message('mine', 5, '@孙工 你那边先发', 'me')
  message('requester', 6, '我刚才又试了下还是不行', 'kiwi')
  message('elsewhere', 7, '别的群在聊别的', 'zhang', 'other')
  message('self-2', 8, '自聊里的新消息', 'me', 'self')
  store.tickets.save({ ...value, inputs: [{ id: 'i', kind: 'trigger', triggerId: 'requester', at: later(6) }] })
  const evidence = conversationEvidence(store, store.tickets.get('ticket-1')!)
  expect(evidence.map(item => [item.id, item.from])).toEqual([['release', 'other'], ['mine', 'operator']])
  expect(evidence[0]).toMatchObject({ sender: 'zhang', text: '@陈俊杰 已发布预发' })
  expect(conversationEvidence(store, value, { after: { at: later(4), seen: ['release'] } }).map(item => item.id)).toEqual(['mine', 'requester'])
  expect(conversationEvidence(store, value, { until: later(4) }).map(item => item.id)).toEqual(['release'])
})

it('keeps only citations of the judged evidence', () => {
  const evidence = [{ id: 'e1', at, from: 'other' as const, text: '已发布预发' }]
  expect(groundedDecision({ kind: 'advance', step: '在预发复测', evidence_ids: ['e1', 'made-up'], reason: '已发布' }, evidence))
    .toEqual({ kind: 'advance', step: '在预发复测', evidence_ids: ['e1'], reason: '已发布' })
  expect(groundedDecision({ kind: 'recheck', evidence_ids: ['made-up'], reason: '上线了' }, evidence)).toMatchObject({ kind: 'record' })
  expect(Object.keys(z.toJSONSchema(z.object({ decision: ProgressDecision }), { io: 'input' }))).toContain('properties')
})

it('judges settled evidence once, records it without a proposer, and skips busy tickets', async () => {
  ticket()
  const effects = new Effects(store, new HealthBoard(), () => clock)
  const inputs: ProgressInput[] = []
  const judge = vi.fn(async (input: ProgressInput) => {
    inputs.push(input)
    return { kind: 'advance' as const, step: '在预发复测换一条', evidence_ids: [input.new_evidence.at(-1)!.id], reason: '孙工说已发布预发' }
  })
  let active = false
  watchTicketProgress({ store, effects, judge, authorized: () => true, paused: () => false, operatorActive: () => active, now: () => clock,
    turns: async () => [{ id: 't', by: 'operator', startedAt: Date.parse(later(3)), endedAt: Date.parse(later(4)), status: 'completed',
      text: '确认了', final: 'test 环境已验证生成和扣费。', items: [] }] })
  effects.start()
  message('release', 4, '@陈俊杰 已发布预发')
  message('retry', 5, '你再试试')
  clock = Date.parse(later(6))
  await effects.idle()
  expect(judge).not.toHaveBeenCalled()

  active = true
  clock = Date.parse(later(5)) + PROGRESS_QUIET_MS
  await effects.idle()
  expect(judge).not.toHaveBeenCalled()

  active = false
  clock += MINUTE
  await effects.idle()
  await vi.waitFor(() => expect(judge).toHaveBeenCalledTimes(1))
  await effects.idle()
  expect(inputs[0]).toMatchObject({ ticket: { id: 'ticket-1', stage: 'person', action: 'review' },
    latest_report: { state: 'review' }, requests: [{ id: 'origin' }] })
  expect(inputs[0]!.new_evidence.map(item => item.id)).toEqual(['release', 'retry'])
  expect(inputs[0]!.codex_chat).toEqual([expect.objectContaining({ by: 'operator', asked: '确认了', replied: 'test 环境已验证生成和扣费。' })])
  const view = progressView(store, store.tickets.get('ticket-1')!, clock)
  expect(view).toMatchObject({ step: null, through: later(5), judgedToday: 1, actedToday: 1 })
  expect(view.decisions[0]!.decision).toEqual({ kind: 'advance', step: '在预发复测换一条', evidence_ids: ['retry'], reason: '孙工说已发布预发' })
  // Nothing reached the ticket: no input, no new assignment.
  expect(store.tickets.get('ticket-1')).toMatchObject({ inputs: [], undelivered: [], assignments: [{ id: 'a' }] })

  clock += 5 * MINUTE
  await effects.idle()
  expect(judge).toHaveBeenCalledTimes(1)

  message('next', 20, '生产也发完了')
  clock = Date.parse(later(20)) + PROGRESS_QUIET_MS
  await effects.idle()
  await vi.waitFor(() => expect(judge).toHaveBeenCalledTimes(2))
  expect(inputs[1]!.new_evidence.map(item => item.id)).toEqual(['next'])
  expect(inputs[1]!.earlier_evidence.map(item => item.id)).toEqual(['release', 'retry'])
  expect(inputs[1]!.previous_decisions).toEqual([{ at: expect.any(String), kind: 'advance', step: '在预发复测换一条' }])
})

it('leaves a running ticket alone and stops at the daily limit', async () => {
  ticket(null)
  const effects = new Effects(store, new HealthBoard(), () => clock)
  const judge = vi.fn(async () => ({ kind: 'record' as const, reason: '闲聊' }))
  watchTicketProgress({ store, effects, judge, authorized: () => true, paused: () => false, now: () => clock })
  effects.start()
  message('chat', 4, '这个周末加班吗')
  clock = Date.parse(later(4)) + PROGRESS_QUIET_MS
  await effects.idle()
  expect(judge).not.toHaveBeenCalled()

  store.tickets.save({ ...store.tickets.get('ticket-1')!, assignments: [{ id: 'a', state: 'running', createdAt: at,
    report: { state: 'waiting', at: later(2), summary: '等孙工发预发' } }] })
  // Records alone do not use up the day's steps.
  store.set(ticketProgress('ticket-1'), { through: later(3), seen: [], day: '2026-12-09', judged: PROGRESS_DAILY_LIMIT, acted: 0, decisions: [] })
  clock += MINUTE
  await effects.idle()
  await vi.waitFor(() => expect(judge).toHaveBeenCalledTimes(1))
  await effects.idle()
  expect(store.get(ticketProgress('ticket-1'))).toMatchObject({ judged: PROGRESS_DAILY_LIMIT + 1, acted: 0 })

  message('more', 10, '周末再说')
  store.set(ticketProgress('ticket-1'), { through: later(4), seen: ['chat'], day: '2026-12-09', judged: 1, acted: PROGRESS_DAILY_LIMIT, decisions: [] })
  clock = Date.parse(later(10)) + PROGRESS_QUIET_MS
  await effects.idle()
  store.set(ticketProgress('ticket-1'), { through: later(4), seen: ['chat'], day: '2026-12-09', judged: PROGRESS_DAILY_JUDGMENTS, acted: 0, decisions: [] })
  clock += MINUTE
  await effects.idle()
  expect(judge).toHaveBeenCalledTimes(1)
})

it('replays past evidence in bursts against the report of that time and saves nothing', async () => {
  const value = ticket({ state: 'review', at: later(30), summary: '预发复测通过' })
  message('release', 4, '@陈俊杰 已发布预发')
  message('retry', 5, '你再试试')
  message('works', 40, '我看也可以了')
  store.tickets.save({ ...value, ended: { at: later(50), by: 'human', outcome: 'completed' } })
  message('after', 60, '下班了')
  const judge = vi.fn(async (input: ProgressInput) => input.latest_report
    ? { kind: 'recheck' as const, evidence_ids: [input.new_evidence[0]!.id], reason: '已确认可用' }
    : { kind: 'advance' as const, step: '在预发复测', evidence_ids: ['release'], reason: '已发布预发' })
  const steps = await replayProgress(store, store.tickets.get('ticket-1')!, judge)
  expect(steps.map(step => [step.evidence.map(item => item.id), 'decision' in step ? step.decision.kind : step.error])).toEqual([
    [['release', 'retry'], 'advance'], [['works'], 'recheck']])
  expect(judge.mock.calls[0]![0].latest_report).toBeNull()
  expect(judge.mock.calls[1]![0].earlier_evidence.map(item => item.id)).toEqual(['release', 'retry'])
  expect(store.get(ticketProgress('ticket-1'))).toBeUndefined()

  const flaky = vi.fn(async (input: ProgressInput) => {
    if (input.new_evidence[0]!.id === 'release') throw new Error('DSH did not return a ticket progress decision')
    return { kind: 'record' as const, reason: '已确认' }
  })
  const partial = await replayProgress(store, store.tickets.get('ticket-1')!, flaky)
  expect(partial.map(step => 'error' in step ? 'error' : step.decision.kind)).toEqual(['error', 'record'])
})
