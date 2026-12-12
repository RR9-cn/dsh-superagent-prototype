/** The Work views: Tickets and matters grouped by whom they wait on, and one piece of work's course. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { ChannelRef, Ticket, Trigger } from '../src/core/index.ts'
import { attribution, workChats } from '../src/app/attribution.ts'
import { MatterMemory } from '../src/app/matter-memory.ts'
import { Store } from '../src/app/store.ts'
import { workDetail, workList } from '../src/app/views/works.ts'
import { workFollowup } from '../src/app/work-followup.ts'
import { workStep } from '../src/app/work-steps.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-works-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
const sources = new SourceRegistry(() => SettingsSchema.parse({}))
const host = () => ({ store, sources, links: (channel: ChannelRef) => sources.link(channel, {}) })
const at = (minutes: number) => new Date(Date.parse('2026-12-09T02:00:00.000Z') + minutes * 60_000).toISOString()
function message(id: string, minutes: number, text: string, sender = 'li'): Trigger {
  const trigger: Trigger = { id, source: 'dingtalk', actor: { source: 'dingtalk', id: sender }, threads: [{ source: 'dingtalk', id }],
    at: at(minutes), human: true, text, meta: { conversationId: 'group', messageId: `m-${id}`, senderId: sender, threadRootId: `m-${id}` } }
  store.triggers.save(trigger)
  return trigger
}
function ticket(id: string, report?: NonNullable<Ticket['assignments'][number]['report']>, ended?: Ticket['ended']): Ticket {
  message(`origin-${id}`, 0, '换一条失败了，看下')
  const value: Ticket = { id, title: `工单 ${id}`, decisionId: 'd', createdAt: at(0), updatedAt: at(1), inputs: [], undelivered: [], channels: [],
    origin: { triggerId: `origin-${id}`, triggerIds: [`origin-${id}`] }, executionTarget: 'codex',
    mandate: { actor: { source: 'dingtalk', id: 'li' }, scope: '分析换一条失败', strength: 'explicit', policyVersion: '1', basis: { via: 'addressed', addressed: 'mention' } },
    assignments: [{ id: 'a', state: report ? 'running' : 'pending', createdAt: at(0), ...(report ? { report } : {}) }], ...(ended ? { ended } : {}) }
  store.tickets.save(value)
  return value
}
function matter(title: string, triggerId: string, action: 'act' | 'wait') {
  const memory = new MatterMemory(store)
  const trigger = store.triggers.get(triggerId)!
  memory.observe(`e-${triggerId}`, { source: 'DingTalk', at: trigger.at, group: 'group', reference: `m-${triggerId}`, content: trigger.text, triggerId, sender: 'li' })
  memory.save({ evidence_id: `e-${triggerId}`, title, background: '', progress: trigger.text, next: '等赵工放开白名单', action, reason: '' })
  return memory.list().find(item => item.title === title)!
}

it('groups every Ticket and matter by whom it waits on, the operator first, with counts that match the lists', () => {
  ticket('review', { state: 'review', at: at(2), summary: '改好了' })
  ticket('working', { state: 'progress', at: at(2), summary: '在做' })
  ticket('ended', undefined, { at: at(3), by: 'human', reason: '不做了', outcome: 'stopped' })
  message('ask', 5, '帮我盯一下白名单')
  const waiting = matter('中转站接入流水线', 'ask', 'wait')
  message('ask2', 6, '我自己来配')
  const movable = matter('百炼通道配置', 'ask2', 'act')
  store.set(workStep(movable.id), { id: 's1', workId: movable.id, kind: 'matter', title: movable.title, step: '重试', reason: '', evidence: [],
    proposedAt: at(7), dueAt: new Date(Date.now() + 60_000).toISOString(), state: 'announced' })
  const all = workList(host(), 'active', 0, 30)
  expect(all.counts).toEqual({ active: 4, you: 2, working: 1, waiting: 1, watch: 0, done: 1 })
  expect(all.items.slice(0, 2).map(item => item.group)).toEqual(['you', 'you'])
  expect(all.items.find(item => item.id === movable.id)).toMatchObject({ kind: 'matter', step: { id: 's1', text: '重试' } })
  expect(workList(host(), 'waiting', 0, 30).items).toEqual([expect.objectContaining({ kind: 'matter', id: waiting.id, next: '等赵工放开白名单' })])
  expect(workList(host(), 'done', 0, 30).items.map(item => item.id)).toEqual(['ended'])
})

it('lays out a piece of work\'s course in time order: its messages with what DSH did, follow-ups, its step, reports and Codex turns', () => {
  const value = ticket('t1', { state: 'review', at: at(4), summary: '已改好，待预发复测' })
  message('release', 5, '@王工 已发布预发', 'zhang')
  store.set(attribution('release'), { workId: 't1', kind: 'ticket', ticketId: 't1', via: 'conversation', at: at(5) })
  store.set(workFollowup('t1'), { through: at(5), seen: ['release'], day: '', judged: 1, acted: 1, decisions: [{ at: at(8), through: at(5),
    decision: { kind: 'advance', step: '在预发复测', evidence_ids: ['release'], reason: '已发布预发' },
    evidence: [{ id: 'release', at: at(5), from: 'other', text: '@王工 已发布预发' }] }] })
  store.set(workStep('t1'), { id: 's1', workId: 't1', kind: 'ticket', title: value.title, step: '在预发复测', reason: '', evidence: [],
    proposedAt: at(8), dueAt: at(10), state: 'dropped', why: '你已经在这个 Codex 会话里接着做了', settledAt: at(10) })
  store.set(workChats('t1'), [{ threadId: 'mine', workspace: '/w', title: '我的会话', by: 'pasted', at: at(6) }])
  const detail = workDetail(host(), 't1', { mine: [{ id: 'x', by: 'operator', startedAt: Date.parse(at(9)), status: 'completed',
    text: '在预发复测一下', final: '复测通过', items: [] }] })!
  expect(detail).toMatchObject({ kind: 'ticket', group: 'you', chats: [{ threadId: 'mine', owner: 'operator', title: '我的会话' }] })
  expect(detail.events.map(event => event.kind)).toEqual(['message', 'report', 'message', 'followup', 'step', 'turn'])
  expect(detail.events[2]).toMatchObject({ kind: 'message', text: '@王工 已发布预发', intake: { via: 'conversation' } })
  expect(detail.events[4]).toMatchObject({ kind: 'step', state: 'dropped', why: '你已经在这个 Codex 会话里接着做了' })
  expect(detail.events[5]).toMatchObject({ kind: 'turn', chat: '我的会话', asked: '在预发复测一下', replied: '复测通过' })
  expect(workDetail(host(), 'nope')).toBeUndefined()
})
