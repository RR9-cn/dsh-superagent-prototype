import {workerHistory,workerStatus} from '../src/app/worker-inbox.ts'
import {enqueueFact} from '../src/core/matter-decisions.ts'
import { drive,modelInput } from './worker-driver.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { KV } from '../src/kv.ts'
import { Store } from '../src/app/store.ts'
import { MessageAssessmentConsumer } from '../src/app/message-assessment.ts'
import type { Collection } from '../src/app/collection/index.ts'
import type { NormalizedMessage } from '../src/app/collection/normalize.ts'
import { CollectionStore } from '../src/app/collection/store.ts'
import { MatterMemory } from '../src/app/matter-memory.ts'

const clean: (() => void)[] = []
afterEach(() => {
  for (const fn of clean.splice(0)) fn()
})
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'normalized-assessment-'))
  const store = new Store(join(root, 'state.sqlite'), undefined, true)
  new CollectionStore(store)
  clean.push(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  let now = 100000,
    seq = 0,
    generation = 'a'
  const messages: NormalizedMessage[] = []
  const access = (source: 'dingtalk' | 'codex') => ({
    source,
    connection: source,
    principal: source,
    generation,
    waterline: seq,
  })
  const collection = {
    assessmentAccess: async (source: 'dingtalk' | 'codex') => access(source),
    normalizedChanges: async (source: 'dingtalk' | 'codex', _access: unknown, after: number, through: number) => ({
      next: through,
      items: messages.filter((m) => m.ref.source === source && m.seq > after && m.seq <= through),
    }),
    normalizedAt: async (source: 'dingtalk' | 'codex', _access: unknown, id: number) =>
      messages.find((m) => m.ref.source === source && m.seq === id),
  } as unknown as Collection
  return {
    store,
    root,
    collection,
    clock: () => now,
    advance: () => {
      now += 20000
    },
    revoke: () => {
      generation = 'b'
    },
    add(source: 'dingtalk' | 'codex', text: string, ref?: string, turnId?: string) {
      seq++
      messages.push({
        kind: 'message',
        ref: { source, connection: source, id: ref ?? String(seq) },
        conversationId: 'room',
        turnId,
        self: true,
        sender: { type: 'person' },
        seq,
        occurredAt: now,
        observedAt: now,
        partial: false,
        parts: [{ type: 'text', text }],
        deleted: null,
      })
      return messages.at(-1)!
    },
  }
}
import { MainInbox } from '../src/app/main-inbox.ts'
import { dispatchScope, scopeCurrent, type DeliveryCommands } from '../src/app/delivery-commands.ts'
async function setup() {
  const f = fixture(),
    source = new MessageAssessmentConsumer(f.store, f.collection, () => false, f.clock)
  const wake = vi.fn(async (_notice: string) => {})
  const start = () => {
    const inbox = new MainInbox(
      f.store,
      'main',
      wake,
      new AbortController().signal,
      () => 'policy',
      () => false,
      async () => [],
    )
    inbox.bind(source, {} as DeliveryCommands, { now: f.clock })
    source.publish = () => inbox.publish(true)
    return inbox
  }
  const inbox = start()
  const call = async (name: string, args: object = {}) =>
    (
      (await inbox
        .tools('main')
        .find((t) => t.name === name)!
        .execute(args, new AbortController().signal)) as any
    ).result
  await source.tick()
  return { ...f, call, start, wake, source, inbox }
}
it('coalesces facts, retains holes without Main and backs off on empty rounds', async () => {
  const f = await setup()
  f.add('codex', 'a')
  f.add('dingtalk', 'b')
  await f.source.tick()
  await f.source.tick()
  expect(f.wake).toHaveBeenCalledTimes(1)
  expect((await f.call('changes_list')).count).toBe(2)
  expect(f.store.tickets.list()).toEqual([])
  expect(new MatterMemory(f.store).list()).toEqual([])
  expect(f.inbox.available()).toBe(false)
  f.add('dingtalk', 'c')
  await f.source.tick()
  expect(f.wake).toHaveBeenCalledTimes(2)
  f.start()
  await expect(f.call('changes_list')).rejects.toThrow('lease')
})
it('ignores without planning, rolls back overlaps, retains fragments and fences duplicate commands', async () => {
  const f = await setup()
  f.add('dingtalk', 'abcd')
  await f.source.tick()
  const [e] = (await f.call('changes_list')).items
  const cmd = {
    commandId: 'one',
    reason: 'test',
    expected: { events: { [e.id]: e.version }, policy: 'policy' },
    changes: [{ op: 'ignore', event: e.id, end: 2 }],
  }
  const commit = (x: object) => f.call('route_commit', x)
  await expect(commit({ ...cmd, changes: [{ op: 'shell' }] })).rejects.toThrow()
  const result = await commit(cmd)
  expect(result.state).toBe('applied')
  expect(await commit(cmd)).toEqual(result)
  await expect(commit({ ...cmd, reason: 'other' })).rejects.toThrow('conflict')
  const [r] = (await f.call('changes_list')).items
  const create = { op: 'create', title: 'task', local: 'm' }
  const attach = { op: 'attach', event: e.id, matter: 'm' }
  const next = {
    ...cmd,
    commandId: 'two',
    expected: { policy: 'policy', events: { [r.id]: r.version } },
    changes: [create, attach],
  }
  expect((await commit(next)).state).toBe('rejected')
  expect(new MatterMemory(f.store).list()).toHaveLength(0)
  expect(
    (
      await commit({
        ...next,
        commandId: 'three',
        changes: [create, { ...attach, start: 2 }],
      })
    ).state,
  ).toBe('applied')
  expect((await f.call('changes_list')).count).toBe(0)
  expect((await f.call('matters_search')).items[0].next).toBe('')
})
it('wakes only once on a due watch without a message and denies revoked evidence', async () => {
  const f = await setup()
  const result = await f.call('route_commit', {
    commandId: 'timer',
    reason: 'test',
    expected: { policy: 'policy' },
    changes: [{ op: 'watch', until: new Date(f.clock() + 1).toISOString(), related: [] }],
  })
  expect(result.state).toBe('applied')
  f.advance()
  await f.source.tick()
  await f.source.tick()
  expect((await f.call('changes_list')).items[0].source).toBe('timer')
  expect(f.wake).toHaveBeenCalledTimes(1)
  f.add('codex', 'secret')
  await f.source.tick()
  const event = (await f.call('changes_list')).items[1]
  f.revoke()
  expect(await f.call('evidence_read', { event: event.id })).toEqual({ unavailable: true })
})
it('splits mixed evidence, retains the hole and distinguishes missing and stale expectations', async () => {
  const f = await setup()
  f.add('dingtalk', 'alpha beta gamma')
  await f.source.tick()
  const [e] = (await f.call('changes_list')).items
  const submit = (commandId: string, events: object, changes: object[]) =>
    f.call('route_commit', { commandId, reason: 'different requests', expected: { policy: 'policy', events }, changes })
  const changes = [
    { op: 'create', local: 'a', title: 'a' },
    { op: 'create', local: 'b', title: 'b' },
    { op: 'attach', matter: 'a', event: e.id, end: 6 },
    { op: 'attach', matter: 'b', event: e.id, start: 11 },
  ]
  expect((await submit('missing', {}, changes)).reason).toContain('missing expected.events')
  expect((await submit('stale', { [e.id]: 'old' }, changes)).reason).toContain('stale expected.events')
  expect((await submit('ok', { [e.id]: e.version }, changes)).state).toBe('applied')
  const [r] = (await f.call('changes_list')).items
  expect(r.dispositions).toHaveLength(2)
  expect(new Set(r.dispositions.map((v: any) => v.target)).size).toBe(2)
  expect((await submit('rest', { [r.id]: r.version }, [{ op: 'ignore', event: r.id, start: 6, end: 11 }])).state).toBe(
    'applied',
  )
  expect((await f.call('changes_list')).count).toBe(0)
})
it('links only the explicitly attached Codex conversation, never a note alone', async () => {
  const f = await setup()
  f.add('codex', 'design', 'request', 'turn').workspace = '/work/a'
  await f.source.tick()
  const [e] = (await f.call('changes_list')).items
  const expected = { policy: 'policy', events: { [e.id]: e.version } }
  await expect(
    f.call('route_commit', {
      commandId: 'citation',
      expected,
      reason: 'evidence',
      changes: [
        { op: 'create', local: 'x', title: 'A' },
        { op: 'note', matter: 'x', event: e.id, type: 'fact', text: 'design' },
      ],
    }),
  ).rejects.toThrow()
  expect((await f.call('matters_search')).items).toHaveLength(0)
  expect((await f.call('changes_list')).count).toBe(1)
  const result = await f.call('route_commit', {
    commandId: 'link',
    expected,
    reason: 'same artifact',
    changes: [
      { op: 'create', local: 'x', title: 'A' },
      { op: 'attach', event: e.id, matter: 'x' },
    ],
  })
  expect(result.state).toBe('applied')
  const [matter] = (await f.call('matters_search')).items
  const link = { threadId: 'room', workspace: '/work/a' }
  expect(matter.chats).toMatchObject([link])
  const now = f.clock()
  const turn = { id: 'turn', revision: 'v1', by: 'operator' as const, status: 'completed' as const, startedAt: now - 100, endedAt: now, items: [] }
  const at = new Date(now).toISOString()
  expect(await f.source.resumeTarget(link, turn, matter.id, at)).toEqual({ ...link, operatorTurn: { id: 'turn', version: 'v1' } })
  expect(await f.source.resumeTarget(link, turn, 'other', at)).toBeUndefined()
  for (const change of [{ status: 'running' }, { by: 'other' }, { endedAt: now + 1 }, { id: 'unseen' }] as const)
    expect(await f.source.resumeTarget(link, { ...turn, ...change }, matter.id, at)).toBeUndefined()
  expect((await f.call('changes_list')).count).toBe(0)
})
it('archives later evidence without acquiring an active chat or reactivating delivery', async () => {
  const f = await setup()
  const submit = (commandId: string, changes: object[], extra: object = {}) =>
    drive(f.inbox, 'route_commit', {
      commandId,
      expected: { policy: 'policy', ...extra },
      reason: 'clarification',
      changes,
    }).then((r) => r.result)
  expect(
    (
      await submit('end', [
        { op: 'create', local: 'x', title: 'A' },
        { op: 'close', matter: 'x' },
      ])
    ).state,
  ).toBe('applied')
  const [m] = (await f.call('matters_search')).items
  f.add('codex', 'clarification').workspace = '/work/a'
  await f.source.tick()
  const [e] = (await f.call('changes_list')).items
  const expected = { events: { [e.id]: e.version }, matters: { [m.id]: m.revision } }
  const attach = { op: 'attach', matter: m.id, event: e.id }
  await expect(
    f.call('route_commit', {
      commandId: 'invalid',
      reason: 'invalid',
      expected: { ...expected, policy: 'policy' },
      changes: [attach, { op: 'update', matter: m.id, next: 'restart' }],
    }),
  ).rejects.toThrow()
  expect(
    (
      await submit(
        'archive',
        [attach, { op: 'note', event: e.id, matter: m.id, type: 'fact', text: 'clarification' }],
        expected,
      )
    ).state,
  ).toBe('applied')
  const [archive] = (await f.call('matters_search', { matter: m.id })).items
  expect(archive.closed).toEqual(m.closed)
  expect(archive.chats).toBeUndefined()
  expect(archive.sources).toHaveLength(1)
  expect(archive.entries).toHaveLength(1)
  expect((await f.call('changes_list')).count).toBe(0)
  expect(f.store.tickets.list()).toEqual([])
})
it('keeps normalized attribution through delivery, context, search and evidence windows without inferring identity', async () => {
  const f = await setup()
  const unknown = { addressed: 'direct', self: null, sender: { type: 'unknown' }, attributionUncertain: true }
  Object.assign(f.add('dingtalk', 'I will check'), unknown)
  const reply = { addressed: 'mention', self: false, sender: { type: 'person', id: 'external' } }
  Object.assign(f.add('dingtalk', 'Any news?'), reply)
  await f.source.tick()
  const [first, second] = JSON.parse(f.wake.mock.calls[0]![0]).events
  expect(first).toMatchObject(unknown)
  expect(second).toMatchObject({ ...reply, context: [unknown] })
  expect((await f.call('changes_list')).items).toMatchObject([unknown, reply])
  expect((await f.call('messages_search')).items).toEqual(expect.arrayContaining([expect.objectContaining(unknown), expect.objectContaining(reply)]))
  expect((await f.call('evidence_read', { event: second.id, mode: 'window' })).items).toMatchObject([unknown, reply])
  expect((await f.call('evidence_read', { event: first.id })).message).toMatchObject(unknown)
})

it('same conversation spelling cannot cross-match or leak context', async () => {
  const f = await setup()
  f.add('dingtalk', 'ALPHA_READY')
  await f.source.tick()
  const first = JSON.parse(f.wake.mock.calls[0]![0])
  const e = first.events[0]
  expect(JSON.stringify(first)).toContain('ALPHA_READY')
  const r = await f.call('route_commit', {
    commandId: 'watch-alpha',
    reason: 'scope',
    expected: { policy: first.policy, events: { [e.id]: e.version } },
    changes: [
      { op: 'defer', event: e.id, missing: 'object' },
      { op: 'watch', conversationRef: e.conversationRef, related: [e.id] },
    ],
  })
  expect(r.state, r.reason).toBe('applied')
  f.add('codex', 'BETA_ONLY')
  await f.source.tick()
  const second = JSON.parse(f.wake.mock.calls.at(-1)![0])
  expect(JSON.stringify(second)).not.toContain('ALPHA_READY')
  expect(second.events[0].conversationRef).not.toEqual(e.conversationRef)
  expect(second.events[0].matches ?? []).toHaveLength(0)
  f.add('dingtalk', 'ALPHA_CONTINUES')
  await f.source.tick()
  const third = JSON.parse(f.wake.mock.calls.at(-1)![0])
  expect(third.events.find((x: any) => x.conversationRef === e.conversationRef).matches).toHaveLength(1)
})
it('truncated card cannot consume hidden remainder until full read', async () => {
  const f = await setup()
  f.add('dingtalk', '可见'.repeat(280) + 'HIDDEN')
  await f.source.tick()
  const first = JSON.parse(f.wake.mock.calls[0]![0])
  expect(JSON.stringify(first)).not.toContain('HIDDEN')
  const e = first.events[0]
  const act = (commandId: string) =>
    f.call('route_commit', {
      commandId,
      reason: 'scope',
      expected: { policy: first.policy, events: { [e.id]: e.version } },
      changes: [{ op: 'ignore', event: e.id }],
    })
  expect((await act('unread')).state).toBe('rejected')
  expect(JSON.stringify(await f.call('evidence_read', { event: e.id }))).toContain('HIDDEN')
  const v = await act('read')
  expect(v.state, v.reason).toBe('applied')
})
it('backlog reports coverage and newest inputs are discoverable while older deliveries await decision', async () => {
  const f = await setup()
  for (let i = 0; i < 26; i++) f.add('dingtalk', 'turn' + i)
  await f.source.tick()
  const first = JSON.parse(f.wake.mock.calls[0]![0])
  expect(first.events.length).toBeLessThanOrEqual(8)
  expect(first.coverage.morePending + first.events.length).toBe(26)
  expect(JSON.stringify(first).length).toBeLessThanOrEqual(6000)
  expect(JSON.stringify(first)).not.toContain('turn25')
  for (let i = 0; i < 10; i++) await f.source.tick()
  const all = new Set(f.wake.mock.calls.flatMap(([s]) => JSON.parse(s).events.map((x: any) => x.id)))
  expect(all.size).toBe(26)
})
it('search scan and window respect frozen water, lookup mode and explicit refresh', async () => {
  const f = await setup()
  f.add('dingtalk', 'OpenAPI')
  for (let i = 0; i < 20; i++) f.add('dingtalk', 'turn' + i)
  await f.source.tick()
  const first = JSON.parse(f.wake.mock.calls[0]![0]),
    e = first.events[0]
  f.add('dingtalk', 'AfterSnapshot')
  await f.source.tick()
  const q = { query: 'openapi', caseSensitive: false, water: first.water }
  const a = await f.call('messages_search', q)
  expect(a.scanned).toBe(20)
  expect(a.items).toHaveLength(0)
  expect(a.truncated).toBe(true)
  const b = await f.call('messages_search', { ...q, after: a.after })
  expect(b.items).toHaveLength(1)
  const w = await f.call('evidence_read', { mode: 'window', event: e.id, water: first.water })
  expect(w.anchorFound).toBe(true)
  expect(JSON.stringify(w)).not.toContain('AfterSnapshot')
  const orig = await f.call('evidence_read', { event: e.id })
  expect(orig.text).toBe('OpenAPI')
  expect((await f.call('evidence_read', { event: e.id, knownVersion: e.version })).known).toBe(true)
  expect((await f.call('evidence_read', { event: e.id })).text).toBe('OpenAPI')
})
it('restart restores queued input once, then retries only remaining fragments', async () => {
  const f = fixture(),
    db = f.store.db
  const source = new MessageAssessmentConsumer(f.store, f.collection, () => false, f.clock)
  const req: any[] = []
  const open = async () => {
    const inbox = new MainInbox(
      f.store,
      'main',
      async (t, d) => {
        d.authorize()
        d.accepted()
        req.push(JSON.parse(t))
      },
      new AbortController().signal,
      () => 'policy',
      () => false,
      async () => [],
    )
    inbox.bind(source, {} as any, { now: f.clock })
    await inbox.restore('main')
    return inbox
  }
  let inbox = await open()
  await source.tick()
  f.add('dingtalk', 'First')
  f.add('dingtalk', 'Second')
  await source.tick()
  await inbox.publish()
  await vi.waitFor(() => expect(req.length).toBe(1))
  const first = req[0]
  for (let i = 0; i < 12; i++) f.advance()
  await inbox.publish()
  expect(req.length).toBe(1)
  inbox = await open()
  await inbox.reconcile(async () => 'queued')
  await inbox.publish()
  expect(req.length).toBe(1)
  await inbox.reconcile(async () => 'missing')
  await inbox.publish()
  await vi.waitFor(() => expect(req.length).toBe(2))
  expect(req[1].delivery).toBe(first.delivery)
  const e = first.events[0]
  const { native } = db.prepare('SELECT native FROM main_delivery WHERE request=?').get(first.delivery)!
  inbox.ledger.entered('main', String(native))
  const t = inbox.tools('main').find((t) => t.name === 'route_commit')!
  const p = {
    commandId: 'first',
    reason: 'check',
    expected: { policy: first.policy, events: { [e.id]: e.version } },
    changes: [{ op: 'ignore', event: e.id }],
  }
  const a = await t.execute(t.schema.parse(p), new AbortController().signal)
  expect((a as { result: { state: string } }).result.state).toBe('applied')
  inbox.ledger.end('main', 'done')
  f.advance()
  await inbox.publish()
  await vi.waitFor(() => expect(req.length).toBe(3))
  expect(req[2].events.map((e: any) => e.id)).toEqual([first.events[1].id])
})

it('matches watches in either atomic order and rejects a foreign topic reference', async () => {
  const f = await setup()
  f.add('codex', 'one')
  f.add('dingtalk', 'two')
  await f.source.tick()
  const {
    events: [a, b],
  } = JSON.parse(f.wake.mock.calls[0]![0])
  const commit = (commandId: string, conversationRef: string) =>
    f.call('route_commit', {
      commandId,
      reason: 'need context',
      expected: { policy: 'policy', events: { [a.id]: a.version } },
      changes: [
        { op: 'watch', conversationRef, related: [a.id] },
        { op: 'defer', event: a.id, missing: 'scope' },
      ],
    })
  expect((await commit('foreign', b.conversationRef)).state).toBe('rejected')
  expect((await commit('local', a.conversationRef)).state).toBe('applied')
  expect(f.store.db.prepare('SELECT count(*) n FROM main_watch').get()?.n).toBe(1)
})

it('caps unanswered attempts, supports manual resumption and freezes paused processing', async () => {
  const f = await setup()
  f.add('dingtalk', 'pending')
  await f.source.tick()
  const first = JSON.parse(f.wake.mock.calls[0]![0])
  const db = f.store.db
  for (let i = 0; i < 4; i++) {
    f.advance()
    await f.source.tick()
  }
  expect(f.wake).toHaveBeenCalledTimes(3)
  expect(db.prepare('SELECT error FROM main_delivery ORDER BY rowid DESC LIMIT 1').get()?.error).toBe('retry_limit')
  expect(await f.source.retry(first.events[0].id)).toBe(true)
  await f.source.tick()
  expect(f.wake).toHaveBeenCalledTimes(4)
  const ledger = f.inbox.ledger
  const ref = { id: 'timer', version: 'v' }
  const request = ledger.record('policy', 'main', [ref], 1, new Map())
  ledger.mark(request, 'accepted')
  expect(ledger.latest('policy', 'main', ref)).toMatchObject({ persisted: null, started: null })
  ledger.mark(request, 'persisted')
  ledger.entered('main', String(db.prepare('SELECT native FROM main_delivery WHERE request=?').get(request)?.native))
  ledger.pause(true)
  for (let n = 0; n < 10; n++) f.advance()
  ledger.pause(false)
  ledger.due(ledger.latest('policy', 'main', ref))
  expect(ledger.latest('policy', 'main', ref)?.ended).toBeNull()
  for (let n = 0; n < 10; n++) f.advance()
  ledger.due(ledger.latest('policy', 'main', ref))
  expect(ledger.latest('policy', 'main', ref)?.ended).toBe(f.clock())
})

it('keeps a bound handback pending until Worker commits, without reopening work', async () => {
  const f = await setup()
  const { result } = await drive(f.inbox, 'route_commit', {
    reason: 'seed',
    changes: [{ op: 'create', local: 'a', title: 'test' }],
  })
  f.store.db
    .prepare("INSERT INTO matter_event(id,matter,value,due) VALUES('back',?,?,0)")
    .run(result.locals.a, JSON.stringify({ kind: 'handback', reason: 'outside scope' }))
  f.inbox.workers.send = async (b, notice, guard, accepted) => {
    guard()
    accepted()
    expect(f.store.db.prepare("SELECT handled FROM matter_event WHERE id='back'").get()?.handled).toBeNull()
    modelInput(f.inbox,b,notice)
    const {delta}=JSON.parse(notice)
    expect(delta[0]).toMatchObject({ kind: 'handback', reason: 'outside scope' })
    const tool = f.inbox.tools(b.session).find((t) => t.name === 'matter_commit')!
    const command = { changes: [{op:'update',progress:'reviewed'}], reason: 'reviewed' }
    const receipt = await tool.execute(command, new AbortController().signal,'ack')
    expect(receipt).toMatchObject({ state: 'applied' })
    expect(await tool.execute(command, new AbortController().signal,'ack')).toEqual(receipt)
    expect(f.store.db.prepare("SELECT handled FROM matter_event WHERE id='back'").get()?.handled).toBeNull()
    f.inbox.workers.end(b.session,'completed')
  }
  await f.source.tick()
  expect(f.store.db.prepare("SELECT handled FROM matter_event WHERE id='back'").get()?.handled).toBeTruthy()
  expect(f.wake).not.toHaveBeenCalled()
  expect(f.store.tickets.list()).toHaveLength(0)
})
it('redelivers pending events after a routing upgrade while preserving Worker bindings and settled evidence', async () => {
  const f = await setup()
  await f.inbox.restore('main')
  f.add('codex', 'I will investigate')
  await f.source.tick()
  const [event] = (await f.call('changes_list')).items
  expect((await f.call('route_commit', {
    commandId: 'link', reason: 'ongoing investigation',
    expected: { policy: 'policy', events: { [event.id]: event.version } },
    changes: [{ op: 'create', local: 'm', title: 'investigate' }, { op: 'attach', event: event.id, matter: 'm' }],
  })).state).toBe('applied')
  const worker = () => f.store.db.prepare('SELECT matter,session,generation FROM matter_worker').get()
  const before = worker()
  expect(before).toBeDefined()
  f.add('dingtalk', 'I have the logs')
  await f.source.tick()
  const [pending] = (await f.call('changes_list')).items
  f.store.set(KV.runtime.routingContext, 'previous')
  const fresh = f.start()
  const id = await fresh.restore('main')
  expect(id).not.toBe('main')
  expect(worker()).toEqual(before)
  await expect(f.call('changes_list')).rejects.toThrow('lease')
  expect(fresh.recovery().pending.count).toBe(1)
  f.wake.mockClear()
  await fresh.publish(true)
  expect(JSON.parse(f.wake.mock.calls[0]![0]).events).toMatchObject([{ id: pending.id, version: pending.version }])
  expect(f.store.db.prepare("SELECT count(*) n FROM main_delivery WHERE session='main' AND ended IS NULL").get()?.n).toBe(0)
  expect(await f.start().restore(id)).toBe(id)
})

it('uses a new lease across accounts, omits old receipts and hidden events from the current observation', async () => {
  const f = fixture()
  const source = new MessageAssessmentConsumer(f.store, f.collection, () => false, f.clock)
  const open = async (master?: string) => {
    const inbox = new MainInbox(
      f.store,
      '',
      async () => {},
      new AbortController().signal,
      () => 'p',
      () => false,
      async () => [],
    )
    inbox.bind(source, {} as DeliveryCommands, { now: f.clock, fingerprint: () => source.fingerprint() })
    const id = await inbox.restore(master)
    const list = async () =>
      inbox
        .tools(id)
        .find((t) => t.name === 'changes_list')!
        .execute({}, new AbortController().signal)
    return { inbox, id, list }
  }
  const old = await open()
  await source.tick()
  f.add('codex', 'private content')
  await source.tick()
  await old.inbox.publish(true)
  expect(await old.list()).toMatchObject({ result: { count: 1 } })
  f.revoke()
  const fresh = await open(old.id)
  expect(fresh.id).not.toBe(old.id)
  await expect(old.list()).rejects.toThrow('lease')
  expect(await fresh.list()).toMatchObject({ result: { count: 0, items: [] } })
})

it('shows outstanding work and a bounded matter watch on follow-up without dispatching', async () => {
  const f = await setup()
  f.add('codex', 'I am checking the sample')
  await f.source.tick()
  const [e] = (await f.call('changes_list')).items
  const until = new Date(f.clock() + 10000).toISOString()
  const { result } = await drive(f.inbox, 'route_commit', {
    commandId: 'track',
    reason: 'operator is checking, result outstanding',
    expected: { policy: 'policy', events: { [e.id]: e.version } },
    changes: [
      { op: 'create', local: 'm', title: 'sample' },
      { op: 'attach', matter: 'm', event: e.id },
      { op: 'update', matter: 'm', action: 'wait', owner: 'operator', commitments: ['verify result'] },
      { op: 'watch', matter: 'm', related: [e.id], until },
    ],
  })
  expect(result.state, result.reason).toBe('applied')
  f.add('codex', 'partial result')
  await f.source.tick()
  const card = JSON.parse(f.wake.mock.calls.at(-1)![0]).events[0]
  expect(card.links).toMatchObject([
    {
      matter: result.locals.m,
      owner: 'operator',
      action: 'wait',
      commitments: ['verify result'],
      watches: [{ until, timerCurrent: true }],
      tickets: [],
    },
  ])
  f.advance()
  await f.source.tick()
  expect(f.store.db.prepare("SELECT matter FROM matter_event WHERE value->>'$.kind'='timer'").get()?.matter).toBe(
    result.locals.m,
  )
  expect((await f.call('changes_list')).items.some((e: any) => e.source === 'timer')).toBe(false)
  expect(f.store.tickets.list()).toEqual([])
})

it('retains worker identity across restart and controls which role can commit', async () => {
  const f = await setup()
  const db = f.store.db
  const sessions: string[] = [],
    responses: any[] = []
  const bind = (inbox: MainInbox) => {
    inbox.workers.send = async (b, n, g, a) => {
      g()
      a()
      sessions.push(b.session)
      const ts = inbox.tools(b.session)
      modelInput(inbox,b,n)
      const result = await ts
        .find((t) => t.name === 'matter_commit')!
        .execute(
          {reason:'registered',changes:[{op:'update',progress:'registered'}]},
          new AbortController().signal,
        )
      inbox.workers.end(b.session,'completed')
      responses.push([ts.some((t) => t.name === 'route_commit'), result])
    }
  }
  expect(f.inbox.tools('main').some((t) => t.name === 'matter_commit')).toBe(false)
  f.add('dingtalk', 'case')
  await f.source.tick()
  const [e] = (await f.call('changes_list')).items
  const r = await f.call('route_commit', {
    commandId: 'issue',
    reason: 'case',
    expected: { events: { [e.id]: e.version }, policy: 'policy' },
    changes: [
      { op: 'create', local: 'a', title: 'issue' },
      { op: 'attach', matter: 'a', event: e.id },
    ],
  })
  expect(r).toMatchObject({ state: 'applied' })
  bind(f.inbox)
  await f.inbox.drainWorkers()
  expect(responses).toMatchObject([[false, { state: 'applied' }]])
  const restored = f.start()
  await f.source.tick()
  bind(restored)
  db.prepare("INSERT INTO matter_event(id,matter,value,due) VALUES('new',?,?,0)").run(
    r.locals.a,
    JSON.stringify({ kind: 'report', summary: 'checked' }),
  )
  await restored.drainWorkers()
  expect(sessions).toEqual([sessions[0], sessions[0]])
  expect(responses[1]).toMatchObject([false, { state: 'applied' }])
  expect(db.prepare('SELECT count(*) n FROM matter_event WHERE handled IS NULL').get()?.n).toBe(0)
})

async function routed(split: boolean | 'shared' = false, source: 'dingtalk' | 'codex' = 'dingtalk') {
  const f = await setup()
  f.add(source, 'alpha beta')
  await f.source.tick()
  const [e] = (await f.call('changes_list')).items
  f.inbox.recovery()
  const cmd = {
    commandId: 'split',
    reason: 'identified',
    expected: { policy: 'policy', events: { [e.id]: e.version } },
    changes: [
      { op: 'create', local: 'a', title: 'first' },
      { op: 'attach', event: e.id, matter: 'a', end: split === true ? 6 : 10 },
      ...(split
        ? [
            { op: 'create', local: 'b', title: 'second' },
            { op: 'attach', event: e.id, start: split === true ? 6 : 0, matter: 'b' },
          ]
        : []),
    ],
  }
  const result = await f.call('route_commit', cmd)
  expect(result, result.reason).toMatchObject({ state: 'applied' })
  expect(await f.call('route_commit', cmd)).toEqual(result)
  const rows = f.store.db.prepare('SELECT id,matter,session FROM matter_event JOIN matter_worker USING(matter)').all()
  return { ...f, db: f.store.db, e, rows, mid: result.locals.a }
}
it.each([true, 'shared'] as const)('retries only the chosen fragment after recovery (split=%s)', async split => {
  const f = await routed(split)
  const pending = () => f.db.prepare('SELECT id FROM matter_event WHERE handled IS NULL').all()
  expect(pending()).toHaveLength(2)
  expect(f.rows).toHaveLength(2)
  const seen: string[] = []
  f.inbox.workers.send = async (b, _notice, g, a) => {
    g()
    a()
    seen.push(b.session)
    throw Error('offline')
  }
  await f.inbox.drainWorkers()
  expect(new Set(seen).size).toBe(2)
  expect(f.db.prepare('SELECT * FROM worker_retry').all()).toHaveLength(2)
  expect(workerHistory(f.store, f.mid)[0]?.state).toBe('等待自动重试')
  f.db.prepare('UPDATE worker_retry SET attempts=3,due=?').run(Number.MAX_SAFE_INTEGER)
  expect(workerHistory(f.store, f.mid)[0]?.state).toBe('需手动重试')
  expect(workerStatus(f.store, f.mid)).toContain('需手动重试')
  f.inbox.workers.send = undefined
  expect(await f.source.retry(f.e.id, String(f.rows[0]!.id))).toBe(true)
  expect(f.db.prepare('SELECT event FROM worker_retry').all()).toEqual([{ event: f.rows[1]!.id }])
  expect(pending()).toHaveLength(2)
  expect((await f.call('changes_list')).count).toBe(0)
})
it('recovers the same Worker on restart and fences a successful commit from missing turn confirmation', async () => {
  const f = await routed()
  const restored = f.start(),
    sessions: string[] = [],
    answers: any[] = []
  await f.source.tick()
  restored.workers.send = async (b, n, g, a) => {
    g()
    a()
    sessions.push(b.session)
    modelInput(restored,b,n)
    const t = restored.tools(b.session).find((t) => t.name === 'matter_commit')!
    answers.push(
      await t.execute(
        {changes:[{op:'update',progress:'tracked'}],reason:'tracked'},
        new AbortController().signal,
      ),
    )
    throw Error('ack lost')
  }
  await restored.drainWorkers()
  await restored.drainWorkers()
  expect(sessions).toEqual([f.rows[0]!.session])
  expect(answers).toMatchObject([{ state: 'applied' }])
  expect(f.db.prepare('SELECT event FROM worker_retry').all()).toEqual([{event:f.rows[0]!.id}])
  expect(f.db.prepare("SELECT value->>'$.progress' progress FROM matter WHERE id=?").get(f.mid)?.progress).toBe('tracked')
})
it('rejects cross-matter reads, operation ids and updates even with valid foreign keys', async () => {
  const f = await routed(true)
  const answers: any[] = []
  f.inbox.workers.send = async (b, n) => {
    const other = f.rows.find((x) => x.matter !== b.matter)!
    const call = (name: string, args: object) =>
      f.inbox
        .tools(b.session)
        .find((t) => t.name === name)!
        .execute(args, new AbortController().signal)
    modelInput(f.inbox,b,n)
    const {fragments}=JSON.parse(n)
    answers.push([
      fragments[0].fragment,
      fragments[0].content,
      await call('fragment_read', { fragment: other.id }).catch((e) => String(e)),
      await call('operations_get', { id: 'unbound' }).catch((e) => String(e)),
      await call('matter_commit', {
        reason: 'test',
        changes: [{ op: 'close', matter: other.matter }],
      }).catch(e=>String(e)),
    ])
  }
  await f.inbox.drainWorkers()
  expect(answers).toHaveLength(2)
  for (const [fragment, content, read, receipt, commit] of answers) {
    expect(content).toBe(f.rows.find((x) => x.id === fragment)!.matter === f.mid ? 'alpha ' : 'beta')
    expect(read).toContain('outside')
    expect(receipt).toContain('outside')
    expect(commit).toContain('matter')
  }
  expect(f.db.prepare('SELECT * FROM matter_event WHERE handled IS NULL').all()).toHaveLength(2)
})
it('returns a dispute once and requires Main to explain confirmation', async () => {
  const f = await routed()
  const answers: any[] = []
  f.inbox.workers.send = async (b, n) => {
    modelInput(f.inbox,b,n)
    const {fragments}=JSON.parse(n)
    answers.push(
      await f.inbox
        .tools(b.session)
        .find((t) => t.name === 'matter_commit')!
        .execute(
          {
            reason: 'conflicting artifact',
            changes: [{ op: 'handback', event: f.e.id, fragment: fragments[0].fragment }],
          },
          new AbortController().signal,
        ),
    )
  }
  await f.inbox.drainWorkers()
  expect(answers).toMatchObject([{ state: 'applied' }])
  const [input] = (await f.call('changes_list')).items
  expect(input.disputes[0].reason).toBe('conflicting artifact')
  const confirm = await f.call('route_commit', {
    commandId: 'confirm',
    reason: 'same artifact verified',
    expected: {
      policy: 'policy',
      events: { [input.id]: input.version },
      matters: { [f.mid]: f.inbox['revision'](f.mid) },
    },
    changes: [{ op: 'confirm', event: input.id, matter: f.mid, fragment: f.rows[0]!.id }],
  })
  expect(confirm).toMatchObject({ state: 'applied' })
  await f.inbox.drainWorkers()
  expect(answers[1]).toMatchObject({ state: 'rejected', reason: expect.stringContaining('already disputed') })
  expect((await f.call('changes_list')).count).toBe(0)
})
it('rolls back identity and all fragments if a target cannot enqueue', async () => {
  const f = await setup()
  f.add('dingtalk', 'shared')
  await f.source.tick()
  const [e] = (await f.call('changes_list')).items
  f.store.db.exec(
    'CREATE TRIGGER fail_second BEFORE INSERT ON matter_event WHEN (SELECT count(*) FROM matter_event)>0 BEGIN SELECT RAISE(IGNORE); END',
  )
  const res = await f.call('route_commit', {
    commandId: 'group',
    reason: 'two targets',
    expected: { policy: 'policy', events: { [e.id]: e.version } },
    changes: ['a', 'b'].flatMap((local) => [
      { op: 'create', title: local, local },
      { op: 'attach', event: e.id, matter: local },
    ]),
  })
  expect(res).toMatchObject({ state: 'rejected', reason: expect.stringContaining('handoff failed') })
  for (const table of ['matter', 'matter_worker', 'matter_event', 'assessment_result'])
    expect(f.store.db.prepare('SELECT 1 FROM ' + table).all()).toHaveLength(0)
})
it('invalidates the previous generation on correction and wakes both owners', async () => {
  const f = await routed()
  const [e] = (await f.call('changes_list', { status: 'done' })).items
  const result = await f.call('route_commit', {
    commandId: 'move',
    reason: 'new evidence',
    expected: { policy: 'policy', events: { [e.id]: e.version }, matters: { [f.mid]: f.inbox['revision'](f.mid) } },
    changes: [
      { op: 'create', local: 'b', title: 'correct owner' },
      { op: 'correct', event: e.id, matter: 'b', supersedes: f.rows[0]!.id },
    ],
  })
  expect(result, result.reason).toMatchObject({ state: 'applied' })
  expect(f.inbox.tools(String(f.rows[0]!.session))).toHaveLength(0)
  expect(
    new Set(
      f.db
        .prepare('SELECT matter FROM matter_event WHERE handled IS NULL')
        .all()
        .map((r) => r.matter),
    ),
  ).toEqual(new Set([f.mid, result.locals.b]))
})
it('cuts over V5 in isolation without waking history or losing future commitments', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cutover-'))
  const path = join(dir, 'isolated.sqlite')
  let store = new Store(path, undefined, true)
  try {
    store.db.exec(`
      DROP TABLE codex_result; DROP TABLE external_result;
      PRAGMA user_version=5;
      CREATE TABLE main_identity(id INTEGER PRIMARY KEY,scope TEXT,session TEXT);
      INSERT INTO main_identity VALUES(1,'policy','old-main');
      CREATE TABLE change_event(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE,source TEXT,matter TEXT,version TEXT,conversation TEXT,status TEXT DEFAULT 'pending');
      INSERT INTO change_event(id,source,version,status) VALUES('archived','codex','v1','done'),('due','fact','v2','pending');
      INSERT INTO matter(key,value) VALUES('matter:one','{"id":"one","title":"one","progress":"","next":"","sources":[]}'),('matter:two','{"id":"two","title":"two","sources":[]}');
      INSERT INTO matter_event(id,matter,value,due,handled) VALUES('due','one','{}',0,NULL),('later','two','{}',9007199254740991,NULL),('done','two','{}',0,'old');
    `)
    store.close()
    store = new Store(path, undefined, true)
    const db = store.db
    const consumer = new MessageAssessmentConsumer(store, {} as Collection, () => false, Date.now)
    const inbox = new MainInbox(
      store,
      '',
      async () => {},
      new AbortController().signal,
      () => 'policy',
      () => false,
      async () => [],
    )
    inbox.bind(consumer, {} as DeliveryCommands)
    expect(await inbox.restore('old-main')).not.toBe('old-main')
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(6)
    expect(db.prepare('SELECT * FROM worker_cutover').get()).toMatchObject({ water: 2, unresolved: '["archived"]' })
    expect(db.prepare('SELECT distinct session FROM matter_worker').all()).toHaveLength(2)
    expect(db.prepare("SELECT * FROM change_event WHERE status='pending'").all()).toHaveLength(0)
    const batches: string[] = []
    inbox.workers.send = async (b) => {
      batches.push(...b.events.map((e) => e.id))
    }
    await inbox.drainWorkers()
    expect(batches, JSON.stringify(db.prepare('SELECT error FROM worker_delivery').all())).toEqual(['due'])
    expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
it('reads an older authorized attachment on demand without expanding the first card', async () => {
  const f = await setup()
  const first = f.add('dingtalk', 'old evidence')
  first.parts.push({ type: 'file', ref: 'old-file' })
  for (let i = 0; i < 9; i++) f.add('dingtalk', String(i))
  await f.source.tick()
  const { items } = await f.call('changes_list')
  for (const e of items) await f.call('evidence_read', { event: e.id })
  const routed = await f.call('route_commit', {
    commandId: 'ten',
    expected: { policy: 'policy', events: Object.fromEntries(items.map((e: any) => [e.id, e.version])) },
    reason: 'ten fragments',
    changes: [
      { op: 'create', local: 'a', title: 'one' },
      ...items.map((e: any) => ({ op: 'attach', event: e.id, matter: 'a' })),
    ],
  })
  const mid = routed.locals.a,
    db = f.store.db
  const fragment = db.prepare('SELECT id FROM assessment_result WHERE input=?').get(items[0].id)!.id
  db.prepare("UPDATE matter_event SET handled='prior' WHERE matter=?").run(mid)
  db.prepare("INSERT INTO matter_event(id,matter,value,due) VALUES('timer',?,'{}',0)").run(mid)
  const observed: any[] = []
  f.inbox.workers.send = async (b, n) => {
    modelInput(f.inbox,b,n)
    observed.push(JSON.parse(n).fragments)
    observed.push(
      await f.inbox
        .tools(b.session)
        .find((t) => t.name === 'fragment_read')!
        .execute({ fragment }, new AbortController().signal),
    )
  }
  await f.inbox.drainWorkers()
  expect(observed[0]).toHaveLength(8)
  expect(JSON.stringify(observed[0])).not.toContain('old evidence')
  expect(observed[1]).toMatchObject({ fragment, text: 'old evidence', attachments: [{ ref: 'old-file' }] })
})
it('fences a replaced source version and tells each prior target once without transferring the new text', async () => {
  const f = await routed(true)
  f.add('dingtalk', 'replacement', '1')
  await f.source.tick()
  await f.source.tick()
  for (const row of f.rows) {
    expect(f.inbox.workers.binding(String(row.session))).toBeUndefined()
    expect(f.db.prepare('SELECT handled FROM matter_event WHERE id=?').get(row.id!)).toEqual({ handled: 'withdrawn' })
    expect(f.db.prepare('SELECT value FROM matter_event WHERE matter=? AND handled IS NULL').all(row.matter!)).toEqual([
      { value: JSON.stringify({ kind: 'withdrawn', removed: row.id }) },
    ])
  }
  expect((await f.call('changes_list')).count).toBe(1)
})
it('keeps a slow delivery valid without treating it as consumed', async () => {
  const f = await routed()
  let error = ''
  f.inbox.workers.send = async (_b, _n, g) => {
    for (let i = 0; i < 16; i++) f.advance()
    try {
      g()
    } catch (e) {
      error = String(e)
    }
  }
  await f.inbox.drainWorkers()
  expect(error).toBe('')
  expect(f.db.prepare('SELECT handled FROM matter_event').get()).toEqual({ handled: null })
})
it('wakes a newly eligible matter while another Worker is waiting on its transport', async () => {
  const f = await routed(true)
  f.db.prepare('UPDATE matter_event SET due=? WHERE matter<>?').run(f.clock() + 10000, f.mid)
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const started: string[] = []
  f.inbox.workers.send = async (batch) => {
    started.push(batch.matter)
    if (batch.matter === f.mid) await gate
  }
  const drain = f.inbox.drainWorkers()
  expect(started).toEqual([f.mid])
  f.advance()
  const second = f.inbox.drainWorkers()
  try {
    await vi.waitFor(() => expect(new Set(started).size).toBe(2))
  } finally {
    release()
    await Promise.all([drain, second])
  }
})

async function subscribed(){
  const f=await routed(true)
  const {key}=await import('../src/core/ids.ts')
  const scope=key('codex','codex','codex','a')
  const bind=(mid:string,name:string)=>{
    const at=new Date(f.clock()).toISOString()
    f.db.prepare("INSERT INTO matter_decision VALUES(?,?,?,'open',?,?)").run(name,mid,name,JSON.stringify({ticket:name}),at)
    const target={provider:'codex' as const,workspace:f.root,threadId:'room'}
    f.store.tickets.save({id:name,title:name,matterId:mid,createdAt:at,updatedAt:at,decisionId:name,executionTarget:'codex',
      origin:{triggerId:name,triggerIds:[name]},channels:[],inputs:[],undelivered:[],brief:{goal:name,request:name,doneWhen:['verify'],evidence:[]},
      mandate:{grant:{source:name,workspace:f.root,version:'1',dedicated:false},actor:{source:'matter',id:mid},scope:name,
        strength:'explicit',policyVersion:'1',basis:{via:'addressed',addressed:'mention'}},
      assignments:[{id:name,state:'running',createdAt:at,target}]})
    f.db.prepare('INSERT INTO codex_ticket_binding VALUES(?,?)').run(name,JSON.stringify({...target,turnId:name}))
    f.db.prepare(`INSERT INTO matter_dispatch(id,matter,ticket,assignment,state,at,turn,decision,kind,batch,target,receipt)
      VALUES(?,?,?,?,'completed',?,?,?,'open','[]',?,?)`).run(name,mid,name,name,at,name,name,JSON.stringify(target),
        JSON.stringify({subscription:{scope,thread:'room',at:f.clock(),after:1}}))
  }
  bind(f.mid,'first')
  const add=async(ref:string)=>{
    f.advance()
    const m=f.add('codex',ref,ref,'turn-'+ref)
    Object.assign(m,{workspace:f.root,role:'user',sentBy:'operator'})
    await f.source.tick()
    return f.db.prepare('SELECT id,status FROM assessment_input WHERE ref=?').get(ref)!
  }
  f.db.exec("UPDATE matter_event SET handled='initial'")
  return {...f,addCodex:add,bind}
}
it('routes by distinct current matter, keeping pre-binding inputs, conflicts and closure on Main',async()=>{
  const f=await subscribed()
  const prior=f.add('codex','history','history','t0')
  Object.assign(prior,{workspace:f.root,role:'user',sentBy:'operator'})
  await f.source.tick()
  expect(f.db.prepare("SELECT status FROM assessment_input WHERE ref='history'").get()?.status).toBe('pending')
  f.bind(f.mid,'second')
  expect((await f.addCodex('same')).status).toBe('worker')
  expect(f.db.prepare('SELECT id FROM matter_event WHERE handled IS NULL').all()).toHaveLength(1)
  f.bind(String(f.rows.find(x=>x.matter!==f.mid)!.matter),'third')
  expect((await f.addCodex('ambiguous')).status).toBe('pending')
  expect(f.db.prepare("SELECT status FROM assessment_input WHERE ref='same'").get()?.status).toBe('pending')
  f.db.exec("DELETE FROM codex_ticket_binding WHERE ticket='third'")
  f.db.prepare("UPDATE matter SET value=json_set(value,'$.closed',json('{}')) WHERE id=?").run(f.mid)
  expect((await f.addCodex('closed')).status).toBe('pending')
})
it('retains paused candidates across restart, rejects revoked confirmation and falls back once',async()=>{
  const f=await subscribed()
  f.db.prepare("UPDATE matter SET value=json_set(value,'$.paused',1) WHERE id=?").run(f.mid)
  const pending=await f.addCodex('paused')
  expect(pending.status).toBe('worker')
  const restored=f.start()
  const results:any[]=[]
  restored.workers.send=async(b,n)=>{
    modelInput(restored,b,n)
    const {delta}=JSON.parse(n)
    f.db.exec('DELETE FROM codex_ticket_binding')
    results.push(await restored.tools(b.session).find(t=>t.name==='matter_commit')!.execute({
      reason:'continued',changes:[{op:'confirm',event:delta[0].event,fragment:delta[0].fragment}]},
      new AbortController().signal))
  }
  await f.source.tick()
  expect(results).toHaveLength(0)
  f.db.prepare("UPDATE matter SET value=json_remove(value,'$.paused') WHERE id=?").run(f.mid)
  await restored.drainWorkers()
  expect(results).toMatchObject([{state:'rejected'}])
  await f.source.tick()
  expect(f.db.prepare('SELECT status FROM assessment_input WHERE id=?').get(pending.id!)?.status).toBe('pending')
  expect(f.db.prepare('SELECT * FROM assessment_result WHERE input=?').all(pending.id!)).toHaveLength(0)
})
it.each(['split','original-first','other-first','original-only'])('decides subscription after all returned dispositions (%s)',async mode=>{
  const f=await subscribed()
  const results:any[]=[]
  f.inbox.workers.send=async(b,n)=>{
    modelInput(f.inbox,b,n)
    const {delta}=JSON.parse(n)
    if(!delta[0]?.event)return
    results.push(await f.inbox.tools(b.session).find(t=>t.name==='matter_commit')!.execute({
      reason:'mixed',changes:[{op:'handback',event:delta[0].event,fragment:delta[0].fragment}]},
      new AbortController().signal))
  }
  await f.addCodex('A-B')
  expect(results).toMatchObject([{state:'applied'}])
  f.inbox.workers.send=undefined
  const [e]=(await f.call('changes_list')).items
  const original={op:'attach',matter:f.mid,event:e.id,...mode==='split'?{end:1}:{}}
  const other={op:'attach',matter:'new',event:e.id,...mode==='split'?{start:1}:{}}
  const changes=mode==='original-only'?[original]:[{op:'create',local:'new',title:'separate'},
    ...mode==='other-first'?[other,original]:[original,other]]
  const result=await f.call('route_commit',{commandId:'mixed',reason:'two goals',expected:{policy:'policy',
    events:{[e.id]:e.version},matters:{[f.mid]:f.inbox['revision'](f.mid)}},changes})
  expect(result).toMatchObject({state:'applied'})
  expect(f.db.prepare('SELECT status FROM assessment_input WHERE id=?').get(e.id)?.status).toBe('done')
  expect(f.db.prepare('SELECT count(*) n FROM assessment_result WHERE input=? AND effective=1').get(e.id)?.n).toBe(mode==='original-only'?1:2)
  expect((await f.addCodex('next')).status).toBe(mode==='original-only'?'worker':'pending')
  expect(f.db.prepare('SELECT resolved FROM route_dispute').all()).toEqual([{resolved:'two goals'}])
})

it('keeps unread changes separate, trims stable cards and restores full context after session rotation',async()=>{
  const f=await routed()
  const enqueue=(n:number)=>f.db.prepare("INSERT INTO matter_event(id,matter,value,due) VALUES(?,?,?,0)")
    .run('notice'+n,f.mid,JSON.stringify({kind:'timer',n}))
  for(let i=0;i<16;i++)enqueue(i)
  const notices:any[]=[],commits:any[]=[]
  f.inbox.workers.send=async(b,n)=>{
    modelInput(f.inbox,b,n)
    const card=JSON.parse(n)
    notices.push(card)
    if(notices.length===1)enqueue(16)
    commits.push(await f.inbox.tools(b.session).find(t=>t.name==='matter_commit')!.execute({
      changes:[{op:'update',progress:'等待'}],reason:'等待'},new AbortController().signal))
    f.inbox.workers.end(b.session,'completed')
  }
  await f.inbox.drainWorkers()
  expect(notices.map(n=>[n.incremental,n.delta.length,n.unread,n.fragments.length])).toEqual([[false,16,1,1],[true,2,0,0]])
  f.inbox.workers.rotate(f.mid)
  enqueue(17)
  await f.inbox.drainWorkers()
  expect(notices[2].incremental).toBe(false)
  expect(notices[2].fragments).toHaveLength(1)
  expect(commits.map(c=>c.state)).toEqual(['applied','applied','applied'])
})

it.each(['handback','confirmed'])('reconciles a late receipt after candidate %s without losing the decision',async mode=>{
  const f=await subscribed()
  const {key}=await import('../src/core/ids.ts')
  const {executionVersion}=await import('../src/core/matter-decisions.ts')
  const {reconcileCopies}=await import('../src/app/codex-routing.ts')
  const decisions:any[]=[]
  f.inbox.workers.send=async(b,n)=>{
    modelInput(f.inbox,b,n)
    const {delta}=JSON.parse(n)
    const candidate=delta.find((x:any)=>x.kind==='candidate')
    decisions.push(await f.inbox.tools(b.session).find(t=>t.name==='matter_commit')!.execute({
      reason:'核对',changes:[{op:mode==='handback'?'handback':'confirm',
        event:candidate.event,fragment:candidate.fragment}]},new AbortController().signal))
  }
  f.advance()
  const m=f.add('codex','collected','late','first')
  Object.assign(m,{workspace:f.root,role:'assistant'})
  await f.source.tick()
  expect(decisions[0]).toMatchObject({state:'applied'})
  const input=f.db.prepare("SELECT id FROM assessment_input WHERE ref='late'").get()!.id!
  f.db.prepare("UPDATE codex_observation SET value=? WHERE input=?").run(JSON.stringify({status:'completed',final:key('collected')}),input)
  f.db.prepare("INSERT INTO codex_result VALUES('first',?,'first','first','room','first',?)")
    .run(f.mid,key(mode==='handback'?'collected':'different'))
  const version=executionVersion(f.db,f.mid,'first')
  for(let i=0;i<2;i++)f.store.atomic(()=>reconcileCopies(f.db,f.clock()))
  if(mode==='handback'){
    expect(f.db.prepare('SELECT status FROM change_event WHERE id=?').get(input)?.status).toBe('pending')
    expect(f.db.prepare('SELECT status FROM assessment_input WHERE id=?').get(input)?.status).toBe('pending')
    expect(f.db.prepare('SELECT resolved FROM route_dispute WHERE event=?').get(input)?.resolved).toBeNull()
  }else{
    expect(f.db.prepare('SELECT status FROM assessment_input WHERE id=?').get(input)?.status).toBe('done')
    expect(f.db.prepare("SELECT receipt->>'$.resultConflict' conflict FROM matter_dispatch WHERE id='first'").get()?.conflict).toBe(1)
    expect(f.db.prepare("SELECT id FROM matter_event WHERE value->>'$.kind'='conflict'").all()).toHaveLength(1)
    expect(executionVersion(f.db,f.mid,'first')).not.toBe(version)
  }
})

it('keeps independent Codex evidence out of Main while retaining DingTalk and subsequent opt-in', async () => {
  const f = await setup()
  f.store.set(KV.subscription.codexLinkedOnly, true)
  const message = f.add('codex', 'independent', 'independent')
  await f.source.tick()
  expect(f.wake).not.toHaveBeenCalled()
  expect((await f.source.view('codex')).items[0]).toMatchObject({ status: 'filtered', text: 'independent' })
  expect(f.store.db.prepare('SELECT count(*) n FROM change_event').get()?.n).toBe(0)
  f.add('dingtalk', 'other source')
  await f.source.tick()
  expect((await f.call('changes_list')).count).toBe(1)
  f.store.set(KV.subscription.codexLinkedOnly, false)
  f.add('codex', 'new input')
  await f.source.tick()
  expect((await f.call('changes_list')).count).toBe(2)
  expect(f.store.db.prepare('SELECT status FROM assessment_input WHERE seq=?').get(message.seq)?.status).toBe('filtered')
})

it('preserves Worker delivery and bound sessions without receipts in linked-only mode', async () => {
  const f = await subscribed()
  f.store.set(KV.subscription.codexLinkedOnly, true)
  expect((await f.addCodex('attached')).status).toBe('worker')
  f.db.exec('UPDATE matter_dispatch SET receipt=NULL')
  expect((await f.addCodex('legacy')).status).toBe('pending')
  const other = f.add('codex', 'unrelated', 'other')
  other.workspace = f.root + '/other'
  await f.source.tick()
  expect(f.db.prepare("SELECT status FROM assessment_input WHERE ref='other'").get()?.status).toBe('filtered')
})

it('keeps direct Codex follow-up for an active matter only', async () => {
  const f = await routed(false, 'codex')
  f.store.set(KV.subscription.codexLinkedOnly, true)
  f.add('codex', 'follow', 'continued')
  await f.source.tick()
  expect(f.db.prepare("SELECT status FROM assessment_input WHERE ref='continued'").get()?.status).toBe('pending')
  f.db.exec("UPDATE matter SET value=json_set(value,'$.closed',1)")
  f.add('codex', 'new', 'later')
  await f.source.tick()
  expect(f.db.prepare("SELECT status FROM assessment_input WHERE ref='later'").get()?.status).toBe('filtered')
})

it('shows only the current matter Worker and waits for delivery after rotation', async () => {
  const { workDetail } = await import('../src/app/views/works.ts')
  const f = await routed(true)
  const host = { store: f.store } as Parameters<typeof workDetail>[0]
  const read = (id: string) => workDetail(host, id)?.aggregate?.worker
  const first = read(f.mid)!
  expect(first).toEqual({ sessionId: f.rows.find(r => r.matter === f.mid)?.session, delivered: false })
  f.db.prepare('INSERT INTO worker_delivery(request,matter,session,generation,accepted) VALUES(?,?,?,1,123)').run('sent', f.mid, first.sessionId)
  expect(read(f.mid)?.delivered).toBe(true)
  const other = String(f.rows.find(r => r.matter !== f.mid)?.matter)
  expect(read(other)?.sessionId).not.toBe(first.sessionId)
  expect(read(other)?.delivered).toBe(false)
  f.inbox.workers.rotate(f.mid)
  expect(read(f.mid)?.sessionId).not.toBe(first.sessionId)
  expect(read(f.mid)?.delivered).toBe(false)
})

it('retires only the old defer timer when a retried fragment is assigned', async () => {
  const f = await setup()
  f.add('dingtalk', 'clarified scope')
  await f.source.tick()
  const { events: [e], policy } = JSON.parse(f.wake.mock.calls[0]![0])
  const expected = { policy, events: { [e.id]: e.version } }
  const until = new Date(Date.now() + 3600000).toISOString()
  const wait = await f.call('route_commit', { commandId: 'wait-for-context', expected, reason: 'context',
    changes: [{ op: 'defer', event: e.id, missing: 'target', until }] })
  expect(wait.state, wait.reason).toBe('applied')
  expect(await f.source.retry(e.id)).toBe(true)
  expected.events[e.id] = (await f.call('changes_list')).items[0].version
  const route = await f.call('route_commit', { commandId: 'target-found', expected, reason: 'confirmed scope',
    changes: [{ op: 'create', local: 'a', title: 'scope' }, { op: 'attach', matter: 'a', event: e.id }] })
  expect(route.state, route.reason).toBe('applied')
  expect(f.store.db.prepare("SELECT state FROM main_watch WHERE body->>'$.event'=?").get(e.id)?.state).toBe('cancelled')
  expect(f.store.db.prepare('SELECT count(*) n FROM matter_event').get()?.n).toBe(1)
})

function capture(f:Awaited<ReturnType<typeof routed>>, inbox=f.inbox) {
  const sent:{session:string;request:string;native:string;notice:string}[]=[]
  inbox.workers.send=async (b,notice,guard,accepted)=>{
    guard()
    accepted()
    const {native}=f.db.prepare('SELECT native FROM worker_delivery WHERE request=?').get(b.request)!
    sent.push({session:b.session,request:b.request,native:String(native),notice})
  }
  const model=(count=sent.length,reads:string[]=[])=>inbox.workers.model(sent[0]!.session,
    new Map(sent.slice(0,count).map(r=>[r.native,r.notice])),new Set(reads))
  const tool=(name:string,args:object,call=crypto.randomUUID() as string)=>inbox.tools(sent[0]!.session).find(t=>t.name===name)!
    .execute(args,new AbortController().signal,call) as Promise<any>
  const commit=(changes:object[],call?:string)=>tool('matter_commit',{reason:'checked',changes},call)
  const pending=()=>f.db.prepare('SELECT id FROM matter_event WHERE handled IS NULL ORDER BY rowid').all().map(r=>r.id)
  return {sent,model,tool,commit,pending}
}

it('limits active matters to three through idle while steering the oldest and rolling back unsent inserts',async()=>{
  const f=await routed()
  const {sent}=capture(f)
  for(const id of ['b','c','d']){
    f.db.prepare('INSERT INTO matter(key,value) SELECT ?,json_set(value,\'$.id\',?) FROM matter WHERE id=?').run('matter:'+id,id,f.mid)
    enqueueFact(f.db,id,id,{kind:'timer'},0)
  }
  await f.inbox.drainWorkers()
  expect(sent).toHaveLength(3)
  expect(()=>f.store.atomic(()=>{
    enqueueFact(f.db,f.mid,'rollback',{kind:'timer'},0)
    throw Error('abort')
  })).toThrow()
  enqueueFact(f.db,f.mid,'new',{kind:'timer'},0)
  await f.inbox.drainWorkers()
  expect(sent).toHaveLength(4)
  expect(sent[3]!.session).toBe(sent[0]!.session)
  expect(JSON.parse(sent[3]!.notice).delta.map((e:any)=>e.id)).toEqual(['new'])
  const second=sent[1]!
  f.inbox.workers.model(second.session,new Map([[second.native,second.notice]]))
  f.inbox.workers.end(second.session,'error')
  f.inbox.workers.idle(second.session)
  await f.inbox.drainWorkers()
  expect(sent).toHaveLength(5)
  expect(JSON.parse(sent[4]!.notice).delta[0].id).toBe('d')
})

it('allows a second write and historical reads without a pending delivery', async () => {
  const f = await routed()
  const c = capture(f)
  await f.inbox.drainWorkers()
  c.model()
  expect(await c.commit([{ op: 'update', progress: 'reviewed' }])).toMatchObject({ state: 'applied' })
  c.model()
  expect(await c.tool('targets_list', {})).toHaveProperty('items')
  expect(await c.tool('targets_inspect', { targetRef: 'absent' })).toEqual({ unavailable: true })
  expect(await c.commit([{ op: 'update', progress: 'second' }])).toMatchObject({state:'applied'})
  expect(c.pending()).toHaveLength(1)
  f.inbox.workers.end(c.sent[0]!.session,'completed')
  expect((await c.tool('fragment_read',{fragment:f.rows[0]!.id})).text).toBe('alpha beta')
  await c.tool('matter_read',{},'restore')
  c.model(0,['restore'])
  expect(await c.commit([{op:'update',progress:'third'}])).toMatchObject({state:'applied'})
  expect(c.pending()).toEqual([])
  const read = f.inbox.tools(c.sent[0]!.session).find(t => t.name === 'targets_list')!
  f.inbox.workers.rotate(f.mid)
  await expect(read.execute({}, new AbortController().signal)).rejects.toThrow()
})

it('consumes 5+2 only as actually visible across compaction and scopes call retries to arguments',async()=>{
  const f=await routed()
  const c=capture(f)
  for(let i=1;i<5;i++)enqueueFact(f.db,f.mid,String(i),{kind:'timer'},0)
  await f.inbox.drainWorkers()
  c.model()
  const session=c.sent[0]!.session
  for(let i=5;i<7;i++)enqueueFact(f.db,f.mid,String(i),{kind:'timer'},0)
  await f.inbox.drainWorkers()
  expect(c.sent.map(r=>JSON.parse(r.notice).delta.length)).toEqual([5,2])
  expect(c.sent.map(r=>JSON.parse(r.notice).candidates)).toEqual([[],[]])
  expect(c.sent[1]!.session).toBe(session)
  f.inbox.workers.entered(session,c.sent[1]!.native)
  expect(c.pending()).toHaveLength(7)
  expect((await c.tool('matter_read',{})).delta).toHaveLength(5)
  c.model(0)
  const changes=[{op:'update',progress:'first'}]
  const result=await c.commit(changes,'same')
  expect(result).toMatchObject({state:'applied'})
  expect(await c.commit(changes,'same')).toEqual(result)
  expect(c.pending()).toHaveLength(7)
  f.inbox.workers.end(session,'completed')
  expect(c.pending()).toEqual(['5','6'])
  c.model()
  f.inbox.workers.end(session,'completed')
  await f.inbox.drainWorkers()
  expect(c.pending()).toEqual([])
  expect(c.sent).toHaveLength(2)
  expect(f.db.prepare("SELECT count(*) n FROM command_receipt WHERE proposal->>'$.reason'='checked'").get()?.n).toBe(1)
  expect(f.store.tickets.list()).toEqual([])
})

it('keeps own versions through late steering and ignores failed optional lookups',async()=>{
  const f=await routed()
  const c=capture(f)
  await f.inbox.drainWorkers()
  c.model()
  const {session}=c.sent[0]!
  enqueueFact(f.db,f.mid,'appended',{kind:'timer'},0)
  await f.inbox.drainWorkers()
  expect(await c.commit([{op:'update',progress:'first'}])).toMatchObject({state:'applied'})
  c.model()
  expect(await c.commit([{op:'update',progress:'second'}])).toMatchObject({state:'applied'})
  f.inbox.observeWorker(session,{type:'tool/call',data:{name:'targets_inspect',callId:'optional'}} as any)
  f.inbox.observeWorker(session,{type:'tool/result',data:{message:{isError:true,toolCallId:'optional'}}} as any)
  c.model(0)
  f.inbox.workers.end(session,'completed')
  expect(c.pending()).toEqual([])
})

it('never acknowledges replacement content under a previously issued request',async()=>{
  const f=await routed()
  const c=capture(f)
  await f.inbox.drainWorkers()
  f.db.prepare("UPDATE matter_event SET value=json_set(value,'$.version','replacement') WHERE id=?").run(f.rows[0]!.id!)
  c.model()
  f.inbox.workers.end(c.sent[0]!.session,'completed')
  expect(c.pending()).toEqual([f.rows[0]!.id])
})

it('keeps update → watch independent of an unrelated edit and never advances that edit implicitly',async()=>{
  const f=await routed()
  const c=capture(f)
  await f.inbox.drainWorkers()
  c.model()
  await c.tool('matter_read',{},'old')
  f.db.prepare("UPDATE matter SET value=json_set(value,'$.owner','another') WHERE id=?").run(f.mid)
  expect(await c.commit([{op:'update',progress:'started'}])).toMatchObject({state:'applied'})
  c.model(0,['old'])
  const watch=[{op:'watch',until:new Date(f.clock()+60000).toISOString(),related:[f.e.id]}]
  const applied=await c.commit(watch,'watch')
  expect(applied).toMatchObject({state:'applied'})
  expect(await c.commit(watch,'watch')).toEqual(applied)
  expect(f.db.prepare('SELECT id FROM main_watch').all()).toHaveLength(1)
  expect(await c.commit([{op:'update',progress:'waiting'}])).toMatchObject({state:'applied'})
  expect(await c.commit([{op:'update',owner:'mine'}])).toMatchObject({state:'rejected',reason:expect.stringContaining('another')})
  expect(await c.commit([{op:'update',next:'later'}])).toMatchObject({state:'applied'})
  f.inbox.workers.end(c.sent[0]!.session,'completed')
  expect(c.pending()).toEqual([f.rows[0]!.id])
})

it('allows a ticket check past unseen assistant evidence but blocks user corrections and closure',async()=>{
  const f=await subscribed()
  enqueueFact(f.db,f.mid,'ordinary',{kind:'timer'},0)
  const c=capture(f)
  await f.inbox.drainWorkers()
  c.model()
  f.advance()
  const m=f.add('codex','additional evidence','copy','other-turn')
  Object.assign(m,{workspace:f.root,role:'assistant',self:false})
  await f.source.tick()
  expect(c.sent).toHaveLength(2)
  const accept=[{op:'accept',ticket:'first',assignment:'wrong'}]
  expect(await c.commit(accept)).toMatchObject({state:'rejected',reason:expect.stringContaining('stale ticket')})
  expect(await c.commit([{op:'close'}])).toMatchObject({state:'rejected',reason:expect.stringContaining('新输入')})
  await f.addCodex('please stop')
  expect(await c.commit(accept)).toMatchObject({state:'rejected',reason:expect.stringContaining('新输入')})
  expect(await c.commit([{op:'update',progress:'reviewing'}])).toMatchObject({state:'applied'})
  f.inbox.workers.end(c.sent[0]!.session,'completed')
  expect(c.pending()).toHaveLength(3)
})

it('carries refreshed field versions only with the actual read result and rejects a second concurrent edit',async()=>{
  const f=await routed()
  const c=capture(f)
  await f.inbox.drainWorkers()
  c.model()
  const set=(value:string)=>f.db.prepare("UPDATE matter SET value=json_set(value,'$.progress',?) WHERE id=?").run(value,f.mid)
  const changes=[{op:'update',progress:'reviewed'}]
  set('elsewhere')
  expect(await c.commit(changes)).toMatchObject({state:'rejected',reason:expect.stringContaining('elsewhere')})
  await c.tool('matter_read',{},'read')
  c.model()
  expect(await c.commit(changes)).toMatchObject({state:'rejected'})
  c.model(1,['read'])
  set('later')
  expect(await c.commit(changes)).toMatchObject({state:'rejected',reason:expect.stringContaining('later')})
  await c.tool('matter_read',{},'again')
  c.model(1,['read','again'])
  expect(await c.commit(changes)).toMatchObject({state:'applied'})
  f.inbox.workers.end(c.sent[0]!.session,'completed')
  expect(c.pending()).toEqual([])
})

it('binds an older fragment only after the next model step sees its tool result',async()=>{
  const f=await routed()
  const c=capture(f)
  await f.inbox.drainWorkers()
  c.model()
  const {session}=c.sent[0]!
  f.inbox.workers.end(session,'completed')
  enqueueFact(f.db,f.mid,'later',{kind:'timer'},0)
  await f.inbox.drainWorkers()
  c.model()
  const changes=[{op:'note',type:'fact',event:f.e.id,text:'older evidence'}]
  await c.tool('fragment_read',{fragment:f.rows[0]!.id},'fragment')
  c.model()
  expect(await c.commit(changes)).toMatchObject({state:'rejected'})
  c.model(2,['fragment'])
  expect(await c.commit(changes)).toMatchObject({state:'applied'})
})

it('links ordinary input to the update when the same commit confirms a candidate',async()=>{
  const f=await subscribed()
  await f.addCodex('additional evidence')
  enqueueFact(f.db,f.mid,'ordinary',{kind:'timer'},0)
  const c=capture(f)
  await f.inbox.drainWorkers()
  c.model()
  const {candidates}=JSON.parse(c.sent[0]!.notice)
  const result=await c.commit([{op:'confirm',...candidates[0]},{op:'update',progress:'checked both inputs'}])
  expect(result.state).toBe('applied')
  expect(c.pending()).toEqual(['ordinary'])
  f.inbox.workers.end(c.sent[0]!.session,'completed')
  expect(f.db.prepare("SELECT handled FROM matter_event WHERE id='ordinary'").get()?.handled).toBe(result.decisionId)
})

it('preserves ordinary no-op consumption with a candidate handback in the same delivery',async()=>{
  const f=await subscribed()
  await f.addCodex('different goal')
  enqueueFact(f.db,f.mid,'ordinary',{kind:'timer'},0)
  const c=capture(f)
  await f.inbox.drainWorkers()
  c.model()
  const {candidates}=JSON.parse(c.sent[0]!.notice)
  expect(candidates).toHaveLength(1)
  expect(await c.commit([{op:'handback',...candidates[0]}])).toMatchObject({state:'applied'})
  expect(c.pending()).toEqual(['ordinary'])
  f.inbox.workers.end(c.sent[0]!.session,'completed')
  await f.inbox.drainWorkers()
  expect(c.pending()).toEqual([])
  expect(c.sent).toHaveLength(1)
  expect(f.db.prepare('SELECT event FROM route_dispute').get()?.event).toBe(candidates[0].event)
})

it.each(['error','aborted','tool','candidate','unproven'])('keeps unresolved input after %s',async failure=>{
  const f=await routed()
  if(failure==='candidate')enqueueFact(f.db,f.mid,'outside',{kind:'timer'},0)
  const c=capture(f)
  await f.inbox.drainWorkers()
  const {session,native}=c.sent[0]!
  f.inbox.workers.entered(session,native)
  if(failure!=='unproven')c.model()
  if(failure==='tool')f.inbox.workers.failed(session,'error')
  if(failure==='candidate')expect(await c.commit([{op:'confirm',fragment:f.rows[0]!.id,event:f.e.id}])).toMatchObject({state:'rejected'})
  f.inbox.workers.end(session,['error','aborted'].includes(failure)?failure:'completed')
  expect(c.pending()).toContain(f.rows[0]!.id)
})

it('reconciles an interrupted delivery before resending, and only resumes history without a receipt',async()=>{
  const f=await routed()
  const first=capture(f)
  await f.inbox.drainWorkers()
  const original=first.sent[0]!
  const restored=f.start()
  await f.source.tick()
  const c=capture(f,restored)
  await restored.drainWorkers()
  expect(c.sent).toEqual([original])
  const again=f.start()
  await f.source.tick()
  const recovery=capture(f,again)
  const send=again.workers.send!
  again.workers.send=async(b,...args)=>b.prior?'resume':send(b,...args)
  await again.drainWorkers()
  expect(recovery.sent).toHaveLength(1)
  expect(recovery.sent[0]!.request).not.toBe(original.request)
  expect(JSON.parse(recovery.sent[0]!.notice).recovery.receipts).toEqual([])
  recovery.model()
  again.workers.rotate(f.mid)
  again.observeWorker(original.session,{type:'turn/end',data:{reason:{kind:'completed'}}} as any)
  expect(recovery.pending()).toEqual([f.rows[0]!.id])
})

it('restores the delivered projection without exposing an unseen supplement or lifting its version',async()=>{
  const f=await routed()
  const c=capture(f)
  await f.inbox.drainWorkers()
  c.model()
  const revision=Number(f.db.prepare('SELECT max(revision) rev FROM matter_change WHERE matter=?').get(f.mid)?.rev)
  expect(new MatterMemory(f.store).change(f.mid,revision,'supplement','later material','fact')).toBe(true)
  enqueueFact(f.db,f.mid,'later',{operatorAction:'supplement',internal:'later material'},0)
  await f.inbox.drainWorkers()
  expect(JSON.stringify(await c.tool('matter_read',{},'before'))).not.toContain('later material')
  expect(await c.commit([{op:'close'}])).toMatchObject({state:'rejected',reason:expect.stringContaining('新输入')})
  c.model(2,['before'])
  expect(JSON.stringify(await c.tool('matter_read',{},'after'))).toContain('later material')
  expect(await c.commit([{op:'update',progress:'checked'}])).toMatchObject({state:'applied'})
})

it('retries only the undecided candidate after an ordinary no-op and does not confirm ordinary inputs',async()=>{
  const f=await subscribed()
  await f.addCodex('new candidate')
  enqueueFact(f.db,f.mid,'ordinary',{kind:'timer'},0)
  const c=capture(f)
  await f.inbox.drainWorkers()
  c.model()
  const {session,notice}=c.sent[0]!
  const [{fragment}]=JSON.parse(notice).candidates
  f.inbox.workers.end(session,'completed')
  expect(c.pending()).toEqual([fragment])
  expect(f.db.prepare('SELECT event FROM worker_retry').all()).toEqual([{event:fragment}])
  f.advance()
  f.advance()
  await f.inbox.drainWorkers()
  expect(JSON.parse(c.sent[1]!.notice).delta.map((e:any)=>e.id)).toEqual([fragment])
  expect(f.store.tickets.list()).toHaveLength(1)
})

it.each(['MALFORMED_RESPONSE','UNKNOWN'])('retries %s without leaking arguments or completing a failed call',async code=>{
  const f=await routed()
  const c=capture(f)
  await f.inbox.drainWorkers()
  c.model()
  const {session}=c.sent[0]!
  f.inbox.observeWorker(session,{type:'turn/end',data:{turn:1,reason:{kind:'error',error:{code,message:'sensitive MALFORMED_RESPONSE arguments'}}}} as any)
  expect(c.pending()).toHaveLength(1)
  f.advance()
  f.advance()
  await f.inbox.drainWorkers()
  const retry=JSON.parse(c.sent[1]!.notice)
  expect(!!retry.formatHint).toBe(code==='MALFORMED_RESPONSE')
  expect(JSON.stringify(retry)).not.toContain('sensitive')
  expect(JSON.stringify(f.db.prepare('SELECT error FROM worker_retry').all())).not.toContain('sensitive')
  expect(c.pending()).toHaveLength(1)
  expect(f.db.prepare('SELECT id FROM matter_dispatch').all()).toEqual([])
  c.model()
  f.inbox.workers.end(session,'completed')
  expect(c.pending()).toEqual([])
})

it('keeps the original objective behind short replies and prioritizes the quoted owner beyond recent links', async () => {
  const f = await setup()
  const next = async (text: string, reply?: string) => {
    const m = f.add('dingtalk', text)
    if (reply) m.replyTo = { ...m.ref, id: reply }
    await f.source.tick()
    return JSON.parse(f.wake.mock.calls.at(-1)![0]).events[0]
  }
  const decide = async (e: any, title?: string) => {
    const result = await f.call('route_commit', {
      commandId: e.id, reason: 'fixture', expected: { policy: 'policy', events: { [e.id]: e.version } },
      changes: title ? [{ op: 'create', local: 'a', title }, { op: 'attach', event: e.id, matter: 'a' }]
        : [{ op: 'ignore', event: e.id }],
    })
    expect(result.state).toBe('applied')
    return result.locals.a
  }
  const original = '青竹门店的员工名额调至五十个，以后台上限为准'
  const quota = await decide(await next(original), '提高员工名额')
  for (const text of ['收到', '好的']) await decide(await next(text))
  const independent = await next('请停用离职人员的子账号，确认不能登录')
  expect(independent).toMatchObject({ matches: [], matter: null, links: [{ matter: quota, origin: original }] })
  expect(independent.context.map((x: any) => x.preview)).toEqual(['好的', '收到'])
  expect(independent.replyTo).toBeUndefined()
  const disable = await decide(independent, '停用子账号')
  for (let i = 0; i < 5; i++) await decide(await next('其他工作' + i), '其他工作' + i)
  const reminder = await next('@同事 这件事怎么样了？', '4')
  expect(reminder.context[0]).toMatchObject({ quoted: true, id: independent.id, owners: [{ matter: disable }] })
  expect(reminder.links[0]).toMatchObject({ matter: disable, origin: independent.text })
  const { window } = await f.call('matters_search', { event: reminder.id })
  expect(window.context).toEqual(reminder.context)
  expect(window.links[0].matter).toBe(disable)
})

it('returns a forced wrong ordinary attachment to Main, retains siblings and settles exactly once', async () => {
  const f = await subscribed()
  const text = '甲区季报按新表头验收。乙区的导出故障请另查。'
  const split = text.indexOf('乙')
  f.add('dingtalk', text)
  await f.source.tick()
  const [e] = (await f.call('changes_list')).items
  const expected = (event: any) => ({
    policy: 'policy', events: { [event.id]: event.version }, matters: { [f.mid]: f.inbox['revision'](f.mid) },
  })
  const initial = await f.call('route_commit', {
    commandId: 'wrong', reason: '同类工作', expected: expected(e),
    changes: [{ op: 'attach', matter: f.mid, event: e.id, end: split },
      { op: 'attach', matter: f.mid, event: e.id, start: split }],
  })
  expect(initial.state).toBe('applied')
  const c = capture(f)
  await f.inbox.drainWorkers()
  c.model()
  const card = JSON.parse(c.sent[0]!.notice)
  expect(card.candidates).toEqual([])
  const [valid, wrong] = card.delta
  expect(wrong.kind).toBe('attach')
  f.bind(f.mid, 'queued')
  f.db.prepare("UPDATE matter_decision SET value=json_set(value,'$.plan',json(?)) WHERE id='queued'")
    .run(JSON.stringify({ evidence: [wrong.fragment] }))
  f.db.exec("UPDATE matter_dispatch SET state='queued',kind='supply' WHERE id='queued'")
  const scope = dispatchScope(f.store, f.root, f.mid)
  const current = (part: typeof wrong) => scopeCurrent(f.store, f.store.tickets.get('queued')!, {
    ...scope.request, ...scope.result, matter: f.mid,
    facts: [{ id: part.id, version: part.version, event: e.id, text: text.slice(part.start, part.end) }],
  })
  expect(current(wrong)).toBe(true)
  const reason = '乙区故障恢复可独立验收'
  const proposal = { reason, changes: [{ op: 'handback', event: e.id, fragment: wrong.fragment }] }
  const result = await c.tool('matter_commit', proposal, 'dispute')
  expect(result).toMatchObject({ state: 'applied' })
  expect(await c.tool('matter_commit', proposal, 'dispute')).toEqual(result)
  expect(c.pending()).toEqual([valid.id])
  expect(current(wrong)).toBe(false)
  expect(current(valid)).toBe(true)
  expect(f.db.prepare("SELECT state FROM matter_dispatch WHERE id='queued'").get()?.state).toBe('held')
  c.model()
  await expect(c.tool('fragment_read', { fragment: wrong.fragment })).rejects.toThrow('outside')
  const restored = await c.tool('matter_read', {}, 'restore')
  expect(restored.fragments.map((x: any) => x.fragment)).not.toContain(wrong.fragment)
  c.model(1, ['restore'])
  expect(await c.commit([{ op: 'update', progress: '甲区验收标准已变更' }])).toMatchObject({ state: 'applied' })
  f.inbox.workers.end(c.sent[0]!.session,'completed')
  const [pending] = (await f.call('changes_list')).items
  const { window } = await f.call('matters_search', { event: e.id })
  expect(window).toMatchObject({ text, disputes: [{ reason, fragment: wrong.id, matter: f.mid }] })
  expect(window.links[0].revision).toBe(expected(pending).matters[f.mid])
  f.inbox.workers.send = undefined
  const command = {
    commandId: 'move', reason, expected: expected(pending),
    changes: [{ op: 'create', title: '乙区导出故障', local: 'b' },
      { op: 'correct', event: e.id, start: split, supersedes: wrong.id, matter: 'b' }],
  }
  const moved = await f.call('route_commit', command)
  expect(moved).toMatchObject({ state: 'applied' })
  expect(await f.call('route_commit', command)).toEqual(moved)
  expect(current(wrong)).toBe(false)
  expect(current(valid)).toBe(true)
  expect((await f.call('changes_list')).count).toBe(0)
  expect(f.db.prepare('SELECT resolved FROM route_dispute').all()).toEqual([{ resolved: reason }])
  expect(f.db.prepare("SELECT value->>'$.kind' kind FROM matter_event WHERE handled IS NULL ORDER BY rowid").all())
    .toEqual([{ kind: 'correction' }, { kind: 'correct' }])
  const matters = new MatterMemory(f.store).list()
  expect(matters.find(m => m.id === f.mid)?.sources.map(s => s.content)).toEqual(['alpha ', text.slice(0, split)])
  expect(matters.find(m => m.id === moved.locals.b)?.sources.map(s => s.content)).toEqual([text.slice(split)])
  expect((await f.addCodex('原会话继续')).status).toBe('worker')
})
