// Who started each turn of a Codex chat, read from its rollout.
import { expect, it } from 'vitest'
import { operatorActivity, threadTurns, typedText } from '../src/executor/codex-thread-log.ts'

const line = (timestamp: string, type: string, payload: object) => JSON.stringify({ timestamp, type, payload })
const started = (at: string, id: string, trigger: string) => line(at, 'event_msg', { type: 'task_started',
  turn_attribution: { turn_id: id, turn_trigger: trigger } })
const user = (at: string, text: string) => line(at, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] })

it('tells the operator\'s composer turns from DSH\'s, with what the operator typed, the tool records and how each ended', () => {
  const turns = threadTurns([
    started('2026-12-09T03:00:00Z', 'dsh-1', 'app_tool_create_thread'),
    user('2026-12-09T03:00:01Z', 'DSH ticket 49dea304. Dispatch …'),
    line('2026-12-09T03:00:05Z', 'event_msg', { type: 'item_completed', turn_id: 'dsh-1', item: { type: 'CommandExecution', id: 'c1' } }),
    line('2026-12-09T03:00:09Z', 'event_msg', { type: 'task_complete', turn_id: 'dsh-1', last_agent_message: '已定位。' }),
    started('2026-12-09T03:08:00Z', 'op-1', 'composer'),
    user('2026-12-09T03:08:00Z', '# AGENTS.md instructions for /srv/widgets\n<INSTRUCTIONS>…'),
    user('2026-12-09T03:08:01Z', '# Files mentioned by the user:\n## a.png\n## My request:\n切回 feature 分支，然后 commit push <image name=[Image #1]></image>'),
    line('2026-12-09T03:08:30Z', 'event_msg', { type: 'turn_aborted', turn_id: 'op-1', reason: 'interrupted' }),
    started('2026-12-09T03:09:00Z', 'op-2', 'composer'),
    user('2026-12-09T03:09:00Z', '全部都commit'),
    'not json',
  ])
  expect(turns.map(({ id, by, status, text, final, items }) => ({ id, by, status, text, final, items: items.length }))).toEqual([
    { id: 'dsh-1', by: 'dsh', status: 'completed', text: undefined, final: '已定位。', items: 1 },
    { id: 'op-1', by: 'operator', status: 'aborted', text: '切回 feature 分支，然后 commit push', final: undefined, items: 0 },
    { id: 'op-2', by: 'operator', status: 'running', text: '全部都commit', final: undefined, items: 0 },
  ])
  expect(threadTurns([started('2026-12-09T03:00:00Z', 'old', 'composer')], Date.parse('2026-12-09T04:00:00Z'))).toEqual([])
  const now = Date.parse('2026-12-09T03:20:00Z')
  expect(operatorActivity(turns, now)).toBe(now)
  expect(operatorActivity(turns.slice(0, 2), now)).toBe(Date.parse('2026-12-09T03:08:30Z'))
  expect(operatorActivity(turns.slice(0, 1), now)).toBeUndefined()
  expect(typedText('<environment_context>…</environment_context>')).toBeUndefined()
})
