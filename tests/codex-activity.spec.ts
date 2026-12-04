import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { localCodexActivity } from '../src/executor/codex-activity.ts'
import { localCodexTerminalTurn } from '../src/executor/codex-history.ts'

it('keeps original Codex turn evidence for active and waiting work, then clears finished tasks', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-codex-memory-')))
  try {
    const home = join(root, 'codex'), sessions = join(home, 'sessions'), workspace = join(root, 'work')
    for (const path of [sessions, workspace]) mkdirSync(path, { recursive: true })
    const now = Date.now(), at = new Date(now).toISOString()
    const db = new DatabaseSync(join(home, 'state_5.sqlite'))
    db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, rollout_path TEXT, title TEXT, source TEXT, updated_at INTEGER, archived INTEGER)')
    const event = (type: string, payload: object = {}) => JSON.stringify({ timestamp: at, type: 'event_msg', payload: { type, ...payload } })
    const item = (type: string, payload: object = {}) => JSON.stringify({ timestamp: at, type: 'response_item', payload: { type, ...payload } })
    const thread = (title: string, records: string[], cwd = workspace, source = 'vscode', archived = 0) => {
      const id = randomUUID()
      const path = join(sessions, `rollout-fixture-${id}.jsonl`)
      writeFileSync(path, records.join('\n') + '\n')
      db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, cwd, path, title, source, Math.floor(now / 1000), archived)
      return { id, path }
    }
    const turn = randomUUID()
    const start = event('task_started', { turn_id: turn })
    const done = event('task_complete', { turn_id: turn })
    const active = thread('海报故障验收', [start,
      item('message', { role: 'user', content: [{ text: '<environment_context>private noise</environment_context>核验生产海报' }] }),
      item('message', { role: 'assistant', phase: 'commentary', content: [{ text: '已定位测试入口' }] }),
      item('function_call_output', { output: 'do not copy tool output' }),
    ])
    const waiting = thread('等待协作者', [start, item('function_call', { name: 'request_user_input', call_id: 'ask',
      arguments: JSON.stringify({ questions: [{ question: '哪条流水线用于生产？' }] }) })])
    const blocker = thread('回执待确认', [start, event('task_complete', { turn_id: turn,
      last_agent_message: '完成了 Beta 核验。\n待确认：生产任务号' })])
    thread('普通已完成任务', [start, done])
    const interrupted = thread('已中断任务', [start, event('turn_aborted', { turn_id: turn })])
    thread('其他工作区', [start], root)
    thread('已归档', [start], workspace, 'vscode', 1)
    thread('后台子代理', [start], workspace, '{"subagent":{}}')
    const stale = thread('陈旧的未完成标记', [start])
    utimesSync(stale.path, (now - 10_800_000) / 1000, (now - 10_800_000) / 1000)
    db.close()
    const signal = new AbortController().signal
    expect(await localCodexTerminalTurn(workspace, blocker.id, turn, signal, home))
      .toEqual({ status: 'completed', final: '完成了 Beta 核验。\n待确认：生产任务号' })
    expect(await localCodexTerminalTurn(workspace, interrupted.id, turn, signal, home))
      .toEqual({ status: 'aborted' })
    expect(await localCodexTerminalTurn(workspace, active.id, turn, signal, home)).toBeUndefined()
    expect(await localCodexTerminalTurn(root, blocker.id, turn, signal, home)).toBeUndefined()
    expect(await localCodexTerminalTurn(workspace, blocker.id, randomUUID(), signal, home)).toBeUndefined()
    const read = () => localCodexActivity([workspace], new AbortController().signal, now, home)
    const seen = await read()
    expect(seen).toHaveLength(3)
    expect(seen).toEqual(expect.arrayContaining([
      expect.objectContaining({ threadId: active.id, turnId: turn, state: 'running', goal: '核验生产海报', progress: '已定位测试入口' }),
      expect.objectContaining({ threadId: waiting.id, state: 'waiting', pending: '哪条流水线用于生产？' }),
      expect.objectContaining({ threadId: blocker.id, state: 'waiting', pending: '生产任务号' }),
    ]))
    expect(JSON.stringify(seen)).not.toContain('do not copy tool output')
    appendFileSync(active.path, done + '\n')
    expect((await read()).map(row => row.threadId)).not.toContain(active.id)
    expect(await localCodexActivity([workspace], new AbortController().signal, now, home, true))
      .toContainEqual(expect.objectContaining({ threadId: active.id, turnId: turn, state: 'finished' }))
    const backfill = await localCodexActivity([], new AbortController().signal, now, home, true,
      { from: now - 24 * 3_600_000, to: now + 1_000 })
    expect(backfill.map(row => row.title)).toContain('其他工作区')
    expect(backfill.map(row => row.title)).not.toContain('后台子代理')
    expect(backfill).toContainEqual(expect.objectContaining({ title: '已中断任务', state: 'unknown' }))
  } finally { rmSync(root, { recursive: true, force: true }) }
})
