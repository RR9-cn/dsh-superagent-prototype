import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Effects } from '../src/app/effects.ts'
import { gmailDelivery } from '../src/app/gmail-delivery.ts'
import { mateSnapshot } from '../src/app/mate.ts'
import { Store } from '../src/app/store.ts'
import { REMINDER_AFTER_MS, currentReminder, ticketReminders, untilDaytime } from '../src/app/ticket-reminders.ts'
import type { Ticket } from '../src/core/index.ts'
import { HealthBoard } from '../src/infra/health.ts'

const HOUR = 3_600_000
/** 09:00 Beijing time. */
const at = '2026-12-07T01:00:00.000Z'
let directory: string
let store: Store
let clock: number
let paused: boolean
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ticket-reminders-'))
  store = new Store(join(directory, 'state.sqlite'))
  clock = Date.parse(at)
  paused = false
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

function waiting(id = 'ticket-1', overrides: Partial<Ticket> = {}): Ticket {
  const ticket: Ticket = {
    id, title: '补导出测试', decisionId: 'decision', createdAt: at, updatedAt: at, channels: [], inputs: [], undelivered: [],
    origin: { triggerId: 'trigger', triggerIds: ['trigger'] }, executionTarget: 'codex',
    mandate: { actor: { source: 'dingtalk', id: 'alice' }, scope: '补导出测试', strength: 'explicit', policyVersion: '1', basis: { via: 'listed' } },
    assignments: [{ id: `${id}-a`, state: 'running', createdAt: at, report: { state: 'review', at, summary: '请核对两个导出样本。' } }],
    ...overrides,
  }
  store.tickets.save(ticket)
  return ticket
}
function start() {
  const effects = new Effects(store, new HealthBoard(), () => clock)
  const remind = vi.fn<(ticket: Ticket, key: string) => void>()
  ticketReminders({ store, effects, paused: () => paused, remind, now: () => clock })
  effects.start()
  return { effects, remind }
}

it('opens the reminder window from 09:00 to 21:00 Beijing time', () => {
  expect(untilDaytime(Date.parse('2026-12-07T02:00:00Z'))).toBe(0)
  expect(untilDaytime(Date.parse('2026-12-07T12:59:00Z'))).toBe(0)
  expect(untilDaytime(Date.parse('2026-12-07T13:30:00Z'))).toBe(11.5 * HOUR)
  expect(untilDaytime(Date.parse('2026-12-06T19:00:00Z'))).toBe(6 * HOUR)
})

it('reminds once after four unchanged hours, and again only after the waiting state changes', async () => {
  const ticket = waiting()
  waiting('working', { assignments: [{ id: 'w', state: 'running', createdAt: at }] })
  waiting('ended', { ended: { at, by: 'human', outcome: 'completed' } })
  waiting('retired', { executionTarget: undefined })
  const { effects, remind } = start()
  clock += REMINDER_AFTER_MS - 60_000
  await effects.idle()
  expect(remind).not.toHaveBeenCalled()
  expect(currentReminder(store, ticket)).toBeUndefined()

  clock += 60_000
  await effects.idle()
  expect(remind).toHaveBeenCalledTimes(1)
  expect(remind.mock.calls[0]![0].id).toBe('ticket-1')
  expect(currentReminder(store, ticket)).toEqual({ key: `review:${at}`, at: new Date(clock).toISOString() })
  clock += HOUR
  await effects.idle()
  expect(remind).toHaveBeenCalledTimes(1)

  const changed = { ...ticket, updatedAt: new Date(clock).toISOString() }
  store.tickets.save(changed)
  expect(currentReminder(store, changed)).toBeUndefined()
  clock += REMINDER_AFTER_MS
  await effects.idle()
  expect(remind).toHaveBeenCalledTimes(2)
  await effects.drain()
})

it('counts the four hours from the operator\'s last turn in the ticket\'s Codex chat when it is later', async () => {
  waiting()
  const effects = new Effects(store, new HealthBoard(), () => clock)
  const remind = vi.fn<(ticket: Ticket, key: string) => void>()
  const operatorAt = Date.parse(at) + 2 * HOUR
  ticketReminders({ store, effects, paused: () => false, remind, now: () => clock, operatorAt: () => operatorAt })
  effects.start()
  clock += REMINDER_AFTER_MS + 60_000
  await effects.idle()
  expect(remind).not.toHaveBeenCalled()
  clock = operatorAt + REMINDER_AFTER_MS
  await effects.idle()
  expect(remind).toHaveBeenCalledTimes(1)
  await effects.drain()
})

it('holds reminders overnight and while processing is paused', async () => {
  waiting('ticket-1', { updatedAt: '2026-12-07T10:00:00.000Z' })
  const { effects, remind } = start()
  // 14:00 + 4 h is 22:00 Beijing time, outside the window.
  clock = Date.parse('2026-12-07T14:05:00Z')
  await effects.idle()
  expect(remind).not.toHaveBeenCalled()
  paused = true
  clock = Date.parse('2026-12-08T01:00:00Z')
  await effects.idle()
  expect(remind).not.toHaveBeenCalled()
  paused = false
  clock += 5 * 60_000
  await effects.idle()
  expect(remind).toHaveBeenCalledTimes(1)
  await effects.drain()
})

it('shows the reminder on the Mate snapshot only for the waiting state it belongs to', async () => {
  const ticket = waiting()
  const { effects } = start()
  clock += REMINDER_AFTER_MS
  await effects.idle()
  expect(mateSnapshot(store).tickets[0]).toMatchObject({ id: ticket.id, remindedAt: new Date(clock).toISOString() })
  store.tickets.save({ ...ticket, updatedAt: new Date(clock).toISOString() })
  expect(mateSnapshot(store).tickets[0]).not.toHaveProperty('remindedAt')
  await effects.drain()
})

it('emails the reminder in the ticket conversation', async () => {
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
  const ticket = waiting()
  deliver(ticket, 'created')
  effects.start()
  await effects.idle()
  clock += REMINDER_AFTER_MS
  await effects.idle()
  const mails = () => request.mock.calls.filter(([url]) => String(url).endsWith('/messages/send')).map(([, options]) => {
    const { raw, threadId } = JSON.parse(String(options?.body))
    const [headers = '', body = ''] = Buffer.from(raw, 'base64url').toString().split('\r\n\r\n')
    return { headers, threadId, body: Buffer.from(body, 'base64').toString() }
  })
  expect(mails()).toHaveLength(2)
  const reminder = mails()[1]!
  expect(reminder.threadId).toBe('ticket-thread')
  expect(reminder.headers).toContain('In-Reply-To: ')
  expect(reminder.body).toContain('这张工单待验收，已经放了 4 小时，还没人处理。请到桌面便签处理。')
  expect(reminder.body).toContain('最近一次报告\r\n请核对两个导出样本。')
  expect(reminder.body).not.toContain('SuperAgent 工单成果回执')
  await effects.drain()
})

it('drops a queued reminder mail when the ticket changed before sending', async () => {
  writeFileSync(join(directory, 'gmail-delivery.json'), JSON.stringify({
    email: 'operator@example.com', dingTalkOwner: 'operator-open-id', clientId: 'id', clientSecret: 'secret', refreshToken: 'token',
  }), { mode: 0o600 })
  const request = vi.fn<typeof fetch>()
  const effects = new Effects(store, new HealthBoard(), () => clock)
  const deliver = gmailDelivery({ stateDir: directory, store, effects, authorized: () => true, paused: () => false,
    lifetime: new AbortController().signal, request })
  ticketReminders({ store, effects, paused: () => true, remind: ticket => deliver(ticket, 'reminder'), now: () => clock })
  const ticket = waiting()
  clock += REMINDER_AFTER_MS
  store.set(`ticket-reminder:${ticket.id}` as never, { key: `review:${at}`, at: new Date(clock).toISOString() })
  deliver(ticket, 'reminder')
  store.tickets.save({ ...ticket, updatedAt: new Date(clock).toISOString() })
  effects.start()
  await effects.idle()
  expect(request).not.toHaveBeenCalled()
  expect(effects.pending('gmail-delivery')).toBe(false)
  await effects.drain()
})
