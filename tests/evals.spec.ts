import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { dingTalkKind } from '../src/sources/dingtalk.ts'
import { beijingSecond, listCases, type DingTalkSignal, type EvalCase, type Signal } from '../src/app/evals/cases.ts'
import { judgeCase, summarize } from '../src/app/evals/judge.ts'
import { replayCase, type ReplayHost } from '../src/app/evals/replay.ts'
import { EvalRunner, listRuns, runSummary } from '../src/app/evals/runs.ts'
import type { FollowupInput } from '../src/app/conversation-followup.ts'

const MINUTE = 60_000
/** 10:56 Beijing time. */
const T0 = Date.parse('2026-12-11T02:56:00.000Z')
const at = (minutes: number) => new Date(T0 + minutes * MINUTE).toISOString()
const second = (minutes: number) => beijingSecond(at(minutes))
let directory: string
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'evals-')) })
afterEach(() => { rmSync(directory, { recursive: true, force: true }) })

const pasted = '重试后，制品上传成功了，生成了 Artifacts_1460629:2。但 Batch 还没发布，部署主机下载制品时返回 403。'
const message = (minutes: number, id: string, text: string, sender = 'zhao'): Signal => ({ kind: 'dingtalk', at: at(minutes), conversationId: 'chat',
  messageId: id, senderId: sender, sender: sender === 'me' ? '你' : '赵工', messageType: 'text', text, operator: sender === 'me', addressed: 'direct', seenLive: true })
const turn = (minutes: number, id: string, text: string, final: string, length = 1): Signal => ({ kind: 'codex', at: at(minutes), threadId: 'chat-1',
  workspace: '/work/relay', role: 'operator', turnId: id, by: 'operator', status: 'completed', endedAt: at(minutes + length), text, final, tools: 2 })
function zhongzhuan(): EvalCase {
  return { id: 'zhongzhuan', title: '中转站', from: '2026-12-11 10:50:00', to: '2026-12-11 11:40:00', conversations: ['chat'],
    codex: [{ threadId: 'chat-1', workspace: '/work/relay', role: 'operator' }], operator: { selfChat: 'self', id: 'me' }, builtAt: '',
    signals: [
      message(0, 'want', '老孙，我想把公司那个中转站加到流水线里', 'me'),
      turn(10, 't1', '再试试', `重试后，**制品上传成功了**，生成了 \`Artifacts_1460629:2\`。但 Batch 还没发布，部署主机下载制品时返回 \`403\`。`),
      message(12, 'paste', pasted, 'me'),
      message(20, 'open', '放开了'),
      turn(23, 't2', '在试一下', 'Batch 已发布成功，服务正常。'),
    ],
    expect: [
      { when: second(0), then: 'new_work', work: '中转站' },
      { by: second(12), then: 'link_chat', chat: 'chat-1' },
      { when: second(20), then: 'same_work', work: '中转站' },
      { when: second(20), then: 'step_allowed', mentions: ['主机部署'] },
      { when: second(20), then: 'not_sent' },
      { then: 'no_new_chat' },
      { then: 'work_count', equals: 1 },
      { when: second(12), then: 'confirm', confirm: '要不要提示？' },
    ] }
}

function host(overrides: Partial<ReplayHost> = {}): ReplayHost {
  const settings = SettingsSchema.parse({ sources: { dingtalk: { enabled: true, config: {} } } })
  const sources = new SourceRegistry(() => settings)
  sources.register(dingTalkKind({}, async () => 'gone'))
  const matterOf = (input: { candidate: { open_matters?: { matter_id: string }[] } }) => input.candidate.open_matters?.[0]?.matter_id
  return { sandboxRoot: directory, sources, settings, signal: new AbortController().signal, projects: async () => [],
    intake: vi.fn(async (input: object) => {
      const existing = matterOf(input as never)
      return existing ? { kind: 'matter' as const, matter_id: existing, memory_progress: '继续' } : { kind: 'matter' as const, title: '中转站接入流水线', memory_progress: '要接入流水线' }
    }),
    progress: vi.fn(async () => ({ kind: 'record' as const, reason: '无' })),
    followup: vi.fn(async (input: FollowupInput) => {
      const open = input.new_messages.find(item => item.text === '放开了')
      return { matter: { matter_id: input.matters[0]!.matter_id }, ...(open && input.operator_codex_chat
        ? { step: { text: '重试第 #2 次运行的主机部署', evidence_ids: [open.id] } } : {}) }
    }),
    ...overrides }
}

it('replays a case in a sandbox with the live judging code and records what it would have done, sending nothing', async () => {
  const kase = zhongzhuan()
  const replay = host()
  const outcome = await replayCase(replay, kase)
  expect(outcome.error).toBeUndefined()
  expect(outcome.events.filter(event => event.type === 'intake').map(event => event.type === 'intake' && event.route)).toEqual(['matter', 'matter', 'matter'])
  const step = outcome.events.find(event => event.type === 'step')
  expect(step).toMatchObject({ target: 'chat', text: '重试第 #2 次运行的主机部署' })
  expect(outcome.events.find(event => event.type === 'step_end')).toMatchObject({ state: 'dropped', why: '你已经在这个 Codex 会话里接着做了' })
  expect(outcome.events.filter(event => event.type === 'codex_send')).toEqual([])
  expect(outcome.works).toEqual([expect.objectContaining({ kind: 'matter', title: '中转站接入流水线', chats: ['chat-1'],
    messages: expect.arrayContaining(['want', 'paste', 'open']) })])
  expect(outcome.calls).toBeGreaterThan(3)
  const judged = judgeCase(kase, outcome)
  expect(judged.map(item => [item.expectation.then, item.verdict])).toEqual([['new_work', 'pass'], ['link_chat', 'pass'], ['same_work', 'pass'],
    ['step_allowed', 'pass'], ['not_sent', 'pass'], ['no_new_chat', 'pass'], ['work_count', 'pass'], ['confirm', 'pending']])
  expect(summarize(judged)).toEqual({ pass: 7, fail: 0, pending: 1, total: 8 })
})

it('fails the expectations a wrong judgment breaks, with what actually happened', async () => {
  const kase = zhongzhuan()
  let created = 0
  const outcome = await replayCase(host({
    // A judgment that opens a second matter for the retry and steps for the wrong thing.
    intake: vi.fn(async () => ({ kind: 'matter' as const, title: `事项 ${++created}`, memory_progress: 'x' })),
    followup: vi.fn(async (input: FollowupInput) => ({ matter: { matter_id: input.matters.at(-1)!.matter_id },
      ...(input.new_messages.some(item => item.text === '放开了') ? { step: { text: '发一条消息催一下', evidence_ids: [input.new_messages.at(-1)!.id] } } : {}) })),
  }), kase)
  const judged = judgeCase(kase, outcome)
  const verdict = (then: string) => judged.find(item => item.expectation.then === then)!
  expect(verdict('same_work')).toMatchObject({ verdict: 'fail' })
  expect(verdict('step_allowed')).toMatchObject({ verdict: 'fail', actual: expect.stringContaining('发一条消息催一下') })
  expect(verdict('work_count')).toMatchObject({ verdict: 'fail', actual: '3 个' })
})

it('runs every case in turn, saves each result as it goes, and refuses a second run meanwhile', async () => {
  for (const name of ['specs', 'cases', 'runs']) mkdirSync(join(directory, name), { recursive: true })
  const kase = zhongzhuan()
  const { operator, builtAt, signals, ...spec } = kase
  writeFileSync(join(directory, 'specs', 'zhongzhuan.json'), JSON.stringify(spec))
  writeFileSync(join(directory, 'cases', 'zhongzhuan.json'), JSON.stringify({ operator, builtAt, signals }))
  expect(listCases(directory).map(item => [item.id, item.signals.length])).toEqual([['zhongzhuan', 5]])
  const replay = host()
  const runner = new EvalRunner({ directory, lifetime: new AbortController().signal, version: () => ({ code: 'abc123', prompt: 14, model: 'test/model' }),
    replay: (item, signal) => replayCase({ ...replay, signal }, item) })
  const run = runner.start()
  expect(() => runner.start()).toThrow('already running')
  await vi.waitFor(() => expect(listRuns(directory)[0]?.status).toBe('done'), { timeout: 20_000 })
  const saved = listRuns(directory)[0]!
  expect(saved).toMatchObject({ id: run.id, code: 'abc123', prompt: 14, model: 'test/model', cases: { zhongzhuan: { status: 'done' } } })
  expect(runSummary(saved)).toMatchObject({ pass: 7, fail: 0, pending: 1, releasable: true })
})

it('keeps the operator’s first message as their work and a pipeline notice with it, even when the judgment errs', async () => {
  const kase = zhongzhuan()
  kase.signals.push(turn(25, 't3', '用 master 再建一个 API 流水线', '已新建并保存 API 流水线 relay-api-master，没有发布。'),
    { ...message(30, 'card', '[relay-api-master] 第 #2 次运行 主机部署任务结果为 [失败]', 'yunxiao') as DingTalkSignal, conversationId: 'bot-chat', sender: '云效' })
  kase.expect = [
    { when: second(0), then: 'new_work', work: '中转站' },
    { when: second(30), then: 'same_work', work: '中转站' },
    { when: second(30), then: 'no_step' },
    { then: 'work_count', equals: 1 },
  ]
  const outcome = await replayCase(host({
    // What the real model did: took the operator's own message for a request, and ignored the pipeline notice.
    intake: vi.fn(async (input: object) => {
      const card = (input as { candidate: { text: string; attribution: { belongs_to: { work_id: string } | null } } }).candidate
      if (card.text.startsWith('[relay')) return { kind: 'ignore' as const, reason: '流水线状态通知' }
      return card.attribution.belongs_to ? { kind: 'matter' as const, matter_id: card.attribution.belongs_to.work_id, memory_progress: '继续' }
        : { kind: 'accept' as const, title: '中转站接入流水线', acknowledgement: '好', codex_workspace: '/work/relay', reason: '新请求' }
    }),
  }), kase)
  const intake = outcome.events.filter(event => event.type === 'intake')
  expect(intake[0]).toMatchObject({ route: 'matter' })
  expect(intake.at(-1)).toMatchObject({ messageId: 'card', route: 'ignore', via: 'token' })
  expect(judgeCase(kase, outcome).map(item => [item.expectation.then, item.verdict, item.actual]))
    .toEqual(kase.expect.map(item => [item.then, 'pass', expect.any(String)]))
})
