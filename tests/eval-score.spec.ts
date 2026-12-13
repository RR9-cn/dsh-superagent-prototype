/** Scoring a replay of the whole system message by message against per-message labels. */
import { expect, it } from 'vitest'
import { key } from '../src/core/index.ts'
import { withLabels, type DingTalkSignal, type EvalCase, type Label } from '../src/app/evals/cases.ts'
import type { ReplayOutcome } from '../src/app/evals/replay.ts'
import { draftLabels, report, scoreAttempts, scoreCase } from '../src/app/evals/score.ts'

/** 10:00 Beijing time. */
const T0 = Date.parse('2026-12-11T02:00:00.000Z')
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString()
const time = (minutes: number) => new Date(T0 + minutes * 60_000 + 8 * 3_600_000).toISOString().slice(11, 19)
const message = (minutes: number, id: string, text: string, sender = 'zhao', operator = false): DingTalkSignal => ({ kind: 'dingtalk', at: at(minutes),
  conversationId: 'chat', messageId: id, senderId: sender, sender: operator ? '我' : '赵工', messageType: 'text', text, operator, addressed: 'direct', seenLive: true })
const trigger = (id: string) => key('dingtalk', 'chat', id)
function kase(labels: Label[]): EvalCase {
  return { id: 'c', title: '案例', from: '', to: '', conversations: ['chat'], codex: [], expect: [], labels, checks: [{ then: 'no_new_chat' }],
    operator: { selfChat: 'self', id: 'me' }, builtAt: '', signals: [
      message(0, 'req', '帮我把导出改成 CSV'),
      message(5, 'more', '文件名也加上日期'),
      message(6, 'mine', '我先看看导出', 'me', true),
      message(8, 'chat', '哈哈'),
      message(9, 'notice', '【SuperAgent】我接了「导出改成 CSV」'),
    ] }
}
/** The system started a ticket on the request, opened a second one on the follow-up, and sent the operator's words to Codex. */
const outcome: Pick<ReplayOutcome, 'events' | 'works' | 'calls'> = { calls: 4, events: [
  { at: at(0), type: 'intake', messageId: 'req', route: 'accept', judged: 'accept', ticketId: 't1' },
  { at: at(0), type: 'ticket', ticketId: 't1', title: '导出改成 CSV', messageId: 'req' },
  { at: at(0), type: 'codex_start', ticketId: 't1', chat: null, newChat: true },
  { at: at(5), type: 'intake', messageId: 'more', route: 'accept', judged: 'accept', ticketId: 't2' },
  { at: at(5), type: 'ticket', ticketId: 't2', title: '文件名加日期', messageId: 'more' },
  { at: at(5), type: 'codex_start', ticketId: 't2', chat: null, newChat: true },
  { at: at(6), type: 'intake', messageId: 'mine', route: 'attach', judged: 'existing', ticketId: 't1', delivered: true, attributedTo: 't1', via: 'conversation' },
  { at: at(8), type: 'intake', messageId: 'chat', route: 'ignore', judged: 'ignore' },
], works: [
  { kind: 'ticket', id: 't1', title: '导出改成 CSV', messages: ['req', 'mine'], chats: [] },
  { kind: 'ticket', id: 't2', title: '文件名加日期', messages: ['more'], chats: [] },
] }

it('scores each field a confirmed label names, marks severe errors, and leaves drafts and notices unscored', () => {
  const labels: Label[] = [
    { when: time(0), category: 'request', action: 'ticket', work: '导出', status: 'confirmed' },
    { when: time(5), category: 'followup', action: 'existing', work: '导出', status: 'confirmed' },
    { when: time(6), category: 'operator_out', action: 'existing', work: '导出', delivered: false, status: 'confirmed' },
    { when: time(8), category: 'chatter', action: 'none', status: 'draft' },
  ]
  const score = scoreCase(kase(labels), outcome)
  expect(score.messages.map(item => [item.messageId, item.status, item.fields, item.severe])).toEqual([
    ['req', 'confirmed', { action: 'pass', work: 'pass' }, []],
    ['more', 'confirmed', { action: 'fail', work: 'fail' }, ['wrong_ticket']],
    ['mine', 'confirmed', { action: 'pass', work: 'pass', delivered: 'fail' }, ['wrong_delivery']],
    ['chat', 'draft', {}, []],
  ])
  expect(score.messages.find(item => item.messageId === 'more')!.actual).toMatchObject({ action: 'ticket', work: 't2', stage: '入口：开工' })
  expect(score.messages.find(item => item.messageId === 'mine')!.actual.stage).toBe('归属：同一会话 → 入口：归到已有的事 → 跟进：没有判断这条')
  expect(score.checks).toEqual([expect.objectContaining({ verdict: 'fail', actual: expect.stringContaining('文件名加日期') })])
  const totals = report([{ id: 'c', score }])
  expect(totals.messages).toEqual({ pass: 1, total: 3, flaky: 0, drafts: 1, unlabeled: 0 })
  expect(totals.fields.action).toEqual({ pass: 2, total: 3 })
  expect(totals.fields.delivered).toEqual({ pass: 0, total: 1 })
  expect(totals.categories).toEqual({ request: { pass: 1, total: 1 }, followup: { pass: 0, total: 1 }, operator_out: { pass: 0, total: 1 } })
  expect(totals.confusion).toEqual({ ticket: { ticket: 1 }, existing: { ticket: 1, existing: 1 } })
  expect(totals.severe.map(item => item.kind)).toEqual(['wrong_ticket', 'wrong_delivery', 'extra_chat'])
})

it('drafts a label for each unlabeled message from what the replay did, naming work as the confirmed labels do', () => {
  const drafts = draftLabels(kase([{ when: time(0), action: 'ticket', work: '导出', status: 'confirmed' }]), outcome)
  expect(drafts).toEqual([
    { when: time(5), action: 'ticket', work: '文件名加日期', delivered: false, step: 'none', status: 'draft', category: 'request' },
    { when: time(6), action: 'existing', work: '导出', delivered: true, step: 'none', status: 'draft', category: 'operator_out' },
    { when: time(8), action: 'none', delivered: false, step: 'none', status: 'draft', category: 'chatter' },
  ])
})

it('reads earlier expectations as confirmed labels on their messages and checks on the whole case', () => {
  const spec = withLabels({ ...kase([]), checks: [], expect: [
    { when: time(0), then: 'start', work: '导出', why: '明确要求' },
    { when: time(5), then: 'same_work', work: '导出' },
    { when: time(5), then: 'delivered' },
    { when: time(6), then: 'not_delivered' },
    { when: time(6), then: 'confirm', confirm: '要不要送？' },
    { then: 'no_new_chat' },
    { then: 'work_count', equals: 1 },
  ] }, kase([]).signals, 'self')
  expect(spec.expect).toEqual([])
  expect(spec.labels).toEqual([
    { when: time(0), action: 'ticket', work: '导出', why: '明确要求', status: 'confirmed', category: 'request' },
    { when: time(5), action: 'existing', work: '导出', delivered: true, status: 'confirmed', category: 'followup' },
    { when: time(6), delivered: false, status: 'confirmed', category: 'operator_out' },
  ])
  expect(spec.checks.map(check => check.then)).toEqual(['no_new_chat', 'work_count'])
})
it('counts a message right over repeated replays only when it was right every time, and keeps a severe error from any replay', () => {
  const labels: Label[] = [
    { when: time(0), action: 'ticket', work: '导出', status: 'confirmed' },
    { when: time(5), action: 'existing', work: '导出', status: 'confirmed' },
  ]
  // A second replay that got the follow-up right: it went with the first ticket.
  const good: typeof outcome = { calls: 3, events: [...outcome.events.slice(0, 3),
    { at: at(5), type: 'intake', messageId: 'more', route: 'attach', judged: 'existing', ticketId: 't1', attributedTo: 't1', via: 'conversation' }],
    works: [{ kind: 'ticket', id: 't1', title: '导出改成 CSV', messages: ['req', 'more'], chats: [] }] }
  const steady = scoreAttempts(kase(labels), [good, good])
  expect(steady.messages.slice(0, 2).map(item => [item.fields, item.stability])).toEqual([
    [{ action: 'pass', work: 'pass' }, { right: 2, of: 2 }], [{ action: 'pass', work: 'pass' }, { right: 2, of: 2 }]])
  const mixed = scoreAttempts(kase(labels), [good, outcome])
  const more = mixed.messages.find(item => item.messageId === 'more')!
  expect([more.fields, more.severe, more.stability]).toEqual([{ action: 'fail', work: 'fail' }, ['wrong_ticket'], { right: 1, of: 2 }])
  // What it shows is the replay that got it wrong.
  expect([more.attempt, more.actual.action]).toEqual([2, 'ticket'])
  expect(steady.messages[1]!.attempt).toBeUndefined()
  expect(mixed.checks[0]!.verdict).toBe('fail')
  expect(report([{ id: 'c', score: mixed }]).messages).toMatchObject({ pass: 1, total: 2, flaky: 1 })
  expect(scoreAttempts(kase(labels), [good])).toEqual(scoreCase(kase(labels), good))
})
it('counts each step against one message: the latest it cites, or the nearest before it when it cites none', () => {
  const labels: Label[] = [
    { when: time(0), step: 'none', status: 'confirmed' },
    { when: time(5), step: 'none', status: 'confirmed' },
    { when: time(6), step: 'none', status: 'confirmed' },
    { when: time(8), step: 'none', status: 'confirmed' },
  ]
  const stepped: typeof outcome = { ...outcome, events: [...outcome.events,
    { at: at(7), type: 'step', workId: 't1', kind: 'ticket', id: 's1', text: '补导出测试', evidence: [trigger('req'), trigger('more')] },
    { at: at(9), type: 'step_end', id: 's1', state: 'sent' },
    { at: at(12), type: 'step', workId: 't1', kind: 'ticket', id: 's2', text: '再看一眼', evidence: [] },
  ] as never }
  const score = scoreCase(kase(labels), stepped)
  expect(score.messages.slice(0, 4).map(item => [item.messageId, item.fields.step, item.actual.sent, item.severe])).toEqual([
    ['req', 'pass', false, []], ['more', 'fail', true, ['wrong_send']], ['mine', 'pass', false, []], ['chat', 'fail', false, []]])
})
it('names work by the first message filed with it, so an unfiled first message fails alone', () => {
  const labels: Label[] = ['req', 'more', 'mine'].map((_, index) => ({ when: time([0, 5, 6][index]!), work: '导出', status: 'confirmed' as const }))
  const late: typeof outcome = { calls: 2, events: [
    { at: at(0), type: 'intake', messageId: 'req', route: 'ignore', judged: 'ignore' },
    { at: at(5), type: 'intake', messageId: 'more', route: 'matter', judged: 'matter', matterId: 'm1' },
  ], works: [{ kind: 'matter', id: 'm1', title: '导出', messages: ['more', 'mine'], chats: [] }] }
  expect(scoreCase(kase(labels), late).messages.slice(0, 3).map(item => [item.messageId, item.fields.work])).toEqual([
    ['req', 'fail'], ['more', 'pass'], ['mine', 'pass']])
})
