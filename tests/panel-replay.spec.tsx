// @vitest-environment jsdom
// The replay evaluation page: the evaluation set, a run's report and one case's timeline with its labels.
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, all, click, tab, text, type } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'
usePanel()

const actual = (action: string, extra: object = {}) => ({ action, delivered: false, sent: false, done: false, stage: '入口：existing', ...extra })
const message = (when: string, id: string, text: string, fields: object, label: object, act: object, severe: string[] = [], extra: object = {}) => ({ ...extra, when, messageId: id,
  sender: '赵工', text, status: 'confirmed', label: { when, status: 'confirmed', ...label }, category: (label as { category?: string }).category,
  actual: act, fields, severe })
const scored = (good: boolean) => ({ messages: [
  message('10:56:27', 'm1', '我想把中转站加到流水线里', { action: 'pass' }, { action: 'matter', category: 'operator_out' }, actual('matter')),
  message('11:23:33', 'm2', '放开了', good ? { action: 'pass', sent: 'pass' } : { action: 'pass', sent: 'fail' },
    { action: 'existing', sent: false, category: 'followup', why: '你已经自己重试了' },
    actual('existing', good ? {} : { sent: true, step: { text: '重试主机部署', end: '已发送' } }), good ? [] : ['wrong_send'], good ? {} : { attempt: 2 }),
], checks: [{ index: 0, expectation: { then: 'no_new_chat' }, verdict: 'pass', actual: '没有多开会话' }] })
const run = (id: string, at: string, good: boolean) => ({ id, at, status: 'done' as const, code: 'abc1234', prompt: 3, model: 'test/model',
  cases: { relay: { status: 'done' as const, calls: 12, judged: [], events: [], works: [], score: scored(good) as never } } })
const card = (id: string, at: string, good: boolean) => ({ id, at, status: 'done' as const, code: 'abc1234', prompt: 3, model: 'test/model',
  messages: { pass: good ? 2 : 1, total: 2, drafts: 1, unlabeled: 0, flaky: 0 }, severe: good ? 0 : 1, checks: { pass: 1, fail: 0, pending: 0 }, extraChats: 0,
  fields: { action: { pass: 2, total: 2 }, work: { pass: 0, total: 0 }, delivered: { pass: 0, total: 0 }, step: { pass: 0, total: 0 },
    sent: { pass: good ? 1 : 0, total: 1 }, done: { pass: 0, total: 0 } },
  categories: { operator_out: { pass: 1, total: 1 }, followup: { pass: good ? 1 : 0, total: 1 } },
  confusion: { matter: { matter: 1 }, existing: { existing: 1 } }, calls: 12, failedCases: [], releasable: good,
  cases: { relay: { status: 'done' as const, calls: 12, pass: good ? 2 : 1, total: 2, drafts: 1, severe: good ? 0 : 1, checksFailed: 0 } } })
const kase = { id: 'relay', title: '中转站接入流水线', from: '2026-12-11 10:50:00', to: '2026-12-11 11:40:00', conversations: ['chat'],
  codex: [{ threadId: '00000000-aaaa', workspace: '/work/relay', role: 'operator' as const }], expect: [], checks: [{ then: 'no_new_chat' as const }],
  labels: [{ when: '10:56:27', action: 'matter' as const, status: 'confirmed' as const }, { when: '11:23:33', action: 'existing' as const, sent: false, status: 'confirmed' as const }],
  operator: { selfChat: 'self', id: 'me' }, builtAt: '2026-12-11T08:00:00.000Z', signals: [
    { kind: 'dingtalk' as const, at: '2026-12-11T02:56:27.000Z', conversationId: 'chat', messageId: 'm1', senderId: 'me', sender: '孙工',
      messageType: 'text', text: '我想把中转站加到流水线里', operator: true, seenLive: true },
    { kind: 'codex' as const, at: '2026-12-11T03:10:00.000Z', threadId: '00000000-aaaa', workspace: '/work/relay', role: 'operator' as const,
      turnId: 't1', by: 'operator', status: 'completed', text: '再试试', final: '制品上传成功，部署主机下载制品时返回 403。', tools: 2 },
    { kind: 'dingtalk' as const, at: '2026-12-11T03:23:33.000Z', conversationId: 'chat', messageId: 'm2', senderId: 'zhao', sender: '赵工',
      messageType: 'text', text: '放开了', operator: false, seenLive: false },
    { kind: 'dingtalk' as const, at: '2026-12-11T03:24:00.000Z', conversationId: 'chat', messageId: 'm3', senderId: 'zhao', sender: '赵工',
      messageType: 'text', text: '好的', operator: false, seenLive: true },
  ] }

function seed() {
  const latest = run('r2', '2026-12-11T13:00:00.000Z', false)
  server.evals.runs = { r2: latest, r1: run('r1', '2026-12-11T09:00:00.000Z', true) }
  server.evals.overview = { running: null, runs: [card('r2', latest.at, false), card('r1', '2026-12-11T09:00:00.000Z', true)],
    cases: [{ id: 'relay', title: kase.title, from: kase.from, to: kase.to, conversations: 1, chats: 1, messages: 3, missed: 1, turns: 1,
      confirmed: 2, drafts: 0, unlabeled: 1, checks: 1, builtAt: kase.builtAt }] }
  server.evals.cases = { relay: { case: kase, latest } }
}

it('shows whether the latest replay can ship, the message score, each case with what is left to label, and starts a replay', async () => {
  seed()
  await mount()
  await click(tab(zh['tab.replay']))
  expect(text()).toContain('不能上线：1 个严重错误，0 项整段检查未通过')
  expect(text()).toContain(`${zh['replay.messagesRight']} 1/2`)
  expect(text()).toContain('3 条消息，已确认标注 2 条')
  expect(text()).toContain('1 条待标注')
  await click('3 次')
  await click(zh['replay.runAll'])
  expect(server.evals.started).toEqual([{ repeat: 3 }])
})

it('reports severe errors, accuracy per result and kind, the action matrix, and messages that got worse with what happened', async () => {
  seed()
  await mount()
  await click(tab(zh['tab.replay']))
  await click(zh['replay.openRun'])
  expect(text()).toContain(zh['replay.severeTitle'])
  expect(text()).toContain(zh['replay.severe.wrong_send'])
  expect(all('.dt-replay-table').length).toBe(3)
  expect(text()).toContain(`${zh['replay.field.sent']}0/10%`)
  expect(text()).toContain(zh['replay.category.followup'])
  expect(text()).toContain(zh['replay.changes'])
  expect(text()).toContain('第 2 次实际：归到已有的事 · 提了步骤：重试主机部署（已发送） · 有步骤发给了 Codex')
  expect(text()).toContain('错在：不发步骤')
  expect(text()).toContain('你已经自己重试了')
})

it('shows each message\'s label against what the system did in the case timeline, and drafts the unlabeled ones', async () => {
  seed()
  await mount()
  await click(tab(zh['tab.replay']))
  await click('中转站接入流水线')
  expect(text()).toContain('我想把中转站加到流水线里')
  expect(text()).toContain(zh['replay.missed'])
  const opened = [...document.querySelectorAll('.dt-event')].find(item => item.textContent?.includes('放开了'))!
  expect(opened.textContent).toContain(zh['replay.verdict.fail'])
  expect(opened.textContent).toContain(zh['replay.severe.wrong_send'])
  expect(text()).toContain(zh['replay.checksTitle'])
  await click('按最近一次回放预填 1 条草稿')
  expect(server.evals.drafted).toEqual(['relay'])
  await click(zh['replay.runCase'])
  expect(server.evals.started).toEqual([{ cases: ['relay'] }])
})
it('labels a message in the case timeline and confirms the drafts', async () => {
  seed()
  server.evals.cases.relay!.case = { ...kase, labels: [...kase.labels, { when: '11:30:00', action: 'none' as const, status: 'draft' as const }] }
  await mount()
  await click(tab(zh['tab.replay']))
  await click('中转站接入流水线')
  const item = () => [...document.querySelectorAll('.dt-event')].find(element => element.textContent?.includes('好的'))!
  await click([...item().querySelectorAll<HTMLElement>('button')].find(button => button.textContent === zh['replay.addLabel'])!)
  const selects = [...item().querySelectorAll<HTMLSelectElement>('.dt-replay-editor select')]
  await type(selects[0]!, 'chatter')
  await type(selects[1]!, 'none')
  await type(item().querySelector('textarea')!, '只是回应')
  await click(zh['replay.saveConfirmed'])
  expect(server.evals.labeled).toEqual([{ id: 'relay', body: { when: '11:24:00', label: { category: 'chatter', action: 'none', why: '只是回应', status: 'confirmed' } } }])
  await click('确认全部 1 条草稿')
  expect(server.evals.confirmed).toEqual(['relay'])
})
