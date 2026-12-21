/**
 * Follows each open piece of work, an open Codex ticket or an open matter, in one place. Messages said in its DingTalk
 * conversations after the last look, other than ones attributed to other work, are judged once they have been quiet for
 * two minutes, together with the work's state and its Codex chat: DSH's own chat for a ticket, the operator's own chat for
 * a matter. The judgment records, forwards a person's messages to a ticket's Codex chat, advances one step, or says the
 * work looks done. A forwarded message is what someone asked or answered, so it goes at once; a step is DSH's own idea, so
 * it is announced first and sent two minutes later unless the operator says 「等等」 (see work-steps.ts). A matter's state and duplicates in the same
 * conversation are updated from the judgment. The raw messages stay the source; a failed or wrong look is corrected by the
 * next one.
 */
import { returnEvidence } from './matter-return.ts'
import { z } from 'zod'
import { key, ticketStage, type Ticket } from '../core/index.ts'
import { family } from '../kv.ts'
import { dingTalkMeta } from '../sources/dingtalk.ts'
import type { CodexActivity } from '../executor/codex-activity.ts'
import type { ThreadTurn } from '../executor/codex-thread-log.ts'
import { attribution, openWorks, plain, workChats, type Work } from './attribution.ts'
import { isOwnNotice, operatorChat, stopRequest } from './dingtalk-notify.ts'
import { imageMarker, safeBody, type ImageReading } from './dingtalk-image.ts'
import type { DingTalkOrigin } from './dingtalk-origin.ts'
import { shortAddition, routineAcknowledgement } from './dingtalk-memory-signal.ts'
import { PollAgain, type Effects } from './effects.ts'
import { MatterMemory, type Matter } from './matter-memory.ts'
import type { Store } from './store.ts'
import { currentWaiting } from './ticket-waiting.ts'
import { holdRequest, currentStep, workStep, type CollectionStepProof, type WorkChat, type WorkEvidence, type WorkStep } from './work-steps.ts'

/** New messages are judged once their conversations have been quiet this long, so a burst is judged together. */
export const FOLLOW_QUIET_MS = 2 * 60_000
/** At most this many steps per piece of work per Beijing day, unless the Eval settings say otherwise. */
export const FOLLOW_DAILY_STEPS = 12
/** At most this many judgments per piece of work per Beijing day, unless the Eval settings say otherwise. */
export const FOLLOW_DAILY_JUDGMENTS = 48
/** At most this many new messages go into one judgment; the newest are kept. */
export const FOLLOW_EVIDENCE_LIMIT = 30
/** A first look reaches back at most this far, and never before following started. */
const FIRST_LOOK_MS = 6 * 3_600_000
const SCAN_MS = 60_000
const KEPT_DECISIONS = 20
const CONVERSATION_READ = 200
const BEIJING = 8 * 3_600_000

const text = (max: number) => z.string().trim().max(max)
/**
 * One judgment. Only `kind` and, for a forward, an advance or done, the cited `evidence_ids` matter; every other field may be missing
 * or malformed, in which case it is dropped and the host fills what it can.
 */
export const FollowDecision = z.object({
  kind: z.enum(['record', 'forward', 'advance', 'done']).catch('record'),
  step: text(300).nullish().catch(undefined),
  evidence_ids: z.array(z.string()).max(8).nullish().catch(undefined),
  question_status: z.enum(['blocking','alternative']).optional(),
  state: z.object({
    progress: text(500).nullish().catch(undefined),
    next: text(500).nullish().catch(undefined),
    action: z.enum(['act', 'wait', 'none']).nullish().catch(undefined),
  }).nullish().catch(undefined),
  merge_ids: z.array(z.string()).max(8).nullish().catch(undefined),
  reason: text(300).nullish().catch(undefined),
  constraints: z.array(text(500)).max(20).optional(),
  unresolved: z.array(text(500)).max(20).optional(),
})
export type FollowDecision = z.infer<typeof FollowDecision>
export const CollectionFollowDecision = z.object({
  kind: z.enum(['record','forward','advance','done']),
  step: text(300).nullish(),
  evidence_ids: z.array(z.string()).max(8).nullish(),
  question_status: z.enum(['blocking','alternative']).optional(),
  state: z.object({progress:text(500).nullish(),next:text(500).nullish(),action:z.enum(['act','wait','none']).nullish()}).nullish(),
  merge_ids:z.array(z.string()).max(8).nullish(), reason:text(300).nullish(),
  constraints:z.array(text(500)).max(20), unresolved:z.array(text(500)).max(20),
})

export interface FollowEntry { at: string; through: string; decision: FollowDecision; evidence: WorkEvidence[]; chat?: string }
export interface FollowRecord {

  /** The newest message time judged so far, and the message IDs at exactly that time. */
  through: string
  seen: string[]
  /** The Beijing day the daily counts belong to. */
  day: string
  judged: number
  acted: number
  decisions: FollowEntry[]
}
export const workFollowup = family<FollowRecord>('work-followup:')
/** When following started on this store; a first look never reaches back before it. */
const followingSince = family<string>('work-followup-since:')
/** The ticket progress record kept before the unified follow-up, read once so a ticket's old messages are not judged again. */
const legacyProgress = family<{ through: string; seen: string[] }>('ticket-progress:')
export function followLegacyBoundary(store: Pick<Store,'get'>, work: Work) {
  return store.get(workFollowup(work.id)) ?? (work.kind==='ticket' ? store.get(legacyProgress(work.id)) : undefined)
}

const beijingDay = (time: number) => new Date(time + BEIJING).toISOString().slice(0, 10)
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max)}…` : value

/** The DingTalk conversations a piece of work lives in, without the operator's self-chat. */
export function conversationsOf(store: Pick<Store, 'tickets'>, work: Work, selfChat?: string): string[] {
  const ids = new Set(work.conversations)
  const ticket = work.ticketId ? store.tickets.get(work.ticketId) : undefined
  for (const channel of ticket?.channels ?? []) {
    const id = channel.source === 'dingtalk' ? (channel.address as { conversationId?: unknown } | undefined)?.conversationId : undefined
    if (typeof id === 'string') ids.add(id)
  }
  if (selfChat) ids.delete(selfChat)
  return [...ids]
}

/** Where a look starts: after the last one, or for a first look at the work's start, bounded by `FIRST_LOOK_MS` and `since`. */
function lookStart(store: Pick<Store, 'get' | 'tickets'>, work: Work, matter: Matter | undefined, now: number) {
  const record = followLegacyBoundary(store,work)
  if (record) return { at: record.through, seen: new Set(record.seen) }
  return initialFollowStart(store, work, matter, now)
}

export function initialFollowStart(store: Pick<Store, 'get' | 'tickets'>, work: Work, matter: Matter | undefined, now: number) {
  const ticket = work.ticketId ? store.tickets.get(work.ticketId) : undefined
  const oldest = matter?.sources.map(source => source.at).sort()[0]
  const begun = ticket ? ticket.createdAt : oldest ? new Date(Date.parse(oldest) - 1).toISOString() : ''
  const since = store.get(followingSince('all')) ?? ''
  return { at: [begun, since, new Date(now - FIRST_LOOK_MS).toISOString()].sort().at(-1)!, seen: new Set<string>() }
}

/**
 * Messages from a piece of work's conversations after its last look, oldest first. Left out: messages that already reached
 * its ticket, ones that belong to other open work by attribution or by being part of it, routine acknowledgements and
 * SuperAgent's own notices.
 */
export function workEvidence(store: Store, work: Work, works: readonly Work[], now = Date.now()): WorkEvidence[] {
  const { selfChat, operator } = operatorChat(store)
  const memory = new MatterMemory(store)
  const matter = work.kind === 'matter' ? memory.list().find(item => item.id === work.id) : undefined
  const ticket = work.ticketId ? store.tickets.get(work.ticketId) : undefined
  const reached = new Set(ticket ? [ticket.origin.triggerId, ...ticket.origin.triggerIds,
    ...ticket.inputs.flatMap(input => input.kind === 'trigger' ? [input.triggerId] : [])] : [])
  const elsewhere = new Set(works.filter(other => other.id !== work.id).flatMap(other => other.references?.map(ref=>key(ref.group,ref.message)) ?? []))
  const mine = new Set(work.references?.map(ref=>key(ref.group,ref.message)))
  const ours = (record: { workId: string; ticketId?: string }) => record.workId === work.id || (!!work.ticketId
    && (record.ticketId === work.ticketId || record.workId === ticket?.matterId))
  const start = lookStart(store, work, matter, now)
  const requester = ticket?.mandate.actor.id
  const found = new Map<string, WorkEvidence>()
  for (const conversation of conversationsOf(store, work, selfChat)) {
    for (const message of store.read.dingTalkConversation(conversation, CONVERSATION_READ)) {
      if (message.at < start.at || (message.at === start.at && start.seen.has(message.id)) || reached.has(message.id)) continue
      const meta = dingTalkMeta(message.meta)
      const placed = store.get(attribution(message.id))
      if (store.matterMode && ticket && works.some(other=>other.id!==work.id && other.conversations.includes(conversation))
        && placed?.ticketId!==ticket.id) continue
      if (placed ? !ours(placed) : meta && elsewhere.has(key(conversation,meta.messageId)) && !mine.has(key(conversation,meta.messageId))) continue
      const body = message.text.trim()
      if (!body || isOwnNotice(body) || routineAcknowledgement(body)) continue
      const sender = meta?.senderId
      const from = sender && sender === operator ? 'operator' : sender && sender === requester ? 'requester' : 'other'
      found.set(message.id, { id: message.id, at: message.at, from, ...(sender && from === 'other' ? { sender } : {}), text: clip(body, 800) })
    }
  }
  return [...found.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
}

/** The operator's Codex chat a matter's messages carried text from: a chat whose reply the operator pasted into them. */
export async function findOperatorChat(messages: readonly WorkEvidence[], activities: readonly CodexActivity[],
  turnsOf: (activity: CodexActivity) => Promise<readonly ThreadTurn[] | undefined>): Promise<WorkChat | undefined> {
  const carried = messages.filter(message => message.from === 'operator').map(message => plain(message.text)).filter(value => value.length >= 24)
  if (!carried.length) return undefined
  for (const activity of activities.slice(0, 30)) {
    const replies = (await turnsOf(activity) ?? []).flatMap(turn => turn.final ? [plain(turn.final)] : [])
    if (carried.some(value => replies.some(reply => reply.includes(value.slice(0, 40))))) {
      return { threadId: activity.threadId, workspace: activity.workspace, title: activity.title, owner: 'operator' }
    }
  }
  return undefined
}

/** What the isolated review sees for one look at a piece of work. */
export function followInput(store: Pick<Store, 'triggers' | 'get'>, work: Work, state: { ticket?: Ticket; matter?: Matter },
  evidence: readonly WorkEvidence[], record: FollowRecord | undefined, others: readonly Work[],
  chat?: { chat: WorkChat; turns: readonly ThreadTurn[] }) {
  const { ticket, matter } = state
  const deliveredFacts = new Map(ticket?.inputs.flatMap(input=>input.kind==='trigger' && input.contextExcerpt
    ? [[input.triggerId,input.contextExcerpt] as const] : []))
  const open = (type: 'decision' | 'question') => (matter?.entries ?? [])
    .filter(entry => entry.type === type && !entry.versions[0].resolution).slice(-6).map(entry => clip(entry.versions[0].text, 200))
  const stage = ticket ? ticketStage(ticket) : undefined
  const waiting = ticket ? currentWaiting(store, ticket) : undefined
  const report = ticket?.assignments.flatMap(assignment => assignment.report ? [assignment.report] : []).at(-1)
  return {
    work: ticket ? { work_id: work.id, kind: 'ticket' as const, title: ticket.title, scope: ticket.mandate.scope, created_at: ticket.createdAt,
      ...(stage ? { stage: stage.stage, ...('action' in stage && stage.action ? { action: stage.action } : {}) } : {}) }
      : { work_id: work.id, kind: 'matter' as const, title: work.title, progress: clip(matter?.progress ?? '', 300),
        next: clip(matter?.next ?? '', 300), action: matter?.action ?? 'wait', updated_at: work.updatedAt,
        decisions: open('decision'), open_questions: open('question') },
    ...(ticket ? { requests: ticket.origin.triggerIds.slice(0, 6).flatMap(id => (trigger => trigger?.text.trim()
      ? [{ id, at: trigger.at, text: clip(safeBody(trigger.text.trim()), 600) }] : [])(store.triggers.get(id))),
    latest_report: report ? { state: report.state, at: report.at, summary: clip(report.summary, 1500) } : null,
    ...(waiting ? { waiting: { for: waiting.for, what: waiting.what, ...(waiting.until ? { until: waiting.until } : {}) } } : {}) } : {}),
    other_work_here: others.map(other => ({ work_id: other.id, kind: other.kind, title: other.title })),
    earlier_evidence: (record?.decisions ?? []).flatMap(entry => entry.evidence).slice(-8)
      .map(({ id, at, from, origin, image, text: body }) => ({ id, at, from, origin, image, text: clip(deliveredFacts.get(id) ?? safeBody(body), 300) })),
    previous_decisions: (record?.decisions ?? []).slice(-3).map(entry => ({ at: entry.at, kind: entry.decision.kind,
      ...(entry.decision.step ? { step: entry.decision.step } : {}) })),
    new_evidence: evidence,
    codex_chat: chat ? { thread_id: chat.chat.threadId, title: chat.chat.title, owner: chat.chat.owner, running: chat.turns.at(-1)?.status === 'running',
      recent_turns: chat.turns.slice(-4).map(turn => ({ by: turn.by, at: new Date(turn.startedAt).toISOString(), status: turn.status,
        ...(turn.text ? { asked: clip(turn.text, 300) } : {}), ...(turn.final ? { replied: clip(turn.final, 600) } : {}) })) } : null,
  }
}
export type FollowInput = ReturnType<typeof followInput> & {
  context_only?: { id:string; at:string; origin?:DingTalkOrigin; kind:'image'|'fragment'; status?:ImageReading['status'] }[]
  pending_question?: { text: string; quoted_questions: Record<string,string> }
  collection_batch?: { more: boolean; prior: readonly FollowDecision[]; evidence_ids: readonly string[] }
}
export interface FollowBatch {
  evidence: WorkEvidence[]
  more: boolean
  rollback?: boolean
  latest: number
  prior: FollowDecision[]
  priorValid: boolean
  proof: CollectionStepProof
  valid(): boolean
  confirm(decision: FollowDecision, action?: { forwarded: string[]; stepId?: string }): void
}

/**
 * Keeps cited IDs that are in the judged evidence; a forward, advance or done without any becomes a record. Only a ticket
 * takes forwarded messages, and only ones the operator did not write: their own words to others are their work.
 */
export function groundedDecision(decision: FollowDecision, evidence: readonly WorkEvidence[], kind: Work['kind'] = 'ticket'): FollowDecision {
  if (decision.kind === 'record') return decision
  const ids = new Set(evidence.filter(item => !passiveEvidence(item) &&
    (decision.kind !== 'forward' || (kind === 'ticket' && item.from !== 'operator'))).map(item => item.id))
  const cited = [...new Set((decision.evidence_ids ?? []).filter(id => ids.has(id)))]
  if (!cited.length || (decision.kind === 'advance' && !decision.step)) {
    return { ...decision, kind: 'record', reason: `未引用本次消息：${decision.reason ?? ''}`.slice(0, 300) }
  }
  return { ...decision, evidence_ids: cited }
}

// Only the collection cursor and history views remain. Main owns all follow-up decisions.
function passiveEvidence(item:WorkEvidence){return !!item.image || imageMarker(item.text)}

/** The recorded judgments and latest step of a piece of work, newest last. */
export function followView(store: Pick<Store, 'get'>, workId: string, now = Date.now()) {
  const record = store.get(workFollowup(workId))
  const today = record?.day === beijingDay(now)
  return { step: store.get(workStep(workId)) ?? null, through: record?.through ?? null,
    judgedToday: today ? record.judged : 0, actedToday: today ? record.acted : 0, decisions: (record?.decisions ?? []).map(entry=>({...entry,
      evidence:entry.evidence.map(({image,text,...item})=>({...item,text:safeBody(text),...(image && {image:{status:image.status}})}))})) }
}
