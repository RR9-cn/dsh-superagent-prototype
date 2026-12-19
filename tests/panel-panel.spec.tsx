// @vitest-environment jsdom
// Panel search, glossary, route persistence, and host-down fallback.
import { act } from 'react'
import { expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, settle, all, click, type, text, field, find } from './fixtures/panel.tsx'
import { server, found } from './fixtures/panel-server.ts'

usePanel()
it('states why a filtered search result has no Thread instead of opening an empty one', async () => {
  server.search = { items: [found('e9', '2026-09-20T00:00:00Z', { source: 'github', actor: { source: 'github', id: 'someone' },
    preview: 'issue text', threads: ['github:7'],
    filtered: 'source_disabled' })], threads: [] }
  await mount()
  await type(field<HTMLInputElement>(zh.searchLabel), 'issue')
  await act(async () => { field<HTMLInputElement>(zh.searchLabel).closest('form')!.requestSubmit() }); await settle()
  expect(text()).toContain('被来源过滤：来源已停用')
  expect(all('.dt-search-results button').some(button => button.textContent === 'issue text')).toBe(false)
})

it('opens a search result older than the newest page around its Trigger', async () => {
  server.search = { items: [found('e1', '2026-09-20T00:00:00Z')], threads: [] }
  await mount()
  await type(field<HTMLInputElement>(zh.searchLabel), 'message')
  await act(async () => { field<HTMLInputElement>(zh.searchLabel).closest('form')!.requestSubmit() }); await settle()
  expect(text()).toContain('找到 0 个工单、0 个线程、1 条触发')
  await click(all('.dt-search-results button').find(button => button.textContent === 'message e1')!)
  expect(server.requests.some(request => request.path.includes('around=e1'))).toBe(true)
  expect(document.querySelector('.dt-highlight')?.textContent).toContain('message e1')
})

it('explains what can be searched when nothing matches', async () => {
  await mount()
  await type(field<HTMLInputElement>(zh.searchLabel), 'nothing')
  await act(async () => { field<HTMLInputElement>(zh.searchLabel).closest('form')!.requestSubmit() }); await settle()
  expect(text()).toContain('没有找到。可以输入触发文字')
})

it('returns to the exact page after a remount of the main panel', async () => {
  await mount()
  await click('修复回归')
  await remount()
  expect(document.querySelector('.dt-page-title h2')?.textContent).toBe('修复回归')
})

it('shows domain terms in the interface language only and lists both languages in the (?) glossary', async () => {
  await mount(en)
  expect(all('[role="tab"]').map(tab => tab.textContent)).toEqual(['Home', 'Work', 'Messages', 'Collection', 'Replay', 'Settings'])
  await click('Glossary')
  const dialog = document.querySelector('[role="dialog"]')!
  const row = [...dialog.querySelectorAll('tr')].find(item => item.textContent?.startsWith('Ticket'))!
  expect([...row.querySelectorAll('td')].map(cell => cell.textContent)).toEqual(['Ticket', '工单', 'An authorized unit of work'])
  expect(dialog.textContent).toContain('Accept 接单')
  // Terms are grouped the way the tabs follow the flow, after the roles that act in it.
  expect([...dialog.querySelectorAll('th.dt-glossary-group')].map(cell => cell.textContent)).toEqual(['Roles', 'Source', 'Trigger', 'Eval',
    'Work'])
  expect([...dialog.querySelectorAll('tr')].find(item => item.textContent?.startsWith('Main Session'))!.textContent).toContain('prompts call it the orchestrator')
})

it('says dsh-superagent is not answering when its routes are gone, as while it restarts', async () => {
  server.down = true
  await mount()
  expect(text()).toContain(zh.hostNotRunning)
  expect(text()).not.toContain('404')
})

it('closes search results on Escape and on a click outside the search', async () => {
  await mount()
  const search = field<HTMLInputElement>(zh.searchLabel)
  const submit = async () => { await type(search,
    'nothing'); await act(async () => { search.closest('form')!.requestSubmit() }); await settle() }
  await submit()
  expect(document.querySelector('.dt-search-results')).not.toBeNull()
  await act(async () => { search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  expect(document.querySelector('.dt-search-results')).toBeNull()
  await submit()
  await act(async () => { document.querySelector('main')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
  expect(document.querySelector('.dt-search-results')).toBeNull()
})

it('shows the answer to the latest search only', async () => {
  server.search = { items: [found('e1', '2026-09-20T00:00:00Z', { preview: 'old message' }), found('e2', '2026-09-21T00:00:00Z',
    { preview: 'new message' })], threads: [] }
  let release = () => {}
  server.searching = async query => { if (query === 'old') await new Promise<void>(resolve => { release = resolve }) }
  await mount()
  const search = field<HTMLInputElement>(zh.searchLabel)
  for (const query of ['old', 'new']) { await type(search,
    query); await act(async () => { search.closest('form')!.requestSubmit() }); await settle() }
  expect(all('.dt-search-results .dt-row-title').map(title => title.textContent)).toEqual(['new message'])
  await act(async () => { release() }); await settle()
  expect(all('.dt-search-results .dt-row-title').map(title => title.textContent)).toEqual(['new message'])
})


it('shows local collection facts and keeps connection checks and readback separate', async () => {
  const now = server.collection.now
  const pending = { source: 'dingtalk' as const, state: 'attention' as const, listener: 'listening' as const,
    busy: undefined, check: undefined, history: { state: 'attention' as const, at: now, detail: 'History timed out' },
    next: now + 300_000, last: now, blocked: false, count: 17, recovered: 2, volume: [17], gaps: 1,
    periods: [{ from: now - 300_000, to: now }],
    strip: [{ from: now - 1_800_000, to: now, state: 'gap' as const }] }
  server.collection.sources = [pending, { ...pending, source: 'jenkins', state: 'disabled',
    listener: undefined, history: undefined, count: 0, recovered: 0, volume: undefined, gaps: 0, periods: [] }]
  await mount()
  await click(zh['tab.collection'])
  expect(text()).toContain('History timed out')
  expect(text()).toContain('未启用')
  expect(document.querySelector('.dt-collection-volume i')?.getAttribute('title')).toContain('17')
  await click(zh['collection.source.codex'])
  expect(text()).toContain(zh['collection.codex.legacy'])
  await click(zh['collection.source.superagent'])
  expect(text()).toContain(zh['collection.consumerReconcile'])
  await click(zh['collection.source.jenkins'])
  expect(text()).toContain(zh['collection.consumerDisabled'])
  await click(zh['collection.source.dingtalk'])
  expect(document.querySelector('.dt-collection-summary')?.textContent).toContain('17')
  await click(zh['collection.check'])
  expect(server.requests).toContainEqual({ path: 'collection/check', method: 'POST', body: {} })
  expect(text()).toContain('History timed out')
  await click(zh['collection.readback'])
  expect(server.requests).toContainEqual({ path: 'collection/readback', method: 'POST', body: { source: 'dingtalk' } })
  server.collectionRecords = { more: false, unsupported: 1, items: [{
    id: 'record', source: 'dingtalk', seq: 1, added: now, at: now, kind: 'message', group: 'room',
    partial: false, recovered: false, text: 'source text', normalized: {
      ref: { source: 'dingtalk', connection: 'connection', id: 'record' }, kind: 'message', conversationId: 'room',
      seq: 1, observedAt: now, occurredAt: null, self: true, sentBy: 'superagent', sender: { type: 'unknown' },
      deleted: null, partial: false, parts: [{ type: 'file', ref: 'fixture-file' }],
    },
  }] }
  await click(all('.dt-collection-source')[0]!)
  expect(server.requests.some(request => request.path.startsWith('collection/records?source=dingtalk'))).toBe(true)
  const record = document.querySelector('.dt-collection-records details')
  expect(record?.querySelector('summary')?.textContent).toContain(zh['collection.observedAt'])
  expect(record?.querySelector('p')?.textContent).toContain('fixture-file')
  expect(record?.querySelector('dl')?.textContent).toContain(zh['collection.actor.superagent'])
  await click(zh['collection.logs'] + ' ›')
  await type(field<HTMLSelectElement>(zh['collection.source']), 'dingtalk')
  expect(server.requests.some(request => request.path.startsWith('collection?source=dingtalk'))).toBe(true)
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
  expect(document.querySelector('.dt-collection-drawer')).toBeNull()
  await click(all('.dt-collection-source')[0]!)
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
  expect(document.querySelector('.dt-collection-drawer')).toBeNull()
})

it('shows cumulative discovery dispositions independently of run errors and closes drawers on Escape', async () => {
  const now = server.collection.now
  server.collection.discovery = { mode: 'live', matterEnabled: true, lastDay: { messages: 24, versions: 31 },
    push: 3, scans: 1, errors: 0, lastSuccess: now,
    counts: [{ state: 'matter', count: 7 }, { state: 'existing', count: 11 }, { state: 'route-failed', count: 2 }],
    recent: [{ group: 'room', message: 'msg-failed', record: 'record', seq: 1, state: 'route-failed', owner: null,
      admission: 'group', decision: undefined, failures: 0, retryAt: 0, updated: now }] }
  await mount()
  await click(zh['tab.collection'])
  const metric = (label: string) => all('.dt-collection-metrics > div').find(node => node.querySelector('dt')?.textContent === label)?.querySelector('dd')
  expect(metric(zh['collection.discoveryNewMatter'])?.textContent).toBe('7')
  expect(metric(zh['collection.discoveryExisting'])?.textContent).toBe('11')
  expect(metric(zh['collection.discoveryRouteFailed'])?.textContent).toBe('2')
  expect(metric(zh['collection.discoveryRouteFailed'])?.getAttribute('data-error')).toBe('true')
  await click(zh['collection.trace'] + ' ›')
  expect(document.querySelector('.dt-collection-drawer')?.textContent).toContain('msg-failed')
  await type(field<HTMLInputElement>(zh['collection.traceSearch']), 'missing')
  expect(document.querySelector('.dt-collection-drawer')?.textContent).not.toContain('msg-failed')
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
  expect(document.querySelector('.dt-collection-drawer')).toBeNull()
})

it('separates Codex backlog, current access and historical ranges', async () => {
  const now = server.collection.now
  server.collection.sources = [{ source:'codex', state:'ready', listener:undefined, busy:'pull', check:undefined,
    history:undefined, next:now+15000, last:now, blocked:false, count:1, recovered:0, volume: undefined, gaps:0, periods:[], strip:[],
    codex:{ added:1, issues:1, skipped:2, remaining:3, inaccessible:1, workspaces:1, files:0, affected:1,
      complete:now-30000, latest:now, gaps:2, reasons:['oversized'] } }]
  await mount()
  await click(zh['tab.collection'])
  expect(text()).toContain('1 个会话受影响')
  expect(text()).toContain('正在追赶')
  await click(all('.dt-collection-source')[0]!)
  for (const label of ['上次完整对账','最新入库','追赶中 3 个会话','历史待核对区间 2 段','超长行']) expect(text()).toContain(label)
})

it('loads delegations on demand and shows a same-turn receipt without another execution', async () => {
  const thread = '01234567-1234-7123-8123-000000000001'
  const now = server.collection.now
  server.collection.sources = [{ source: 'codex', delegations: true, state: 'ready', listener: undefined, busy: undefined,
    check: undefined, history: undefined, next: now + 15000, last: now, blocked: false, count: 1, recovered: 0, volume: undefined,
    gaps: 0, periods: [], strip: [] }]
  server.collectionRecords = { more: false, unsupported: 0, items: [{
    id: 'turn', group: thread, source: 'codex', kind: 'turn-started', at: now, added: now, recovered: false, seq: 1,
  }] }
  const target = { threadId: thread, turnId: '01234567-1234-7123-8123-000000000012' }
  const relation = { target, source: null, link: 'received', execution: 'completed', resultReadBySource: null,
    firstResultRead: null, latestObservation: null, observationConflict: false, workId: null, work: null, sourceWork: null,
    evidence: [], at: now } as const
  server.collectionDelegations = { ...server.collectionDelegations, executionTurns: 1, items: [
    { ...relation, id: 'followup', kind: 'followup', sameTurn: true, evidence: ['followup proof'] },
    { ...relation, id: 'create', kind: 'create', sameTurn: false, evidence: ['create proof'] },
  ] }
  await mount()
  await click(zh['tab.collection'])
  await click(all('.dt-collection-source')[0]!)
  expect(server.requests.some(request => request.path.startsWith('collection/delegations'))).toBe(false)
  const record = document.querySelector('.dt-collection-records li > details')!
  await act(async () => {
    record.setAttribute('open', '')
    const title = Array.from(record.querySelectorAll('details > summary'))
      .find(element => element.textContent === zh['collection.delegations.title'])!
    const disclosure = title.parentElement!
    disclosure.setAttribute('open', '')
    disclosure.dispatchEvent(new Event('toggle'))
  })
  await settle()
  expect(server.requests.some(request => request.path === 'collection/delegations?threadId=' + thread)).toBe(true)
  expect(text()).toContain('本次查询涉及 1 个执行轮次')
  const summaries = all('.dt-collection-delegations li > details > summary').map(summary => summary.textContent)
  expect(summaries).toHaveLength(2)
  expect(summaries[0]).toContain(zh['collection.delegations.sameTurn'])
  expect(summaries[0]).not.toContain(zh['collection.delegations.state.completed'])
  expect(summaries[1]).toContain(zh['collection.delegations.state.completed'])
})

it('shows Jenkins source, deployment and readiness as separate panel fields', async () => {
  const now = server.collection.now
  const url = 'http://ci-acktest.fshows.com:8888/jenkins/job/storemate-channel/272/'
  server.collection.sources = [{ source: 'jenkins', state: 'ready', listener: undefined, busy: undefined,
    check: undefined, history: undefined, next: now + 30_000, last: now, blocked: false, count: 1,
    recovered: 0, volume: undefined, gaps: 0, periods: [], strip: [], jenkins: { id: 'acktest', name: '测试 Jenkins', environment: 'test' } }]
  server.collectionRecords = { more: false, unsupported: 0, items: [{
    id: 'build-272', source: 'jenkins', kind: 'build', group: 'storemate-channel', build: 272, at: now, added: now, recovered: false, seq: 1,
    normalized: { ref: { source: 'jenkins', connection: 'test', id: 'build-272' }, kind: 'build',
      job: 'storemate-channel', number: 272, result: 'SUCCESS', seq: 1, observedAt: now, occurredAt: now,
      startedAt: now, partial: false, instance: 'acktest', sourceEnvironment: 'test', test: 'unknown', url,
      deployment: { state: 'submitted', readiness: 'unknown', observedAt: now, offset: 10,
        deployment: { name: 'channel', operation: 'configured' },
        pods: [{ name: 'channel-new', ready: '0/1', state: 'ContainerCreating' }] },
    },
  }] }
  await mount()
  await click(zh['tab.collection'])
  await click(all('.dt-collection-source')[0]!)
  expect(text()).toContain('生产环境未接入')
  const record = document.querySelector<HTMLDetailsElement>('.dt-collection-records details')!
  record.open = true
  expect(record.querySelector('summary')?.textContent).toContain('测试环境 · 构建成功')
  expect(record.textContent).toContain('已提交部署')
  expect(record.textContent).toContain('就绪未确认')
  expect(record.textContent).toContain('channel-new 0/1 ContainerCreating')
  expect(record.textContent).not.toContain('本次部署环境')
  expect(record.querySelector('a')?.getAttribute('href')).toBe(url)
})

it('shows shadow consumption, the authorized scope, backlog, comparisons and message disposition', async () => {
  const now = server.collection.now
  server.collection.consumption = { actions: [], enabled: true, live: false, pushEnabled: false, paused: false, authorized: true,
    push: 0, merged: 0, pull: 2, pullFound: 3, initialRead: 0, lastPush: 0, lastPull: now, errors: 0, lastError: '', lastSuccess: now,
    scopes: [{ work: 'work-id', title: '测试事项', group: 'room', generation: 'g', initial: false, start: now - 1000,
      lastSeq: 5, through: 5, waterline: 6, at: now, versions: 5, maxDelay: 1000, recovered: 1, offset: 0,
      backlog: { count: 1, oldest: now }, confirmed: 0, total: 31, pending: 1, deferred: 1, oldest: now,
      rows: [{ message_id: 'msg', first_seq: 2, latest_seq: 4, event_at: now, state: 'pending', reason: 'candidate',
        trigger_id: 'trigger', updated_at: now, confirmedBatch: undefined, oldCandidate: true, actualInput: true }],
      scan: { raw: 2, selected: 1, oldMissingRecord: 0, oldExcluded: 0, oldDeferred: 0, at: now, waterline: 5, old: 1, shadow: 1, oldOnly: 0, shadowOnly: 0, comparable: true },
      actual: { raw: 2, selected: 1, actualSelectedMissing: 0, oldMissingRecord: 0, oldExcluded: 0, oldDeferred: 0, at: now, waterline: 5, old: 1, shadow: 1, oldOnly: 0, shadowOnly: 0, actual: 1, actualMissing: 0, comparable: true } }] }
  await mount()
  await click(zh['tab.collection'])
  for (const label of ['跟进消费（旁路）', 'Push 关闭', '测试事项', '未读版本 1', '实际研判输入', 'msg', 'candidate']) expect(text()).toContain(label)
  const next = all('button').find(button => button.textContent === zh['collection.next'] && !button.hasAttribute('disabled'))
  expect(next).toBeDefined()
  await click(next!)
  expect(server.requests.some(request => request.path.includes('consumptionOffset=30'))).toBe(true)
})

it('uses the shared metrics grid for live Codex consumption even before the first subscription', async () => {
  server.collection.codexConsumption = {
    mode: 'live', available: true, discovery: 'off', discoveryCounts: [], recent: [],
    subscriptions: 0, threads: 0, candidates: 0, turns: 0, adopted: 0, excluded: 0,
    failed: 0, gaps: 0, unavailable: 0, delegations: 0, last: 0,
  }
  await mount()
  await click(zh['tab.collection'])
  await click(zh['collection.source.codex'])
  expect(text()).toContain(zh['collection.codex.empty'])
  const card = document.querySelector('.dt-collection-consumer-card')!
  expect(card.querySelectorAll(':scope > .dt-collection-metrics dd')).toHaveLength(4)
  expect(card.querySelector('details')?.open).toBe(false)
  expect(card.querySelector('details .dt-collection-metrics')?.textContent).toContain(zh['collection.codex.turns'])
})
