import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Effects } from '../src/app/effects.ts'
import { gmailDelivery } from '../src/app/gmail-delivery.ts'
import { mateSnapshot } from '../src/app/mate.ts'
import { Store } from '../src/app/store.ts'
import { currentReminder, ticketReminders } from '../src/app/ticket-reminders.ts'
import { DEFAULT_WAIT_MS, currentWaiting, messagesSince, parseWaiting, ticketWaiting, waitLonger } from '../src/app/ticket-waiting.ts'
import type { Ticket } from '../src/core/index.ts'
import { HealthBoard } from '../src/infra/health.ts'

const HOUR = 3_600_000
/** 09:00 Beijing time. */
const at = '2026-12-07T01:00:00.000Z'
const until = '2026-12-07T10:00:00.000Z'
let directory: string
let store: Store
let clock: number
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ticket-waiting-'))
  store = new Store(join(directory, 'state.sqlite'))
  clock = Date.parse(at)
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

function waitingTicket(id = 'ticket-1', wait: { until?: string } = { until }): Ticket {
  store.triggers.save({ id: `origin-${id}`, source: 'dingtalk', actor: { source: 'dingtalk', id: 'alice' }, threads: [], at, human: true,
    text: '导出缺退款口径', meta: { conversationId: 'chat', messageId: `m-${id}`, senderId: 'alice', threadRootId: `m-${id}` } })
  const ticket: Ticket = {
    id, title: '补导出退款口径', decisionId: 'd', createdAt: at, updatedAt: at, channels: [], inputs: [], undelivered: [],
    origin: { triggerId: `origin-${id}`, triggerIds: [`origin-${id}`] }, executionTarget: 'codex',
    mandate: { actor: { source: 'dingtalk', id: 'alice' }, scope: '补导出退款口径', strength: 'explicit', policyVersion: '1', basis: { via: 'listed' } },
    assignments: [{ id: `${id}-a`, state: 'running', createdAt: at, report: { state: 'waiting', at, summary: '等李想给导出样本。' } }],
  }
  store.tickets.save(ticket)
  store.set(ticketWaiting(id), { for: '李想', what: '导出样本', ...wait, since: at })
  return ticket
}

it('reads a trailing wait line and keeps only a sensible promised time', () => {
  const now = Date.parse(at)
  const line = (value: object) => `已定位缺列，需要样本验证。\nDSH_WAITING ${JSON.stringify(value)}`
  expect(parseWaiting(line({ for: '李想', what: '导出样本', until: '2026-12-07T18:00:00+08:00' }), now)).toEqual({
    waiting: { for: '李想', what: '导出样本', until: '2026-12-07T10:00:00.000Z' }, text: '已定位缺列，需要样本验证。' })
  expect(parseWaiting(line({ for: '李想', what: '导出样本', until: '2026-12-06T18:00:00+08:00' }), now).waiting).toEqual({ for: '李想', what: '导出样本' })
  expect(parseWaiting(line({ for: '李想', what: '导出样本', until: '2027-02-01T00:00:00Z' }), now).waiting).toEqual({ for: '李想', what: '导出样本' })
  expect(parseWaiting(line({ for: '李想' }), now)).toEqual({ text: line({ for: '李想' }) })
  expect(parseWaiting('完成了，测试通过。', now)).toEqual({ text: '完成了，测试通过。' })
  expect(parseWaiting('DSH_WAITING not json', now)).toEqual({ text: 'DSH_WAITING not json' })
})

it('ties a wait to the report it came with, and moves its due a day later on request', () => {
  const ticket = waitingTicket()
  expect(currentWaiting(store, ticket)).toMatchObject({ for: '李想', until })
  const later = { ...ticket, assignments: [{ ...ticket.assignments[0]!, report: { state: 'waiting' as const, at: '2026-12-07T02:00:00.000Z', summary: '新一轮' } }] }
  expect(currentWaiting(store, later)).toBeUndefined()
  expect(waitLonger(store, ticket, Date.parse(at))?.until).toBe(new Date(Date.parse(until) + DEFAULT_WAIT_MS).toISOString())
})

it('counts live and pulled messages in the original conversation since the wait began', () => {
  waitingTicket()
  store.triggers.save({ id: 'later', source: 'dingtalk', actor: { source: 'dingtalk', id: 'lixiang' }, threads: [], human: true,
    at: '2026-12-07T03:00:00.000Z', text: '样本发群里了', meta: { conversationId: 'chat' } })
  store.db.prepare('INSERT INTO dingtalk_memory_pull (id, conversation, at, value) VALUES (?, ?, ?, ?)').run('pulled', 'chat',
    '2026-12-07T02:00:00.000Z', JSON.stringify({ id: 'pulled', text: '我下午给', at: '2026-12-07T02:00:00.000Z' }))
  expect(messagesSince(store, 'chat', at)).toEqual({ count: 2, latest: '样本发群里了' })
  expect(messagesSince(store, 'other', at)).toEqual({ count: 0 })
})

it('turns an overdue wait into one reminder, shown as needing you on Mate, and again after waiting longer', async () => {
  const ticket = waitingTicket()
  waitingTicket('no-promise', {})
  const effects = new Effects(store, new HealthBoard(), () => clock)
  const remind = vi.fn<(ticket: Ticket, key: string) => void>()
  ticketReminders({ store, effects, paused: () => false, remind, now: () => clock })
  effects.start()
  await effects.idle()
  expect(mateSnapshot(store, clock).tickets.find(item => item.id === ticket.id)).toMatchObject({ stage: 'idle',
    waiting: { for: '李想', what: '导出样本', until, overdue: false, newMessages: 0 } })

  clock = Date.parse(until)
  await effects.idle()
  expect(remind.mock.calls.map(([item]) => item.id)).toEqual(['ticket-1'])
  expect(mateSnapshot(store, clock).tickets.find(item => item.id === ticket.id)?.waiting?.overdue).toBe(true)

  // Without a promised time it looks again a day after the wait began.
  clock = Date.parse(at) + DEFAULT_WAIT_MS
  await effects.idle()
  expect(remind.mock.calls.map(([item]) => item.id)).toEqual(['ticket-1', 'no-promise'])

  store.atomic(() => { waitLonger(store, ticket, clock) })
  expect(currentReminder(store, ticket)).toBeUndefined()
  expect(mateSnapshot(store, clock).tickets.find(item => item.id === ticket.id)?.waiting?.overdue).toBe(false)
  clock = Date.parse(until) + 2 * DEFAULT_WAIT_MS
  await effects.idle()
  expect(remind).toHaveBeenCalledTimes(3)
  await effects.drain()
})

it('words the overdue reminder mail around the promise and new messages', async () => {
  writeFileSync(join(directory, 'gmail-delivery.json'), JSON.stringify({
    email: 'operator@example.com', dingTalkOwner: 'operator-open-id', clientId: 'id', clientSecret: 'secret', refreshToken: 'token',
  }), { mode: 0o600 })
  let sent = 0
  const request = vi.fn<typeof fetch>(async url => new URL(String(url)).pathname === '/token'
    ? Response.json({ access_token: 'stub' }) : Response.json({ id: `sent-${++sent}`, threadId: 'ticket-thread' }))
  const effects = new Effects(store, new HealthBoard(), () => clock)
  const deliver = gmailDelivery({ stateDir: directory, store, effects, authorized: () => true, paused: () => false,
    lifetime: new AbortController().signal, request })
  ticketReminders({ store, effects, paused: () => false, remind: ticket => deliver(ticket, 'reminder'), now: () => clock })
  const ticket = waitingTicket()
  store.triggers.save({ id: 'later', source: 'dingtalk', actor: { source: 'dingtalk', id: 'lixiang' }, threads: [], human: true,
    at: '2026-12-07T03:00:00.000Z', text: '晚点给', meta: { conversationId: 'chat' } })
  deliver(ticket, 'created')
  effects.start()
  await effects.idle()
  clock = Date.parse(until)
  await effects.idle()
  const bodies = request.mock.calls.filter(([url]) => String(url).endsWith('/messages/send')).map(([, options]) => {
    const [, body = ''] = Buffer.from(JSON.parse(String(options?.body)).raw, 'base64url').toString().split('\r\n\r\n')
    return Buffer.from(body, 'base64').toString()
  })
  expect(bodies).toHaveLength(2)
  expect(bodies[1]).toContain('李想约定 12-07 18:00 前给导出样本，到现在没动静。原会话之后有 1 条新消息，请看一眼是否已经给了。')
  await effects.drain()
})
