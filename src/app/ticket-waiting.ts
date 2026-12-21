/** What a Codex ticket waits for from someone else, as its executor reported it, and when to look again. */
import { z } from 'zod'
import { latestReport, type Ticket } from '../core/index.ts'
import { family } from '../kv.ts'
import type { Store } from './store.ts'

/** Without a promised time, it looks again this long after the wait began. */
export const DEFAULT_WAIT_MS = 24 * 3_600_000
/** A promised time further out than this is treated as no promised time. */
const LONGEST_WAIT_MS = 30 * 24 * 3_600_000
export const WAITING_PREFIX = 'DSH_WAITING '
export const QUESTION_PREFIX = 'DSH_QUESTION '
const asked = z.object({ requiresApproval:z.boolean().optional(), question: z.string().trim().min(1).max(500) }).strict()
const reported = z.object({
  for: z.string().trim().min(1).max(60),
  what: z.string().trim().min(1).max(160),
  until: z.iso.datetime({ offset: true }).optional(),
}).strict()
export interface Waiting { for: string; what: string; until?: string; since: string }
export const ticketWaiting = family<Waiting>('ticket-waiting:')

/**
 * Splits a final answer into its text and a valid trailing `DSH_WAITING {json}` line. A promised time in the past or more
 * than 30 days ahead is dropped, so the default wait applies.
 */
export function parseWaiting(final: string | undefined, now = Date.now()): { waiting?: Omit<Waiting, 'since'>; text: string } {
  const lines = (final ?? '').split('\n')
  const index = lines.findLastIndex(line => line.trimStart().startsWith(WAITING_PREFIX))
  if (index < 0) return { text: final ?? '' }
  let value: unknown
  try { value = JSON.parse(lines[index]!.trimStart().slice(WAITING_PREFIX.length)) } catch { return { text: final ?? '' } }
  const parsed = reported.safeParse(value).data
  if (!parsed) return { text: final ?? '' }
  const until = parsed.until && Date.parse(parsed.until)
  const valid = until && until > now && until - now <= LONGEST_WAIT_MS
  const text = lines.filter((_, line) => line !== index).join('\n').trim()
  return { waiting: { for: parsed.for, what: parsed.what, ...(valid ? { until: new Date(until).toISOString() } : {}) }, text }
}

/** Splits a final answer into its text and a valid trailing `DSH_QUESTION {json}` line for the requester or operator. */
export function parseQuestion(final: string | undefined): { requiresApproval?:boolean; question?: string; text: string } {
  const lines = (final ?? '').split('\n')
  const index = lines.findLastIndex(line => line.trimStart().startsWith(QUESTION_PREFIX))
  if (index < 0) return { text: final ?? '' }
  let value: unknown
  try { value = JSON.parse(lines[index]!.trimStart().slice(QUESTION_PREFIX.length)) } catch { return { text: final ?? '' } }
  const parsed = asked.safeParse(value).data
  if (!parsed) return { text: final ?? '' }
  return { ...parsed, text: lines.filter((_, line) => line !== index).join('\n').trim() }
}

/** The wait that belongs to the ticket's latest report, while that report is still `waiting`. */
export function currentWaiting(store: Pick<Store, 'get'>, ticket: Ticket): Waiting | undefined {
  if (ticket.ended || ticket.executionTarget !== 'codex') return undefined
  const report = latestReport(ticket)
  if (report?.state !== 'waiting') return undefined
  const waiting = store.get(ticketWaiting(ticket.id))
  return waiting && waiting.since === report.at ? waiting : undefined
}

/** When to look again: the promised time, else a day after the wait began. */
export function waitingDue(waiting: Waiting): number {
  return waiting.until ? Date.parse(waiting.until) : Date.parse(waiting.since) + DEFAULT_WAIT_MS
}

/** Moves the look-again time one day past now or the current due, whichever is later. */
export function waitLonger(store: Pick<Store, 'get' | 'set'>, ticket: Ticket, now = Date.now()): Waiting | undefined {
  const waiting = currentWaiting(store, ticket)
  if (!waiting) return undefined
  const until = new Date(Math.max(now, waitingDue(waiting)) + DEFAULT_WAIT_MS).toISOString()
  const next = { ...waiting, until }
  store.set(ticketWaiting(ticket.id), next)
  return next
}

/** DingTalk messages in the ticket's original conversation since the wait began, newest first, live and pulled ones together. */
export function messagesSince(store: Pick<Store, 'db'>, conversationId: string, since: string): { count: number; latest?: string } {
  const rows = store.db.prepare(`SELECT id, text FROM (
      SELECT id, at, value ->> '$.text' AS text FROM trigger
        WHERE value ->> '$.source' = 'dingtalk' AND value ->> '$.meta.conversationId' = ? AND at > ?
      UNION
      SELECT id, at, value ->> '$.text' AS text FROM dingtalk_memory_pull WHERE conversation = ? AND at > ?
    ) ORDER BY at DESC LIMIT 50`).all(conversationId, since, conversationId, since) as { id: string; text: string | null }[]
  const ids = new Set(rows.map(row => row.id))
  const latest = rows[0]?.text?.trim()
  return { count: ids.size, ...(latest ? { latest } : {}) }
}
