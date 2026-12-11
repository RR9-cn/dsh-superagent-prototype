/**
 * Quietly collects what is said in an open Codex ticket's DingTalk conversations after it started, and asks an isolated
 * review whether that evidence moves the ticket forward. Each judgment is recorded; a step is handed to `propose`, which
 * announces it before it is sent (see ticket-steps.ts). Without `propose` judgments are only recorded.
 */
import { z } from 'zod'
import { key, ticketStage, type Ticket } from '../core/index.ts'
import { family } from '../kv.ts'
import { dingTalkMeta } from '../sources/dingtalk.ts'
import { isOwnNotice, operatorChat } from './dingtalk-notify.ts'
import { routineAcknowledgement } from './dingtalk-memory-signal.ts'
import { PollAgain, type Effects } from './effects.ts'
import type { Store } from './store.ts'
import type { ConversationEvidence } from './store-read.ts'
import { currentWaiting } from './ticket-waiting.ts'
import type { ThreadTurn } from '../executor/codex-thread-log.ts'
import { ticketStep } from './ticket-steps.ts'

/** New evidence is judged once the conversation has been quiet this long, so a burst is judged together. */
export const PROGRESS_QUIET_MS = 2 * 60_000
/** At most this many steps or rechecks per ticket per Beijing day. */
export const PROGRESS_DAILY_LIMIT = 12
/** At most this many judgments of any kind per ticket per Beijing day, which bounds a busy conversation's model calls. */
export const PROGRESS_DAILY_JUDGMENTS = 48
/** At most this many new messages go into one judgment; the newest are kept. */
export const PROGRESS_EVIDENCE_LIMIT = 30
const SCAN_MS = 60_000
const KEPT_DECISIONS = 20
const CONVERSATION_READ = 200
const BEIJING = 8 * 3_600_000

const reason = z.string().trim().min(1).max(300)
const evidenceIds = z.array(z.string().trim().min(1).max(160)).min(1).max(8)
export const ProgressDecision = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('record'), reason }).strict(),
  z.object({ kind: z.literal('advance'), step: z.string().trim().min(1).max(300), evidence_ids: evidenceIds, reason }).strict(),
  z.object({ kind: z.literal('recheck'), evidence_ids: evidenceIds, reason }).strict(),
])
export type ProgressDecision = z.infer<typeof ProgressDecision>

export interface ProgressEvidence { id: string; at: string; from: 'operator' | 'requester' | 'other'; sender?: string; text: string }
export interface ProgressEntry { at: string; through: string; decision: ProgressDecision; evidence: ProgressEvidence[] }
export interface ProgressRecord {
  /** The newest evidence time judged so far, and the evidence IDs at exactly that time. */
  through: string
  seen: string[]
  /** The Beijing day the daily count belongs to. */
  day: string
  judged: number
  /** How many of the day's judgments were a step or a recheck. */
  acted?: number
  decisions: ProgressEntry[]
}
export const ticketProgress = family<ProgressRecord>('ticket-progress:')

const beijingDay = (time: number) => new Date(time + BEIJING).toISOString().slice(0, 10)
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}…` : text

/** The DingTalk conversations a ticket came from, without the operator's self-chat, whose replies reach tickets by quote. */
export function ticketConversations(store: Pick<Store, 'triggers'>, ticket: Ticket, selfChat?: string): string[] {
  const ids = new Set<string>()
  for (const channel of ticket.channels) {
    if (channel.source !== 'dingtalk') continue
    const id = (channel.address as { conversationId?: unknown } | undefined)?.conversationId
    if (typeof id === 'string') ids.add(id)
  }
  for (const id of ticket.origin.triggerIds) {
    const trigger = store.triggers.get(id)
    const meta = trigger?.source === 'dingtalk' ? dingTalkMeta(trigger.meta) : undefined
    if (meta) ids.add(meta.conversationId)
  }
  if (selfChat) ids.delete(selfChat)
  return [...ids]
}

/**
 * Messages from the ticket's conversations after it started, and after `after` when given, that did not already reach the
 * ticket, oldest first. `until` bounds them for a replay. Routine acknowledgements and SuperAgent's own notices are left out.
 */
export function conversationEvidence(store: Pick<Store, 'triggers' | 'read' | 'db'>, ticket: Ticket,
  options: { after?: { at: string; seen: readonly string[] }; until?: string } = {}): ProgressEvidence[] {
  const { selfChat, operator } = operatorChat(store)
  const known = new Set([ticket.origin.triggerId, ...ticket.origin.triggerIds,
    ...ticket.inputs.flatMap(input => input.kind === 'trigger' ? [input.triggerId] : [])])
  const requester = ticket.mandate.actor.id
  const start = ticket.createdAt
  const found = new Map<string, ProgressEvidence>()
  for (const conversation of ticketConversations(store, ticket, selfChat)) {
    // A replay reads back from the ticket's end; the live look reads the newest messages.
    const before = options.until ? new Date(Date.parse(options.until) + 1).toISOString() : undefined
    for (const message of store.read.dingTalkConversation(conversation, CONVERSATION_READ, before)) {
      if (message.at <= start || (options.until && message.at > options.until) || known.has(message.id)) continue
      if (options.after && (message.at < options.after.at || (message.at === options.after.at && options.after.seen.includes(message.id)))) continue
      const text = message.text.trim()
      if (!text || isOwnNotice(text) || routineAcknowledgement(text)) continue
      found.set(message.id, evidenceOf(message, text, { operator, requester }))
    }
  }
  return [...found.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
}

function evidenceOf(message: ConversationEvidence, text: string, people: { operator?: string; requester: string }): ProgressEvidence {
  const sender = dingTalkMeta(message.meta)?.senderId
  const from = sender && sender === people.operator ? 'operator' : sender && sender === people.requester ? 'requester' : 'other'
  return { id: message.id, at: message.at, from, ...(sender && from === 'other' ? { sender } : {}), text: clip(text, 800) }
}

/** What the isolated review sees for one judgment: the ticket as of `at`, what it already judged and the new evidence. */
export function progressInput(store: Pick<Store, 'triggers' | 'get'>, ticket: Ticket, evidence: readonly ProgressEvidence[],
  earlier: readonly ProgressEntry[], at?: string, turns: readonly ThreadTurn[] = []) {
  const requests = ticket.origin.triggerIds.slice(0, 6).flatMap(id => {
    const trigger = store.triggers.get(id)
    return trigger?.text.trim() ? [{ id, at: trigger.at, text: clip(trigger.text.trim(), 600) }] : []
  })
  const reports = ticket.assignments.flatMap(assignment => assignment.report && (!at || assignment.report.at <= at) ? [assignment.report] : [])
  const report = reports.at(-1)
  const live = !at
  const stage = live ? ticketStage(ticket) : undefined
  const waiting = live ? currentWaiting(store, ticket) : undefined
  return {
    ticket: { id: ticket.id, title: ticket.title, scope: ticket.mandate.scope, created_at: ticket.createdAt,
      ...(stage ? { stage: stage.stage, ...('action' in stage && stage.action ? { action: stage.action } : {}) } : {}) },
    requests,
    latest_report: report ? { state: report.state, at: report.at, summary: clip(report.summary, 1500) } : null,
    ...(waiting ? { waiting: { for: waiting.for, what: waiting.what, ...(waiting.until ? { until: waiting.until } : {}) } } : {}),
    earlier_evidence: earlier.flatMap(entry => entry.evidence).slice(-8).map(({ id, at: time, from, text }) => ({ id, at: time, from, text: clip(text, 300) })),
    previous_decisions: earlier.slice(-3).map(entry => ({ at: entry.at, kind: entry.decision.kind,
      ...(entry.decision.kind === 'advance' ? { step: entry.decision.step } : {}) })),
    new_evidence: evidence,
    codex_chat: turns.slice(-4).map(turn => ({ by: turn.by, at: new Date(turn.startedAt).toISOString(), status: turn.status,
      ...(turn.text ? { asked: clip(turn.text, 300) } : {}), ...(turn.final ? { replied: clip(turn.final, 600) } : {}) })),
  }
}
export type ProgressInput = ReturnType<typeof progressInput>
export type ProgressJudge = (input: ProgressInput) => Promise<ProgressDecision>

/** Drops cited IDs that are not in the judged evidence; a step without any valid citation becomes a record. */
export function groundedDecision(decision: ProgressDecision, evidence: readonly ProgressEvidence[]): ProgressDecision {
  if (decision.kind === 'record') return decision
  const ids = new Set(evidence.map(item => item.id))
  const cited = decision.evidence_ids.filter(id => ids.has(id))
  if (!cited.length) return { kind: 'record', reason: `未引用本次证据：${decision.reason}`.slice(0, 300) }
  return { ...decision, evidence_ids: cited }
}

/**
 * Looks at open Codex tickets every minute. A ticket gets one judgment when it has new evidence, its conversations have
 * been quiet for two minutes, Codex is not running a turn for it, the operator is not working in its chat, and its daily
 * judgments are not used up. Each judgment is recorded on the ticket and nothing else happens.
 */
export function watchTicketProgress(host: {
  store: Store
  effects: Pick<Effects, 'handle' | 'enqueue' | 'pending'>
  judge: ProgressJudge
  authorized(ticket: Ticket): boolean
  paused(): boolean
  operatorActive?(ticket: Ticket): boolean
  /** The latest turns of the ticket's Codex chat, the operator's own included. */
  turns?(ticket: Ticket): Promise<readonly ThreadTurn[] | undefined>
  /** Announces a step with its cited evidence; returns false when the ticket already counts one down. */
  propose?(ticket: Ticket, step: { step: string; reason: string; evidence: ProgressEvidence[] }, id: string): boolean
  now?(): number
}): void {
  const { store, effects } = host
  const now = host.now ?? Date.now
  const eligible = (ticket: Ticket) => !ticket.ended && ticket.executionTarget === 'codex' && host.authorized(ticket)
    && ticketStage(ticket).stage !== 'working' && !host.operatorActive?.(ticket)
  const pendingEvidence = (ticket: Ticket, time: number) => {
    const record = store.get(ticketProgress(ticket.id))
    if (record && record.day === beijingDay(time)
      && ((record.acted ?? 0) >= PROGRESS_DAILY_LIMIT || record.judged >= PROGRESS_DAILY_JUDGMENTS)) return []
    return conversationEvidence(store, ticket, record ? { after: { at: record.through, seen: record.seen } } : {})
  }
  effects.handle('ticket-progress-scan', async () => {
    if (host.paused()) throw new PollAgain('Ticket progress is paused', SCAN_MS)
    const time = now()
    for (const ticket of store.tickets.open()) {
      if (!eligible(ticket) || effects.pending('ticket-progress', ticket.id)) continue
      const evidence = pendingEvidence(ticket, time)
      const latest = evidence.at(-1)
      if (latest && time - Date.parse(latest.at) >= PROGRESS_QUIET_MS) {
        effects.enqueue('ticket-progress', ticket.id, { ticketId: ticket.id, through: latest.at })
      }
    }
    throw new PollAgain('Next ticket progress scan', SCAN_MS)
  }, { limit: () => host.paused() ? 0 : 1 })
  effects.handle('ticket-progress', async ({ ticketId, through }) => {
    const ticket = store.tickets.get(ticketId)
    if (!ticket || !eligible(ticket)) return
    const time = now()
    const evidence = pendingEvidence(ticket, time).filter(item => item.at <= through).slice(-PROGRESS_EVIDENCE_LIMIT)
    if (!evidence.length) return
    const record = store.get(ticketProgress(ticketId))
    const turns = await host.turns?.(ticket).catch(() => undefined) ?? []
    const decision = groundedDecision(await host.judge(progressInput(store, ticket, evidence, record?.decisions ?? [], undefined, turns)), evidence)
    store.atomic(() => {
      const current = store.tickets.get(ticketId)
      if (!current || current.ended) return
      const saved = store.get(ticketProgress(ticketId))
      if (saved && saved.through > through) return
      const last = evidence.at(-1)!.at
      const day = beijingDay(time)
      const seen = [...(saved?.through === last ? saved.seen : []), ...evidence.filter(item => item.at === last).map(item => item.id)]
      const today = saved?.day === day
      store.set(ticketProgress(ticketId), { through: last, seen: [...new Set(seen)], day,
        judged: (today ? saved.judged : 0) + 1, acted: (today ? saved.acted ?? 0 : 0) + (decision.kind === 'record' ? 0 : 1),
        decisions: [...saved?.decisions ?? [], { at: new Date(time).toISOString(), through: last, decision, evidence }].slice(-KEPT_DECISIONS) })
      if (decision.kind === 'advance' && host.propose) {
        const cited = evidence.filter(item => decision.evidence_ids.includes(item.id))
        host.propose(current, { step: decision.step, reason: decision.reason, evidence: cited }, key('ticket-step', ticketId, last))
      }
    })
  }, { limit: () => host.paused() ? 0 : 1, retry: [30_000, 600_000] })
  if (!effects.pending('ticket-progress-scan', 'scan')) effects.enqueue('ticket-progress-scan', 'scan', {})
}

/** One replayed burst; `error` replaces `decision` when its judgment failed, and the replay goes on. */
export type ReplayStep = { at: string; evidence: ProgressEvidence[] } & ({ decision: ProgressDecision } | { error: string })

/**
 * Splits everything said in a ticket's conversations while it was open into bursts separated by two quiet minutes, and
 * judges them in order as the live flow would have, using each report as it stood then. Nothing is saved or sent.
 * The ticket keeps only each assignment's latest report, so earlier intermediate reports are not visible to the replay.
 */
export async function replayProgress(store: Pick<Store, 'triggers' | 'read' | 'db' | 'get'>, ticket: Ticket, judge: ProgressJudge,
  limit = 24): Promise<ReplayStep[]> {
  const evidence = conversationEvidence(store, ticket, ticket.ended ? { until: ticket.ended.at } : {})
  const bursts: ProgressEvidence[][] = []
  for (const item of evidence) {
    const current = bursts.at(-1)
    if (current && Date.parse(item.at) - Date.parse(current.at(-1)!.at) < PROGRESS_QUIET_MS) current.push(item)
    else bursts.push([item])
  }
  const steps: ReplayStep[] = []
  const earlier: ProgressEntry[] = []
  for (const burst of bursts.slice(0, limit)) {
    const batch = burst.slice(-PROGRESS_EVIDENCE_LIMIT)
    const at = batch.at(-1)!.at
    let decision: ProgressDecision
    try { decision = groundedDecision(await judge(progressInput(store, ticket, batch, earlier, at)), batch) } catch (error) {
      steps.push({ at, evidence: batch, error: (error instanceof Error ? error.message : String(error)).slice(0, 300) })
      continue
    }
    steps.push({ at, evidence: batch, decision })
    earlier.push({ at, through: at, decision, evidence: batch })
  }
  return steps
}

/** The recorded judgments for a ticket, newest last. */
export function progressView(store: Pick<Store, 'get'>, ticket: Ticket, now = Date.now()) {
  const record = store.get(ticketProgress(ticket.id))
  const today = record?.day === beijingDay(now)
  return { step: store.get(ticketStep(ticket.id)) ?? null, through: record?.through ?? null,
    judgedToday: today ? record.judged : 0, actedToday: today ? record.acted ?? 0 : 0, decisions: record?.decisions ?? [] }
}
