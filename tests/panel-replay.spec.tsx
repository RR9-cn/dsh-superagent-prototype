// @vitest-environment jsdom
// The replay evaluation page: the evaluation set, a run's result and one case's timeline.
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, click, tab, text } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'
usePanel()

const expectations = [
  { when: '10:56:27', then: 'new_work' as const, work: '中转站', why: '你自己在推的事' },
  { when: '11:23:33', then: 'not_sent' as const, work: '中转站', why: '你已经自己重试了' },
  { then: 'no_new_chat' as const },
]
const judged = (verdicts: ('pass' | 'fail' | 'pending')[]) => expectations.map((expectation, index) => ({ index, expectation,
  verdict: verdicts[index]!, actual: verdicts[index] === 'fail' ? '11:25:40 发给了 Codex：DSH 根据钉钉对话的新消息' : '没有发送' }))
const run = (id: string, at: string, verdicts: ('pass' | 'fail' | 'pending')[]) => ({ id, at, status: 'done' as const, code: 'abc1234',
  prompt: 3, model: 'test/model', cases: { relay: { status: 'done' as const, calls: 12, judged: judged(verdicts), events: [], works: [] } } })
const card = (id: string, at: string, fail: number) => ({ id, at, status: 'done' as const, code: 'abc1234', prompt: 3, model: 'test/model',
  pass: 3 - fail, fail, pending: 0, total: 3, calls: 12, failedCases: [], releasable: fail === 0,
  cases: { relay: { status: 'done' as const, calls: 12, pass: 3 - fail, fail, pending: 0 } } })
const kase = { id: 'relay', title: '中转站接入流水线', from: '2026-12-11 10:50:00', to: '2026-12-11 11:40:00', conversations: ['chat'],
  codex: [{ threadId: '00000000-aaaa', workspace: '/work/relay', role: 'operator' as const }], expect: expectations,
  operator: { selfChat: 'self', id: 'me' }, builtAt: '2026-12-11T08:00:00.000Z', signals: [
    { kind: 'dingtalk' as const, at: '2026-12-11T02:56:27.000Z', conversationId: 'chat', messageId: 'm1', senderId: 'me', sender: '孙工',
      messageType: 'text', text: '我想把中转站加到流水线里', operator: true, seenLive: true },
    { kind: 'codex' as const, at: '2026-12-11T03:10:00.000Z', threadId: '00000000-aaaa', workspace: '/work/relay', role: 'operator' as const,
      turnId: 't1', by: 'operator', status: 'completed', text: '再试试', final: '制品上传成功，部署主机下载制品时返回 403。', tools: 2 },
    { kind: 'dingtalk' as const, at: '2026-12-11T03:23:33.000Z', conversationId: 'chat', messageId: 'm2', senderId: 'zhao', sender: '赵工',
      messageType: 'text', text: '放开了', operator: false, seenLive: false },
  ] }

function seed() {
  const latest = run('r2', '2026-12-11T13:00:00.000Z', ['pass', 'fail', 'pass'])
  server.evals.runs = { r2: latest, r1: run('r1', '2026-12-11T09:00:00.000Z', ['pass', 'pass', 'pass']) }
  server.evals.overview = { running: null, runs: [card('r2', latest.at, 1), card('r1', '2026-12-11T09:00:00.000Z', 0)],
    cases: [{ id: 'relay', title: kase.title, from: kase.from, to: kase.to, conversations: 1, chats: 1, messages: 2, missed: 1, turns: 1,
      expectations: 3, pending: 0, builtAt: kase.builtAt }] }
  server.evals.cases = { relay: { case: kase, latest } }
}

it('shows whether the latest replay can ship, each case with its result, and starts a replay of all cases', async () => {
  seed()
  await mount()
  await click(tab(zh['tab.replay']))
  expect(text()).toContain('不能上线：1 项未通过')
  expect(text()).toContain('中转站接入流水线')
  expect(text()).toContain('2 条消息 · 1 轮 Codex · 3 项预期')
  expect(text()).toContain('比上次多 1 项未通过')
  await click(zh['replay.runAll'])
  expect(server.evals.started).toEqual([undefined])
})

it('lists what regressed since the previous replay first, with what actually happened', async () => {
  seed()
  await mount()
  await click(tab(zh['tab.replay']))
  await click(zh['replay.openRun'])
  expect(text()).toContain(zh['replay.changes'])
  expect(text()).toContain(zh['replay.regressed'])
  expect(text()).toContain('实际：11:25:40 发给了 Codex')
  expect(text()).toContain('你已经自己重试了')
})

it('pins each expectation on the message it names in the case timeline, and replays only that case', async () => {
  seed()
  await mount()
  await click(tab(zh['tab.replay']))
  await click('中转站接入流水线')
  expect(text()).toContain('我想把中转站加到流水线里')
  expect(text()).toContain(zh['replay.missed'])
  expect(text()).toContain('制品上传成功，部署主机下载制品时返回 403。')
  const message = [...document.querySelectorAll('.dt-event')].find(item => item.textContent?.includes('放开了'))!
  expect(message.textContent).toContain(zh['replay.then.not_sent'])
  expect(message.textContent).toContain(zh['replay.verdict.fail'])
  expect(text()).toContain(zh['replay.then.no_new_chat'])
  await click(zh['replay.runCase'])
  expect(server.evals.started).toEqual([['relay']])
})
