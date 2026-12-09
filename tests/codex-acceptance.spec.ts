import { expect, it } from 'vitest'
import { acceptanceEvidence, chatEvidence, checkRequestedTest, validatedAcceptance, type AcceptanceDecision } from '../src/executor/codex-acceptance.ts'

const items = [
  { type: 'AgentMessage', id: 'narrative', text: '测试通过' },
  { type: 'McpToolCall', id: 'write', tool: 'post_update', status: 'completed', result: { content: [{ type: 'text', text: '完成' }] } },
  { type: 'CommandExecution', id: 'test', command: ['/bin/zsh', '-lc', 'pnpm test'], status: 'completed', exit_code: 0,
    aggregated_output: '20 tests passed\nAPI_KEY=do-not-share' },
  { type: 'McpToolCall', id: 'snapshot', tool: 'read_task', readOnlyHint: true, status: 'completed',
    result: { content: [{ type: 'text', text: 'Task 42 contains 20 entries' }] } },
]
const evidence = acceptanceEvidence(items)

it('uses native tool results, excluding final prose and unverified write-tool output', () => {
  expect(evidence.map(item => item.id)).toEqual(['test', 'snapshot'])
  expect(evidence[0]?.output).toBe('20 tests passed\n[redacted]')
  expect(checkRequestedTest({ evidence, result: 'done', requests: [{ id: 'original', text: '运行 `pnpm test`' }] }))
    .toMatchObject({ outcome: 'pass', checks: [{ evidenceId: 'test', quote: 'exit code 0' }] })
  expect(checkRequestedTest({ evidence, result: 'done', requests: [{ id: 'original', text: 'Run `pnpm test` and deploy' }] }))
    .toBeUndefined()
})

it('requires verbatim, cited evidence and coverage of each supplied request', () => {
  const input = { evidence, result: 'everything succeeded', requests: [
    { id: 'original', text: '确认任务 42 共 20 条' }, { id: 'follow-up', text: '补跑回归测试' },
  ] }
  const decision: AcceptanceDecision = { outcome: 'pass', reason: '已验收', checks: [
    { requestId: 'original', requirement: '数量为 20 条', evidenceId: 'snapshot', quote: 'Task 42 contains 20 entries' },
    { requestId: 'follow-up', requirement: '补跑回归测试', evidenceId: 'test', quote: '20 tests passed' },
  ] }
  expect(validatedAcceptance(input, decision)).toBe(decision)
  expect(validatedAcceptance(input, { ...decision, checks: decision.checks.slice(0, 1) }).outcome).toBe('uncertain')
  expect(validatedAcceptance(input, { ...decision, checks: [{ ...decision.checks[0]!, quote: 'Task 42 contains 25 entries' }] }).outcome)
    .toBe('uncertain')
})

it('reads evidence from every turn of the chat, keeping an earlier turn\'s push and deployment next to a long later turn', () => {
  const command = (id: string, text: string) => ({ type: 'CommandExecution', id, command: text, status: 'completed', exitCode: 0,
    aggregatedOutput: `${id} ok` })
  const push = [command('p1', 'rg -n happywan src'), command('p2', 'git push origin feature/x'), command('p3', 'sed -n 1,20p a.java')]
  const later = Array.from({ length: 30 }, (_, index) => command(`l${index}`, `rg -n case${index} src`))
  const evidence = chatEvidence([push, later], 6)
  expect(evidence.map(item => item.id)).toEqual(['p1', 'p2', 'p3', 'l27', 'l28', 'l29'])
  expect(chatEvidence([[], push], 2).map(item => item.id)).toEqual(['p2', 'p3'])
})
