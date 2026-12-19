/** Read recent interactive Codex tasks from the local index and original rollout tails. */
import { open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { originalRollout, within } from './codex-history.ts'

const hour = 3_600_000
const tailBytes = 2 * 1024 * 1024
const started = new Set(['task_started', 'turn_started'])
const completed = new Set(['task_complete', 'task_completed', 'turn_complete', 'turn_completed'])
const interrupted = new Set(['task_aborted', 'turn_aborted', 'task_failed', 'turn_failed'])
const inputTools = new Set(['request_user_input', 'request_permissions'])
const uuid = z.string().uuid()
const indexRow = z.object({ id: uuid, cwd: z.string(), rollout_path: z.string(), title: z.string(), updated_at: z.number().optional() })
const rolloutRecord = z.object({
  timestamp: z.string(), type: z.string(), payload: z.object({
    type: z.string(), turn_id: z.string().optional(), role: z.string().optional(), phase: z.string().nullable().optional(),
    content: z.array(z.object({ text: z.string().optional() })).optional(),
    message: z.string().optional(), last_agent_message: z.string().nullable().optional(),
    name: z.string().optional(), call_id: z.string().optional(), arguments: z.string().optional(), output: z.unknown().optional(),
  }),
})

export interface CodexActivity {
  threadId: string
  turnId?: string
  workspace: string
  title: string
  state: 'running' | 'waiting' | 'finished' | 'unknown'
  at: string
  goal?: string
  progress?: string
  pending?: string
}

function excerpt(value?: string, limit = 260) {
  return value?.replace(/<(environment_context|user_instructions|instructions|subagent_notification)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/giu, '')
    .split(/(?:^|\n)# AGENTS\.md instructions/u)[0]?.replace(/\s+/gu, ' ').trim().slice(0, limit) || undefined
}

function pendingFromFinal(value: string): string | undefined {
  const report = value.split('\n').find(line => line.startsWith('DSH_RESULT '))
  if (report) {
    try {
      const payload = z.object({ outcome: z.literal('blocked'), summary: z.string() })
        .safeParse(JSON.parse(report.slice('DSH_RESULT '.length))).data
      if (payload) return excerpt(payload.summary)
    } catch { /* An incomplete final report is not a blocker. */ }
  }
  return excerpt(value.match(/^(?:\s*[-*]\s+)?(?:\*\*)?(?:待确认|阻塞|等待用户确认|Blocked|Awaiting confirmation)(?:\*\*)?\s*[:：](?:\*\*)?\s*(.+)$/imu)?.[1])
}

async function readTail(file: string, signal: AbortSignal) {
  const handle = await open(file, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) return
    const offset = Math.max(0, stat.size - tailBytes)
    const buffer = Buffer.alloc(stat.size - offset)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
    signal.throwIfAborted()
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n')
    if (offset) lines.shift()
    return { lines, mtime: stat.mtimeMs }
  } finally { await handle.close() }
}

function observe(row: z.infer<typeof indexRow>, workspace: string, lines: string[], mtime: number, now: number, includeFinished: boolean, since?: number): CodexActivity | undefined {
  let state: 'running' | 'completed' | undefined, turnId: string | undefined, at: string | undefined
  let goal: string | undefined, progress: string | undefined, final: string | undefined
  const questions = new Map<string, string>()
  for (const line of lines) {
    if (line.length > 128_000 || !/"(?:event_msg|response_item)"/.test(line)) continue
    let item: z.infer<typeof rolloutRecord> | undefined
    try { item = rolloutRecord.safeParse(JSON.parse(line)).data } catch { continue }
    if (!item) continue
    const { payload, timestamp, type } = item
    if (type === 'event_msg' && started.has(payload.type)) {
      state = 'running'; turnId = payload.turn_id; at = timestamp
      goal = undefined; progress = undefined; final = undefined; questions.clear()
    } else if (type === 'event_msg' && (completed.has(payload.type) || interrupted.has(payload.type))) {
      if (payload.turn_id && turnId && payload.turn_id !== turnId) continue
      state = completed.has(payload.type) ? 'completed' : undefined
      at = timestamp
      final = payload.last_agent_message ?? final
      questions.clear()
    } else if (state === 'running' && type === 'response_item') {
      if (payload.type === 'message') {
        const body = payload.content?.map(part => part.text ?? '').join('\n')
        if (payload.role === 'user') goal = excerpt(body) ?? goal
        if (payload.role === 'assistant' && payload.phase === 'commentary') progress = excerpt(body) ?? progress
        if (payload.role === 'assistant' && payload.phase === 'final_answer') final = body
      } else if (payload.type === 'function_call' && payload.name && inputTools.has(payload.name) && payload.call_id) {
        let details
        try { details = JSON.parse(payload.arguments ?? '{}') } catch { details = {} }
        const prompts = z.object({ questions: z.array(z.object({ question: z.string() })).max(10) }).safeParse(details).data
        questions.set(payload.call_id, excerpt(prompts?.questions.map(item => item.question).join('；')) ?? '等待 Codex 会话中的用户输入或授权')
      } else if (payload.type === 'function_call_output' && payload.call_id) {
        questions.delete(payload.call_id)
        if (typeof payload.output === 'string') {
          const delegated = /^<codex_delegation>\n[\s\S]*?^  <input>([\s\S]*?)<\/input>\n<\/codex_delegation>$/m.exec(payload.output)
          if (delegated) goal = excerpt(delegated[1]) ?? goal
        }
      }
    }
  }
  const pending = state === 'completed' ? pendingFromFinal(final ?? '') : [...questions.values()].at(-1)
  const last = state === 'running' ? mtime : Date.parse(at ?? '')
  if (!state || !Number.isFinite(last) || last < (since ?? now - (pending ? 24 : 2) * hour) || (state === 'completed' && !pending && !includeFinished)) return
  const title = excerpt(row.title, 120) ?? goal ?? (since === undefined ? undefined : basename(workspace))
  if (!title) return
  return { threadId: row.id, turnId: uuid.safeParse(turnId).data, workspace, title,
    at: new Date(last).toISOString(), state: pending ? 'waiting' : state === 'completed' ? 'finished' : 'running', goal,
    progress: state === 'completed' ? excerpt(final) ?? progress : progress, pending }
}

export function codexIndexRows(home: string, from: number, to?: number, limit?: number) {
  const db = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true })
  try {
    return db.prepare(`SELECT id, cwd, rollout_path, title, updated_at FROM threads WHERE archived = 0 AND updated_at >= ? AND updated_at < ?
      AND source IN ('cli', 'vscode', '{"custom":"atlas"}', '{"custom":"chatgpt"}') ORDER BY updated_at DESC, id LIMIT ?`)
      .all(Math.floor(from / 1000), to === undefined ? Number.MAX_SAFE_INTEGER : Math.floor(to / 1000), limit ?? -1)
  } finally { db.close() }
}

export async function localCodexActivity(projectPaths: readonly string[], signal: AbortSignal, now = Date.now(),
  codexHome = process.env.CODEX_HOME || join(homedir(), '.codex'), includeFinished = false,
  range?: { from: number; to: number }): Promise<CodexActivity[]> {
  const roots = [...new Set((await Promise.allSettled(projectPaths.map(path => realpath(path))))
    .flatMap(result => result.status === 'fulfilled' ? [result.value] : []))]
  if (!roots.length && !range) throw new Error('No configured Codex workspace is readable')
  const home = await realpath(codexHome)
  const rows = codexIndexRows(home, range?.from ?? now - 48 * hour, range?.to, range ? undefined : 500)
  const activities: CodexActivity[] = []
  let inspected = 0
  for (const value of rows) {
    signal.throwIfAborted()
    const row = indexRow.safeParse(value).data
    if (!row || (!range && !roots.some(root => within(root, row.cwd)))) continue
    const workspace = range ? row.cwd : await realpath(row.cwd).catch(() => undefined)
    if (!workspace || (!range && !roots.some(root => within(root, workspace)))) continue
    const file = await originalRollout(home, row)
    if ((!file || !within(join(home, 'sessions'), file)) && !range) continue
    if (!range && ++inspected > 80) break
    const tail = file && within(join(home, 'sessions'), file) ? await readTail(file, signal).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    }) : undefined
    const activity = tail && observe(row, workspace, tail.lines, tail.mtime, now, includeFinished, range?.from)
    if (activity) activities.push(activity)
    else if (range && row.updated_at !== undefined) {
      const title = excerpt(row.title, 120) ?? basename(workspace)
      if (title) activities.push({ threadId: row.id, workspace, title, state: 'unknown',
        at: new Date(row.updated_at * 1000).toISOString(), progress: '最新轮次没有可确认的持续执行状态，请根据现有证据判断。' })
    }
  }
  activities.sort((a, b) => b.at.localeCompare(a.at))
  if (range) return activities
  return [...activities.filter(activity => activity.state !== 'finished').slice(0, 20),
    ...activities.filter(activity => activity.state === 'finished').slice(0, 10)]
}
