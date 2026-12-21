import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mateSnapshot } from '../src/app/mate.ts'
import { MatterMemory } from '../src/app/matter-memory.ts'
import { Store } from '../src/app/store.ts'
import type { Decision, Ticket } from '../src/core/index.ts'

const at = '2026-12-07T01:00:00.000Z'
let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'mate-snapshot-'))
  store = new Store(join(directory, 'state.sqlite'))
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

function matter(id: string, title: string, action: 'act' | 'wait' | 'none', minutes: number, question?: string) {
  const memory = new MatterMemory(store)
  const time = new Date(Date.parse(at) + minutes * 60_000).toISOString()
  memory.observe(`evidence-${id}`, { source: 'DingTalk', at: time, group: 'chat', reference: id, content: title })
  return memory.save({ evidence_id: `evidence-${id}`, title, background: '', progress: `${title}：已确认现象`,
    next: action === 'none' ? '' : `${title}：下一步`, action, reason: '',
    ...(question ? { entry_changes: [{ op: 'ask' as const, text: question, waiting_for: '李想' }] } : {}) })
}

it('lists the matters it watches, ready ones first, and counts the rest', () => {
  matter('old-ready', '旧的可推进', 'act', 0)
  matter('new-ready', '新的可推进', 'act', 10)
  matter('waiting', '等数据', 'wait', 20, '导出样本什么时候给')
  matter('done', '无需处理', 'none', 30)
  for (let index = 0; index < 5; index++) matter(`extra-${index}`, `其他 ${index}`, 'wait', 40 + index)
  const snapshot = mateSnapshot(store, Date.parse(at))
  expect(snapshot.matters.map(item => [item.title, item.judgement])).toEqual([
    ['新的可推进', 'ready'], ['旧的可推进', 'ready'], ['其他 4', 'waiting'], ['其他 3', 'waiting'], ['其他 2', 'waiting'], ['其他 1', 'waiting'],
  ])
  expect(snapshot.mattersMore).toBe(2)
  expect(snapshot.matters[0]).toMatchObject({ next: '新的可推进：下一步', source: 'DingTalk' })
  matter('only-wait', '只等这一件', 'wait', 100, '导出样本什么时候给')
  const waiting = mateSnapshot(store, Date.parse(at)).matters.find(item => item.title === '只等这一件')
  expect(waiting).toMatchObject({ judgement: 'waiting', waitingFor: '李想' })
})

it('folds matters not updated for three days apart and lets a person dismiss one', () => {
  const old = matter('old', '五天前的事', 'act', -5 * 24 * 60)
  const fresh = matter('fresh', '今天的事', 'act', 0)
  const snapshot = mateSnapshot(store, Date.parse(at))
  expect(snapshot.matters.map(item => item.title)).toEqual(['今天的事'])
  expect(snapshot.staleMatters.map(item => item.title)).toEqual(['五天前的事'])
  expect(snapshot.staleCount).toBe(1)

  const memory = new MatterMemory(store)
  expect(memory.dismiss(old, '2020-01-01T00:00:00.000Z')).toBe(false)
  const seen = snapshot.staleMatters[0]!.at
  expect(memory.dismiss(old, seen, at)).toBe(true)
  expect(memory.dismiss(old, seen, at)).toBe(false)
  expect(mateSnapshot(store, Date.parse(at)).staleCount).toBe(0)
  expect(memory.list(true).find(item => item.id === old)).toMatchObject({ dismissed: true,
    closed: { source: 'Mate', reference: 'dismissed', at } })
  expect(memory.cleanupBatch(10).map(item => item.id)).toEqual([fresh])
})

it('shows the next step and start time of work in hand', () => {
  const ticket: Ticket = { id: 'working', title: '补导出测试', decisionId: 'd', createdAt: at, updatedAt: at, channels: [], inputs: [],
    undelivered: [], origin: { triggerId: 't', triggerIds: ['t'] }, executionTarget: 'codex',
    mandate: { actor: { source: 'dingtalk', id: 'alice' }, scope: '补导出测试', strength: 'explicit', policyVersion: '1', basis: { via: 'listed' } },
    assignments: [{ id: 'a', state: 'running', createdAt: at, startedAt: at }] }
  ticket.matterId=new MatterMemory(store).applyFollowup(undefined,{title:ticket.title,progress:'已定位导出缺列',next:'补退款口径的用例',action:'act'},
    [{source:'DingTalk',group:'chat',reference:'t',evidenceId:'t',at,content:ticket.title}])
  store.tickets.save(ticket)
  expect(mateSnapshot(store).tickets[0]).toMatchObject({ id: 'working', stage: 'working', startedAt: at, next: '补退款口径的用例',
    scope: '补导出测试', strength: 'explicit' })
})

it('shows recent observe-mode proposals that are still the latest decision on their message', () => {
  const decision = (id: string, minutesAgo: number, overrides: Partial<Decision> = {}): Decision => {
    const value: Decision = { id, evalId: `eval-${id}`, threadKey: 'dingtalk:thread', triggerIds: [`trigger-${id}`], policyVersion: 'v',
      at: new Date(Date.parse(at) - minutesAgo * 60_000).toISOString(), kind: 'ignore', strength: 'inferred',
      reason: [{ code: 'observed' }], audit: { would_accept: true, proposal: { title: `导出补退款口径 ${id}`, scope: '只改导出模块' } },
      ...overrides }
    store.decisions.save(value)
    store.triggers.save({ id: `trigger-${id}`, source: 'dingtalk', actor: { source: 'dingtalk', id: 'wanglei' }, threads: [], at: value.at,
      human: true, text: '导出缺退款口径，能补一下吗', meta: {} })
    store.triggers.saveDisposition(`trigger-${id}`, { decisionId: id, fanout: [], at: value.at })
    return value
  }
  decision('fresh', 30)
  decision('stale', 4 * 24 * 60)
  decision('ignored', 10, { audit: { would_accept: false } })
  const superseded = decision('superseded', 20)
  store.triggers.saveDisposition(superseded.triggerIds[0]!, { decisionId: 'a-later-decision', fanout: [], at })
  expect(mateSnapshot(store, Date.parse(at)).proposals).toEqual([{ id: 'fresh', title: '导出补退款口径 fresh',
    scope: '只改导出模块', at: new Date(Date.parse(at) - 30 * 60_000).toISOString(), source: 'dingtalk',
    request: '导出缺退款口径，能补一下吗' }])
})
