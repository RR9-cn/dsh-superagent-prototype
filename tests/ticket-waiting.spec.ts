import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { DEFAULT_WAIT_MS, currentWaiting, messagesSince, parseWaiting, ticketWaiting, waitLonger } from '../src/app/ticket-waiting.ts'
import type { Ticket } from '../src/core/index.ts'

/** 09:00 Beijing time. */
const at = '2026-12-07T01:00:00.000Z'
const until = '2026-12-07T10:00:00.000Z'
let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ticket-waiting-'))
  store = new Store(join(directory, 'state.sqlite'))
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
