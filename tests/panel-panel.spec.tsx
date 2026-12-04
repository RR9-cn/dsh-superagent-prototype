// @vitest-environment jsdom
// Panel search, glossary, route persistence, and host-down fallback.
import { act } from 'react'
import { expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, settle, all, click, type, text, field, find } from './fixtures/panel.tsx'
import { server, found } from './fixtures/panel-server.ts'

usePanel()
it.each([undefined, 2])('shows only the completed daily Dreaming result (merges: %s)', async merged => {
  const root = 'viking://~/memories/experiences/'
  const keep = { uri: root + 'test_setup.md', digest: 'new', content: 'Configuration from the project root.' }
  const source = { uri: root + 'test setup.md', digest: 'old', content: 'Logs show the resolved configuration file.' }
  server.dreaming = { mode: 'dsh', openViking: true, canStart: true, pack: null, published: null,
    batches: [{ id: 'previous', baseVersion: 0, pack: { id: 'archive', project: 'example', archiveUri: 'legacy-archive',
      evidence: [] }, createdAt: '2026-11-25T08:00:00Z', attempt: 1, model: null, sessionId: 'legacy-session',
    status: 'no_change', observation: 'Legacy archive result' }],
    bulk: { total: 85, queued: 85, existing: 0, skipped: [], unavailable: [], archiveTotal: 25 },
    merges: [{ id: 'historical', keep, source, status: 'verified' }],
    maintenance: { active: false, finishedAt: '2026-11-26T18:05:00.000Z', revised: 13, removed: 0, unresolved: 5,
      merged, nextAt: '2026-11-27T18:00:00.000Z' } }
  await mount()
  await click(zh['tab.dreaming'])
  const result = find(zh['dreaming.dailyResults'], 'h2').closest('section')!
  const date = new Date('2026-11-27T12:00:00Z').toLocaleDateString(undefined, { timeZone: 'UTC' })
  const summary = merged === undefined ? '已核验 13 条修正、0 条删除。' : '已核验 13 条修正、2 组合并、0 条删除。'
  expect([...result.querySelectorAll('p')].map(item => item.textContent)).toEqual([
    `完成日期 ${date}（北京时间）`, summary,
  ])
  expect(result.closest('[role="tabpanel"]')?.querySelector('details, button')).toBeNull()
  expect(server.requests.filter(request => request.path.startsWith('dreaming'))).toEqual([{ method: 'GET', path: 'dreaming' }])
})

it.each([false, true])('shows the Dreaming status until an automatic run completes (active: %s)', async active => {
  server.dreaming = { mode: 'dsh', canStart: true, pack: null, published: null, batches: [], bulk: null,
    maintenance: { active, revised: 0, removed: 0, unresolved: 0, nextAt: undefined } }
  await mount()
  await click(zh['tab.dreaming'])
  const result = find(zh['dreaming.dailyResults'], 'h2').closest('section')!
  expect(result.querySelector('p')?.textContent).toBe(zh[active ? 'dreaming.maintenanceActive' : 'dreaming.maintenanceEmpty'])
})

it('shows event cleanup status and original evidence as read-only results', async () => {
  server.dreaming = { mode: 'dsh', canStart: true, pack: null, published: null, batches: [], bulk: null, events: {
    pending: 0, failed: 0, deferred: 2, cases: 0, experiences: 1, preferences: 0, discard: 0, unresolved: 0,
    migrated: 1, discarded: 0, blocked: 0, waitingForMigration: 0,
    recent: [{ id: 'draft', uri: 'viking://~/memories/events/2026/12/03/compiler.md',
      migration: { status: 'complete', destination: 'viking://~/memories/experiences/event-test.md' },
      decision: { outcome: 'experience', title: '从项目根目录验证', summary: '在原项目范围复测。',
        quote: '原环境复测通过', reason: '可复用的验证步骤' } }],
  } }
  await mount()
  await click(zh['tab.dreaming'])
  const result = find(zh['dreaming.dailyResults'], 'h2').closest('section')!
  expect(result.textContent).toContain('经验 1')
  expect(result.textContent).toContain('后续批次 2')
  expect(result.textContent).toContain('从项目根目录验证')
  expect(result.textContent).toContain('已迁移 1')
  expect(result.querySelector('blockquote')?.textContent).toBe('原环境复测通过')
  expect(result.querySelector('button')).toBeNull()
})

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
  expect(all('[role="tab"]').map(tab => tab.textContent)).toEqual(['Overview', 'Source', 'Trigger', 'Eval', 'Execution', 'Dreaming', 'Settings'])
  await click('Glossary')
  const dialog = document.querySelector('[role="dialog"]')!
  const row = [...dialog.querySelectorAll('tr')].find(item => item.textContent?.startsWith('Ticket'))!
  expect([...row.querySelectorAll('td')].map(cell => cell.textContent)).toEqual(['Ticket', '工单', 'An authorized unit of work'])
  expect(dialog.textContent).toContain('Accept 接单')
  // Terms are grouped the way the tabs follow the flow, after the roles that act in it.
  expect([...dialog.querySelectorAll('th.dt-glossary-group')].map(cell => cell.textContent)).toEqual(['Roles', 'Source', 'Trigger', 'Eval',
    'Execution'])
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
