import { MessageAssessmentConsumer } from '../src/app/message-assessment.ts'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, renameSync, symlinkSync, realpathSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { CodexConsumer } from '../src/app/codex-consumer.ts'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { workChats } from '../src/app/work-keys.ts'
import { MatterMemory } from '../src/app/matter-memory.ts'
import { Collection } from '../src/app/collection/index.ts'
import { CollectionCursorExpired, CollectionRead } from '../src/app/collection/read.ts'
import { connectionId } from '../src/app/collection/normalize.ts'
import { key } from '../src/core/index.ts'
import { CollectionStore, day, minute } from '../src/app/collection/store.ts'
import { DingTalkCollection } from '../src/app/collection/dingtalk.ts'
import { JenkinsCollection } from '../src/app/collection/jenkins.ts'
import { CodexCollection } from '../src/app/collection/codex.ts'
import { SuperAgentCollection } from '../src/app/collection/superagent.ts'
import type { PilotCommand } from '../src/infra/pilot-cli.ts'

const dirs: string[] = []
const cleanup = new Set<Store>()
afterEach(() => {
  for (const store of cleanup) store.close()
  cleanup.clear()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function fixture(matterMode=false) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'sa-collection-')))
  dirs.push(path)
  const open = () => {
    const store = new Store(join(path, 'store.sqlite'),undefined,matterMode)
    cleanup.add(store)
    return new CollectionStore(store)
  }
  const close = (collection: CollectionStore) => { collection.store.close(); cleanup.delete(collection.store) }
  return { path, open, close, signal: new AbortController().signal }
}
const profile = 'corp:me'
const now = Date.now()
const query = { offset: 0, limit: 30 }
const response = (data: unknown) => new Response(JSON.stringify(data))

describe('collection', () => {
  it('buckets only first visible inserts by observation time, including recovered records', () => {
    const journal = fixture().open()
    const from = now - day
    const record = (id: string, added: number, recovered = false, account = profile) =>
      journal.put('dingtalk', account, { id, kind: 'message', at: from - minute, text: String(added) }, '', recovered, added)
    record('one', from)
    record('one', from + 30 * minute)
    record('two', from + 30 * minute, true)
    record('three', now)
    record('outside', from - 1)
    record('other-account', from, false, 'other')
    const counts = journal.counts('dingtalk', profile, [], from)
    expect(counts).toMatchObject({ count: 3, recovered: 1 })
    expect(counts.volume).toHaveLength(48)
    expect(counts.volume[0]).toBe(1)
    expect(counts.volume[1]).toBe(1)
    expect(counts.volume[47]).toBe(1)
    expect(counts.volume.reduce((a, b) => a + b, 0)).toBe(counts.count)
  })

  it('keeps default and incomplete Jenkins configurations disabled on new and upgraded stores', async () => {
    const f = fixture()
    const migrated = new Store(join(f.path, 'store.sqlite'))
    migrated.close()
    for (const config of [undefined, { enabled: false, url: 'https://example.invalid/', jobs: ['foo'] },
      { enabled: true }, { enabled: true, url: 'http://example.invalid/', jobs: ['foo'] }]) {
      const journal = f.open()
      const secret = vi.fn(() => ({ user: 'fake', token: 'secret' }))
      const net = vi.fn<typeof fetch>()
      const jenkins = new JenkinsCollection(journal, config, f.signal, secret, net)
      const service = new Collection(journal, { jenkins, codex: new CodexCollection(journal, [], f.signal),
        superagent: new SuperAgentCollection(journal) }, f.signal, () => ({ state: 'unavailable' }))
      await service.run('check')
      await service.run('pull')
      expect(service.view().sources.find(s => s.source === 'jenkins')).toMatchObject({ state: 'disabled', count: 0 })
      const read = service.messages({ limit: 5 })
      expect(service.changes({ limit: 5, after: read.changeCursor! }).items).toEqual([])
      expect(service.records({ ...query, normalized: true, source: 'jenkins' }).items).toEqual([])
      expect(secret).not.toHaveBeenCalled()
      expect(net).not.toHaveBeenCalled()
      f.close(journal)
    }
  })

  it('collects scoped DingTalk messages before request parsing and backfills by native ID after restart', async () => {
    const f = fixture()
    let journal = f.open()
    let allow = true
    let truncated = false
    let corp = 'corp'
    const at = now - minute
    const message = { openConversationId: 'permitted', openMessageId: 'm1', senderOpenDingTalkId: 'me', createTime: at,
      content: 'long '.repeat(1000), replyToMessageId: 'quote' }
    const cli: PilotCommand = vi.fn(async (_binary, args) => ({ code: 0, stderr: '', stdout: JSON.stringify(args[0] === 'event'
      ? { identity: { corp_id: corp, user_id: 'me' } } : { success: true, paging: { hasMore: truncated, truncated },
        result: { conversationMessagesList: [
          { openConversationId: 'other', singleChat: false, messages: [{ ...message, openConversationId: 'other', openMessageId: 'private' }] },
          { openConversationId: 'permitted', singleChat: false, messages: [message, { ...message, openMessageId: 'm2' }] },
        ] } }) }))
    const adapter = () => new DingTalkCollection(journal, { cli: 'fixture', profile }, cli, f.signal, () => allow, 'permitted')
    let ding = adapter()
    ding.live({ conversation_id: 'permitted', message_id: 'm1', sender_open_dingtalk_id: 'me', create_time: at,
      forward_messages: [{ message_id: 'f', content: 'forwarded' }] }, 'at-me')
    ding.live({ conversation_id: 'other', message_id: 'forbidden', create_time: at, content: 'private' }, 'all-group')
    f.close(journal)
    journal = f.open()
    ding = adapter()
    truncated = true
    await expect(ding.pull(now)).rejects.toThrow('incomplete')
    expect(journal.coverage('dingtalk', ding.account, now).gaps).toBe(1)
    truncated = false
    await ding.pull(now)
    const { items } = journal.records({ dingtalk: ding.account }, [], query)
    expect(items).toHaveLength(2)
    const recovered = items.find(item => item.detail?.message === 'm1')
    expect(recovered?.direction).toBeUndefined()
    expect(recovered).toMatchObject({ text: message.content.trim(),
      detail: { quote: 'quote', channels: ['at-me','history'], mention: true, forward: [{ message: 'f', text: 'forwarded' }] } })
    expect(journal.coverage('dingtalk', ding.account, now).gaps).toBe(0)
    expect(journal.store.db.prepare('SELECT count(*) AS n FROM trigger').get()?.n).toBe(0)
    expect(journal.store.db.prepare('SELECT count(*) AS n FROM dingtalk_memory_pull').get()?.n).toBe(0)
    corp = 'wrong'
    const service = new Collection(journal, { dingtalk: ding, codex: new CodexCollection(journal, [], f.signal),
      superagent: new SuperAgentCollection(journal), jenkins: new JenkinsCollection(journal, undefined, f.signal) }, f.signal, () => ({ state: 'listening' }))
    await service.run('check', 'dingtalk')
    expect(service.records(query).items).toHaveLength(0)
    allow = false
    const calls = vi.mocked(cli).mock.calls.length
    await service.run('pull', 'dingtalk')
    expect(vi.mocked(cli).mock.calls.length).toBe(calls)
  })

  it('resumes complete Codex lines after restart, dedupes a replaced file, and honors workspace access', async () => {
    const f = fixture()
    const home = join(f.path, 'codex'), workspace = join(f.path, 'project'), other = join(f.path, 'private')
    mkdirSync(join(home, 'sessions'), { recursive: true })
    mkdirSync(workspace)
    mkdirSync(other)
    const id = '22222222-2222-4222-8222-222222222222', turn = 'turn', foreign = '33333333-3333-4333-8333-333333333333'
    const rollout = join(home, 'sessions', `rollout-${id}.jsonl`), privateRollout = join(home, 'sessions', `rollout-${foreign}.jsonl`)
    const db = new DatabaseSync(join(home, 'state_5.sqlite'))
    db.exec('CREATE TABLE threads(id TEXT,cwd TEXT,rollout_path TEXT,title TEXT,updated_at INTEGER,archived INTEGER,source TEXT)')
    for (const row of [[id, workspace, rollout],[foreign, other, privateRollout]]) {
      db.prepare("INSERT INTO threads VALUES (?,?,?,'chat',?,0,'cli')").run(...row, Math.floor(now/1000))
    }
    db.close()
    const line = (type: string, payload: object) => JSON.stringify({ timestamp: new Date(now).toISOString(), type, payload })
    const msg = (id: string, role: string, text: string) => line('response_item', { id, type: 'message', role, content: [{ text }] })
    const half = msg('m3','assistant','Full answer')
    const initial = [
      line('session_meta', { id, cwd: workspace }),
      line('turn_context', { turn_id: turn, cwd: workspace }),
      line('event_msg', { type: 'task_started', turn_attribution: { turn_id: turn, turn_trigger: 'composer' } }),
      msg('internal','user','<environment_context>internal secret</environment_context>'),
      msg('m1','user','First message'),
      line('event_msg', { type: 'user_message', item_id: 'm1', turn_id: turn }),
      msg('m2','user','Second message'),
      line('response_item', { type: 'reasoning', content: [{text: 'secret reasoning'}] }),
    ].join('\n') + '\n'
    const tail = '\n' + line('event_msg', { type: 'task_complete', turn_id: turn, last_agent_message: 'Full answer' }) + '\n'
    writeFileSync(rollout, initial + half.slice(0, -5))
    writeFileSync(privateRollout, msg('secret','user','outside workspace') + '\n')
    let journal = f.open()
    expect((await new CodexCollection(journal, [workspace], f.signal, home).pull(now)).issues).toBe(0)
    expect(journal.records({ codex: 'local' }, [workspace], query).items).toHaveLength(3)
    f.close(journal)
    journal = f.open()
    appendFileSync(rollout, half.slice(-5) + tail)
    const codex = new CodexCollection(journal, [workspace], f.signal, home)
    await codex.pull(now + 1000)
    renameSync(rollout, rollout + '.backup')
    writeFileSync(rollout, initial + half + tail)
    expect(await codex.pull(now + 2000)).toMatchObject({ added: 0, issues: 0 })
    const result = journal.records({ codex: 'local' }, [workspace], query).items
    expect(result).toHaveLength(5)
    expect(result.filter(item => item.kind === 'assistant-message' && item.text === 'Full answer')).toHaveLength(1)
    expect(result.find(item => item.kind === 'turn-completed')?.text).toBe('Full answer')
    const normalized = journal.records({ codex: 'local' }, [workspace], { ...query, normalized: true }).items
    expect(normalized.find(item => item.text === 'First message')).toMatchObject({
      detail: { nativeId: 'm1', origin: 'operator' }, normalized: { role: 'user', self: true, sentBy: 'operator' },
    })
    expect(normalized.find(item => item.text === 'Second message')).toMatchObject({ normalized: { role: 'user', self: null } })
    expect(normalized.find(item => item.kind==='assistant-message' && item.text === 'Full answer')).toMatchObject({ normalized: { role: 'assistant', self: false } })
    expect(normalized.find(item => item.kind === 'turn-started')).toMatchObject({ normalized: { kind: 'turn', state: 'started' } })
    const toolTurn = [
      line('event_msg', { type: 'task_started', turn_attribution: { turn_id: 'tool-turn', turn_trigger: 'app_tool_create_thread' } }),
      line('event_msg', { type: 'user_message', item_id: 'tool-input', turn_id: 'tool-turn' }),
      msg('tool-input', 'user', 'Tool input'),
    ].join('\n') + '\n'
    appendFileSync(rollout, toolTurn)
    await codex.pull(now + 3000)
    expect(journal.records({ codex: 'local' }, [workspace], { ...query, normalized: true }).items
      .find(item => item.text === 'Tool input')).toMatchObject({ normalized: { sentBy: 'tool', self: false } })
    expect(journal.records({ codex: 'local' }, [other], query).items).toHaveLength(0)
    renameSync(workspace, workspace + '.backup')
    symlinkSync(other, workspace)
    expect(journal.records({ codex: 'local' }, [workspace], query).items).toHaveLength(0)
  })

  it('captures SuperAgent state changes in the owning transaction, without duplicating on reopen', () => {
    const f = fixture()
    let journal = f.open()
    const save = (state: string) => journal.store.db.prepare('INSERT INTO kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run('work-step:w', JSON.stringify({ id: 'step', workId: 'w', state, proposedAt: new Date(now).toISOString() }))
    save('announced')
    expect(new SuperAgentCollection(journal).check()).toContain('installed')
    expect(() => journal.store.atomic(() => { save('sent'); throw new Error('rolled back') })).toThrow('rolled back')
    save('held')
    expect(journal.records({ superagent: 'local' },[], { ...query, work: 'w' }).items).toMatchObject([{ detail: { state: 'held' } }])
    expect(journal.records({ superagent: 'local' },[], { ...query, after: 0 }).items).toMatchObject([
      { detail: { state: 'announced' } }, { detail: { state: 'held' } },
    ])
    f.close(journal)
    journal = f.open()
    new SuperAgentCollection(journal)
    save('held')
    expect(journal.records({ superagent: 'local' },[], { ...query, after: 0 }).items).toHaveLength(2)
  })

  it('polls only allowlisted Jenkins paths, persists running builds and masks forbidden results', async () => {
    const f = fixture()
    let journal = f.open()
    let phase = 0, unauthorized = false
    const net = vi.fn<typeof fetch>(async (input, options) => {
      const url = new URL(String(input))
      expect(url.origin).toBe('https://ci.invalid')
      expect(options).toMatchObject({ method: 'GET', redirect: 'error' })
      const path = url.pathname
      if (unauthorized) return new Response(null, { status: 403 })
      if (path === '/ci/api/json') return response({ jobs: [{ name: 'allowed' }, { name: 'restricted', url: 'https://external.invalid/' }] })
      if (path === '/ci/job/allowed/api/json') return response({ nextBuildNumber: phase ? 6 : 3,
        builds: phase ? [5,4,3,2,1].map(number => ({ number })) : [{ number: 2 },{ number: 1 }] })
      const number = Number(/^\/ci\/job\/allowed\/(\d+)\/api\/json$/.exec(path)?.[1])
      expect(number).toBeGreaterThan(0)
      const building = phase === 0 || (phase === 1 && number === 1)
      return response({ number, timestamp: now + number, duration: 10, building, result: building ? null : 'SUCCESS',
        actions: [{ parameters: [{ name: 'PASSWORD', value: 'sensitive' }], causes: [{ _class: 'test.UserIdCause', userName: 'private' }],
          lastBuiltRevision: { SHA1: 'a'.repeat(40), branch: [{ name: 'main' }] } }] })
    })
    const config = { enabled: true, url: 'https://ci.invalid/ci/', jobs: ['allowed'] }
    const newAdapter = () => new JenkinsCollection(journal, config, f.signal, () => ({ user: 'reader', token: 'fixture' }), net)
    let jenkins = newAdapter()
    await jenkins.pull(now, true)
    f.close(journal)
    journal = f.open()
    jenkins = newAdapter()
    phase = 1
    await jenkins.pull(now + minute, true)
    const read = () => journal.records({ jenkins: jenkins.account }, [], query).items
    expect(read()).toHaveLength(5)
    expect(read().find(item => item.build === 1)?.detail?.state).toBe('running')
    expect(read().find(item => item.build === 2)?.detail?.state).toBe('SUCCESS')
    expect(jenkins.linkedBuilds('https://external.invalid/ci/job/allowed/2/ https://ci.invalid/ci/job/restricted/2/ https://ci.invalid/ci/job/allowed/2/'))
      .toEqual([{ job: 'allowed', build: 2, url: 'https://ci.invalid/ci/job/allowed/2/' }])
    expect(JSON.stringify(read())).not.toMatch(/sensitive|private|PASSWORD/)
    phase = 2
    await jenkins.pull(now + 2 * minute, true)
    expect(read().find(item => item.build === 1)?.detail?.state).toBe('SUCCESS')
    expect(journal.records({ jenkins: jenkins.account }, [], { ...query, normalized: true }).items.find(item => item.build === 1))
      .toMatchObject({ normalized: { kind: 'build', number: 1, startedAt: now + 1, endedAt: now + 11,
        occurredAt: now + 11, result: 'SUCCESS' } })
    unauthorized = true
    const service = new Collection(journal, { jenkins, codex: new CodexCollection(journal, [], f.signal),
      superagent: new SuperAgentCollection(journal) }, f.signal, () => ({ state: 'unavailable' }))
    const build='https://ci.invalid/ci/job/allowed/2/'
    expect(service.completedDependencies(build,build,now)).toHaveLength(1)
    expect(service.completedDependencies(build,build,now+minute)).toEqual([])
    expect(service.completedDependencies(build,'https://ci.invalid/ci/job/allowed/1/',now)).toEqual([])
    expect(service.completedDependencies(build,'#2',now)).toEqual([])
    await service.run('pull', 'jenkins')
    expect(service.completedDependencies(build,build,now)).toEqual([])
    expect(service.records(query).items).toHaveLength(0)
    expect(service.view().sources.find(s => s.source === 'jenkins')).toMatchObject({ state: 'attention', blocked: true })
  })
})

it('uses one snapshot across keyset pages and resumes versions in admission order after reopening', () => {
  const f = fixture()
  let journal = f.open()
  const account = 'fixture-account'
  const connection = connectionId('dingtalk', account)
  const accounts = { dingtalk: account, superagent: 'local' }
  const room = 'room'
  const write = (native: string, text: string, added: number, group = room) => journal.put('dingtalk', account,
    { id: key(group, native), kind: 'message', at: now, group, text, detail: { quote: 'earlier', private: 'hidden' } }, '', false, added)
  write('earlier', 'same text', now)
  write('latest', 'same text', now + 1)
  write('foreign', 'different conversation', now + 2, 'other')
  journal.put('dingtalk', 'other-account', { id: key(room, 'latest'), kind: 'message', at: now, group: room, text: 'foreign account' })
  journal.put('dingtalk', account, { id: 'future', kind: 'future', at: now, group: room })
  journal.put('superagent', 'local', { id: 'action', kind: 'ticket', at: now, detail: { timeBasis: 'observed' } }, '', false, now + 3)
  const filter = { limit: 1, conversationId: room, connection }
  let reader = new CollectionRead(journal, () => now)
  const first = reader.messages(accounts, [], filter)
  expect(first.items).toMatchObject([{ ref: { id: key(room, 'latest'), connection }, deleted: null,
    replyTo: { id: key(room, 'earlier'), connection }, parts: [{ type: 'text', text: 'same text' }] }])
  expect(JSON.stringify(first.items)).not.toMatch(/fixture-account|hidden/)
  expect(first.next).toBeDefined()
  write('late', 'late admission', now + 4)
  write('earlier', 'new version', now + 5)
  const second = reader.messages(accounts, [], { ...filter, cursor: first.next })
  expect(second.items).toMatchObject([{ ref: { id: key(room, 'earlier') }, parts: [{ text: 'same text' }] }])
  expect(second.waterline).toBe(first.waterline)
  expect(second.more).toBe(false)
  const change = reader.changes(accounts, [], { ...filter, after: second.changeCursor! })
  expect(change.items).toMatchObject([{ op: 'upsert', ref: { id: key(room, 'late') } }])
  expect(change.more).toBe(true)
  expect(reader.changes(accounts, [], { ...filter, after: second.changeCursor! })).toEqual(change)
  f.close(journal)
  journal = f.open()
  reader = new CollectionRead(journal, () => now)
  const resumed = reader.changes(accounts, [], { ...filter, after: change.next })
  expect(resumed.items).toMatchObject([{ ref: { id: key(room, 'earlier') }, item: { parts: [{ text: 'new version' }] } }])
  expect(resumed.more).toBe(false)
  expect(reader.changes(accounts, [], { ...filter, after: resumed.next }).items).toEqual([])
  const restricted = reader.messages(accounts, [], { ...filter, limit: 20, from: now, to: now + 1, replyTo: key(room, 'earlier') })
  expect(restricted.items).toHaveLength(3)
  expect(restricted.changeCursor).toBeUndefined()
  const raw = journal.records(accounts, [], { ...query, normalized: true })
  expect(raw.unsupported).toBe(1)
  expect(raw.items.find(row => row.id === 'action')?.normalized).toMatchObject({ kind: 'action', occurredAt: null, observedAt: now + 3 })
  const switchedAccount = reader.messages({ ...accounts, dingtalk: 'other-account' }, [], { limit: 20 })
  expect(switchedAccount.items).toMatchObject([{ ref: { id: key(room, 'latest') }, parts: [{ text: 'foreign account' }] }])
  expect(switchedAccount.items[0]?.ref.connection).not.toBe(connection)
  expect(() => reader.changes(accounts, [], { ...filter, after: resumed.next })).toThrow(CollectionCursorExpired)
})

it('rejects cursors from another filter, expired cursors, other databases and revoked workspace scopes', () => {
  const f = fixture()
  const journal = f.open()
  const parent = f.path
  const child = join(parent, 'workspace')
  mkdirSync(child)
  const at = now
  journal.put('codex', 'local', { id: 'child-private', at, kind: 'user-message', group: 'thread', text: 'workspace private' }, child)
  const accounts = { codex: 'local' }
  let clock = now
  const reader = new CollectionRead(journal, () => clock)
  const snapshot = reader.messages(accounts, [parent], { limit: 10 })
  const after = snapshot.changeCursor!
  expect(snapshot.items).toHaveLength(1)
  expect(() => reader.changes(accounts, [parent], { limit: 10, source: 'codex', after })).toThrow(CollectionCursorExpired)
  expect(() => reader.changes(accounts, [parent], { limit: 10, after: after + 'x' })).toThrow(CollectionCursorExpired)
  expect(() => new CollectionRead(fixture().open(), () => now).changes(accounts, [parent], { limit: 10, after })).toThrow(CollectionCursorExpired)
  clock += day
  expect(() => reader.changes(accounts, [parent], { limit: 10, after })).toThrow(CollectionCursorExpired)
  clock = now
  renameSync(child, child + '-old')
  expect(() => reader.changes(accounts, [parent], { limit: 10, after })).toThrow(CollectionCursorExpired)
  expect(reader.messages(accounts, [parent], { limit: 10 }).items).toEqual([])
  renameSync(child + '-old', child)
  expect(() => reader.changes(accounts, [parent], { limit: 10, after })).toThrow(CollectionCursorExpired)
})

it('keeps DingTalk delivery evidence separate from sender and unconfirmed changes', () => {
  const f = fixture()
  const journal = f.open()
  const ding = new DingTalkCollection(journal, { cli: 'fixture', profile }, vi.fn<PilotCommand>(), f.signal, () => true)
  const accounts = { dingtalk: ding.account }
  const reader = new CollectionRead(journal, () => now)
  const room = 'room'
  ding.receipt({ conversationId: room, messageId: 'out', text: 'permission request', work: 'ticket', at: now - minute })
  const msg = { conversation_id: room, message_id: 'out', create_time: now, sender_open_dingtalk_id: 'me',
    content: 'permission request' }
  const receipt = reader.messages(accounts, [], { limit: 5 })
  expect(receipt.items).toMatchObject([{ self: true, sentBy: 'superagent', occurredAt: null, deleted: null }])
  ding.live(msg, 'all-group')
  ding.live({ ...msg, content: 'permission' }, 'at-me')
  ding.live({ ...msg, sender_open_dingtalk_id: 'ambiguous', content: 'unexpected body' }, 'all-group')
  ding.live({ ...msg, message_id: 'reply', sender_open_dingtalk_id: 'colleague', content: '', replyToMessageId: 'out',
    attachments: [{ file_id: 'f1', name: 'example.txt' }] }, 'all-group')
  ding.live({ ...msg, message_id: 'cross-room', quoted_message: { conversation_id: 'other', message_id: 'out' } }, 'all-group')
  const messages = reader.messages(accounts, [], { limit: 10 }).items
  expect(messages).toHaveLength(3)
  expect(messages.find(message => message.ref.id === key(room, 'out'))).toMatchObject({
    occurredAt: now, self: true, sentBy: 'superagent', sender: { type: 'unknown', id: undefined },
    parts: [{ type: 'text', text: 'permission request' }], partial: true, issues: ['conflict'], deleted: null,
  })
  expect(JSON.stringify(messages)).not.toContain('unexpected body')
  expect(messages.find(message => message.ref.id === key(room, 'reply'))).toMatchObject({ self: null,
    replyTo: { connection: connectionId('dingtalk', ding.account), id: key(room, 'out') },
    parts: [{ type: 'file', ref: 'f1', name: 'example.txt' }] })
  expect(messages.find(message => message.ref.id === key(room, 'cross-room'))?.replyTo).toBeUndefined()
})

it('reconciles legacy DingTalk receipts using corroborated identity from the current partition', async () => {
  const f = fixture()
  const journal = f.open()
  const cli: PilotCommand = async () => ({ code: 0, stderr: '', stdout: JSON.stringify({
    identity: { corp_id: 'corp', user_id: 'me' },
  }) })
  const ding = new DingTalkCollection(journal, { cli: 'fixture', profile }, cli, f.signal, () => true)
  const { db } = journal.store
  const writer = 'open-me'
  db.prepare('INSERT INTO trigger (id,value,at) VALUES (?,?,?)').run('writer', JSON.stringify({
    source: 'dingtalk', actor: { id: writer }, meta: { conversationId: 'self' },
  }), new Date(now).toISOString())
  const record = (message: string) => ({ id: key('self', message), at: now, group: 'self', kind: 'message', text: 'body' })
  const legacy = { ...record('legacy'), direction: 'out' as const, work: 'work', partial: false }
  journal.put('dingtalk', ding.account, { ...legacy, detail: { message: 'legacy', channels: ['receipt'] } })
  journal.put('dingtalk', ding.account, { ...legacy, partial: true, detail: { message: 'legacy', direct: true,
    sender: writer, channels: ['all-direct', 'receipt'], identityConflict: true } })
  const notice = db.prepare('INSERT INTO kv VALUES (?,?)')
  notice.run('dingtalk-notice:legacy', JSON.stringify({ conversationId: 'self' }))
  const earlier = { ...record('legacy-ambiguous'), direction: 'out' as const }
  journal.put('dingtalk', ding.account, { ...earlier, detail: { message: 'legacy-ambiguous', direct: true,
    sender: writer, channels: ['all-direct'] } })
  journal.put('dingtalk', ding.account, { ...earlier, partial: true, detail: { message: 'legacy-ambiguous', direct: true,
    sender: writer, channels: ['all-direct', 'receipt'], identityConflict: true } })
  const seedReceiptLast = (message: string, receiptRoom: string, flaggedChannels: string[], sender = writer) => {
    const base = record(message)
    const detail = { message, direct: true, sender }
    journal.put('dingtalk', ding.account, { ...base, direction: 'in', detail: { ...detail, channels: ['all-direct'] } })
    journal.put('dingtalk', ding.account, { ...base, direction: 'out', work: 'work', partial: true,
      detail: { ...detail, channels: flaggedChannels, identityConflict: true, conflict: true } })
    journal.put('dingtalk', ding.account, { ...base, direction: 'out', work: 'work', partial: true,
      detail: { ...detail, channels: ['all-direct', 'history', 'receipt'], identityConflict: true, conflict: true } })
    notice.run(`dingtalk-notice:${message}`, JSON.stringify({ conversationId: receiptRoom }))
  }
  seedReceiptLast('legacy-receipt-last', 'self', ['all-direct', 'receipt'])
  seedReceiptLast('legacy-wrong-room', 'other-room', ['all-direct', 'receipt'])
  seedReceiptLast('legacy-ambiguous-onset', 'self', ['all-direct', 'history', 'receipt'])
  seedReceiptLast('legacy-other-sender', 'self', ['all-direct', 'receipt'], 'open-peer')
  const event = (message: string, sender = writer) => ({ conversation_id: 'self', message_id: message,
    sender_open_dingtalk_id: sender, create_time: now, content: 'body' })
  const current = (message: string) => journal.latest('dingtalk', ding.account, key('self', message))
  const receiveReceipt = (message: string) => ding.receipt({ conversationId: 'self', messageId: message, at: now, work: 'work' })

  ding.live(event('own-before-check'), 'all-direct')
  expect(current('own-before-check')?.direction).toBeUndefined()
  await ding.check()
  const view = new CollectionRead(journal, () => now)
  expect(view.messages({ dingtalk: ding.account }, [], { limit: 10 }).items.find(item => item.ref.id === legacy.id))
    .toMatchObject({ self: true, sentBy: 'superagent', workId: 'work', partial: false, sender: { id: writer } })
  expect(current('own-before-check')?.direction).toBe('out')
  expect(current('legacy-ambiguous')?.detail?.identityConflict).toBe(true)
  expect(current('legacy-receipt-last')).toMatchObject({ partial: true, direction: 'out', text: 'body', work: 'work',
    detail: { sender: writer, conflict: true, channels: ['all-direct', 'history', 'receipt'] } })
  expect(current('legacy-receipt-last')?.detail?.identityConflict).toBeUndefined()
  for (const message of ['legacy-wrong-room', 'legacy-ambiguous-onset', 'legacy-other-sender'])
    expect(current(message)?.detail?.identityConflict).toBe(true)

  ding.live(event('inbound', 'open-peer'), 'all-direct')
  expect(current('inbound')?.direction).toBe('in')
  ding.live(event('late-receipt'), 'all-direct')
  receiveReceipt('late-receipt')
  expect(current('late-receipt')?.detail?.identityConflict).toBeUndefined()
  receiveReceipt('late-live')
  expect(current('late-live')?.detail?.sender).toBeUndefined()
  ding.live(event('late-live', 'open-peer'), 'all-direct')
  expect(current('late-live')?.detail?.identityConflict).toBe(true)
  ding.live(event('late-live'), 'all-direct')
  expect(current('late-live')?.detail?.senderConflict).toBe(true)
  ding.live({ ...event('late-receipt'), content: 'other body' }, 'all-direct')
  expect(current('late-receipt')).toMatchObject({ text: 'body', partial: true, detail: { conflict: true } })

  const versions = () => db.prepare("SELECT count(*) AS n FROM collection_record WHERE source='dingtalk'").get()?.n
  const before = versions()
  await new DingTalkCollection(journal, { cli: 'fixture', profile }, cli, f.signal, () => true).check()
  receiveReceipt('late-receipt')
  ding.live(event('late-receipt'), 'all-direct')
  expect(versions()).toBe(before)

  const other = new DingTalkCollection(journal, { cli: 'fixture', profile: 'corp:other' },
    async () => ({ code: 0, stderr: '', stdout: '{"identity":{"corp_id":"corp","user_id":"other"}}' }), f.signal, () => true)
  other.live(event('own-before-check'), 'all-direct')
  await other.check()
  expect(journal.latest('dingtalk', other.account, key('self', 'own-before-check'))?.direction).toBeUndefined()
})

it('marks clipped forwards and attachments as partial even without a text body', () => {
  const f = fixture()
  const journal = f.open()
  const ding = new DingTalkCollection(journal, { cli: 'fixture', profile }, vi.fn<PilotCommand>(), f.signal, () => true)
  const base = { conversation_id: 'room', create_time: now, sender_open_dingtalk_id: 'me' }
  ding.live({ ...base, message_id: 'forward', forward_messages: [{ content: 'x'.repeat(4097) }] }, 'all-group')
  ding.live({ ...base, message_id: 'files', attachments: Array.from({ length: 31 }, (_, i) => ({ file_id: String(i) })) }, 'all-group')
  const { items } = new CollectionRead(journal, () => now).messages({ dingtalk: ding.account }, [], { limit: 10 })
  expect(items.map(item => item.parts.length)).toEqual([30, 1])
  for (const item of items) expect(item).toMatchObject({ partial: true, issues: ['truncated'] })
})

describe('isolated Codex reconciliation', () => {
  const line = (type: string, payload: object) => JSON.stringify({ type, payload, timestamp: new Date(now).toISOString() }) + '\n'
  const message = (id: string, text = id) => line('response_item', { type: 'message', id, role: 'user', content: [{ text }] })
  function setup() {
    const f = fixture(), journal = f.open(), home = join(f.path, 'fake-home'), root = join(f.path, 'root')
    mkdirSync(join(home, 'sessions'), { recursive: true })
    mkdirSync(root)
    const index = join(home, 'state_5.sqlite')
    const db = new DatabaseSync(index)
    db.exec('CREATE TABLE threads(id TEXT,cwd TEXT,rollout_path TEXT,title TEXT,updated_at INTEGER,archived INTEGER,source TEXT)')
    const files = [1, 2, 3].map(n => {
      const id = '12345678-1234-4321-8321-12345678901' + n
      const file = join(home, 'sessions', 'rollout-' + id + '.jsonl')
      db.prepare("INSERT INTO threads VALUES (?,?,?,'test',?,0,'cli')").run(id, n === 3 ? join(root, 'missing') : root, file, Math.floor(now/1000))
      writeFileSync(file, '')
      return file
    })
    db.close()
    const codex = new CodexCollection(journal, [root], f.signal, home)
    let at = now
    const service = new Collection(journal, { codex, jenkins: new JenkinsCollection(journal, undefined, f.signal) },
      f.signal, () => ({ state: 'listening' }), () => at)
    const view = () => service.view().sources.find(item => item.source === 'codex')!
    const records = () => journal.records({ codex: 'local' }, [root], { ...query, normalized: true }).items
    return { service, journal, codex, root, index, view, records, first: files[0]!, second: files[1]!, advance: () => at += 15000 }
  }
  it('yields after each budget, isolates local gaps, preserves ranges and recovers without backoff', async () => {
    const { first, second, codex, service, view, records, journal, root, advance } = setup()
    writeFileSync(first, line('token_usage_record', {}) + line('world_state', {}) + 'x'.repeat(9 * 1024 * 1024) + '\n' +
      'bad secret\n' + line('unknown', {}) + message('late'))
    writeFileSync(second, message('early'))
    const progress: number[] = []
    const scan = await codex.pull(now, s => {
      progress.push(s.remaining)
      expect(records().map(r => r.text)).toEqual(['early'])
    })
    expect(progress).toEqual([1])
    expect(scan).toMatchObject({ skipped: 2, added: 2, remaining: 0, gaps: 3, affected: 1, workspaces: 0, inaccessible: 0 })
    const ranges = journal.store.db.prepare("SELECT value FROM collection_cursor WHERE key GLOB 'codex-gap:*'").all()
    expect(JSON.stringify(ranges)).not.toMatch(/secret|12345678-|fake-home/)
    expect(ranges.map(r => JSON.parse(String(r.value)).reason).sort()).toEqual(['invalid','oversized','unknown'])
    renameSync(first, first + '.old')
    for (let i = 0; i < 4; i++) {
      await service.run('pull', 'codex', false)
      expect(view()).toMatchObject({ next: now + (i+1)*15000, state: 'ready', codex: { affected: 1, files: 1, gaps: 3 } })
      advance()
    }
    expect(service.view('codex').logs.total).toBe(1)
    renameSync(first + '.old', first)
    appendFileSync(first, message('recovered'))
    mkdirSync(join(root, 'missing'))
    await service.run('pull', 'codex')
    expect(view().codex).toMatchObject({ affected: 0, gaps: 3, complete: now + 60000 })
    expect(records().map(r => r.text).sort()).toEqual(['early','late','recovered'])
  })
  it('excludes genuinely absent directories, but retains broken links and non-directory faults', async () => {
    const { root, first, service, view, records, advance } = setup()
    writeFileSync(first, message('existing'))
    await service.run('pull', 'codex')
    expect(view().codex).toMatchObject({ issues: 0, workspaces: 0 })
    expect(records()).toHaveLength(1)
    const workspace = join(root, 'missing')
    symlinkSync(join(root, 'absent-target'), workspace)
    advance()
    await service.run('pull', 'codex')
    expect(view().codex).toMatchObject({ issues: 1, workspaces: 1 })
    rmSync(workspace)
    writeFileSync(workspace, 'not a directory')
    advance()
    await service.run('pull', 'codex')
    expect(view().codex).toMatchObject({ issues: 1, workspaces: 1 })
    rmSync(workspace)
    advance()
    await service.run('pull', 'codex')
    expect(view().codex).toMatchObject({ issues: 0, workspaces: 0 })
    expect(records()).toHaveLength(1)
  })
  it('preserves stored messages across deletion, distinguishes denied directory access, and resumes on restore', async () => {
    const { root, index, service, view, records, journal, advance } = setup()
    const workspace = join(root, 'missing')
    const db = new DatabaseSync(index, { readOnly: true })
    const rollout = String(db.prepare('SELECT rollout_path FROM threads WHERE cwd=?').get(workspace)?.rollout_path)
    db.close()
    mkdirSync(workspace)
    writeFileSync(rollout, message('before deletion'))
    await service.run('pull', 'codex')
    expect(records().map(item => item.text)).toEqual(['before deletion'])
    chmodSync(workspace, 0)
    try {
      advance()
      await service.run('pull', 'codex')
      expect(view().codex).toMatchObject({ issues: 1, workspaces: 1 })
      expect(records()).toHaveLength(0)
    } finally { chmodSync(workspace, 0o700) }
    rmSync(workspace, { recursive: true })
    advance()
    await service.run('pull', 'codex')
    expect(view().codex).toMatchObject({ issues: 0, workspaces: 0 })
    expect(records()).toHaveLength(0)
    expect(journal.store.db.prepare("SELECT count(*) AS n FROM collection_record WHERE source='codex'").get()?.n).toBe(1)
    mkdirSync(workspace)
    appendFileSync(rollout, message('after restoration'))
    advance()
    await service.run('pull', 'codex')
    expect(records().map(item => item.text).sort()).toEqual(['after restoration', 'before deletion'])
  })
  it('corrects only uniquely evidenced legacy deletion gaps to unknown and keeps audit rows', () => {
    const { journal, view } = setup()
    const at = now - 120000
    for (let i = 0; i < 4; i++) journal.cover('codex', 'local', at + i * 15000, at + (i + 1) * 15000, 'gap')
    journal.log('codex', 'local', 'pull', '2 new Codex records · 1 inaccessible · 0 invalid · 0 pending', at + 15050)
    journal.log('codex', 'local', 'pull', '2 new Codex records · 1 inaccessible · 1 invalid · 0 pending', at + 30050)
    journal.log('codex', 'local', 'pull', '2 new Codex records · 2 inaccessible · 0 invalid · 0 pending', at + 45050)
    expect(journal.correctCodexDeletion('incident', at, now)).toBe(1)
    expect(journal.correctCodexDeletion('incident', at, now)).toBe(0)
    expect(view().periods).toEqual([{ from: at + 15000, to: at + 60000 }])
    expect(journal.store.db.prepare("SELECT count(*) AS n FROM collection_coverage WHERE state='gap'").get()?.n).toBe(3)
    expect(journal.store.db.prepare("SELECT count(*) AS n FROM collection_coverage_correction").get()?.n).toBe(1)
  })
  it('reconciles idle polls only when the confirmed incident accounts for all parser faults', () => {
    const { journal, view } = setup()
    const at = now - 90000
    for (let i = 0; i < 4; i++) journal.cover('codex', 'local', at + i * 15000, at + (i+1)*15000, 'gap')
    journal.log('codex', 'local', 'pull', '0 new Codex records · 1 inaccessible · 0 invalid · 0 pending', at + 15100)
    journal.log('codex', 'local', 'pull', '1 new Codex records · 1 inaccessible · 1 invalid · 0 pending', at + 48000)
    expect(journal.correctCodexDeletion('incident', at + 15000, now)).toBe(1)
    expect(view().periods).toEqual([{ from: at + 15000, to: at + 60000 }])
    journal.save('codex-gap:test', { reason: 'invalid' })
    expect(journal.correctCodexDeletion('incident', at + 15000, now)).toBe(2)
    expect(view().periods).toEqual([{ from: at + 30000, to: at + 45000 }])
    expect(journal.correctCodexDeletion('incident', at + 15000, now)).toBe(0)
  })
  it('runs the confirmed incident correction automatically on pull, once across restart', async () => {
    const { root, index, journal, codex } = setup()
    const since = now - 60000
    const incident = key('12345678-1234-4321-8321-123456789013')
    journal.save(key('codex-confirmed-deletion', dirname(index)), { thread: incident, since })
    journal.save(key('codex-access', dirname(index)), { [incident]: { since, reason: 'workspace' } })
    journal.cover('codex', 'local', since - 15000, since, 'gap')
    journal.log('codex', 'local', 'pull', '1 new Codex records · 1 inaccessible · 0 invalid · 0 pending', since + 50)
    await codex.pull(Math.max(now, since + 1000))
    expect(journal.store.db.prepare('SELECT count(*) AS n FROM collection_coverage_correction').get()?.n).toBe(1)
    const restarted = new CodexCollection(journal, [root], new AbortController().signal, dirname(index))
    await restarted.pull(Math.max(now, since + 16000))
    expect(journal.store.db.prepare("SELECT count(*) AS n FROM collection_log WHERE kind='correction'").get()?.n).toBe(1)
  })
  it('rolls back cursor on storage failure and only backs off globally for source failures', async () => {
    const { first, journal, service, view, records, index, root } = setup()
    writeFileSync(first, message('retry'))
    journal.store.db.exec("CREATE TRIGGER fail BEFORE INSERT ON collection_record BEGIN SELECT RAISE(ABORT,'private database path'); END")
    await service.run('pull', 'codex')
    expect(view().state).toBe('attention')
    expect(records()).toHaveLength(0)
    journal.store.db.exec('DROP TRIGGER fail')
    renameSync(index, index + '.old')
    await service.run('pull', 'codex')
    expect(view().next).toBe(now + 30000)
    renameSync(index + '.old', index)
    renameSync(root, root + '.old')
    await service.run('pull', 'codex')
    expect(view().next).toBe(now + 60000)
    renameSync(root + '.old', root)
    await service.run('check', 'codex')
    expect(view()).toMatchObject({ state: 'attention', next: now + 60000 })
    expect(JSON.stringify(service.view())).not.toMatch(/private database path|fake-home/)
    await service.run('pull', 'codex')
    expect(records()).toHaveLength(1)
    expect(view()).toMatchObject({ state: 'ready', next: now + 15000 })
  })
  it('waits for the newline before marking an oversized range, then resumes exactly once', async () => {
    const { first, journal, codex, records, root } = setup()
    mkdirSync(join(root, 'missing'))
    const length = 5 * 1024 * 1024
    writeFileSync(first, 'a'.repeat(length))
    expect(await codex.pull(now)).toMatchObject({ issues: 0, gaps: 0, added: 0 })
    const cursor = journal.store.db.prepare("SELECT value FROM collection_cursor WHERE value ->> '$.skipping' = 1").get()
    expect(JSON.parse(String(cursor?.value))).toMatchObject({ offset: 0, skipTo: length })
    appendFileSync(first, '\n' + message('after'))
    expect(await codex.pull(now)).toMatchObject({ issues: 1, gaps: 1, added: 1 })
    expect(await codex.pull(now)).toMatchObject({ issues: 0, gaps: 1, added: 0 })
    expect(records().map(item => item.text)).toEqual(['after'])
  })
  it('keeps retrying in memory if SQLite cannot even record the failure', async () => {
    const { first, service, journal, records, view } = setup()
    writeFileSync(first, message('retry'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      journal.store.db.exec('PRAGMA query_only = ON')
      await service.run('pull', 'codex')
      await service.run('pull', 'codex')
      expect(log).toHaveBeenCalledWith('Codex collection database unavailable')
      expect(view()).toMatchObject({ state: 'attention', next: now + 30000 })
      expect(records()).toHaveLength(0)
      journal.store.db.exec('PRAGMA query_only = OFF')
      await service.run('pull', 'codex')
      expect(view()).toMatchObject({ state: 'ready', next: now + 15000 })
      expect(records()).toHaveLength(1)
    } finally { log.mockRestore() }
  })
  it('reconciles on startup despite a persisted long wait', async () => {
    const { journal, first, records, service } = setup()
    journal.save(JSON.stringify(['activity','codex','local']), { next: now + 480000, failures: 10 })
    writeFileSync(first, message('restart'))
    vi.useFakeTimers({ toFake: ['setTimeout','clearTimeout'] })
    try {
      service.start()
      await vi.advanceTimersByTimeAsync(1000)
      await service.stop()
      expect(records()).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })
  it('retains legacy references on replay with metadata and does not promote ticket-level evidence', async () => {
    const { first, root, journal, codex, records } = setup()
    const thread = '12345678-1234-4321-8321-123456789011'
    const id = key(thread, '', 'user-message', 'legacy')
    journal.put('codex', 'local', { id, at: now, kind: 'user-message', group: thread, text: 'legacy' }, root)
    journal.store.db.prepare('INSERT INTO codex_ticket_binding VALUES (?,?)').run('ticket', JSON.stringify({
      workspace: root, threadId: thread, turnId: 'bound',
    }))
    writeFileSync(first, line('response_item', { type: 'message', role: 'user', id: 'legacy', content: [{ text: 'legacy' }],
      internal_chat_message_metadata_passthrough: { turn_id: 'past', turn_trigger: 'composer' } }) +
      line('event_msg', { type: 'task_started', turn_id: 'bound', turn_trigger: 'app_tool_create_thread' }) +
      message('tool') + line('event_msg', { type: 'user_message', turn_id: 'bound', item_id: 'tool' }) +
      message('supplement'))
    await codex.pull(now)
    expect(records()).toHaveLength(4)
    expect(records().find(r => r.id === id)).toMatchObject({ normalized: { self: null, turnId: 'past' } })
    expect(records().find(r => r.text === 'tool')).toMatchObject({ work: 'ticket', normalized: { self: false, sentBy: 'tool' } })
    expect(records().find(r => r.text === 'supplement')).toMatchObject({ normalized: { self: null } })
  })
  it('filters injected segments and distinguishes explicit links from same-text, client and item IDs', async () => {
    const { first, root, codex, records } = setup()
    mkdirSync(join(root, 'missing'))
    const start = (turn_id: string, turn_trigger: string) => line('event_msg', { type: 'task_started', turn_id, turn_trigger })
    const input = (id: string, texts: string[], tags: string[], turn_id = 'a') => line('response_item', {
      id, type: 'message', role: 'user', content: texts.map(text => ({ text })),
      internal_chat_message_metadata_passthrough: { turn_id, content_item_metadata: tags.map(type => ({ provenance: { type } })) },
    })
    writeFileSync(first, start('a','composer') + input('mixed',['hidden','same','hidden'],['agents_md','user','harness']) +
      input('none',['hidden'],['harness']) + input('second',['same'],['user']) +
      line('event_msg',{type:'item_completed', turn_id:'a', item:{type:'UserMessage',id:'second',client_id:'second',response_item_id:'mixed'}}) +
      input('bad',['uncertain'],['user','user']) + input('wrong',['mismatch'],['user'],'b') +
      start('c','app_tool_create_thread') + line('event_msg',{type:'user_message',item_id:'tool'}) +
      input('tool',['tool'],['user'],'c') + input('manual',['manual'],['user'],'c'))
    expect(await codex.pull(now)).toMatchObject({ issues: 0, added: 8 })
    const byId = (id: string) => records().find(r => r.detail?.nativeId === id)
    expect(JSON.stringify(records())).not.toContain('hidden')
    expect(byId('mixed')).toMatchObject({ partial:true, normalized:{self:true, parts:[{type:'text',text:'same'}]} })
    expect(byId('second')).toMatchObject({ normalized:{self:null} })
    for (const id of ['bad','wrong']) expect(byId(id)).toMatchObject({ partial:true, normalized:{self:null} })
    expect(byId('tool')).toMatchObject({ normalized:{self:false,sentBy:'tool'} })
    expect(byId('manual')).toMatchObject({ normalized:{self:null} })
    appendFileSync(first, line('event_msg',{ type:'user_message', item_id:'manual', turn_id:'c' }))
    await codex.pull(now)
    for (const id of ['tool','manual']) expect(byId(id)).toMatchObject({ partial:true, normalized:{self:null,issues:['conflict']} })
  })
})

describe('Codex delegation evidence', () => {
  const uid = (n: number) => `01234567-1234-7123-8123-${String(n).padStart(12, '0')}`
  const old = now - minute
  function nativeFixture(matterMode=false) {
    const f = fixture(matterMode), journal = f.open()
    const home = join(f.path, 'codex'), directory = join(home, 'sessions')
    const sender = join(f.path, 'sender'), receiver = join(f.path, 'receiver')
    for (const path of [directory, sender, receiver]) mkdirSync(path, { recursive: true })
    const auth = (user: string) => writeFileSync(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: {
      account_id: 'synthetic', id_token: `fake.${Buffer.from(JSON.stringify({ sub: user })).toString('base64url')}.fake`,
    } }))
    auth('tester')
    const index = new DatabaseSync(join(home, 'state_5.sqlite'))
    index.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT,rollout_path TEXT,title TEXT,updated_at INTEGER,archived INTEGER,source TEXT);
      CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT);`)
    let ms = old
    const line = (type: string, payload: unknown) => JSON.stringify({ timestamp: new Date(ms++).toISOString(), type, payload }) + '\n'
    const add = (thread: string, cwd: string, source = 'vscode') => {
      const file = join(directory, `rollout-${thread}.jsonl`)
      index.prepare("INSERT INTO threads VALUES (?,?,?,'isolated',?,0,?)").run(thread, cwd, file, Math.floor(old / 1000), source)
      writeFileSync(file, line('session_meta', { id: thread }))
      return {
        file, append: (...lines: string[]) => appendFileSync(file, lines.join('')),
        turn: (turn_id: string, turn_trigger = 'composer') => [
          line('event_msg', { type: 'task_started', turn_id, turn_trigger }),
          line('turn_context', { cwd, turn_id, turn_trigger }),
        ],
        terminal: (turn_id: string, type = 'task_complete') => line('event_msg', { type, turn_id }),
        receipt: (turn_id: string, source: string, name: string, id: string) => line('response_item', {
          type: 'function_call_output', namespace: 'codex_app', name, id,
          internal_chat_message_metadata_passthrough: { turn_id },
          output: `<codex_delegation>\n  <source_thread_id>${source}</source_thread_id>\n  <input>synthetic private prompt</input>\n</codex_delegation>`,
        }),
        tool: (turn_id: string, tool: string, id: string, args: unknown, result: unknown, status = 'completed') => line('event_msg', {
          type: 'item_completed', thread_id: thread, turn_id,
          item: { type: 'McpToolCall', server: 'codex_app', tool, id, arguments: args, status, result: {
            content: [{ type: 'text', text: JSON.stringify(result) }], is_error: false,
          } },
        }),
      }
    }
    const roots = [sender, receiver]
    const start = (enabled = true, superagent = false, dingtalk?: DingTalkCollection) => {
      const codex = new CodexCollection(journal, roots, f.signal, home, enabled)
      const service = new Collection(journal, { codex, dingtalk, jenkins: new JenkinsCollection(journal, undefined, f.signal),
        ...(superagent ? { superagent: new SuperAgentCollection(journal) } : {}) }, f.signal,
      () => ({ state: 'unavailable' }), () => now)
      return { codex, service }
    }
    return { journal, sender, receiver, add, start, line, index, auth, home }
  }

  it('replays mobile research through both adapters, then records a topic change without waiting for turn completion', async () => {
    const f = nativeFixture(true)
    try {
      const ding = new DingTalkCollection(f.journal, { cli: 'fake', profile }, vi.fn(), new AbortController().signal, () => true)
      const { codex, service } = f.start(true, false, ding)
      const source = f.add(uid(611), f.sender)
      let time = now
      const mobile = '移动端 Mate'
      const assessment = '统一事项评估'
      // Script only the model output. Both ingestion paths, candidate recall, storage and views run unchanged.
      const consumer = new MessageAssessmentConsumer(f.journal.store, service, () => false, () => time)
      await codex.pull(time)
      await consumer.tick()
      const drain = async () => { await consumer.tick(); time += 61_000; await consumer.tick() }
      const turn = uid(612)
      source.append(...source.turn(turn))
      let index = 0
      for (const text of ['远端提醒放哪里？', '手机只看事项和主会话', '调研 ntfy 和小布助手', '桌面组件和 ColorOS 17', '消息要统一评估']) {
        const id = String(++index)
        source.append(f.line('response_item', { type: 'message', role: 'user', id, content: [{ text }] }),
          f.line('event_msg', { type: 'user_message', turn_id: turn, item_id: id }))
        await codex.pull(time)
        await drain()
      }
      const memory = new MatterMemory(f.journal.store)
      f.journal.put('dingtalk', ding.account, { id: key('direct', 'msg'), group: 'direct', kind: 'message', at: time,
        text: '我来验证桌面组件', direction: 'out', detail: { message: 'msg', sender: 'me', direct: true } })
      await drain()
      const view = await consumer.view()
      expect(view.items).toHaveLength(6)
      expect(view.matters).toBe(0)
      expect(view.items.every(m=>!m.results.length)).toBe(true)
    } finally { f.index.close() }
  })

  it('anchors only the original opening operator input across replies and turn revisions', async () => {
    const f = nativeFixture(true)
    try {
      const thread = uid(641), source = f.add(thread, f.sender)
      const { codex, service } = f.start()
      const message = (role: string, id: string, text: string) =>
        f.line('response_item', { type: 'message', role, id, content: [{ text }] })
      source.append(...source.turn(uid(642)), message('user','a','暂停采购'), message('assistant','b','已记录'),
        message('user','c','你觉得怎么样'), source.terminal(uid(642)),
        ...source.turn(uid(643),'tool'), message('user','d','改用备用方案'))
      await codex.pull(now)
      const read = async () => {
        const access = (await service.assessmentAccess('codex'))!
        return (await service.normalizedChanges('codex', access, 0, access.waterline)).items
      }
      const rows = await read()
      expect(rows.map(m => m.firstOperatorInput)).toEqual([true, undefined, undefined, undefined])
      expect(rows[0]).toMatchObject({role:'user', self:null})
      const db = f.journal.store.db
      db.prepare('INSERT INTO codex_ticket_binding VALUES(?,?)').run('managed',JSON.stringify({threadId:thread,workspace:f.sender}))
      expect((await read())[0]?.firstOperatorInput).toBeUndefined()
      db.prepare('DELETE FROM codex_ticket_binding WHERE ticket=?').run('managed')
      const start = db.prepare("SELECT * FROM collection_record WHERE value ->> '$.kind'='turn-started' ORDER BY seq LIMIT 1").get()!
      const original = JSON.parse(String(start.value))
      f.journal.put('codex',String(start.account),{...original,detail:{...original.detail,identityConflict:true}},f.sender)
      f.journal.put('codex',String(start.account),original,f.sender)
      expect((await read())[0]?.firstOperatorInput).toBeUndefined()
    } finally { f.index.close() }
  })

  it('reads final-only Codex conclusions once, batches exact versions and refuses a revoked principal', async () => {
    const f = nativeFixture()
    try {
      const thread = uid(601), source = f.add(thread, f.sender)
      const { codex, service } = f.start()
      for (const [turn, body, final] of [[uid(602), 'interim', 'finished'], [uid(603), 'finished', 'finished']] as const) {
        source.append(...source.turn(turn),
          f.line('response_item', { type: 'message', role: 'assistant', id: turn, content: [{ text: body }] }),
          f.line('event_msg', { type: 'task_complete', turn_id: turn, last_agent_message: final }))
      }
      await codex.pull(now)
      const access = (await service.assessmentAccess('codex'))!
      const { items } = await service.normalizedChanges('codex', access, 0, access.waterline)
      expect(items.map(m => m.parts)).toEqual(['interim', 'finished', 'finished'].map(text => [{ type: 'text', text }]))
      expect(items.map(m => m.turnId)).toEqual([uid(602), uid(602), uid(603)])
      const seqs = items.map(m => m.seq)
      const verify = vi.spyOn(codex, 'verifiedFiles')
      expect([...(await service.normalizedAtMany('codex', access, seqs)).values()]).toEqual(items)
      expect(verify).toHaveBeenCalledTimes(1)
      expect(verify.mock.calls[0]![0].size).toBe(1)
      expect(await service.normalizedContext('codex', access, thread, access.waterline + 1)).toEqual([...items].reverse())
      f.auth('another-principal')
      await expect(service.normalizedAtMany('codex', access, seqs)).rejects.toThrow('scope')
    } finally { f.index.close() }
  })

  it('reads verified turn revisions at a fixed waterline, handles late evidence and revokes account access', async () => {
    const f=nativeFixture()
    try {
      const thread=uid(101), turn=uid(102), source=f.add(thread,f.sender)
      source.append(...source.turn(turn),f.line('response_item',{type:'message',role:'user',id:'u',content:[{text:'check tests'}]}),
        f.line('event_msg',{type:'user_message',turn_id:turn,item_id:'u'}),
        f.line('response_item',{type:'message',role:'assistant',id:'a',content:[{text:'interim'}]}))
      const {codex,service}=f.start()
      await codex.pull(now)
      const access=(await service.codexAccess())!
      expect(access).toBeDefined()
      const first=await service.readCodexTurns(access,f.sender,thread,access.waterline)
      expect(first).toHaveLength(1)
      expect(first[0]).toMatchObject({status:'running',origin:'operator',inputs:[{text:'check tests',sentBy:'operator'}]})
      source.append(f.line('event_msg',{type:'task_complete',turn_id:turn,last_agent_message:'final'}))
      await codex.pull(now)
      const complete=(await service.codexAccess())!
      const done=await service.readCodexTurns(complete,f.sender,thread,complete.waterline)
      expect(done[0]).toMatchObject({status:'completed',final:'final',gaps:[]})
      expect(done[0]?.revision).not.toBe(first[0]?.revision)
      expect(await service.readCodexTurns(access,f.sender,thread,access.waterline)).toEqual(first)
      source.append(f.line('event_msg',{type:'item_completed',turn_id:turn,item:{type:'CommandExecution',id:'cmd',
        command:'pnpm test',status:'completed',exitCode:0,aggregatedOutput:'all passed'}}))
      await codex.pull(now)
      const next=(await service.codexAccess())!
      const revised=await service.readCodexTurns(next,f.sender,thread,next.waterline)
      expect(revised[0]?.revision).not.toBe(done[0]?.revision)
      expect(revised[0]?.evidence).toHaveLength(1)
      expect(await service.readCodexEvidence(next,f.sender,thread,turn,revised[0]!.revision)).toEqual({reason:'binding-unavailable'})
      const pages=await service.readCodexChangesPage(next,0,next.waterline,1)
      expect(pages.more).toBe(true)
      expect(pages.items).toHaveLength(1)
      f.auth('other-user')
      await expect(service.readCodexTurns(access,f.sender,thread,access.waterline)).rejects.toThrow('scope')
      const other=(await service.codexAccess())!
      await expect(service.readCodexTurns(other,f.sender,thread,other.waterline)).rejects.toThrow('thread')
    } finally { f.index.close() }
  })

  it('reviews an independently linked matter through the live collection and retains one adopted delivery',async()=>{
    const f=nativeFixture(true)
    const thread=uid(501),turn=uid(502),source=f.add(thread,f.sender)
    const memory=new MatterMemory(f.journal.store)
    memory.observe('seed',{source:'DingTalk',group:'group',reference:'seed',at:new Date(now-3_600_000).toISOString(),content:'验证样本'})
    const target=memory.save({evidence_id:'seed',title:'验证样本',background:'',progress:'待验证',next:'继续收集',action:'wait',reason:'本人推进'})
    const at=new Date(now-3_600_000).toISOString()
    f.journal.store.set(workChats(target),[{workspace:f.sender,threadId:thread,at,by:'operator'}])
    source.append(...source.turn(turn),f.line('response_item',{type:'message',role:'user',id:'input',content:[{text:'核对样本'}]}),
      f.line('event_msg',{type:'task_complete',turn_id:turn,last_agent_message:'样本已收到'}))
    const {codex,service}=f.start(),clock=vi.spyOn(Date,'now').mockReturnValue(now+20*60_000)
    const effects=new Effects(f.journal.store,new HealthBoard())
    const judge=vi.fn(async(input:object)=>{
      const evidence=(input as {evidence:{id:string}[]}).evidence[0]!
      return {decisions:[{kind:'update' as const,id:target,evidence_id:evidence.id,title:'验证样本',background:'',progress:'样本已收到',next:'继续核对',action:'wait' as const,reason:'本人推进'}]}
    })
    try {
      await codex.pull(Date.now())
      const consumer=new CodexConsumer(f.journal,service,effects,()=>false,()=>true,async()=>{},undefined,judge)
      effects.start()
      await effects.idle('codex-consumption')
      consumer.hint(thread)
      await effects.idle('codex-consumption')
      expect(judge).toHaveBeenCalledTimes(1)
      expect(memory.list()).toMatchObject([{id:target,progress:'样本已收到'}])
      expect(f.journal.store.db.prepare('SELECT state FROM codex_delivery WHERE turn=?').get(turn)).toMatchObject({state:'adopted'})
      expect(f.journal.store.tickets.open()).toHaveLength(0)
    } finally {await effects.drain();clock.mockRestore();f.index.close()}
  })

  it('recovers post-enablement turns after an outage and lets interrupted discovery candidates yield to later work',async()=>{
    const f=nativeFixture(true), clock=vi.spyOn(Date,'now')
    let time=now
    clock.mockImplementation(()=>time)
    const {codex,service}=f.start()
    const effects=new Effects(f.journal.store,new HealthBoard(),()=>time)
    const judge=vi.fn(async (input:object)=>{
      const evidence=(input as {evidence:{id:string}[]}).evidence[0]!
      return {decisions:[{kind:'update' as const,evidence_id:evidence.id,title:'后续验证',background:'测试',progress:'准备完成',next:'继续验证样本',action:'wait' as const,reason:'本人推进'}]}
    })
    try {
      const consumer=new CodexConsumer(f.journal,service,effects,()=>false,()=>true,async()=>{}, {apply:true,judge})
      effects.start()
      await effects.idle('codex-consumption')
      const t=uid(200), source=f.add(t,f.sender)
      const line=(at:number,type:string,payload:unknown)=>JSON.stringify({timestamp:new Date(at).toISOString(),type,payload})+'\n'
      for(let index=0;index<25;index++){
        const turn=uid(300+index),at=now+index+100
        source.append(line(at,'event_msg',{type:'task_started',turn_attribution:{turn_id:turn,turn_trigger:'composer'}}),
          line(at+1,'event_msg',{type:'turn_aborted',turn_id:turn}))
      }
      const valid=uid(400),at=now+1000
      source.append(line(at,'event_msg',{type:'task_started',turn_attribution:{turn_id:valid,turn_trigger:'composer'}}),
        line(at+1,'response_item',{type:'message',role:'user',id:'verified',content:[{text:'接下来验证样本'}]}),
        line(at+2,'response_item',{type:'message',role:'user',id:'system',content:[{text:'<environment_context>private context</environment_context>'}]}),
        line(at+3,'event_msg',{type:'task_complete',turn_id:valid,last_agent_message:'已有样本，之后验证'}))
      time+=20*60_000
      await codex.pull(time)
      consumer.hint(t)
      await effects.idle('codex-consumption')
      consumer.hint(t)
      await effects.idle('codex-consumption')
      expect(judge).toHaveBeenCalledTimes(1)
      expect(judge.mock.calls[0]![0]).toMatchObject({evidence:[{authorConfidence:'composer-context',contextOnly:true}]})
      expect(JSON.stringify(judge.mock.calls[0])).not.toContain('private context')
      expect(new MatterMemory(f.journal.store).list()).toMatchObject([{title:'后续验证'}])
      expect(f.journal.store.db.prepare('SELECT state FROM codex_discovery WHERE turn=?').get(valid)).toMatchObject({state:'applied'})
    } finally {await effects.drain();clock.mockRestore();f.index.close()}
  })

  it('keeps each same-turn receipt, inherits one execution, and attributes only observations after its own delivery', async () => {
    const f = nativeFixture()
    try {
      const a = uid(1), b = uid(2), c = uid(3), origin = uid(11), target = uid(12), extra = uid(13), other = uid(14)
      const source = f.add(a, f.sender), receiver = f.add(b, f.receiver), secondary = f.add(c, f.sender)
      const read = (from: string, id: string) => source.tool(from, 'read_thread', id, { threadId: b },
        { thread: { id: b, hostId: 'local' }, turns: [{ id: target, status: 'completed' }] })
      source.append(...source.turn(origin), source.tool(origin, 'create_thread', 'create', {}, { threadId: b, hostId: 'local' }))
      receiver.append(...receiver.turn(target, 'app_tool_create_thread'), receiver.receipt(target, a, 'create_thread', 'recv-create'))
      const earlyRead = read(origin, 'read-before-followup')
      source.append(earlyRead, ...source.turn(extra), source.tool(extra, 'send_message_to_thread', 'append-a',
        { threadId: b, hostId: 'local' }, { threadId: b, turnId: target }))
      const readBeforeReceipt = read(extra, 'read-before-receipt')
      source.append(readBeforeReceipt)
      receiver.append(receiver.receipt(target, a, 'send_message_to_thread', 'recv-a'))
      secondary.append(...secondary.turn(other), secondary.tool(other, 'send_message_to_thread', 'append-c',
        { threadId: b, hostId: 'local' }, { threadId: b, turnId: target }))
      const later = receiver.receipt(target, c, 'send_message_to_thread', 'recv-c')
      receiver.append(later, later, receiver.terminal(target), receiver.receipt(target, c, 'send_message_to_thread', 'post-terminal'))
      const { codex, service } = f.start()
      await codex.pull(now)
      const query = { threadId: b, turnId: target, limit: 10 }
      const result = await service.delegations(query)
      expect(result.executionTurns).toBe(1)
      expect(result.items).toMatchObject([
        { kind: 'followup', sameTurn: true, link: 'matched', source: { threadId: c }, execution: 'completed', firstResultRead: null },
        { kind: 'followup', sameTurn: true, link: 'matched', source: { threadId: a, turnId: extra }, execution: 'completed', firstResultRead: null },
        { kind: 'create', sameTurn: false, link: 'matched', source: { threadId: a, turnId: origin }, execution: 'completed',
          firstResultRead: { at: Date.parse(JSON.parse(earlyRead).timestamp) } },
      ])
      const lateRead = read(extra, 'read-after-receipt')
      source.append(lateRead)
      await codex.pull(now)
      expect((await service.delegations(query)).items[1]).toMatchObject({
        firstResultRead: { at: Date.parse(JSON.parse(lateRead).timestamp), observer: { turnId: extra } },
      })
      const paged = await service.delegations({ ...query, limit: 1 })
      expect(paged.executionTurns).toBe(1)
      expect((await service.delegations({ ...query, limit: 1, cursor: paged.next })).executionTurns).toBe(1)
      expect((await service.delegations({ threadId: a, direction: 'outgoing', limit: 10 })).items).toHaveLength(2)
      f.index.prepare('UPDATE threads SET cwd=? WHERE id=?').run('/revoked-synthetic', a)
      await expect(service.delegations({ ...query, limit: 1, cursor: paged.next })).rejects.toBeInstanceOf(CollectionCursorExpired)
      const redacted = await service.delegations(query)
      expect(redacted.items.map(item => item.link)).toEqual(['matched', 'received', 'received'])
      expect(JSON.stringify(redacted)).not.toContain(a)
      expect((await service.delegations({ threadId: a, direction: 'outgoing', limit: 10 })).items).toEqual([])
    } finally { f.index.close() }
  })

  it('leaves multiple indistinguishable sends and receives unpaired on both ends without invalidating the creation', async () => {
    const f = nativeFixture()
    try {
      const a = uid(1), b = uid(2), start = uid(11), extra = uid(12), target = uid(13)
      const sender = f.add(a, f.sender), receiver = f.add(b, f.receiver)
      sender.append(...sender.turn(start), sender.tool(start, 'create_thread', 'send-create', {}, { threadId: b, hostId: 'local' }))
      receiver.append(...receiver.turn(target, 'app_tool_create_thread'), receiver.receipt(target, a, 'create_thread', 'recv-create'))
      sender.append(...sender.turn(extra))
      for (const n of [1, 2]) {
        sender.append(sender.tool(extra, 'send_message_to_thread', 'send-' + n, { threadId: b, hostId: 'local' }, { threadId: b, turnId: target }))
        receiver.append(receiver.receipt(target, a, 'send_message_to_thread', 'recv-' + n))
      }
      const { codex, service } = f.start()
      await codex.pull(now)
      const incoming = await service.delegations({ threadId: b, limit: 10 })
      expect(incoming.executionTurns).toBe(1)
      expect(incoming.items).toMatchObject([
        { sameTurn: true, source: null, link: 'conflict' }, { sameTurn: true, source: null, link: 'conflict' },
        { kind: 'create', source: { threadId: a }, link: 'matched' },
      ])
      const outgoing = await service.delegations({ threadId: a, limit: 10 })
      expect(outgoing.items).toMatchObject([{ kind: 'create', link: 'matched' }])
      expect(outgoing.pending).toMatchObject([
        { target: { threadId: b, turnId: target }, link: 'conflict' }, { target: { threadId: b, turnId: target }, link: 'conflict' },
      ])
      f.index.prepare('UPDATE threads SET cwd=? WHERE id=?').run('/revoked-synthetic', b)
      const afterRevoke = await service.delegations({ threadId: a, limit: 10 })
      expect(afterRevoke).toMatchObject({ items: [], pending: [], executionTurns: 0 })
      expect(JSON.stringify(afterRevoke)).not.toContain(b)
    } finally { f.index.close() }
  })

  it('reopens completed v1 history and carries a v1 active context past the v2 history boundary', async () => {
    const f = nativeFixture()
    try {
      const a = uid(1), b = uid(2), from = uid(11), target = uid(12)
      const sender = f.add(a, f.sender), receiver = f.add(b, f.receiver)
      sender.append(...sender.turn(from), sender.tool(from, 'create_thread', 'create', {}, { threadId: b, hostId: 'local' }))
      receiver.append(...receiver.turn(target, 'app_tool_create_thread'), receiver.receipt(target, a, 'create_thread', 'recv-create'),
        receiver.receipt(target, uid(3), 'send_message_to_thread', 'recv-v1-missed'))
      const before = f.start()
      await before.codex.pull(now)
      const context = (await before.codex.delegationPartition())!
      const v1 = key(context.principal, 'v1')
      const db = f.journal.store.db
      db.prepare("DELETE FROM collection_codex_evidence WHERE kind='receive' AND operation='followup'").run()
      db.prepare('UPDATE collection_codex_evidence SET partition_key=? WHERE partition_key=?').run(v1, context.partition)
      const records = f.journal.waterline()
      const live = key('codex-rollout', f.home, b)
      const full = f.journal.cursor<{ offset: number; file: string; partition: string }>(live)!
      f.journal.save(live, { ...full, partition: v1 })
      const previousBackfill = key('codex-delegation-backfill', v1, b, f.receiver)
      f.journal.save(previousBackfill, { ...full, partition: v1, done: true, upper: full.offset })
      const upgraded = f.start()
      const query = { threadId: b, limit: 10 }
      for (let i = 0; i < 3; i++) await upgraded.codex.backfill(now)
      expect(f.journal.cursor(key('codex-delegation-backfill', context.partition, b, f.receiver))).toMatchObject({
        done: true, upper: full.offset, offset: full.offset,
      })
      expect(f.journal.cursor(live)).toMatchObject({ partition: v1, offset: full.offset })
      expect(f.journal.waterline()).toBe(records)
      expect((await upgraded.service.delegations(query)).items).toHaveLength(2)
      receiver.append(receiver.receipt(target, uid(4), 'send_message_to_thread', 'recv-after-upper'))
      await upgraded.codex.pull(now)
      const after = await upgraded.service.delegations(query)
      expect(after.executionTurns).toBe(1)
      expect(after.items).toMatchObject([
        { kind: 'followup', sameTurn: true }, { kind: 'followup', sameTurn: true }, { kind: 'create', link: 'matched' },
      ])
      expect(f.journal.waterline()).toBe(records)
      await upgraded.codex.pull(now)
      await f.start().codex.backfill(now)
      expect(await upgraded.service.delegations(query)).toEqual(after)
      expect(f.journal.cursor(previousBackfill)).toMatchObject({ done: true, upper: full.offset })
    } finally { f.index.close() }
  })

  it('matches late source receipts and exact terminal observations across rounds, with an access-bound page', async () => {
    const f = nativeFixture()
    try {
      const a = uid(1), b = uid(2), from = uid(11), to = uid(12), nextFrom = uid(13), nextTo = uid(14), reader = uid(15)
      const sender = f.add(a, f.sender), receiver = f.add(b, f.receiver)
      receiver.append(...receiver.turn(to, 'app_tool_create_thread'), receiver.receipt(to, a, 'create_thread', 'recv-one'),
        receiver.terminal(to), ...receiver.turn(nextTo, 'app_tool_send_message'), receiver.receipt(nextTo, a, 'send_message_to_thread', 'recv-two'),
        receiver.terminal(nextTo, 'turn_aborted'))
      const { codex, service } = f.start()
      await codex.pull(now)
      expect((await service.delegations({ threadId: b, limit: 10 })).items).toMatchObject([
        { kind: 'followup', link: 'received', source: null, execution: 'interrupted', resultReadBySource: null },
        { kind: 'create', link: 'received', source: null, execution: 'completed', resultReadBySource: null },
      ])
      sender.append(...sender.turn(from), sender.tool(from, 'create_thread', 'failed', {}, { threadId: b, hostId: 'local' }, 'failed'),
        sender.tool(from, 'create_thread', 'create', {}, { threadId: b, hostId: 'local' }), ...sender.turn(nextFrom),
        sender.tool(nextFrom, 'send_message_to_thread', 'send', { threadId: b, hostId: 'local' }, { threadId: b, turnId: nextTo }),
        ...sender.turn(reader),
        sender.tool(reader, 'wait_threads', 'timeout', { targets: [{ threadId: b }] }, { timedOut: true, polls: [
          { thread: { id: b, hostId: 'local' }, latestTurn: { id: nextTo, status: 'interrupted' } },
        ] }),
        sender.tool(reader, 'wait_threads', 'unknown', { targets: [{ threadId: b }] }, { timedOut: false, polls: [
          { thread: { id: b, hostId: 'local' }, latestTurn: { id: nextTo, status: 'surprise' } },
        ] }),
        sender.tool(reader, 'read_thread', 'read', { threadId: b }, {
          thread: { id: b, hostId: 'local' }, turns: [{ id: to, status: 'completed' }],
        }),
        sender.tool(reader, 'read_thread', 'read-retry', { threadId: b }, {
          thread: { id: b, hostId: 'local' }, turns: [{ id: to, status: 'completed' }],
        }))
      await codex.pull(now)
      const page = await service.delegations({ threadId: b, limit: 1 })
      expect(page.items).toMatchObject([{ kind: 'followup', source: { threadId: a, turnId: nextFrom }, target: { turnId: nextTo },
        link: 'matched', resultReadBySource: null, latestObservation: { state: 'unknown' } }])
      expect(page.more).toBe(true)
      expect((await service.delegations({ threadId: b, limit: 1, cursor: page.next })).items).toMatchObject([
        { kind: 'create', source: { threadId: a, turnId: from }, resultReadBySource: true, firstResultRead: { observer: { turnId: reader } } },
      ])
      const serialized = f.journal.store.db.prepare('SELECT detail FROM collection_codex_evidence').all()
      expect(JSON.stringify(serialized)).not.toContain('synthetic private prompt')
      const count = serialized.length
      await codex.pull(now)
      expect(f.journal.store.db.prepare('SELECT detail FROM collection_codex_evidence').all()).toHaveLength(count)
      f.index.prepare('UPDATE threads SET cwd=? WHERE id=?').run('/revoked-synthetic', a)
      await expect(service.delegations({ threadId: b, limit: 1, cursor: page.next })).rejects.toBeInstanceOf(CollectionCursorExpired)
      const redacted = await service.delegations({ threadId: b, limit: 10 })
      expect(redacted.items.map(row => row.link)).toEqual(['received', 'received'])
      expect(JSON.stringify(redacted)).not.toContain(a)
      expect((await service.delegations({ threadId: a, direction: 'outgoing', limit: 10 })).items).toEqual([])
      f.auth('different-account')
      expect((await service.delegations({ threadId: b, limit: 10 })).items).toEqual([])
      await codex.backfill(now)
      expect((await service.delegations({ threadId: b, limit: 10 })).items).toEqual([])
    } finally { f.index.close() }
  })

  it('replaces a pending send after receipt, and retries an atomic evidence write failure', async () => {
    const f = nativeFixture()
    try {
      const a = uid(1), b = uid(2), c = uid(3), from = uid(11), to = uid(12), other = uid(13)
      const sender = f.add(a, f.sender), receiver = f.add(b, f.receiver), second = f.add(c, f.receiver)
      const { codex, service } = f.start()
      sender.append(...sender.turn(from), sender.tool(from, 'create_thread', 'send-one', {}, { threadId: b, hostId: 'local' }),
        sender.tool(from, 'create_thread', 'send-two', {}, { threadId: c, hostId: 'local' }))
      await codex.pull(now)
      const query = { threadId: a, direction: 'outgoing' as const, limit: 10 }
      expect((await service.delegations(query)).pending).toMatchObject([{ target: { threadId: c } }, { target: { threadId: b } }])
      receiver.append(...receiver.turn(to, 'app_tool_create_thread'), receiver.receipt(to, a, 'create_thread', 'receive-one'), receiver.terminal(to))
      second.append(...second.turn(other, 'app_tool_create_thread'), second.receipt(other, a, 'create_thread', 'receive-two'), second.terminal(other))
      const db = f.journal.store.db
      const waterline = f.journal.waterline()
      db.exec(`CREATE TRIGGER simulate_evidence_error BEFORE INSERT ON collection_codex_evidence
        WHEN NEW.kind='receive' BEGIN SELECT RAISE(ABORT,'isolated evidence failure'); END`)
      await expect(codex.pull(now)).rejects.toThrow('isolated evidence failure')
      expect(f.journal.waterline()).toBe(waterline)
      expect((await service.delegations(query)).pending).toHaveLength(2)
      db.exec('DROP TRIGGER simulate_evidence_error')
      await codex.pull(now)
      const polls = [ [b, to], [c, other] ].map(([threadId, turnId]) => ({
        thread: { id: threadId, hostId: 'local' }, latestTurn: { id: turnId, status: 'completed' },
      }))
      const args = { targets: [{ threadId: b }, { threadId: c }] }
      sender.append(sender.tool(from, 'wait_threads', 'wait-many', args, { timedOut: false, polls }),
        sender.tool(from, 'wait_threads', 'wait-again', args, { timedOut: false, polls }))
      await codex.pull(now)
      const result = await service.delegations(query)
      expect(result.pending).toEqual([])
      expect(result.items).toHaveLength(2)
      for (const row of result.items) {
        expect(row).toMatchObject({ resultReadBySource: true, firstResultRead: { method: 'wait_threads' } })
        expect(row.latestObservation!.at).toBeGreaterThan(row.firstResultRead!.at)
      }
    } finally { f.index.close() }
  })

  it('looks up historical dispatch versions by exact turn and hides work when its current workspace disagrees', async () => {
    const f = nativeFixture()
    try {
      const a = uid(1), b = uid(2), from = uid(11), to = uid(12), other = uid(13)
      const sender = f.add(a, f.sender), receiver = f.add(b, f.receiver)
      sender.append(...sender.turn(from), sender.tool(from, 'create_thread', 'create', {}, { threadId: b, hostId: 'local' }))
      receiver.append(receiver.receipt(to, a, 'create_thread', 'receive'), ...receiver.turn(to, 'app_tool_create_thread'))
      const { codex, service } = f.start(true, true)
      await codex.pull(now)
      const db = f.journal.store.db
      const ticket = { id: 'work', executionTarget: 'codex', codexTarget: { workspace: f.receiver } }
      db.prepare('INSERT INTO ticket VALUES (?,?)').run(ticket.id, JSON.stringify(ticket))
      const bind = db.prepare('INSERT OR REPLACE INTO codex_ticket_binding VALUES (?,?)')
      bind.run(ticket.id, JSON.stringify({ threadId: b, turnId: to, workspace: f.receiver }))
      bind.run(ticket.id, JSON.stringify({ threadId: b, turnId: other, workspace: f.receiver }))
      const query = { workId: ticket.id, limit: 10 }
      expect((await service.delegations(query)).items).toMatchObject([{ target: { turnId: to }, workId: ticket.id,
        work: { historical: true, current: false, acceptanceChecked: null } }])
      expect((await f.start().service.delegations(query)).items).toEqual([])
      db.prepare('UPDATE ticket SET value=? WHERE id=?').run(JSON.stringify({ ...ticket, codexTarget: { workspace: f.sender } }), ticket.id)
      expect((await service.delegations(query)).items).toEqual([])
      expect((await service.delegations({ threadId: b, limit: 10 })).items).toMatchObject([{ link: 'matched', work: null }])
      const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT value FROM collection_record INDEXED BY collection_dispatch_turn WHERE source='superagent'
        AND account='local' AND value ->> '$.kind'='codex-dispatch'
        AND value ->> '$.group' IN (SELECT value FROM json_each(?)) AND value ->> '$.detail.turn' IS NOT NULL
        AND seq<=?`).all(JSON.stringify([b]), f.journal.waterline())
      expect(JSON.stringify(plan)).toMatch(/SEARCH collection_record USING INDEX collection_dispatch_turn/)
    } finally { f.index.close() }
  })

  it('backfills independently, explains only paired gaps, and excludes copied child and fork history', async () => {
    const f = nativeFixture()
    try {
      const a = uid(1), b = uid(2), child = uid(3), fork = uid(4), turn = uid(11), target = uid(12)
      const parent = f.add(a, f.sender), receiver = f.add(b, f.sender)
      const excluded = f.add(child, f.sender, '{"subagent":{"thread_spawn":{}}}')
      const forked = f.add(fork, f.sender)
      f.index.prepare('INSERT INTO thread_spawn_edges VALUES (?,?)').run(a, child)
      receiver.append(...receiver.turn(target, 'app_tool_create_thread'), receiver.receipt(target, a, 'create_thread', 'receive'))
      const copied = [ ...receiver.turn(target, 'app_tool_create_thread'), receiver.receipt(target, a, 'create_thread', 'receive') ]
      excluded.append(...copied)
      writeFileSync(forked.file, f.line('session_meta', { id: fork, forked_from_id: b }) + copied.join(''))
      const marker = () => f.line('inter_agent_communication_metadata', { trigger_turn: false })
      parent.append(...parent.turn(turn), parent.tool(turn, 'create_thread', 'create', {}, { threadId: b, hostId: 'local' }),
        f.line('event_msg', { type: 'item_completed', thread_id: a, turn_id: turn, item: {
          type: 'SubAgentActivity', id: 'agent-start', kind: 'started', agent_thread_id: child, agent_path: '/root/helper',
        } }),
        marker(), f.line('response_item', { type: 'agent_message', id: 'message', author: '/root/helper', recipient: '/root',
          internal_chat_message_metadata_passthrough: { turn_id: turn, content_item_metadata: [{ provenance: { type: 'tool', namespace: 'collaboration' } }] },
          content: [{ type: 'text', text: 'Message Type: FINAL_ANSWER\nsynthetic encrypted body' }],
        }),
        marker(), f.line('world_state', {}))
      const old = f.start(false)
      expect((await old.codex.pull(now)).gaps).toBe(2)
      const before = f.journal.waterline()
      const current = f.start()
      for (let i = 0; i < 6; i++) await current.codex.backfill(now)
      expect(f.journal.waterline()).toBe(before)
      const result = await current.service.delegations({ threadId: a, limit: 10 })
      expect(result.items).toMatchObject([{ link: 'matched', target: { threadId: b }, source: { threadId: a } }])
      expect(result.agentActivity).toMatchObject([
        { kind: 'communication', category: 'final', triggersTurn: false, agentThreadId: child },
        { kind: 'started', agentThreadId: child },
      ])
      expect((await current.codex.pull(now)).gaps).toBe(1)
      expect((await old.service.delegations({ threadId: a, limit: 10 })).items).toEqual([])
      expect((await current.service.delegations({ threadId: fork, limit: 10 })).items).toEqual([])
    } finally { f.index.close() }
  })
})

describe('acktest Jenkins collection', () => {
  const base = 'http://ci-acktest.fshows.com:8888/jenkins/'
  const job = 'storemate-channel'
  const remote = `git@fshows-cn-hangzhou.devops.aliyuncs.com:codeup/storemate/${job}.git`
  const local = `codeup.aliyun.com/fshows/storemate/${job}`
  const revision = 'a'.repeat(40)
  const instance = { id: 'acktest', name: '测试环境', environment: 'test', url: base, allowHttp: true,
    enabled: true, discovery: 'local-repositories' }
  const parameter = '<net.uaznia.lukanus.hudson.plugins.gitparameter.GitParameterDefinition plugin="git-parameter@440.v1">' +
    '<name>BRANCH</name><defaultValue>main</defaultValue></net.uaznia.lukanus.hudson.plugins.gitparameter.GitParameterDefinition>'
  const configXml = (origin: string, extra = '') => `<project><properties><hudson.model.ParametersDefinitionProperty>
    <parameterDefinitions>${parameter}${extra}</parameterDefinitions></hudson.model.ParametersDefinitionProperty></properties>
    <scm class="hudson.plugins.git.GitSCM" plugin="git@5"><userRemoteConfigs><hudson.plugins.git.UserRemoteConfig>
    <url>${origin}</url></hudson.plugins.git.UserRemoteConfig></userRemoteConfigs></scm></project>`
  const build = (number: number, building = false, includeBranch = true) => ({ number, timestamp: now + number,
    duration: building ? 0 : 120, building, queueId: number + 100,
    result: building ? null : number === 2 ? 'FAILURE' : 'SUCCESS',
    actions: [{ causes: [{ userId: 'ci-reader', userName: 'must-not-store' }] }, {
      remoteUrls: [remote], lastBuiltRevision: { SHA1: revision, branch: [{ name: 'refs/remotes/origin/main' }] },
    }, ...(includeBranch ? [{ parameters: [{ name: 'BRANCH', value: 'origin/main' }] }] : [])] })

  it('does not discover repositories or ask for credentials for disabled, unapproved or ambiguous connections', async () => {
    const f = fixture()
    const journal = f.open()
    const discovery = vi.fn(async () => [{ scm: local, hasCommit: async () => true }])
    const credentials = vi.fn(() => ({ user: 'fake', token: 'fixture' }))
    const net = vi.fn<typeof fetch>()
    for (const instances of [[{ ...instance, enabled: false }], [{ ...instance, allowHttp: false }],
      [{ ...instance, url: base + 'other/' }], [{ ...instance, url: base.replace('8888', '9999') }],
      [{ ...instance, id: 'production' }], [{ ...instance, environment: 'production' }], [instance, instance]]) {
      const adapter = new JenkinsCollection(journal, { instances }, f.signal, credentials, net, [], discovery)
      expect(adapter.enabled()).toBe(false)
      await adapter.check()
      await adapter.pull(now, true)
    }
    expect(discovery).not.toHaveBeenCalled()
    expect(credentials).not.toHaveBeenCalled()
    expect(net).not.toHaveBeenCalled()
  })

  it('uses an opted-in simulated controller once and never follows a redirect', async () => {
    const f = fixture()
    const journal = f.open()
    const net = vi.fn<typeof fetch>(async (input, options) => {
      expect(String(input)).toBe(`${base}job/${job}/config.xml`)
      expect(options?.redirect).toBe('error')
      return new Response(null, { status: 302, headers: { location: 'https://external.invalid/login' } })
    })
    const adapter = new JenkinsCollection(journal, { instances: [instance] }, f.signal,
      () => ({ user: 'reader', token: 'fixture' }), net, [],
      async () => [{ scm: local, hasCommit: async () => true }])
    await expect(adapter.pull(now, true)).rejects.toThrow('HTTP 302')
    expect(net).toHaveBeenCalledTimes(1)
    expect(adapter.scopes(now)).toEqual([])
    expect(journal.waterline()).toBe(0)
  })

  it('verifies a Codeup alias with a local SHA and keeps build, push, deployment, tests and readiness distinct', async () => {
    const f = fixture()
    const journal = f.open()
    let origins = [local, 'github.com/my-account/personal']
    let origin = remote
    let extra = ''
    let phase = 0
    let forbidden = false
    let at = now
    const hasCommit = vi.fn(async (sha: string) => sha === revision)
    const net = vi.fn<typeof fetch>(async (input, options) => {
      const url = new URL(String(input))
      const path = url.pathname
      const tree = url.searchParams.get('tree') ?? ''
      expect(url.origin).toBe(new URL(base).origin)
      expect(path).toMatch(new RegExp(`^/jenkins/job/${job}/`))
      expect(options).toMatchObject({ method: 'GET', redirect: 'error' })
      if (forbidden) return new Response(null, { status: 403 })
      if (path.endsWith('/config.xml')) return new Response(configXml(origin, extra))
      if (path.endsWith('/logText/progressiveText')) {
        if (path.includes('/2/')) return new Response('BUILD FAILED\npassword=must-not-store\n', { headers: { 'X-Text-Size': '50' } })
        const body = phase ? `推送: registry.example/storemate/channel:80
80: digest: sha256:${'b'.repeat(64)} size: 10
+ kubectl --context acktest -n default apply -f generated.yml
deployment.apps/channel configured
service/channel unchanged
channel-old 1/1 Running 0 1m
channel-new 0/1 ContainerCreating 0 1s
secret=must-not-store
` : '+ docker push registry.example/storemate/channel:80\n'
        return new Response(body, { headers: { 'X-Text-Size': phase ? '660' : '300',
          ...(phase === 0 && { 'X-More-Data': 'true' }) } })
      }
      if (tree.startsWith('changeSet')) {
        return response({ changeSet: { items: [{ commitId: revision, affectedPaths: ['internal/must-not-store'], msg: 'must-not-store' }] } })
      }
      expect(tree.includes('parameters[name,value]')).toBe(!extra)
      expect(tree).toContain('{0,20}')
      return response({ nextBuildNumber: phase > 1 ? 4 : 3,
        builds: [...(phase > 1 ? [build(3, false, !extra)] : []), build(2, phase === 0, !extra), build(1, phase === 0, !extra)] })
    })
    const adapter = new JenkinsCollection(journal, { instances: [instance] }, f.signal, () => ({ user: 'reader', token: 'fixture' }),
      net, [], async () => origins.map(scm => ({ scm, hasCommit })))
    const collection = new Collection(journal, { jenkins: adapter, codex: new CodexCollection(journal, [], f.signal) },
      f.signal, () => ({ state: 'unavailable' }), () => at)
    const read = () => collection.records({ ...query, source: 'jenkins', normalized: true, instance: 'acktest', sourceEnvironment: 'test' })
    hasCommit.mockResolvedValue(false)
    await collection.run('pull', 'jenkins')
    expect(read().items).toEqual([])
    hasCommit.mockResolvedValue(true)
    await collection.run('pull', 'jenkins')
    expect(hasCommit).toHaveBeenCalledWith(revision)
    const running = read().items.find(row => row.build === 1)!
    expect(running.normalized).toMatchObject({ kind: 'build', result: 'running', requestedBranch: 'origin/main',
      triggerAccounts: ['ci-reader'], branch: 'main', checkoutBranches: ['main'], commit: revision, sourceEnvironment: 'test' })
    const after = journal.waterline()
    expect(adapter.linkedBuilds(`https://other.invalid/jenkins/job/${job}/1/ ${base}job/${job}/1/`, at)).toEqual([
      { instance: 'acktest', sourceEnvironment: 'test', job, build: 1, url: `${base}job/${job}/1/` },
    ])
    phase = 1
    at += minute
    await collection.run('pull', 'jenkins')
    const complete = read().items.find(row => row.build === 1)!
    expect(complete.id).toBe(running.id)
    expect(complete.normalized).toMatchObject({ result: 'SUCCESS', test: 'unknown', changes: { commits: [revision], paths: 1 },
      deployment: { environment: 'test', namespace: 'default', pushedImage: 'registry.example/storemate/channel:80',
        digest: 'sha256:' + 'b'.repeat(64), state: 'submitted', readiness: 'unknown',
        deployment: { name: 'channel', operation: 'configured' }, offset: 660 } })
    expect(complete.detail?.deployment).not.toHaveProperty('image')
    expect(read().items.find(row => row.build === 2)?.normalized).toMatchObject({ result: 'FAILURE', deployment: { failureStage: 'build' } })
    const incremental = collection.records({ ...query, source: 'jenkins', after, sourceEnvironment: 'test', group: job })
    expect(new Set(incremental.items.map(row => row.build))).toEqual(new Set([1, 2]))
    expect(incremental.nextAfter).toBe(journal.waterline())
    expect(collection.records({ ...query, source: 'jenkins', after, sourceEnvironment: 'production' }).items).toEqual([])
    expect(JSON.stringify(read())).not.toContain('must-not-store')
    const stable = journal.waterline()
    const scopeRevision = read().scopeRevision
    await collection.run('pull', 'jenkins')
    expect(journal.waterline()).toBe(stable)

    phase = 2
    extra = '<hudson.model.PasswordParameterDefinition><name>TOKEN</name></hudson.model.PasswordParameterDefinition>'
    at += minute
    await collection.run('pull', 'jenkins')
    expect(read().items.find(row => row.build === 3)?.detail?.requestedBranch).toBeUndefined()
    origin = 'git@fshows-cn-hangzhou.devops.aliyuncs.com:codeup/storemate/unrelated.git'
    await collection.run('pull', 'jenkins')
    expect(read().items).toEqual([])
    expect(adapter.linkedBuilds(`${base}job/${job}/1/`, at)).toEqual([])
    expect(read().scopeRevision).not.toBe(scopeRevision)
    origin = remote
    await collection.run('pull', 'jenkins')
    expect(read().scopeRevision).toBe(scopeRevision)
    expect(read().items.length).toBe(3)
    origins = ['github.com/my-account/personal']
    await collection.run('pull', 'jenkins')
    expect(read().items).toEqual([])
    origins = [local]
    await collection.run('pull', 'jenkins')
    forbidden = true
    await collection.run('pull', 'jenkins')
    expect(read().items).toEqual([])
    expect(collection.view().sources.find(source => source.source === 'jenkins')).toMatchObject({ blocked: true, count: 0 })
  })

  it('shares background limits across five busy Jobs and keeps live checks on schedule', async () => {
    const f = fixture()
    let journal = f.open()
    const jobs = [job, 'storemate-agent-gateway', 'storemate-consumer', 'storemate-ai-billing-service', 'storemate-data-batch']
    const source = (name: string) => remote.replace(job + '.git', name + '.git')
    const repositories = jobs.map(name => ({
      scm: `fshows-cn-hangzhou.devops.aliyuncs.com/codeup/storemate/${name}`, hasCommit: async () => false,
    }))
    let last = 3
    let running = true
    let failHistory = true
    type Request = { job: string; kind: 'head' | 'pending' | 'history' | 'runningLog' | 'terminalLog' | 'changes' }
    const requests: Request[] = []
    const net = vi.fn<typeof fetch>(async input => {
      const url = new URL(String(input))
      const name = url.pathname.split('/')[3]!
      expect(jobs).toContain(name)
      if (url.pathname.endsWith('/config.xml')) return new Response(configXml(source(name)))
      const number = Number(url.pathname.split('/')[4])
      const tree = url.searchParams.get('tree') ?? ''
      if (url.pathname.endsWith('progressiveText')) {
        requests.push({ job: name, kind: number === 1 && running ? 'runningLog' : 'terminalLog' })
        return new Response('tail prefix\ndeployment.apps/channel configured\n', {
          headers: { 'X-Text-Size': '120000', ...(number === 1 && running && { 'X-More-Data': 'true' }) },
        })
      }
      if (tree.startsWith('changeSet')) {
        requests.push({ job: name, kind: 'changes' })
        return response({ changeSet: { items: [] } })
      }
      const row = (id: number) => {
        const value = build(id, running && id === 1)
        value.actions[1]!.remoteUrls = [source(name)]
        return value
      }
      if (number) { requests.push({ job: name, kind: 'pending' }); return response(row(number)) }
      const [, start, end] = /\{(\d+),(\d+)\}$/.exec(tree)!
      requests.push({ job: name, kind: Number(start) ? 'history' : 'head' })
      if (Number(start) && failHistory) { failHistory = false; return new Response(null, { status: 503 }) }
      return response({ nextBuildNumber: last + 1, builds: Array.from({ length: last }, (_, index) => last - index)
        .slice(Number(start), Number(end)).map(row) })
    })
    const make = () => new JenkinsCollection(journal, { instances: [instance] }, f.signal,
      () => ({ user: 'reader', token: 'fixture' }), net, [], async () => repositories)
    let adapter = make()
    const limits = { history: 2, runningLog: 2, terminalLog: 4, changes: 2 } as const
    const seenRunningLogs = new Set<string>()
    const seenHistory = new Set<string>()
    let peak = 0
    let peakHead = 0
    const inspect = () => {
      let total = 0
      for (const [kind, limit] of Object.entries(limits)) {
        const matching = requests.filter(item => item.kind === kind)
        expect(matching.length, kind).toBeLessThanOrEqual(limit)
        total += matching.length
      }
      peak = Math.max(total, peak)
      peakHead = Math.max(requests.filter(item => item.kind === 'head').length, peakHead)
      for (const entry of requests) {
        if (entry.kind === 'runningLog') seenRunningLogs.add(entry.job)
        if (entry.kind === 'history') seenHistory.add(entry.job)
      }
    }

    await adapter.pull(now, false)
    inspect()
    last = 46
    for (let round = 1; round < 128; round++) {
      requests.length = 0
      if (round === 6) running = false
      const at = now + round * 30_000
      const report = await adapter.pull(at, false)
      if (round === 1) expect(report).toContain('1 background reads deferred')
      if (round <= 6) {
        expect(requests.filter(item => item.kind === 'head')).toHaveLength(5)
        expect(requests.filter(item => item.kind === 'pending')).toHaveLength(5)
        const firstBackground = requests.findIndex(item => item.kind === 'history' || item.kind.endsWith('Log'))
        expect(firstBackground).toBeGreaterThan(requests.findLastIndex(item => item.kind === 'pending'))
      }
      if (round >= 7 && round <= 9) expect(requests.some(item => item.kind === 'head')).toBe(false)
      if (round === 1) {
        inspect()
        f.close(journal)
        journal = f.open()
        adapter = make()
        // Repeated manual pulls and a restart share the already-consumed window.
        await adapter.pull(at, true)
        await adapter.pull(at, true)
        expect(requests.filter(item => item.kind === 'pending')).toHaveLength(15)
      }
      inspect()
    }
    expect(peak).toBe(10)
    expect(peakHead).toBe(15)
    expect(seenRunningLogs.size).toBe(5)
    expect(seenHistory.size).toBe(5)
    const records = journal.records({ jenkins: adapter.account }, [], { offset: 0, limit: 250 }).items
    expect(records).toHaveLength(5 * last)
    expect(records.every(row => row.detail?.logComplete && row.detail?.changes && row.detail?.state !== 'running')).toBe(true)
  }, 15_000)

  it('resumes bounded batch backfill and pending builds across restart and eventually drains evidence', async () => {
    const f = fixture()
    let journal = f.open()
    let last = 3
    let logs = 0
    let maxLogs = 0
    let pendingReads = 0
    const net = vi.fn<typeof fetch>(async input => {
      const url = new URL(String(input))
      const tree = url.searchParams.get('tree') ?? ''
      if (url.pathname.endsWith('/config.xml')) return new Response(configXml(remote))
      if (url.pathname.endsWith('/logText/progressiveText')) {
        logs++
        return new Response('deployment.apps/channel unchanged\n', { headers: { 'X-Text-Size': '35' } })
      }
      if (tree.startsWith('changeSet')) return response({ changeSet: { items: [] } })
      if (/\/1\/api\/json$/.test(url.pathname)) { pendingReads++; return response(build(1)) }
      const [, start, end] = /\{(\d+),(\d+)\}$/.exec(tree) ?? []
      expect(Number(end) - Number(start)).toBe(20)
      return response({ nextBuildNumber: last + 1, builds: Array.from({ length: last }, (_, i) => last - i)
        .slice(Number(start), Number(end)).map(number => build(number, last === 3 && number === 1)) })
    })
    const make = () => new JenkinsCollection(journal, { instances: [instance] }, f.signal, () => ({ user: 'reader', token: 'fixture' }),
      net, [], async () => [{ scm: `fshows-cn-hangzhou.devops.aliyuncs.com/codeup/storemate/${job}`, hasCommit: async () => false }])
    let adapter = make()
    const account = adapter.account
    const pull = async (at: number) => { logs = 0; await adapter.pull(at, true); maxLogs = Math.max(logs, maxLogs) }
    await pull(now)
    last = 98
    await pull(now + minute)
    f.close(journal)
    journal = f.open()
    adapter = make()
    expect(adapter.account).toBe(account)
    expect(adapter.scopes(now + minute)).toEqual([])
    last = 101
    for (let round = 2; round < 60; round++) await pull(now + round * minute)
    const result = journal.records({ jenkins: adapter.account }, [], { offset: 0, limit: 200 }).items
    expect(result).toHaveLength(101)
    expect(pendingReads).toBe(1)
    expect(maxLogs).toBeLessThanOrEqual(3)
    expect(result.every(row => row.detail?.logComplete && row.detail?.changes && row.detail?.state !== 'running')).toBe(true)
    const stable = journal.waterline()
    await pull(now + 60 * minute)
    expect(journal.waterline()).toBe(stable)
    expect(logs).toBe(0)
  })
})

describe('follow consumption shadow', () => {
  it('only notifies committed new versions and reads fixed authorized pages', () => {
    const f = fixture()
    const journal = f.open()
    let enabled = true
    const ding = new DingTalkCollection(journal, { cli: 'fake', profile }, vi.fn(), f.signal, () => enabled)
    const service = new Collection(journal, { dingtalk: ding, codex: new CodexCollection(journal, [], f.signal),
      jenkins: new JenkinsCollection(journal, undefined, f.signal) }, f.signal, () => ({ state: 'unavailable' }))
    const wake = vi.fn()
    const stop = service.subscribeDingTalk(wake)
    const record = { id: 'm1', group: 'chat', kind: 'message', at: now, text: 'hello' }
    journal.store.atomic(() => {
      journal.put('dingtalk', ding.account, record)
      expect(wake).not.toHaveBeenCalled()
      expect(() => journal.store.atomic(() => {
        journal.put('dingtalk', ding.account, { ...record, id: 'rollback' })
        throw Error('rollback')
      })).toThrow()
    })
    expect(wake).toHaveBeenCalledTimes(1)
    expect(journal.put('dingtalk', ding.account, record)).toBe(false)
    const first = service.dingTalkAccess()!
    expect(journal.put('dingtalk', ding.account, { ...record, detail: { mention: true } })).toBe(false)
    journal.put('dingtalk', 'other-account', { ...record, id: 'private' })
    expect(wake).toHaveBeenCalledTimes(2)
    const page = service.readDingTalkEvidencePage(first, 'chat', 0, first.waterline, 1)
    expect(page.items.map(item => item.id)).toEqual(['m1'])
    expect(page.more).toBe(false)
    const second = service.dingTalkAccess()!
    expect(service.readDingTalkEvidencePage(second, 'chat', page.through, second.waterline).items).toHaveLength(1)
    enabled = false
    expect(() => service.readDingTalkEvidencePage(second, 'chat', 0, second.waterline)).toThrow()
    enabled = true
    expect(() => service.readDingTalkEvidencePage(second, 'chat', 0, second.waterline)).toThrow()
    stop()
  })
})

it('recovers independent shadow progress with Push off and after restart', async () => {
  const { FollowConsumer } = await import('../src/app/follow-consumer.ts')
  const { MatterMemory } = await import('../src/app/matter-memory.ts')
  const f = fixture()
  let journal = f.open()
  let consumer: InstanceType<typeof FollowConsumer> | undefined
  const setup = () => {
    const ding = new DingTalkCollection(journal, { cli: 'fake', profile }, vi.fn(), f.signal, () => true)
    const collection = new Collection(journal, { dingtalk: ding, codex: new CodexCollection(journal, [], f.signal),
      jenkins: new JenkinsCollection(journal, undefined, f.signal) }, f.signal, () => ({ state: 'unavailable' }))
    return { ding, collection }
  }
  try {
    const memory = new MatterMemory(journal.store)
    memory.observe('e1', { source: 'DingTalk', at: new Date(now).toISOString(), group: 'chat', reference: 'm1', content: '项目事项' })
    memory.save({ evidence_id: 'e1', title: '项目事项', background: '', progress: '等反馈', next: '', action: 'wait', reason: '' })
    let { ding, collection } = setup()
    for (let i = 0; i < 201; i++) journal.put('dingtalk', ding.account, { id: key('chat','m'+i), group: 'chat', kind: 'message', at: now,
      text: '待核对 '+i, detail: { message: 'm'+i, sender: 'someone' } })
    consumer = new FollowConsumer(journal, collection, () => false, () => true, false, () => now)
    const save = journal.save.bind(journal)
    let failed = false
    const fault = vi.spyOn(journal, 'save').mockImplementation((name, value) => {
      if (!failed && name.startsWith('follow-consumer-v1:') && typeof value === 'object' && value && 'lastSeq' in value) {
        failed = true
        throw Error('injected checkpoint failure')
      }
      save(name, value)
    })
    consumer.start()
    await vi.waitFor(() => expect(consumer!.view().errors).toBe(1))
    expect(consumer.view().scopes[0]?.total).toBe(0)
    expect(journal.store.db.prepare('SELECT count(*) AS count FROM follow_consumption').get()?.count).toBe(0)
    fault.mockRestore()
    await vi.waitFor(() => expect(consumer!.view().scopes[0]?.total).toBe(201), { timeout: 3000 })
    expect(consumer.view().scopes[0]).toMatchObject({ deferred: 201, versions: 201 })
    consumer.stop()
    f.close(journal)
    journal = f.open()
    ;({ ding, collection } = setup())
    journal.put('dingtalk', ding.account, { id: key('chat','m0'), group: 'chat', kind: 'message', at: now,
      text: '回执', detail: { message: 'm0', channels: ['receipt'] } })
    consumer = new FollowConsumer(journal, collection, () => false, () => true, false, () => now)
    consumer.start()
    await vi.waitFor(() => expect(consumer!.view().scopes[0]).toMatchObject({ total: 201, deferred: 200, versions: 202 }))
    expect(consumer.view().push).toBe(0)
  } finally { consumer?.stop() }
})

it('wakes on a committed Push, revisits late business admission, and hides revoked scopes', async () => {
  const { FollowConsumer } = await import('../src/app/follow-consumer.ts')
  const { MatterMemory } = await import('../src/app/matter-memory.ts')
  const { openWorks } = await import('../src/app/attribution.ts')
  const f = fixture()
  const journal = f.open()
  let allowed = true
  const ding = new DingTalkCollection(journal, { cli: 'fake', profile }, vi.fn(), f.signal, () => allowed)
  const collection = new Collection(journal, { dingtalk: ding, codex: new CodexCollection(journal, [], f.signal),
    jenkins: new JenkinsCollection(journal, undefined, f.signal) }, f.signal, () => ({ state: 'unavailable' }))
  const memory = new MatterMemory(journal.store)
  const at = new Date(now).toISOString()
  const consumer = new FollowConsumer(journal, collection, () => false, () => true, true, () => now)
  try {
    consumer.start()
    memory.observe('e1', { source: 'DingTalk', at, group: 'chat', reference: 'start', content: '项目事项' })
    memory.save({ evidence_id: 'e1', title: '项目事项', background: '', progress: '等待反馈', next: '', action: 'wait', reason: '' })
    await vi.waitFor(() => expect(consumer.view().scopes).toHaveLength(1))
    await vi.waitFor(() => expect(consumer.view().lastSuccess).toBe(now))
    const record = { id: key('chat', 'm1'), group: 'chat', kind: 'message', at: now, text: '权限已经开通',
      detail: { message: 'm1', sender: 'someone' } }
    journal.store.atomic(() => {
      journal.put('dingtalk', ding.account, record)
      journal.put('dingtalk', ding.account, { ...record, detail: { ...record.detail, mention: true } })
    })
    await vi.waitFor(() => expect(consumer.view().scopes[0]).toMatchObject({ total: 1, deferred: 1 }))
    expect(consumer.view()).toMatchObject({ push: 2, merged: 1 })
    const id = key('dingtalk', 'chat', 'm1')
    journal.store.triggers.save({ id, source: 'dingtalk', actor: { source: 'dingtalk', id: 'someone' }, human: true, addressed: 'direct',
      threads: [{ source: 'dingtalk', id: 'm1' }], at, text: record.text,
      meta: { conversationId: 'chat', messageId: 'm1', senderId: 'someone', threadRootId: 'm1' } })
    journal.store.triggers.saveDisposition(id, { fanout: [], at })
    await vi.waitFor(() => expect(consumer.view().scopes[0]).toMatchObject({ pending: 1, deferred: 0 }))
    const work = openWorks(journal.store, now)[0]!
    const evidence = [{ id, at, from: 'other' as const, text: record.text }]
    consumer.observe(work, now, evidence, evidence)
    await vi.waitFor(() => expect(consumer.view().scopes[0]?.actual).toMatchObject({ old: 1, actual: 1, actualMissing: 0 }))
    allowed = false
    expect(consumer.view().scopes).toEqual([])
    allowed = true
    consumer.refresh()
    await vi.waitFor(() => expect(consumer.view().scopes[0]).toMatchObject({ pending: 1, total: 1 }))
    memory.observe('e2', { source: 'DingTalk', at, group: 'chat', reference: 'other', content: '导出功能回归' })
    memory.save({ evidence_id: 'e2', title: '导出功能回归', background: '', progress: '等待结果', next: '', action: 'wait', reason: '' })
    await vi.waitFor(() => expect(consumer.view().scopes).toHaveLength(2))
    await vi.waitFor(() => expect(consumer.view().scopes.map(scope => scope.total)).toEqual([1, 1]))
    const matter = memory.list()[0]!
    expect(memory.dismiss(matter.id, matter.at)).toBe(true)
    await vi.waitFor(() => expect(consumer.view().scopes).toHaveLength(1))
    const remaining = memory.list().find(item => item.id !== matter.id)!
    expect(memory.dismiss(remaining.id, remaining.at)).toBe(true)
    await vi.waitFor(() => expect(consumer.view().scopes).toEqual([]))
  } finally { consumer.stop() }
})

describe('formal DingTalk consumers', () => {
  it('preserves business cursors across setup and unrelated source changes', () => {
    const f = fixture(), journal = f.open()
    let ready = true
    const ding = new DingTalkCollection(journal, { cli: 'fake', profile }, vi.fn(), f.signal, () => ready)
    const make = (roots: string[]) => new Collection(journal, { dingtalk: ding, codex: new CodexCollection(journal, roots, f.signal),
      jenkins: new JenkinsCollection(journal, undefined, f.signal) }, f.signal, () => ({ state: 'unavailable' }), Date.now, true, () => ready)
    const first = make([]).dingTalkAccess()!
    ready = false
    const restarted = make([process.cwd()])
    expect(restarted.dingTalkAccess()).toBeUndefined()
    ready = true
    expect(restarted.dingTalkAccess()?.generation).toBe(first.generation)
  })
  it('reads connection increment pages including unsubscribed conversations, with a fixed upper boundary and permission generation', async () => {
    const f = fixture(), journal = f.open()
    let enabled = true
    const ding = new DingTalkCollection(journal, { cli: 'fake', profile }, vi.fn(), f.signal, () => enabled)
    const collection = new Collection(journal, { dingtalk: ding, codex: new CodexCollection(journal, [], f.signal),
      jenkins: new JenkinsCollection(journal, undefined, f.signal) }, f.signal, () => ({ state: 'unavailable' }))
    for (const group of ['unsubscribed','working']) journal.put('dingtalk', ding.account, { id: key(group,'1'),
      group, kind: 'message', at: now, text: 'first', detail: { message: '1', sender: 'someone' } })
    journal.put('dingtalk', 'different-account', { id: key('private','1'), group: 'private', kind: 'message', at: now, text: 'private' })
    const scope = (await collection.assessmentAccess('dingtalk'))!
    const rows = await collection.normalizedChanges('dingtalk', scope, 0, scope.waterline)
    const exact = await collection.normalizedAtMany('dingtalk', scope, [...rows.items.map(m => m.seq), scope.waterline])
    expect([...exact.values()]).toEqual(rows.items)
    expect(rows.items.map(m => m.conversationId)).toEqual(['unsubscribed', 'working'])
    const access = collection.dingTalkAccess()!
    const first = collection.readDingTalkChangesPage(access, 0, access.waterline, 1)
    expect(first.items.map(item => item.record?.group)).toEqual(['unsubscribed'])
    expect(first.more).toBe(true)
    journal.put('dingtalk', ding.account, { id: key('late','1'), group: 'late', kind: 'message', at: now, text: 'later' })
    const second = collection.readDingTalkChangesPage(access, first.through, access.waterline, 1)
    expect(second.items.map(item => item.record?.group)).toEqual(['working'])
    expect(second.through).toBe(access.waterline)
    enabled = false
    expect(() => collection.readDingTalkChangesPage(access,0,access.waterline)).toThrow()
    enabled = true
    expect(() => collection.readDingTalkChangesPage(access,0,access.waterline)).toThrow()
  })

  it('persists trusted admissions, upgrades a late mention once, and never sends raw historical text to Intake', async () => {
    const { DiscoveryConsumer } = await import('../src/app/discovery-consumer.ts')
    const { receiveDingTalk } = await import('../src/sources/dingtalk.ts')
    const f = fixture(), journal = f.open()
    const ding = new DingTalkCollection(journal, { cli: 'fake', profile }, vi.fn(), f.signal, () => true)
    const collection = new Collection(journal, { dingtalk: ding, codex: new CodexCollection(journal, [], f.signal),
      jenkins: new JenkinsCollection(journal, undefined, f.signal) }, f.signal, () => ({ state: 'unavailable' }))
    const receive = vi.fn((message: import('../src/sources/dingtalk.ts').DingTalkMessage) => receiveDingTalk({
      scope: {}, getTrigger: id => journal.store.triggers.get(id), getReference: id => journal.store.triggers.get(id),
      receive: trigger => { journal.store.triggers.save(trigger); journal.store.triggers.saveDisposition(trigger.id,
        { fanout: [], at: trigger.at, ...(trigger.addressed ? {} : { recordedOnly: true }) }); return 'stored' },
      confirmMention: id => { const trigger = journal.store.triggers.get(id)!; journal.store.triggers.save({ ...trigger, addressed: 'mention' }); return true },
    }, message))
    const judge = vi.fn(async () => ({ decisions: [] }))
    const consumer = new DiscoveryConsumer(journal, collection, 'live', { paused: () => false, receive, judge }, false, () => now)
    const event = { conversationId: 'new-group', messageId: 'm1', senderId: 'someone', human: true as const,
      text: '结算导出失败', at: new Date(now).toISOString() }
    try {
      journal.put('dingtalk', ding.account, { id: key('new-group','historical'), group: 'new-group', kind: 'message', at: now,
        text: '执行历史操作', detail: { message: 'historical', sender: 'someone' } })
      ding.live({ conversation_id:event.conversationId,message_id:event.messageId,sender_open_dingtalk_id:event.senderId,
        create_time:now,content:event.text }, 'all-group')
      expect(consumer.admit(event, false)).toBe(true)
      consumer.start()
      await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(1))
      expect(journal.store.triggers.get(key('dingtalk','new-group','historical'))).toBeUndefined()
      ding.live({ conversation_id:event.conversationId,message_id:event.messageId,sender_open_dingtalk_id:event.senderId,
        create_time:now,content:event.text }, 'at-me')
      consumer.admit({ ...event, addressed:'mention' }, false)
      await vi.waitFor(() => expect(journal.store.triggers.get(key('dingtalk','new-group','m1'))?.addressed).toBe('mention'))
      consumer.admit(event, false)
      await vi.waitFor(() => expect(consumer.view().counts).toEqual(expect.arrayContaining([{ state:'intake',count:1 }])))
      expect(receive).toHaveBeenCalledTimes(2)
      expect(judge).not.toHaveBeenCalled()
    } finally { consumer.stop() }
  })

  it('confirms the oldest 201 eligible versions in exact batches and does not reconfirm after restart', async () => {
    const { FollowConsumer } = await import('../src/app/follow-consumer.ts')
    const { MatterMemory } = await import('../src/app/matter-memory.ts')
    const { openWorks, recordAttribution } = await import('../src/app/attribution.ts')
    const f = fixture(), journal = f.open()
    const ding = new DingTalkCollection(journal, { cli:'fake',profile }, vi.fn(),f.signal,()=>true)
    const collection = new Collection(journal,{ dingtalk:ding,codex:new CodexCollection(journal,[],f.signal),
      jenkins:new JenkinsCollection(journal,undefined,f.signal) },f.signal,()=>({state:'unavailable'}))
    const memory = new MatterMemory(journal.store)
    const at = new Date(now).toISOString()
    const id = memory.applyFollowup(undefined,{ title:'结算事项',progress:'待确认',next:'等结果',action:'wait' },
      [{ evidenceId:'seed',source:'DingTalk',group:'room',reference:'seed',at,content:'结算项目' }])!
    const work = openWorks(journal.store,now).find(work=>work.id===id)!
    const expected = []
    for (let i=0;i<201;i++) {
      const messageId='m'+i, triggerId=key('dingtalk','room',messageId), body='结果待确认 '+i
      const trigger = { id:triggerId,source:'dingtalk',actor:{source:'dingtalk',id:'someone'},human:true,
        at,text:body,threads:[],meta:{ conversationId:'room',messageId,senderId:'someone',threadRootId:messageId } }
      journal.store.triggers.save(trigger)
      journal.store.triggers.saveDisposition(triggerId,{fanout:[],at,recordedOnly:true})
      recordAttribution(journal.store,trigger,{work,via:'judgment',candidates:[]},at)
      journal.put('dingtalk',ding.account,{id:key('room',messageId),group:'room',kind:'message',at:now,text:body,
        detail:{message:messageId,sender:'someone'}})
      expected.push(triggerId)
    }
    let consumer = new FollowConsumer(journal,collection,()=>false,()=>true,false,()=>now,true)
    try {
      consumer.start()
      const current = () => openWorks(journal.store,now).find(work=>work.id===id)!
      await vi.waitFor(()=>expect(consumer.liveBatch(current())?.evidence.length).toBe(30))
      for (let offset=0;offset<201;offset+=30) {
        const batch=consumer.liveBatch(current())!
        expect(batch.evidence.map(item=>item.id).sort()).toEqual(expected.slice(offset,offset+30).sort())
        expect(batch.more).toBe(offset+30<201)
        expect(batch.valid()).toBe(true)
        journal.store.atomic(()=>batch.confirm({kind:'record',constraints:[],unresolved:[]}))
      }
      expect(consumer.liveBatch(current())?.evidence).toEqual([])
      expect(consumer.view().scopes[0]).toMatchObject({confirmed:201,pending:0})
      consumer.stop()
      consumer=new FollowConsumer(journal,collection,()=>false,()=>true,false,()=>now,true)
      consumer.start()
      await vi.waitFor(()=>expect(consumer.liveBatch(current())?.evidence).toEqual([]))
    } finally { consumer.stop() }
  })
})

it('isolates a slow or failed ordinary-group batch from explicit Intake, and records a distinct high-relevance matter', async () => {
  const { DiscoveryConsumer } = await import('../src/app/discovery-consumer.ts')
  const { FollowConsumer } = await import('../src/app/follow-consumer.ts')
  const { MatterMemory } = await import('../src/app/matter-memory.ts')
  const { receiveDingTalk } = await import('../src/sources/dingtalk.ts')
  const f=fixture(), journal=f.open()
  let clock=now
  const ding=new DingTalkCollection(journal,{cli:'fake',profile},vi.fn(),f.signal,()=>true)
  const collection=new Collection(journal,{dingtalk:ding,codex:new CodexCollection(journal,[],f.signal),
    jenkins:new JenkinsCollection(journal,undefined,f.signal)},f.signal,()=>({state:'listening'}))
  const receive=vi.fn((message:import('../src/sources/dingtalk.ts').DingTalkMessage)=>receiveDingTalk({
    scope:{},getTrigger:id=>journal.store.triggers.get(id),getReference:id=>journal.store.triggers.get(id),
    receive:trigger=>{journal.store.triggers.save(trigger);journal.store.triggers.saveDisposition(trigger.id,
      {fanout:[],at:trigger.at,...(trigger.addressed?{}:{recordedOnly:true})});return 'stored'},
    confirmMention:()=>false,
  },message))
  let rejectFirst!: (reason: Error)=>void
  const first=new Promise<import('../src/app/discovery-review.ts').DiscoveryReview>((_resolve,reject)=>{rejectFirst=reject})
  const judge=vi.fn(async (input:object)=>{
    const messages=(input as {messages:{message_id:string;text:string}[]}).messages
    if (messages.some(item=>item.message_id==='bad')) return first
    return {decisions:messages.map(item=>({message_id:item.message_id,kind:'matter' as const,
      title:item.text.includes('结算报表')?'结算报表问题':'退款报表问题',progress:item.text,next:'等修复结果',reason:'负责的报表项目有阻塞'}))}
  })
  const consumer=new DiscoveryConsumer(journal,collection,'live',{paused:()=>false,receive,judge},true,()=>clock,
    {matterEnabled:true,projects:()=>['退款报表','结算报表']})
  const follow=new FollowConsumer(journal,collection,()=>false,()=>true,true,()=>clock,true)
  const admit=(group:string,messageId:string,body:string,addressed?:'direct')=>{
    const at=new Date(clock).toISOString()
    ding.live({conversation_id:group,message_id:messageId,sender_open_dingtalk_id:'someone',create_time:clock,content:body},
      addressed?'all-direct':'all-group')
    consumer.admit({conversationId:group,messageId,senderId:'someone',human:true,text:body,at,...(addressed&&{addressed})},false)
  }
  try {
    consumer.start();follow.start()
    admit('bad-room','bad','其他项目失败等待处理')
    admit('unsubscribed','good','退款报表导出失败，明早要对账')
    await vi.waitFor(()=>expect(consumer.view().counts).toContainEqual({state:'candidate',count:2}))
    clock+=120001
    // Push unrelated collection change to wake the due candidates.
    journal.put('dingtalk',ding.account,{id:key('other','wake'),group:'other',kind:'message',at:clock,text:'wake',
      detail:{message:'wake',sender:'someone'}})
    await vi.waitFor(()=>expect(judge).toHaveBeenCalledTimes(1))
    admit('direct-room','explicit','请核对配置','direct')
    await vi.waitFor(()=>expect(journal.store.triggers.get(key('dingtalk','direct-room','explicit'))?.addressed).toBe('direct'))
    rejectFirst(new Error('simulated model timeout'))
    await vi.waitFor(()=>expect(new MatterMemory(journal.store).list()).toHaveLength(1))
    expect(new MatterMemory(journal.store).list()[0]?.sources[0]).toMatchObject({group:'unsubscribed',reference:'good'})
    await vi.waitFor(()=>expect(follow.view().scopes.some(scope=>scope.group==='unsubscribed')).toBe(true))
    expect(consumer.view().errors).toBe(1)
    expect(journal.store.tickets.open()).toEqual([])
    expect(consumer.view().recent.find(row=>row.message==='bad')).toMatchObject({state:'candidate',failures:1})
    admit('unsubscribed','another-topic','另外，结算报表需要新增对账列')
    await vi.waitFor(()=>expect(consumer.view().counts).toContainEqual({state:'candidate',count:2}))
    clock+=120001
    journal.put('dingtalk',ding.account,{id:key('other','wake2'),group:'other',kind:'message',at:clock,text:'wake',
      detail:{message:'wake2',sender:'someone'}})
    await vi.waitFor(()=>expect(new MatterMemory(journal.store).list().map(item=>item.title).sort()).toEqual(['退款报表问题','结算报表问题'].sort()))
    await vi.waitFor(()=>expect(follow.view().scopes.filter(scope=>scope.group==='unsubscribed')).toHaveLength(2))
    expect(journal.store.tickets.open()).toEqual([])
  } finally { consumer.stop();follow.stop();rejectFirst(new Error('fixture stopped')) }
})

it('reconciles an unapplied trusted discovery admission by native ID on rollback, without replaying it twice', async () => {
  const { DiscoveryConsumer } = await import('../src/app/discovery-consumer.ts')
  const f=fixture(),journal=f.open()
  const ding=new DingTalkCollection(journal,{cli:'fake',profile},vi.fn(),f.signal,()=>true)
  const collection=new Collection(journal,{dingtalk:ding,codex:new CodexCollection(journal,[],f.signal),
    jenkins:new JenkinsCollection(journal,undefined,f.signal)},f.signal,()=>({state:'listening'}))
  const receive=vi.fn(()=> 'stored' as const), judge=vi.fn(async()=>({decisions:[]}))
  const message={conversationId:'room',messageId:'pending',senderId:'someone',human:true as const,
    addressed:'direct' as const,text:'请核对配置',at:new Date(now).toISOString()}
  ding.live({conversation_id:'room',message_id:'pending',sender_open_dingtalk_id:'someone',create_time:now,content:message.text},'all-direct')
  const live=new DiscoveryConsumer(journal,collection,'live',{paused:()=>false,receive,judge},false,()=>now)
  live.admit(message,false)
  live.stop()
  let rollback=new DiscoveryConsumer(journal,collection,'legacy',{paused:()=>false,receive,judge},false,()=>now)
  try {
    rollback.start()
    await vi.waitFor(()=>expect(receive).toHaveBeenCalledTimes(1))
    expect(rollback.view().counts).toContainEqual({state:'rollback-intake',count:1})
    rollback.stop()
    rollback=new DiscoveryConsumer(journal,collection,'legacy',{paused:()=>false,receive,judge},false,()=>now)
    rollback.start()
    await vi.waitFor(()=>expect(rollback.view().counts).toContainEqual({state:'rollback-intake',count:1}))
    expect(receive).toHaveBeenCalledTimes(1)
  } finally { rollback.stop() }
})

it('holds the original legacy boundary across batches, accepts late observed evidence by sequence, and reconciles rollback by ID', async () => {
  const { FollowConsumer }=await import('../src/app/follow-consumer.ts')
  const { MatterMemory }=await import('../src/app/matter-memory.ts')
  const { openWorks,recordAttribution }=await import('../src/app/attribution.ts')
  const { workFollowup }=await import('../src/app/work-followup.ts')
  const f=fixture(),journal=f.open()
  let allowed=true
  const ding=new DingTalkCollection(journal,{cli:'fake',profile},vi.fn(),f.signal,()=>allowed)
  const collection=new Collection(journal,{dingtalk:ding,codex:new CodexCollection(journal,[],f.signal),
    jenkins:new JenkinsCollection(journal,undefined,f.signal)},f.signal,()=>({state:'listening'}))
  const memory=new MatterMemory(journal.store)
  const id=memory.applyFollowup(undefined,{title:'结算事项',progress:'等反馈',next:'等结果',action:'wait'},
    [{evidenceId:'seed-boundary',source:'DingTalk',group:'room',reference:'seed',at:new Date(now-5*minute).toISOString(),content:'结算'}])!
  const current=()=>openWorks(journal.store,now).find(work=>work.id===id)!
  const add=(native:string,at:number)=>{
    const triggerId=key('dingtalk','room',native), body='待确认 '+native
    const trigger={id:triggerId,source:'dingtalk',actor:{source:'dingtalk',id:'someone'},human:true,at:new Date(at).toISOString(),
      text:body,threads:[],meta:{conversationId:'room',messageId:native,senderId:'someone',threadRootId:native}}
    journal.store.triggers.save(trigger);journal.store.triggers.saveDisposition(triggerId,{fanout:[],at:trigger.at,recordedOnly:true})
    recordAttribution(journal.store,trigger,{work:current(),candidates:[],via:'judgment'},trigger.at)
    journal.put('dingtalk',ding.account,{id:key('room',native),group:'room',kind:'message',at,text:body,detail:{message:native,sender:'someone'}})
    return triggerId
  }
  const old=add('old',now-4*minute)
  const expected=Array.from({length:31},(_,i)=>add('new'+i,now-2*minute))
  journal.store.set(workFollowup(id),{through:new Date(now-3*minute).toISOString(),seen:[],day:'',judged:0,acted:0,decisions:[]})
  let consumer=new FollowConsumer(journal,collection,()=>false,()=>true,true,()=>now,true)
  try {
    consumer.start()
    await vi.waitFor(()=>expect(consumer.liveBatch(current())?.evidence.length).toBe(30))
    const first=consumer.liveBatch(current())!
    expect(first.evidence.map(item=>item.id).sort()).toEqual(expected.slice(0,30).sort())
    journal.store.atomic(()=>first.confirm({kind:'record',constraints:[],unresolved:[]}))
    const late=add('late',now-6*minute)
    await vi.waitFor(()=>expect(consumer.liveBatch(current())?.evidence.map(item=>item.id).sort()).toEqual([expected[30],late].sort()))
    expect(consumer.liveBatch(current())?.evidence.some(item=>item.id===old)).toBe(false)
    consumer.stop()
    consumer=new FollowConsumer(journal,collection,()=>false,()=>true,false,()=>now,false)
    consumer.start()
    expect(consumer.needsRecovery(current())).toBe(true)
    await vi.waitFor(()=>expect(consumer.liveBatch(current())?.rollback).toBe(true))
    const rollback=consumer.liveBatch(current())!
    expect(rollback.evidence.map(item=>item.id).sort()).toEqual([expected[30],late].sort())
    journal.store.atomic(()=>rollback.confirm({kind:'record',constraints:[],unresolved:[]}))
    expect(consumer.liveBatch(current())?.evidence).toEqual([])
    expect(consumer.needsRecovery(current())).toBe(false)
    allowed=false
    expect(consumer.view().scopes).toEqual([])
  } finally {consumer.stop()}
})

it('groups interleaved references independently of project hints without exposing unobserved parent IDs', async () => {
  const { discoveryTopics } = await import('../src/app/discovery-consumer.ts')
  expect(discoveryTopics([
    { message_id: 'a', text: '退款报表失败', quote: 'unseen' },
    { message_id: 'b', text: '结算报表异常', quote: 'd' },
    { message_id: 'c', text: '退款报表恢复', quote: 'a' },
    { message_id: 'd', text: '结算报表已更新', quote: 'b' },
    { message_id: 'e', text: '退款报表、结算报表都要复查', quote: 'unseen' },
  ], ['退款报表', '结算报表'])).toEqual({
    references: [['a', 'c', 'e'], ['b', 'd']], topics: [['a', 'c'], ['b', 'd']],
  })
})

it.each(['live','reverse','history'])('keeps a mobile waiting reply proof across group enrichment, %s', async order => {
  const { DiscoveryConsumer } = await import('../src/app/discovery-consumer.ts')
  const { receiveDingTalk } = await import('../src/sources/dingtalk.ts')
  const item = JSON.parse(readFileSync(new URL('./fixtures/mobile-waiting-evidence.json', import.meta.url),'utf8')).signals.at(-1)
  const f = fixture(), journal = f.open()
  const cli: PilotCommand = async () => ({ code:0, stderr:'', stdout: JSON.stringify({identity:{corp_id:'corp',user_id:'me'}}) })
  const ding = new DingTalkCollection(journal, { cli:'fake',profile }, cli,f.signal,()=>true)
  await ding.check()
  const collection = new Collection(journal,{ dingtalk:ding,codex:new CodexCollection(journal,[],f.signal),
    jenkins:new JenkinsCollection(journal,undefined,f.signal) },f.signal,()=>({state:'unavailable'}))
  let clock = now
  const consumer = new DiscoveryConsumer(journal,collection,'live',{ paused:()=>false, receive:vi.fn(), judge:vi.fn() },false,()=>clock)
  const raw = { conversation_id:item.conversationId,message_id:item.messageId,sender_open_dingtalk_id:item.senderId,
    create_time:now,content:item.text,replyToMessageId:item.quotedMessageId }
  const event = { conversationId:item.conversationId,messageId:item.messageId,senderId:item.senderId,
    at:new Date(now).toISOString(),text:item.text,replyToMessageId:item.quotedMessageId,human:true as const }
  const mention = { ...event,addressed:'mention' as const }
  consumer.start()
  try {
    if (order === 'reverse') { ding.live(raw,'all-group'); consumer.admit(event,false) }
    ding.live(raw,'at-me')
    consumer.admit(mention,false)
    receiveDingTalk({scope:{},getTrigger:()=>undefined,getReference:()=>undefined,
      receive:t=>{ journal.store.triggers.save(t); return 'stored' },confirmMention:()=>false},mention)
    const trigger = journal.store.triggers.get(key('dingtalk',item.conversationId,item.messageId))!
    const valid = consumer.guard(trigger,'proof',true)!
    expect(valid()).toBe(true)
    clock += 218
    if (order === 'history') {
      ding.memoryWindow({success:true,paging:{hasMore:false,truncated:false},result:{conversationMessagesList:[{
        openConversationId:item.conversationId,singleChat:false,messages:[{openConversationId:item.conversationId,openMessageId:item.messageId,
          senderOpenDingTalkId:item.senderId,createTime:now,content:item.text,replyToMessageId:item.quotedMessageId}]
      }]}},now-1000,clock)
    } else {
      ding.live(raw,'all-group')
      consumer.admit(event,false)
    }
    expect(collection.readDingTalkLatest(collection.dingTalkAccess()!,item.conversationId,item.messageId)?.detail?.direct).toBe(false)
    expect(valid()).toBe(true)
    expect(consumer.guard(trigger,'proof')!()).toBe(true)
    const permission = vi.spyOn(collection,'canReadDingTalkConversation').mockReturnValue(false)
    expect(valid()).toBe(false)
    expect(consumer.guard(trigger,'proof')!()).toBe(false)
    permission.mockRestore()
    expect(valid()).toBe(true)
    ding.live({...raw,replyToMessageId:'other'},'all-group')
    expect(valid()).toBe(false)
  } finally { consumer.stop() }
})
