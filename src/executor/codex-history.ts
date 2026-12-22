/** Read Codex dispatch and terminal turn evidence directly from the local Codex index and rollout files. */
import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'

export const within = (root: string, path: string) => {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}
interface ThreadRow { id: string; cwd: string; rollout_path: string }

export async function originalRollout(home: string, row?: ThreadRow): Promise<string | undefined> {
  if (!row) return
  const file = await realpath(row.rollout_path).catch(() => undefined)
  if (file?.endsWith(`-${row.id}.jsonl`)
    && ['sessions', 'archived_sessions'].some(directory => within(join(home, directory), file))) return file
}

/** Native Desktop continuations are persisted as tool receipts, not as regular user messages. */
export async function localCodexDispatchTurns(workspace: string, threadId: string, prompt: string, signal: AbortSignal,
  codexHome = process.env.CODEX_HOME || join(homedir(), '.codex'), operation = 'send_message_to_thread') {
  if (!/^[\da-f-]{36}$/i.test(threadId) || !prompt) return []
  const home = await realpath(codexHome)
  const db = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true })
  let row: ThreadRow | undefined
  try {
    row = db.prepare('SELECT id, cwd, rollout_path FROM threads WHERE id = ?').get(threadId) as ThreadRow | undefined
  } finally { db.close() }
  if (!row || await realpath(row.cwd) !== workspace) return []
  const file = await originalRollout(home, row)
  if (!file || (await stat(file)).size > 200 * 1024 * 1024) return []
  const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const stream = createReadStream(file, { signal, encoding: 'utf8' })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  const contexts = new Set<string>()
  const matches: { turn: string; source: string }[] = []
  try {
    for await (const line of lines) {
      if (line.length > 100_000 || (!line.includes('"turn_context"') && !line.includes(operation))) continue
      let record
      try { record = JSON.parse(line) } catch { continue }
      const payload = record.payload
      if (record.type === 'turn_context') {
        if (payload?.cwd === workspace && typeof payload.turn_id === 'string') contexts.add(payload.turn_id)
        continue
      }
      if (record.type !== 'response_item' || payload?.type !== 'function_call_output' || payload.namespace !== 'codex_app'
        || payload.name !== operation || typeof payload.output !== 'string') continue
      const turn = payload.internal_chat_message_metadata_passthrough?.turn_id
      if (typeof turn !== 'string' || !contexts.has(turn)) continue
      const envelope = /^<codex_delegation>\n  <source_thread_id>([\da-f-]{36})<\/source_thread_id>\n  <input>([\s\S]*)<\/input>\n<\/codex_delegation>$/.exec(payload.output)
      if (envelope && (envelope[2] === prompt || envelope[2] === escape(prompt))) matches.push({ turn, source: envelope[1]! })
    }
  } finally {
    lines.close()
    stream.destroy()
  }
  return matches
}

/** Recover a known terminal turn that has paged out of the live Bridge history. */
export async function localCodexTerminalTurn(workspace: string, threadId: string, turnId: string, signal: AbortSignal,
  codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')): Promise<{ status: string; final?: string; items?: unknown[] } | undefined> {
  if (!/^[\da-f-]{36}$/i.test(threadId) || !/^[\da-f-]{36}$/i.test(turnId)) return
  const home = await realpath(codexHome)
  const db = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true })
  let row: ThreadRow | undefined
  try { row = db.prepare('SELECT id, cwd, rollout_path FROM threads WHERE id = ?').get(threadId) as ThreadRow | undefined }
  finally { db.close() }
  if (!row || await realpath(row.cwd) !== workspace) return
  const file = await originalRollout(home, row)
  if (!file || (await stat(file)).size > 200 * 1024 * 1024) return
  const stream = createReadStream(file, { signal, encoding: 'utf8' })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  const items: unknown[] = []
  try {
    for await (const line of lines) {
      if (line.length > 100_000 || !line.includes(turnId) || !line.includes('"event_msg"')) continue
      let record
      try { record = JSON.parse(line) } catch { continue }
      const event = record.payload
      if (record.type !== 'event_msg' || event?.turn_id !== turnId) continue
      if (event.type === 'item_completed' && ['CommandExecution', 'McpToolCall'].includes(event.item?.type)) {
        items.push(event.item)
        if (items.length > 24) items.shift()
      }
      if (event.type === 'task_complete') return { status: 'completed', ...(items.length && { items }),
        ...(typeof event.last_agent_message === 'string' ? { final: event.last_agent_message } : {}) }
      if (event.type === 'turn_aborted') return { status: 'aborted' }
    }
  } finally {
    lines.close()
    stream.destroy()
  }
}
