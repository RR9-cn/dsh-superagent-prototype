import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { key } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { MessageAssessmentConsumer } from '../src/app/message-assessment.ts'
import type { Collection } from '../src/app/collection/index.ts'
import type { NormalizedMessage } from '../src/app/collection/normalize.ts'
import { CollectionStore } from '../src/app/collection/store.ts'
import { workList } from '../src/app/views/works.ts'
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
  const access = (source: 'dingtalk' | 'codex') => ({ source, connection: source, principal: source, generation, waterline: seq })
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
import type { DeliveryCommands } from '../src/app/delivery-commands.ts'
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
  const commit = (x: object) => f.call('work_commit', x)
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
        changes: [create, { ...attach, start: 2 }, { op: 'update', matter: 'm', next: 'read' }],
      })
    ).state,
  ).toBe('applied')
  expect((await f.call('changes_list')).count).toBe(0)
  expect((await f.call('matters_search')).items[0].next).toBe('read')
})
it('wakes only once on a due watch without a message and denies revoked evidence', async () => {
  const f = await setup()
  const result = await f.call('work_commit', {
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
    f.call('work_commit', { commandId, reason: 'different requests', expected: { policy: 'policy', events }, changes })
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
  expect((await submit('rest', { [r.id]: r.version }, [{ op: 'ignore', event: r.id, start: 6, end: 11 }])).state).toBe('applied')
  expect((await f.call('changes_list')).count).toBe(0)
})
it('links only the explicitly attached Codex conversation, never a note alone', async () => {
  const f = await setup()
  f.add('codex', 'design').workspace = '/work/a'
  await f.source.tick()
  const [e] = (await f.call('changes_list')).items
  const expected = { policy: 'policy', events: { [e.id]: e.version } }
  const submit = await f.call('work_commit', {
    commandId: 'citation',
    expected,
    reason: 'evidence',
    changes: [
      { op: 'create', local: 'x', title: 'A' },
      { op: 'note', matter: 'x', event: e.id, type: 'fact', text: 'design' },
    ],
  })
  expect(submit.state).toBe('applied')
  const [m] = (await f.call('matters_search')).items
  expect(m.chats).toBeUndefined()
  expect((await f.call('changes_list')).count).toBe(1)
  const result = await f.call('work_commit', {
    commandId: 'link',
    expected: { ...expected, matters: { [m.id]: m.revision } },
    reason: 'same artifact',
    changes: [{ op: 'attach', event: e.id, matter: m.id }],
  })
  expect(result.state).toBe('applied')
  expect((await f.call('matters_search')).items[0].chats).toMatchObject([{ threadId: 'room', workspace: '/work/a' }])
  expect((await f.call('changes_list')).count).toBe(0)
})
it('archives later evidence without acquiring an active chat or reactivating delivery', async () => {
  const f = await setup()
  const submit = (commandId: string, changes: object[], extra: object = {}) =>
    f.call('work_commit', { commandId, expected: { policy: 'policy', ...extra }, reason: 'clarification', changes })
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
  expect((await submit('invalid', [attach, { op: 'update', matter: m.id, next: 'restart' }], expected)).state).toBe('rejected')
  expect(
    (await submit('archive', [attach, { op: 'note', event: e.id, matter: m.id, type: 'fact', text: 'clarification' }], expected))
      .state,
  ).toBe('applied')
  const [archive] = (await f.call('matters_search', { matter: m.id })).items
  expect(archive.closed).toEqual(m.closed)
  expect(archive.chats).toBeUndefined()
  expect(archive.sources).toHaveLength(1)
  expect(archive.entries).toHaveLength(1)
  expect((await f.call('changes_list')).count).toBe(0)
  expect(f.store.tickets.list()).toEqual([])
})
it('same conversation spelling cannot cross-match or leak context', async () => {
  const f = await setup()
  f.add('dingtalk', 'ALPHA_READY')
  await f.source.tick()
  const first = JSON.parse(f.wake.mock.calls[0]![0])
  const e = first.events[0]
  expect(JSON.stringify(first)).toContain('ALPHA_READY')
  const r = await f.call('work_commit', {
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
    f.call('work_commit', {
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
  const t = inbox.tools('main').find((t) => t.name === 'work_commit')!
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
    f.call('work_commit', {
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

it('keeps a structured handback pending until Main acknowledges it, without reopening work', async () => {
  const f = await setup()
  const created = await f.call('work_commit', {
    commandId: 'create',
    expected: { policy: 'policy' },
    reason: 'test',
    changes: [{ op: 'create', local: 'a', title: 'first goal' }],
  })
  const matter = created.locals.a
  f.store.db
    .prepare('INSERT INTO matter_event(id,matter,value,due) VALUES(?,?,?,?)')
    .run(
      'back',
      matter,
      JSON.stringify({ kind: 'handback', ticket: 't', assignment: 'a', evidence: 'e', reason: 'outside scope' }),
      f.clock(),
    )
  await f.source.tick()
  const {
    events: [event],
  } = JSON.parse(f.wake.mock.calls[0]![0])
  expect(event.detail).toMatchObject({ kind: 'handback', reason: 'outside scope' })
  const unchanged = await f.call('work_commit', {
    commandId: 'ack',
    expected: { policy: 'policy', events: { back: event.version } },
    reason: 'reviewed',
    changes: [{ op: 'ack', event: 'back' }],
  })
  expect(unchanged.state).toBe('applied')
  expect((await f.call('changes_list')).count).toBe(0)
  expect(f.store.tickets.list()).toHaveLength(0)
  expect((await f.call('matters_search')).items[0].closed).toBeUndefined()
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
  const result = await f.call('work_commit', {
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
  expect(card.links).toMatchObject([{
    matter: result.locals.m, owner: 'operator', action: 'wait', commitments: ['verify result'],
    watches: [{ until, timerCurrent: true }], tickets: [],
  }])
  f.advance()
  await f.source.tick()
  expect((await f.call('changes_list')).items).toContainEqual(
    expect.objectContaining({ source: 'timer', detail: expect.objectContaining({ matter: result.locals.m }) }),
  )
  expect(f.store.tickets.list()).toEqual([])
})
