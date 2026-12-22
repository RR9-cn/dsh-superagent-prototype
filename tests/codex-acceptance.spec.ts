import { expect, it } from 'vitest'
import { acceptanceEvidence } from '../src/executor/codex-acceptance.ts'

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
  expect(evidence[0]).toMatchObject({ command: 'pnpm test', exitCode: 0 })
  expect(evidence[0]?.output).toBe('20 tests passed\n[redacted]')
})
