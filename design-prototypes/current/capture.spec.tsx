// @vitest-environment jsdom
// Renders the real DSH panel (src/client) against the panel test fixtures and saves each page's markup to captured.json.
// Not a test of behavior: it only produces input for build.mjs.
import { writeFileSync } from 'node:fs'
import { vi, it } from 'vitest'
import { zh } from '../../src/client/locales.ts'
import { usePanel, mount, remount, click, tab, at } from '../../tests/fixtures/panel.tsx'
import { server, ticketSummary, threadSummary } from '../../tests/fixtures/panel-server.ts'

usePanel()

const page = () => document.querySelector('.dt-page')?.outerHTML ?? ''
const thread = (key: string, title: string, facts: Record<string, { value: string }>, source = 'feishu') =>
  ({ key, source, title, url: undefined, facts })

it('captures the implemented panel pages', async () => {
  // Fixed clock so relative times ("3 小时前") are stable.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-09-23T03:00:00Z'))
  const feishuThread = (title: string) => [thread('feishu:oc_1:om_root', title, { chat: { value: '数据组' } })]

  // One ticket per stage, so every stage mark the panel can show is on screen.
  const t = (id: string, title: string, stage: Parameters<typeof ticketSummary>[1], fields: Parameters<typeof ticketSummary>[0] = {}) =>
    ticketSummary({ id, title, threads: feishuThread(title), updatedAt: '2026-09-23T02:20:00Z', ...fields }, stage)
  server.person = [
    t('p1', '登录页回调是否保留原始 query', { stage: 'person', action: 'answer' }, { note: { text: '旧版 SSO 只回传 state,保留的话要多跳一次', error: false },
      reply: { source: 'feishu', url: 'https://example.test', label: { zh: '飞书消息', en: 'Feishu message' } } }),
    t('p2', '订单导出按月拆分', { stage: 'person', action: 'review' }, { sessionId: 'worker-p2' }),
    t('p3', '同步钉钉成员', { stage: 'person', action: 'blocked' }, { actions: { retry: true, stop: true }, sessionId: 'worker-p3',
      note: { text: '缺少通讯录读取权限 contact:user.base:readonly', error: false } }),
    t('p4', '截图工具兼容性', { stage: 'person', action: 'failed' }, { actions: { retry: true, stop: true }, sessionId: 'worker-p4',
      note: { text: 'LlmError: no adapter registered for provider "provider-a"', error: true } }),
    t('p5', '发布说明 0.2', { stage: 'person', action: 'acceptance_failed' }, { actions: { retry: true, stop: true }, sessionId: 'worker-p5',
      note: { text: '缺少 4 项已合并 PR 的说明', error: true } }),
    t('p6', '数据看板导出', { stage: 'person', action: 'delivery' }, { undelivered: 1, actions: { retry: true, stop: true }, sessionId: 'worker-p6' }),
  ]
  server.tickets.open = [
    ...server.person,
    t('w1', '重建搜索索引', { stage: 'working' }),
    t('w2', '缓存 TTL 调优', { stage: 'working' }),
    t('w3', '夜间 e2e 不稳定', { stage: 'working', action: 'queued' }),
    t('w4', '周五发布 0.2', { stage: 'idle' }),
  ]
  server.threads = [
    threadSummary({ key: 'feishu:oc_1:om_a', title: '登录页回调是否保留原始 query', stage: 'subscribed',
      latest: { actor: { source: 'feishu', id: 'ou_alice', name: { zh: 'Alice', en: 'Alice' } }, preview: '保留 state,其余去掉就行', at: '2026-09-23T02:50:00Z' } as never }),
    threadSummary({ key: 'feishu:oc_1:om_b', title: '导出又超时了', stage: 'evaluating', tickets: [] }),
    threadSummary({ key: 'feishu:oc_1:om_c', title: '中午吃什么', stage: 'dormant', tickets: [] }),
  ]

  const out: Record<string, string> = {}
  await mount()
  out.overview = page()
  await click(tab(zh['tab.execution']))
  out.execution = page()
  at({ page: 'execution', id: 't1' })
  await remount()
  out.ticket = page()
  at({ page: 'overview' })
  await remount()
  await click(tab(zh['tab.trigger']))
  out.trigger = page()
  await click(tab(zh['tab.eval']))
  out.eval = page()
  await click(tab(zh['tab.source']))
  out.source = page()
  await click(tab(zh['tab.settings']))
  out.settings = page()
  // vitest runs with the repository as its root.
  writeFileSync('design-prototypes/current/captured.json', JSON.stringify(out))
  vi.useRealTimers()
})
