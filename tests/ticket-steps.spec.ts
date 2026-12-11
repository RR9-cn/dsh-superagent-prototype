import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Effects } from '../src/app/effects.ts'
import { Store } from '../src/app/store.ts'
import { noticeText } from '../src/app/dingtalk-notify.ts'
import { mateSnapshot } from '../src/app/mate.ts'
import { watchTicketProgress, type ProgressInput } from '../src/app/ticket-progress.ts'
import {
  STEP_COUNTDOWN_MS, STEP_STALE_MS, currentStep, holdRequest, holdStep, stepNoteText, ticketStep, ticketSteps,
  type TicketStep,
} from '../src/app/ticket-steps.ts'
import type { Ticket } from '../src/core/index.ts'
import { HealthBoard } from '../src/infra/health.ts'

const MINUTE = 60_000
/** 10:00 Beijing time. */
const at = '2026-12-09T02:00:00.000Z'
const later = (minutes: number) => new Date(Date.parse(at) + minutes * MINUTE).toISOString()
let directory: string
let store: Store
let clock: number
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ticket-steps-'))
  store = new Store(join(directory, 'state.sqlite'))
  clock = Date.parse(at)
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

function ticket(id = 'ticket-1'): Ticket {
  store.triggers.save({ id: `origin-${id}`, source: 'dingtalk', actor: { source: 'dingtalk', id: 'kiwi' }, threads: [{ source: 'dingtalk', id }],
    at, human: true, text: '换一条失败了，看下', meta: { conversationId: 'group', messageId: `m-${id}`, senderId: 'kiwi', threadRootId: `m-${id}` } })
  const value: Ticket = {
    id, title: '分析换一条失败', decisionId: 'd', createdAt: at, updatedAt: at, inputs: [], undelivered: [],
    channels: [{ source: 'dingtalk', thread: `dingtalk:${id}`, address: { conversationId: 'group', messageId: `m-${id}` } }],
    origin: { triggerId: `origin-${id}`, triggerIds: [`origin-${id}`] }, executionTarget: 'codex',
    mandate: { actor: { source: 'dingtalk', id: 'kiwi' }, scope: '分析并修复换一条失败', strength: 'explicit', policyVersion: '1',
      basis: { via: 'addressed', addressed: 'mention' } },
    assignments: [{ id: 'a', state: 'running', createdAt: at, report: { state: 'review', at: later(1), summary: '已改好，待预发复测。' } }],
  }
  store.tickets.save(value)
  return value
}
const proposal = { step: '在预发复测「手动写口播 → 换一条」', reason: '对方说已发布预发',
  evidence: [{ id: 'release', at: later(4), from: 'other' as const, sender: 'zhang', text: '@陈俊杰 已发布预发' }] }

function start(options: { active?: () => boolean } = {}) {
  const effects = new Effects(store, new HealthBoard(), () => clock)
  const note = vi.fn((ticketId: string, text: string) => {
    const value = store.tickets.get(ticketId)!
    store.tickets.save({ ...value, inputs: [...value.inputs, { id: `note-${value.inputs.length}`, kind: 'note', text, at: new Date(clock).toISOString() }] })
  })
  const announce = vi.fn<(ticket: Ticket, step: TicketStep) => void>()
  const propose = ticketSteps({ store, effects, engine: { note }, authorized: () => true, paused: () => false,
    ...(options.active ? { operatorActive: options.active } : {}), announce, now: () => clock })
  effects.start()
  return { effects, note, announce, propose }
}

it('takes only a short hold for 「等等」', () => {
  for (const text of ['等等', '等一下', '先别', '先别发', '等等！', 'wait', '别动']) expect(holdRequest(text)).toBe(true)
  for (const text of ['等等，先查日志', '不用做了', '等你忙完', '好']) expect(holdRequest(text)).toBe(false)
})

it('announces a step, then sends it to Codex as a note once the countdown ends', async () => {
  const value = ticket()
  const { effects, note, announce, propose } = start()
  expect(propose(value, proposal, 'step-1')).toBe(true)
  expect(propose(value, { ...proposal, step: '再来一步' }, 'step-2')).toBe(false)
  expect(announce).toHaveBeenCalledTimes(1)
  expect(currentStep(store, 'ticket-1')).toMatchObject({ id: 'step-1', state: 'announced', dueAt: new Date(clock + STEP_COUNTDOWN_MS).toISOString() })
  expect(noticeText(store, value, 'step')).toBe('【SuperAgent】「分析换一条失败」原会话里对方说「@陈俊杰 已发布预发」。2 分钟后我让 Codex 接着做：'
    + '在预发复测「手动写口播 → 换一条」\n不用回我，要拦就回复「等等」。')
  expect(mateSnapshot(store, clock).tickets[0]).toMatchObject({ step: { id: 'step-1', quote: '原会话里对方说「@陈俊杰 已发布预发」' } })

  clock += STEP_COUNTDOWN_MS - 1000
  await effects.idle()
  expect(note).not.toHaveBeenCalled()
  clock += 1000
  await effects.idle()
  expect(note).toHaveBeenCalledTimes(1)
  expect(note.mock.calls[0]![1]).toBe(stepNoteText(store.get(ticketStep('ticket-1'))!))
  expect(note.mock.calls[0]![1]).toContain('- 12-09 10:04 对方：「@陈俊杰 已发布预发」')
  expect(store.get(ticketStep('ticket-1'))).toMatchObject({ state: 'sent' })
  expect(currentStep(store, 'ticket-1')).toBeUndefined()
  expect(mateSnapshot(store, clock).tickets[0]).not.toHaveProperty('step')
  await effects.drain()
})

it('sends nothing for a held step, and holds only the step still counting down', async () => {
  const value = ticket()
  const { effects, note, propose } = start()
  propose(value, proposal, 'step-1')
  expect(holdStep(store, 'ticket-1', 'other', 'Mate')).toBeUndefined()
  expect(holdStep(store, 'ticket-1', 'step-1', 'Mate')).toMatchObject({ state: 'held', why: 'Mate' })
  expect(noticeText(store, value, 'held')).toBe('【SuperAgent】好，「分析换一条失败」这一步先不做：在预发复测「手动写口播 → 换一条」')
  expect(holdStep(store, 'ticket-1', 'step-1', 'Mate')).toBeUndefined()
  clock += STEP_COUNTDOWN_MS
  await effects.idle()
  expect(note).not.toHaveBeenCalled()
  // Held, it no longer blocks the next step.
  expect(propose(value, proposal, 'step-2')).toBe(true)
  await effects.drain()
})

it('drops the step when a person gave new direction, Codex started a turn, or it went stale', async () => {
  const value = ticket()
  const { effects, note, propose } = start()
  propose(value, proposal, 'step-1')
  store.tickets.save({ ...value, inputs: [{ id: 'i', kind: 'trigger', triggerId: 't', human: true, at: later(1) }] })
  clock += STEP_COUNTDOWN_MS
  await effects.idle()
  expect(store.get(ticketStep('ticket-1'))).toMatchObject({ state: 'dropped', why: '倒计时期间有人给了新的指示' })

  store.tickets.save({ ...value, assignments: [{ id: 'b', state: 'running', createdAt: at }] })
  propose(store.tickets.get('ticket-1')!, proposal, 'step-2')
  clock += STEP_COUNTDOWN_MS
  await effects.idle()
  expect(store.get(ticketStep('ticket-1'))).toMatchObject({ id: 'step-2', state: 'dropped', why: 'Codex 已在做新的一轮' })
  expect(note).not.toHaveBeenCalled()
  await effects.drain()
})

it('waits while the operator works in the chat, and drops a step that waited too long', async () => {
  const value = ticket()
  let active = true
  const { effects, note, propose } = start({ active: () => active })
  propose(value, proposal, 'step-1')
  clock += STEP_COUNTDOWN_MS
  await effects.idle()
  clock += 30 * MINUTE
  await effects.idle()
  expect(note).not.toHaveBeenCalled()
  active = false
  clock += MINUTE
  await effects.idle()
  expect(note).toHaveBeenCalledTimes(1)

  active = true
  propose(store.tickets.get('ticket-1')!, proposal, 'step-2')
  clock += STEP_STALE_MS + MINUTE
  await effects.idle()
  expect(store.get(ticketStep('ticket-1'))).toMatchObject({ id: 'step-2', state: 'dropped' })
  expect(note).toHaveBeenCalledTimes(1)
  await effects.drain()
})

it('turns a progress judgment to advance into an announced step with the cited messages', async () => {
  ticket()
  const effects = new Effects(store, new HealthBoard(), () => clock)
  const announce = vi.fn()
  const propose = ticketSteps({ store, effects, engine: { note: vi.fn() }, authorized: () => true, paused: () => false, announce, now: () => clock })
  const judge = vi.fn(async (input: ProgressInput) => ({ kind: 'advance' as const, step: '在预发复测', evidence_ids: [input.new_evidence[1]!.id], reason: '已发布预发' }))
  watchTicketProgress({ store, effects, judge, authorized: () => true, paused: () => false, propose, now: () => clock })
  for (const [id, minutes, text] of [['chat', 3, '这个要多久'], ['release', 4, '@陈俊杰 已发布预发']] as const) {
    store.triggers.save({ id, source: 'dingtalk', actor: { source: 'dingtalk', id: 'zhang' }, threads: [{ source: 'dingtalk', id }],
      at: later(minutes), human: true, text, meta: { conversationId: 'group', messageId: `m-${id}`, senderId: 'zhang', threadRootId: `m-${id}` } })
    store.triggers.saveDisposition(id, { fanout: [], at: later(minutes) })
  }
  effects.start()
  clock = Date.parse(later(7))
  await effects.idle()
  await vi.waitFor(() => expect(announce).toHaveBeenCalledTimes(1))
  expect(currentStep(store, 'ticket-1')).toMatchObject({ step: '在预发复测', evidence: [{ id: 'release', text: '@陈俊杰 已发布预发' }] })
  await effects.drain()
})
