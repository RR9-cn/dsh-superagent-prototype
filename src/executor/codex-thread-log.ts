/**
 * The turns of one Codex chat read from its original local rollout, with who started each one. Codex Desktop's relay reports a
 * turn's status and times but not its origin; the rollout records it as `turn_attribution.turn_trigger`.
 */
import { createReadStream } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { key } from '../core/ids.ts'
import { originalRollout } from './codex-history.ts'

/** `operator` typed in the chat's composer; `dsh` is a turn an app tool started, as DSH's create and send are. */
export type TurnOrigin = 'operator' | 'dsh' | 'other'
export interface ThreadTurn {
  id: string
  revision?: string
  by: TurnOrigin
  /** Native input proof only. Do not export delegation bodies to the journal. */
  delegations?: { operation: string; source: string; input: string }[]
  startedAt: number
  endedAt?: number
  status: 'running' | 'completed' | 'aborted'
  /** What the operator wrote, for a composer turn. */
  text?: string
  final?: string
  /** Completed commands and tool calls, as the acceptance evidence reads them. */
  items: unknown[]
}

const TAIL_BYTES = 2 * 1024 * 1024
const MAX_FILE = 200 * 1024 * 1024
const MAX_ITEMS = 200

export function delegationDigests(prompt:string) {
  return [key(prompt),key(prompt.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;'))]
}

export function turnOrigin(trigger: unknown): TurnOrigin {
  if (trigger === 'composer') return 'operator'
  return typeof trigger === 'string' && trigger.startsWith('app_tool_') ? 'dsh' : 'other'
}

/** The request a person typed, without the instructions and attachment wrappers Codex adds around it. */
export function typedText(body: string): string | undefined {
  if (/^\s*(?:# AGENTS\.md instructions|<environment_context|<user_instructions|<subagent_notification)/u.test(body)) return undefined
  const request = /## My request:\s*([\s\S]*)$/u.exec(body)?.[1] ?? body
  const text = request.replace(/<image\b[^>]*>[\s\S]*?<\/image>/giu, '').replace(/\s+/gu, ' ').trim()
  return text ? text.slice(0, 600) : undefined
}

/** Folds rollout lines into turns; `since` drops turns that started before it. */
export function threadTurns(lines: Iterable<string>, since = 0): ThreadTurn[] {
  const fold = turnFold()
  for (const line of lines) fold.add(line)
  return fold.turns(since)
}

function turnFold() {
  const turns = new Map<string, ThreadTurn>()
  let current: ThreadTurn | undefined
  const add = (line: string) => {
    if (line.length > 400_000 || !/"(?:event_msg|response_item)"/.test(line)) return
    let record
    try { record = JSON.parse(line) } catch { return }
    const payload = record?.payload
    const at = Date.parse(record?.timestamp)
    if (!payload || !Number.isFinite(at)) return
    if (record.type === 'event_msg' && ['task_started','turn_started'].includes(payload.type)) {
      const id = payload.turn_attribution?.turn_id ?? payload.turn_id
      if (typeof id !== 'string') return
      current = { id, by: turnOrigin(payload.turn_attribution?.turn_trigger ?? payload.turn_trigger), startedAt: at, status: 'running', items: [] }
      turns.set(id, current)
      return
    }
    if (record.type === 'response_item' && payload.type === 'function_call_output' && payload.namespace === 'codex_app'
      && ['create_thread','send_message_to_thread'].includes(payload.name)) {
      const id = payload.internal_chat_message_metadata_passthrough?.turn_id
      const target = turns.get(id)
      if (!target) return
      const match = typeof payload.output === 'string' && /^<codex_delegation>\n  <source_thread_id>([\da-f-]{36})<\/source_thread_id>\n  <input>([\s\S]*)<\/input>\n<\/codex_delegation>$/.exec(payload.output)
      const consistent = !payload.turn_id || payload.turn_id === id
      target.delegations ??= []
      target.delegations.push({operation:payload.name,source:match ? match[1]! : '',input:consistent && match ? key(match[2]!) : ''})
      return
    }
    const turn = typeof payload.turn_id === 'string' ? turns.get(payload.turn_id) : current
    if (!turn) return
    if (record.type === 'event_msg' && ['task_complete','task_completed','turn_complete','turn_completed'].includes(payload.type)) {
      turn.status = 'completed'; turn.endedAt = at
      if (typeof payload.last_agent_message === 'string') turn.final = payload.last_agent_message
    } else if (record.type === 'event_msg' && ['turn_aborted','task_aborted','turn_failed','task_failed'].includes(payload.type)) {
      turn.status = 'aborted'; turn.endedAt = at
    } else if (record.type === 'event_msg' && payload.type === 'item_completed'
      && ['CommandExecution', 'McpToolCall'].includes(payload.item?.type)) {
      turn.items.push(payload.item)
      if (turn.items.length > MAX_ITEMS) turn.items.shift()
    } else if (record.type === 'response_item' && payload.type === 'message' && payload.role === 'user' && turn.by === 'operator'
      && turn === current && turn.text === undefined && Array.isArray(payload.content)) {
      const text = typedText(payload.content.map((part: { text?: unknown }) => typeof part?.text === 'string' ? part.text : '').join('\n'))
      if (text) turn.text = text
    }
  }
  return { add, turns: (since: number) => [...turns.values()].filter(turn => turn.startedAt >= since) }
}

async function rolloutOf(workspace: string, threadId: string, codexHome: string): Promise<string | undefined> {
  if (!/^[\da-f-]{36}$/i.test(threadId)) return
  const home = await realpath(codexHome)
  const db = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true })
  let row: { id: string; cwd: string; rollout_path: string } | undefined
  try { row = db.prepare('SELECT id, cwd, rollout_path FROM threads WHERE id = ?').get(threadId) as typeof row }
  finally { db.close() }
  if (!row || await realpath(row.cwd).catch(() => undefined) !== workspace) return
  return originalRollout(home, row)
}

/**
 * Every turn of the chat since `since`, read in full; or with `tail`, only the turns in the last 2 MB, which is enough to see
 * the latest activity. Undefined when the chat is not in `workspace` or has no readable rollout.
 */
export async function localCodexThreadTurns(workspace: string, threadId: string, signal: AbortSignal,
  { since = 0, tail = false, codexHome = process.env.CODEX_HOME || join(homedir(), '.codex') }: { since?: number; tail?: boolean;
    codexHome?: string } = {}): Promise<ThreadTurn[] | undefined> {
  const file = await rolloutOf(workspace, threadId, codexHome)
  if (!file) return
  const size = (await stat(file)).size
  if (tail) {
    const handle = await open(file, 'r')
    try {
      const offset = Math.max(0, size - TAIL_BYTES)
      const buffer = Buffer.alloc(size - offset)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
      signal.throwIfAborted()
      const lines = buffer.toString('utf8', 0, bytesRead).split('\n')
      if (offset) lines.shift()
      return threadTurns(lines, since)
    } finally { await handle.close() }
  }
  if (size > MAX_FILE) return
  const stream = createReadStream(file, { signal, encoding: 'utf8' })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    const fold = turnFold()
    for await (const line of lines) fold.add(line)
    return fold.turns(since)
  } finally {
    lines.close()
    stream.destroy()
  }
}

/** When the operator last worked in the chat: now while their turn runs, otherwise when their latest turn ended. */
export function operatorActivity(turns: readonly ThreadTurn[], now = Date.now()): number | undefined {
  const mine = turns.filter(turn => turn.by === 'operator')
  if (mine.some(turn => turn.status === 'running')) return now
  return mine.reduce<number | undefined>((latest, turn) => Math.max(latest ?? 0, turn.endedAt ?? turn.startedAt), undefined)
}
