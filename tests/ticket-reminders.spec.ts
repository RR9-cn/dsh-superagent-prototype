import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Effects } from '../src/app/effects.ts'
import { mateSnapshot } from '../src/app/mate.ts'
import { Store } from '../src/app/store.ts'
import { waitingKey, ticketReminder, untilDaytime } from '../src/app/ticket-reminders.ts'
import type { Ticket } from '../src/core/index.ts'
import { HealthBoard } from '../src/infra/health.ts'

const HOUR = 3_600_000
/** 09:00 Beijing time. */
const at = '2026-12-07T01:00:00.000Z'
let directory: string
let store: Store
let clock: number
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ticket-reminders-'))
  store = new Store(join(directory, 'state.sqlite'))
  clock = Date.parse(at)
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
it('opens the reminder window from 09:00 to 21:00 Beijing time', () => {
  expect(untilDaytime(Date.parse('2026-12-07T02:00:00Z'))).toBe(0)
  expect(untilDaytime(Date.parse('2026-12-07T12:59:00Z'))).toBe(0)
  expect(untilDaytime(Date.parse('2026-12-07T13:30:00Z'))).toBe(11.5 * HOUR)
  expect(untilDaytime(Date.parse('2026-12-06T19:00:00Z'))).toBe(6 * HOUR)
})

it('shows the reminder on the Mate snapshot only for the waiting state it belongs to', async () => {
  const ticket = waiting()
  const effects=new Effects(store,new HealthBoard(),()=>clock)
  clock+=4*HOUR
  store.set(ticketReminder(ticket.id),{key:waitingKey(store,ticket)!,at:new Date(clock).toISOString()})
  await effects.idle()
  expect(mateSnapshot(store).tickets[0]).toMatchObject({ id: ticket.id, remindedAt: new Date(clock).toISOString() })
  store.tickets.save({ ...ticket, updatedAt: new Date(clock).toISOString() })
  expect(mateSnapshot(store).tickets[0]).not.toHaveProperty('remindedAt')
  await effects.drain()
})
