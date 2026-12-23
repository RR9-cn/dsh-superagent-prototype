import { Collection } from '../src/app/collection/index.ts'
import { CollectionStore } from '../src/app/collection/store.ts'
import { CodexCollection } from '../src/app/collection/codex.ts'
import { DingTalkCollection } from '../src/app/collection/dingtalk.ts'
import { JenkinsCollection } from '../src/app/collection/jenkins.ts'
import { expect, it, vi } from 'vitest'
import { z } from "zod"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { mateAuth, registerHttp } from '../src/app/http.ts'
import { publishMateEndpoint } from '../src/app/mate.ts'
import type { Ticket } from '../src/core/index.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
/** Mount management HTTP routes on a fake web server and return a request helper that includes default panel headers. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1') {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host, port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost, "test-token")
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(([,
      value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('serves a read-only Mate snapshot with open work and successful results', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'mate-http-'))
  const store = new Store(join(directory, 'db.sqlite'))
  const at = '2026-12-02T00:00:00.000Z'
  const ticket: Ticket = { id: 'active', title: 'Export', decisionId: 'd', createdAt: at, updatedAt: at,
    origin: { triggerId: 'message', triggerIds: ['message'] },
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' },
      actor: { source: 'dingtalk', id: 'operator' }, scope: 'Run tests' },
    inputs: [], assignments: [], channels: [], undelivered: [], executionTarget: 'codex' }
  try {
    store.tickets.save(ticket)
    store.tickets.save({ ...ticket, id: 'blocked', assignments: [{ id: 'a', state: 'running', createdAt: at,
      report: { state: 'blocked', summary: 'Waiting for permission', at } }] })
    store.tickets.save({ ...ticket, id: 'completed', ended: { by: 'human', outcome: 'completed', at } })
    store.tickets.save({ ...ticket, id: 'stopped', ended: { by: 'human', outcome: 'stopped', at } })
    store.db.prepare('INSERT INTO codex_ticket_binding (ticket, value) VALUES (?, ?)').run('blocked',
      JSON.stringify({ threadId: '01a23f8d-4d10-7a42-bdf7-e0d6fc49d8ba', workspace: '/tmp/project', state: 'review' }))
    const call = serve({ store })
    expect(await call('GET', 'mate/snapshot')).toEqual({ status: 200, body: {
      tickets: [
        { id: 'blocked', title: 'Export', stage: 'person', action: 'blocked', executionTarget: 'codex', source: 'dingtalk',
          strength: 'explicit', scope: 'Run tests', updatedAt: at, reportAt: at, summary: 'Waiting for permission', codexThreadId: '01a23f8d-4d10-7a42-bdf7-e0d6fc49d8ba' },
        { id: 'active', title: 'Export', stage: 'working', action: 'queued', executionTarget: 'codex', source: 'dingtalk',
          strength: 'explicit', scope: 'Run tests', updatedAt: at, summary: '' },
      ],
      results: [{ id: 'completed', title: 'Export', stage: 'ended', executionTarget: 'codex', source: 'dingtalk',
        strength: 'explicit', scope: 'Run tests', endedAt: at, updatedAt: at, summary: '' }],
      matters: [], mattersMore: 0, staleMatters: [], staleCount: 0, proposals: [],
    } })
    expect(await call('POST', 'mate/matters/dismiss', { items: [{ id: 'missing', at }] })).toEqual({ status: 200, body: { dismissed: [] } })
    expect((await call('POST', 'mate/matters/dismiss', { items: [] })).status).toBe(400)
    expect((await call('GET', 'mate/snapshot', undefined, { origin: 'https://example.invalid' })).status).toBe(403)
    expect((await call('POST', 'mate/snapshot')).status).toBe(404)
  } finally {
    store.close()
    rmSync(directory, { force: true, recursive: true })
  }
})

it('announces the actual Mate endpoint privately and removes it on shutdown', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mate-endpoint-'))
  const path = join(directory, 'mate-endpoint.json')
  try {
    const dispose = publishMateEndpoint(directory, 14567, 'secret')
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 2, port: 14567, token: 'secret' })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    dispose()
    expect(existsSync(path)).toBe(false)
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
})

it('accepts a Mate result only through a validated local management request', async () => {
  const acceptReview = vi.fn()
  const requestPass = vi.fn()
  const call = serve({ engine: { acceptReview }, requestPass })
  const path = 'mate/tickets/work%2Fone/accept-review'
  const reviewed = { updatedAtMs: 1796205600007 }
  expect((await call('POST', path, reviewed, { origin: 'https://example.invalid' })).status).toBe(403)
  expect((await call('POST', path, {})).status).toBe(400)
  expect(acceptReview).not.toHaveBeenCalled()
  expect(await call('POST', path, reviewed)).toEqual({ status: 200, body: { completed: true } })
  expect(acceptReview).toHaveBeenCalledExactlyOnceWith('work/one', reviewed.updatedAtMs, undefined)
  expect(await call('POST', path, { ...reviewed, reason: '人工核对交付范围' })).toEqual({ status: 200, body: { completed: true } })
  expect(acceptReview).toHaveBeenLastCalledWith('work/one', reviewed.updatedAtMs, '人工核对交付范围')
  expect(requestPass).toHaveBeenCalledTimes(2)
})

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const call = serve({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    sources: { instances: () => [{ id: 'feishu' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('feishuNoBot')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  expect(await call('PUT', 'settings/source:feishu', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { setup: { code: 'feishuNoBot', place: 'feishu' } } })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:github', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  expect(saves).toHaveLength(4)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({ status: 200, body: { items: [], next_offset: null } })
  expect(seen).toEqual(['feishu:oc_1:om/root', { filter: { kinds: ['accept', 'reopen'], since: expect.any(String) }, offset: 0, limit: 200 }])
})

it('answers only a same-origin request from the panel on the loopback address', async () => {
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  for (const headers of [{ 'x-orchestrator-request': undefined }, { host: 'evil.example:3082' }, { host: '127.0.0.1:9999' },
    { origin: 'http://evil.example' }, { host: 'localhost:3082', origin: 'http://127.0.0.1:3082' }]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  expect(await post({ host: 'localhost:3082', origin: 'http://localhost:3082' })).toMatchObject({ status: 200 })
  // Management routes require a loopback Web server.
  expect(() => serve({}, '0.0.0.0')).toThrow('Orchestrator management requires a loopback Web server')
})

it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const call = serve({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` } })
  expect(saves).toEqual([])
})

it('requires the local management headers and a valid source for collection actions', async () => {
  const run = vi.fn()
  const view = vi.fn(() => ({ sources: [], logs: { items: [], total: 0 } }))
  const records = vi.fn(() => ({ items: [], more: false }))
  const call = serve({ collection: { run, view, records } })
  expect((await call('POST', 'collection/readback', { source: 'jenkins' }, { origin: 'https://example.invalid' })).status).toBe(403)
  expect((await call('GET', 'collection/records', undefined, { 'x-orchestrator-request': undefined })).status).toBe(403)
  expect((await call('POST', 'collection/check', { source: 'unrecognized' })).status).toBe(400)
  expect(run).not.toHaveBeenCalled()
  expect((await call('POST', 'collection/check', { source: 'jenkins' })).status).toBe(200)
  expect(run).toHaveBeenCalledExactlyOnceWith('check', 'jenkins')
  expect((await call('GET', 'collection?source=dingtalk&offset=5')).status).toBe(200)
  expect(view).toHaveBeenLastCalledWith('dingtalk', 5)
  expect((await call('GET', 'collection?consumptionOffset=30')).status).toBe(200)
  expect(view).toHaveBeenLastCalledWith(undefined, 0)
  expect((await call('GET', 'collection/records?source=jenkins&build=5&after=10&instance=acktest&sourceEnvironment=test')).status).toBe(200)
  expect(records).toHaveBeenLastCalledWith({ source: 'jenkins', build: 5, after: 10, instance: 'acktest', sourceEnvironment: 'test', offset: 0, limit: 20 })
})

it('checks management access and requires exactly one delegation anchor', async () => {
  const delegations = vi.fn(() => ({ items: [], pending: [], agentActivity: [], more: false }))
  const call = serve({ collection: { delegations } })
  const id = '01234567-1234-7123-8123-000000000001'
  const base = 'collection/delegations'
  expect((await call('GET', base + '?workId=work', undefined, { 'x-orchestrator-request': undefined })).status).toBe(403)
  for (const query of ['', '?workId=w&threadId=' + id, '?workId=w&turnId=' + id, '?threadId=bad'])
    expect((await call('GET', base + query)).status).toBe(400)
  expect(delegations).not.toHaveBeenCalled()
  expect((await call('GET', base + '?threadId=' + id + '&direction=incoming')).status).toBe(200)
  expect(delegations).toHaveBeenCalledExactlyOnceWith({ threadId: id, direction: 'incoming', limit: 20 })
  expect((await call('GET', base + '?workId=w&limit=101')).status).toBe(200)
  expect(delegations).toHaveBeenLastCalledWith({ workId: 'w', limit: 100 })
})

it('serves authorized normalized message snapshots and incremental changes with strict query scope', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'collection-http-'))
  const store = new Store(join(directory, 'db.sqlite'))
  try {
    const journal = new CollectionStore(store)
    const signal = new AbortController().signal
    const ding = new DingTalkCollection(journal, { cli: 'fixture', profile: 'corp:actor' }, vi.fn(), signal, () => true)
    const collection = new Collection(journal, { dingtalk: ding, codex: new CodexCollection(journal, [], signal),
      jenkins: new JenkinsCollection(journal, undefined, signal) }, signal, () => ({ state: 'unavailable' }))
    const call = serve({ store, collection })
    const base = 'collection/messages?source=dingtalk&conversationId=room'
    expect((await call('GET', base, undefined, { 'x-orchestrator-request': undefined })).status).toBe(403)
    const at = Date.now()
    const write = (id: string, text: string) => ding.live({ message_id: id, conversation_id: 'room',
      create_time: at, content: text, sender_open_dingtalk_id: 'test-peer' }, 'all-group')
    write('first', 'isolated first message')
    const snapshot = await call('GET', base)
    expect(snapshot).toMatchObject({ status: 200, body: { waterline: 1, items: [{
      kind: 'message', conversationId: 'room', parts: [{ type: 'text', text: 'isolated first message' }],
    }] } })
    write('second', 'isolated second message')
    const changes = 'collection/changes?source=dingtalk&conversationId=room&after=' + encodeURIComponent(String(snapshot.body.changeCursor))
    expect(await call('GET', changes)).toMatchObject({ status: 200, body: { more: false, items: [
      { op: 'upsert', seq: 2, item: { parts: [{ type: 'text', text: 'isolated second message' }] } },
    ] } })
    expect((await call('GET', changes + '&offset=1')).status).toBe(400)
    expect((await call('GET', base + '&replyTo=' + '1'.repeat(32))).status).toBe(400)
    expect(await call('GET', changes.replace('conversationId=room', 'conversationId=other'))).toMatchObject({
      status: 409, body: { code: 'collection_reset_required' },
    })
    const legacy = await call('GET', 'collection/records?source=dingtalk&after=1')
    expect(legacy.body.items).toMatchObject([{ kind: 'message', text: 'isolated second message' }])
    expect(legacy.body.items).not.toMatchObject([{ normalized: expect.anything() }])
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('shares Mate preferences, holds pending steps on change and rejects bypassing the notice',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'mate-level-'))
  const store=new Store(join(directory,'db.sqlite'),undefined,true)
  try {
    const {workStep}=await import('../src/app/work-steps.ts')
    const call=serve({store})
    const at=new Date().toISOString()
    const step={id:'proposal',workId:'one',kind:'ticket' as const,title:'核对',step:'查进度',reason:'有更新',
      proposedAt:at,dueAt:at,state:'announced' as const,evidence:[]}
    store.set(workStep('one'),step)
    expect((await call('POST','mate/initiative',{level:'do'})).status).toBe(400)
    expect((await call('POST','mate/initiative',{level:'ask'})).status).toBe(200)
    expect(store.get(workStep('one'))?.state).toBe('held')
    expect((await call('POST','mate/quiet',{quiet:true})).status).toBe(200)
    expect((await call('GET','mate/snapshot')).body).toMatchObject({quiet:true,initiative:'ask'})
    expect((await call('POST','mate/steps/approve',{workId:'one',stepId:'proposal'})).status).toBe(400)
  }finally{ store.close();rmSync(directory,{recursive:true,force:true}) }
})

it('persists exact trimmed subscription names across restarts and rejects blank entries', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'subscription-'))
  const db = join(directory, 'db.sqlite')
  let store = new Store(db)
  const path = 'assessment/subscription'
  try {
    const call = serve({ store })
    expect((await call('GET', path)).body).toEqual([])
    expect((await call('POST', path, { action: 'add', name: '   ' })).status).toBe(400)
    for (const name of ['  数据组 ', '数据组'])
      expect((await call('POST', path, { action: 'add', name })).body).toEqual(['数据组'])
    store.close()
    store = new Store(db)
    expect((await serve({ store })('GET', path)).body).toEqual(['数据组'])
    expect((await serve({ store })('POST', path, { action: 'remove', name: ' 数据组' })).body).toEqual([])
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('keeps DSH peer authentication for the panel and scopes the rotating Mate token', () => {
  const policy = (path: string, method = 'GET', token?: string) => mateAuth('live', {
    transport: 'http', url: new URL('/orchestrator/api/' + path, 'http://127.0.0.1'),
    method, headers: { 'x-mate-token': token },
  })
  expect(policy('mate/snapshot')).toBe('required')
  expect(policy('mate/snapshot', 'GET', 'previous')).toBe('deny')
  expect(policy('mate/snapshot', 'GET', 'live')).toBe('anonymous')
  expect(policy('tickets/t/stop', 'POST', 'live')).toBe('anonymous')
  expect(policy('tickets/t/retry', 'POST', 'live')).toBe('deny')
  expect(policy('mate/snapshot', 'POST', 'live')).toBe('deny')
  expect(policy('settings', 'GET', 'live')).toBe('deny')
  expect(policy('settings')).toBe('required')
})
