import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NOTICE_MARK, dingTalkNotices, isOwnNotice, noticeText, replyTarget, sentNotice, stopRequest } from '../src/app/dingtalk-notify.ts'
import { Effects } from '../src/app/effects.ts'
import { Store } from '../src/app/store.ts'
import type { Ticket } from '../src/core/index.ts'
import { HealthBoard } from '../src/infra/health.ts'
import type { PilotCommand } from '../src/infra/pilot-cli.ts'

const at = '2026-12-08T05:53:26.442Z'
const self = 'cidSelf'
let directory: string
let store: Store
let clock: number
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dingtalk-notify-'))
  store = new Store(join(directory, 'state.sqlite'))
  clock = Date.parse(at)
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

function ticket(id = 'ticket-1', overrides: Partial<Ticket> = {}): Ticket {
  store.triggers.save({ id: `origin-${id}`, source: 'dingtalk', actor: { source: 'dingtalk', id: 'operator' }, threads: [], at, human: true,
    text: '看一下我发的文档', meta: { conversationId: self, messageId: `m-${id}`, senderId: 'operator', threadRootId: `m-${id}` } })
  const value: Ticket = {
    id, title: 'billing 侧接入 API 接口文档 1204', decisionId: 'd', createdAt: at, updatedAt: at, channels: [], inputs: [], undelivered: [],
    origin: { triggerId: `origin-${id}`, triggerIds: [`origin-${id}`] }, executionTarget: 'codex', codexTarget: { workspace: '/coding/billing' },
    mandate: { actor: { source: 'dingtalk', id: 'operator' }, scope: '接入', strength: 'explicit', policyVersion: '1', basis: { via: 'listed' } },
    attention: { id: 'attention-1', question: '本期只接上游账单对账，还是也接模型渠道？' },
    assignments: [{ id: `${id}-a`, state: 'running', createdAt: at, report: { state: 'waiting', at, summary: '已读完文档。' } }],
    ...overrides,
  }
  store.tickets.save(value)
  return value
}

function dws(options: { status?: () => object } = {}) {
  const calls: string[][] = []
  let sent = 0
  const command = vi.fn<PilotCommand>(async (_binary, args) => {
    calls.push(args)
    const reply = (value: object) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' })
    if (args.includes('+messages-send')) return reply({ ok: true, result: { result: { openTaskId: `task-${++sent}` }, success: true } })
    if (args.includes('+messages-reply')) {
      sent++
      return reply({ success: true, conversationId: args[args.indexOf('--group') + 1], idempotencyKey: args[args.indexOf('--uuid') + 1],
        referencedMessage: { messageId: args[args.indexOf('--message-id') + 1] }, result: { openTaskId: `task-${sent}` } })
    }
    return reply(options.status?.() ?? { messageRef: { openConversationId: self, openMessageId: `msg-${sent}` } })
  })
  return { command, calls }
}

function start(command: PilotCommand, operatorActive?: (ticket: Ticket) => boolean) {
  const effects = new Effects(store, new HealthBoard(), () => clock)
  const notify = dingTalkNotices({ store, effects, command, dws: { cli: 'dws', profile: 'corp:operator-user' },
    authorized: () => true, paused: () => false, lifetime: new AbortController().signal, ...(operatorActive ? { operatorActive } : {}) })
  effects.start()
  return { effects, notify }
}

it('recognizes its own notices by their mark', () => {
  expect(isOwnNotice(`${NOTICE_MARK}我接了「x」`)).toBe(true)
  expect(isOwnNotice(`  ${NOTICE_MARK}x`)).toBe(true)
  expect(isOwnNotice('看一下我发的文档')).toBe(false)
})

it('words each notice in the first person with what to do next', () => {
  const value = ticket()
  expect(noticeText(store, value, 'created')).toBe(`${NOTICE_MARK}我接了「billing 侧接入 API 接口文档 1204」，在 billing 里做。做完或卡住会告诉你。`)
  expect(noticeText(store, value, 'attention')).toBe(`${NOTICE_MARK}「billing 侧接入 API 接口文档 1204」需要你回答：本期只接上游账单对账，还是也接模型渠道？\n直接回复这条消息，我会转给这张工单。不做了就回「不用做了」。`)
  const review = { ...value, assignments: [{ ...value.assignments[0]!, report: { state: 'review' as const, at, summary: '待人工验收\n已补退款列，2 个用例通过。' } }] }
  delete review.attention
  expect(noticeText(store, review, 'attention')).toBe(`${NOTICE_MARK}「billing 侧接入 API 接口文档 1204」做完了，等你验收：\n已补退款列，2 个用例通过。\n在 Mate 便签上点「完成验收」，或回复要改哪里。`)
})

it('sends one notice per person stage to the operator, and maps the sent message to its ticket', async () => {
  const value = ticket()
  ticket('working', { assignments: [{ id: 'w', state: 'running', createdAt: at }], attention: undefined })
  const { command, calls } = dws()
  const { effects,notify } = start(command)
  await effects.idle()
  expect(calls).toEqual([])
  notify(value,'attention')
  await effects.idle()
  const sends = () => calls.filter(args => args.includes('+messages-send') || args.includes('+messages-reply'))
  expect(sends()).toHaveLength(1)
  expect(sends()[0]).toEqual(expect.arrayContaining(['--as', 'user', '--user', 'operator-user', '--profile', 'corp:operator-user', '--yes']))
  expect(sends()[0]![sends()[0]!.indexOf('--text') + 1]).toContain('需要你回答')
  expect(store.get(sentNotice('msg-1'))).toEqual({ ticketId: value.id, conversationId: self, at: expect.any(String) })

  clock += 60_000
  await effects.idle()
  expect(sends()).toHaveLength(1)
  // A new report is a new person stage and gets its own notice.
  store.tickets.save({ ...value, assignments: [{ ...value.assignments[0]!, report: { state: 'blocked', at: new Date(clock).toISOString(), summary: '缺权限' } }],
    attention: undefined } as Ticket)
  clock += 60_000
  await effects.idle()
  expect(sends()).toHaveLength(1)
  notify(store.tickets.get(value.id)!,'attention')
  await effects.idle()
  expect(sends()).toHaveLength(2)
  // Once the self-chat is known, a later notice quotes the ticket's latest message there, keeping one chain.
  expect(sends()[1]).toEqual(expect.arrayContaining(['+messages-reply', '--group', self, '--message-id', 'msg-1', '--ref-sender', 'operator']))
  await effects.drain()
})

it('sends no notice for a person stage while the operator works in the ticket\'s Codex chat', async () => {
  ticket()
  const { command, calls } = dws()
  const { effects } = start(command, () => true)
  await effects.idle()
  expect(calls.filter(args => args.includes('+messages-send') || args.includes('+messages-reply'))).toHaveLength(0)
  await effects.drain()
})

it('quotes the newest of the request, the person\'s replies and earlier notices in the self-chat', () => {
  const value = ticket()
  expect(replyTarget(store, value, undefined)).toBeUndefined()
  expect(replyTarget(store, value, 'cidOther')).toBeUndefined()
  expect(replyTarget(store, value, self)).toEqual({ messageId: 'm-ticket-1', sender: 'operator' })
  store.set(sentNotice('notice-1'), { ticketId: value.id, conversationId: self, at: '2026-12-08T06:00:00.000Z' })
  expect(replyTarget(store, value, self)?.messageId).toBe('notice-1')
  store.triggers.save({ id: 'reply-1', source: 'dingtalk', actor: { source: 'dingtalk', id: 'operator' }, threads: [], human: true,
    at: '2026-12-08T06:25:00.000Z', text: '我看已经改完了吧', meta: { conversationId: self, messageId: 'reply-msg', senderId: 'operator', threadRootId: 'm-ticket-1' } })
  const answered = { ...value, inputs: [{ id: 'i1', kind: 'trigger' as const, triggerId: 'reply-1', human: true, at: '2026-12-08T06:25:00.000Z' }] } as Ticket
  expect(replyTarget(store, answered, self)).toEqual({ messageId: 'reply-msg', sender: 'operator' })
})

it('chains the notices of a ticket a colleague asked for, once its first notice reached the self-chat', () => {
  ticket()
  store.set(sentNotice('own-notice'), { ticketId: 'ticket-1', conversationId: self, at })
  store.triggers.save({ id: 'origin-kiwi', source: 'dingtalk', actor: { source: 'dingtalk', id: 'kiwi' }, threads: [], at, human: true,
    text: '要加个新模型', meta: { conversationId: 'cidKiwi', messageId: 'm-kiwi', senderId: 'kiwi', threadRootId: 'm-kiwi' } })
  const value = ticket('kiwi-ticket', { origin: { triggerId: 'origin-kiwi', triggerIds: ['origin-kiwi'] } })
  expect(replyTarget(store, value, self)).toBeUndefined()
  store.set(sentNotice('kiwi-notice'), { ticketId: value.id, conversationId: self, at: '2026-12-08T06:00:00.000Z' })
  expect(replyTarget(store, value, self)).toEqual({ messageId: 'kiwi-notice', sender: 'operator' })
})

it('skips a queued notice once the ticket moved on, and never resends after a lost status', async () => {
  let delivered = false
  const { command, calls } = dws({ status: () => delivered ? { messageRef: { openConversationId: self, openMessageId: 'msg-late' } } : {} })
  const { effects, notify } = start(command)
  const value = ticket()
  notify(value,'attention')
  await effects.idle()
  expect(calls.filter(args => args.includes('+messages-send'))).toHaveLength(1)
  delivered = true
  clock += 10_000
  await effects.idle()
  expect(calls.filter(args => args.includes('+messages-send'))).toHaveLength(1)
  expect(store.get(sentNotice('msg-late'))).toMatchObject({ ticketId: value.id })

  const ended: Ticket = { ...value, ended: { at, by: 'executor', outcome: 'completed' } }
  store.tickets.save(ended)
  notify(ended, 'completed')
  expect(effects.pending('dingtalk-notify')).toBe(true)
  // It resumes before the notice goes out, so the completion it announced no longer holds.
  store.tickets.save(value)
  await effects.idle()
  expect(calls.filter(args => args.includes('+messages-send'))).toHaveLength(1)
  await effects.drain()
})

it('takes only a short reply that says to stop as a stop', () => {
  for (const text of ['不用做了', '不用做了。', '这个就不用了吧', '算了', '算了吧', '取消', '停', '别做了！', '不做了']) expect(stopRequest(text), text).toBe(true)
  for (const text of ['算了，先改成只查测试环境', '不用做导出了，改查询', '停一下，我先确认', '用测试环境', '先不用']) expect(stopRequest(text), text).toBe(false)
})
