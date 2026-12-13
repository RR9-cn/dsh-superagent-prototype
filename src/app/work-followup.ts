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
import { z } from 'zod'
import { key, ticketStage, type Ticket } from '../core/index.ts'
import { family } from '../kv.ts'
import { dingTalkMeta } from '../sources/dingtalk.ts'
import type { CodexActivity } from '../executor/codex-activity.ts'
import type { ThreadTurn } from '../executor/codex-thread-log.ts'
import { attribution, openWorks, plain, workChats, type Work } from './attribution.ts'
import { isOwnNotice, operatorChat } from './dingtalk-notify.ts'
import { routineAcknowledgement } from './dingtalk-memory-signal.ts'
import { PollAgain, type Effects } from './effects.ts'
import { MatterMemory, type Matter } from './matter-memory.ts'
import type { Store } from './store.ts'
import { currentWaiting } from './ticket-waiting.ts'
import { currentStep, workStep, type WorkChat, type WorkEvidence, type WorkStep } from './work-steps.ts'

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
  state: z.object({
    progress: text(500).nullish().catch(undefined),
    next: text(500).nullish().catch(undefined),
    action: z.enum(['act', 'wait', 'none']).nullish().catch(undefined),
  }).nullish().catch(undefined),
  merge_ids: z.array(z.string()).max(8).nullish().catch(undefined),
  reason: text(300).nullish().catch(undefined),
})
export type FollowDecision = z.infer<typeof FollowDecision>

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

const beijingDay = (time: number) => new Date(time + BEIJING).toISOString().slice(0, 10)
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max)}…` : value

/** The DingTalk conversations a piece of work lives in, without the operator's self-chat. */
function conversationsOf(store: Pick<Store, 'tickets'>, work: Work, selfChat?: string): string[] {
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
  const record = store.get(workFollowup(work.id)) ?? (work.kind === 'ticket' ? store.get(legacyProgress(work.id)) : undefined)
  if (record) return { at: record.through, seen: new Set(record.seen) }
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
  const elsewhere = new Set(works.filter(other => other.id !== work.id).flatMap(other => other.messages))
  const mine = new Set(work.messages)
  const ticketOf = (workId: string) => memory.list(true).find(item => item.id === workId)?.ticketId
  const ours = (record: { workId: string; ticketId?: string }) => record.workId === work.id || (!!work.ticketId
    && (record.ticketId === work.ticketId || ticketOf(record.workId) === work.ticketId))
  const start = lookStart(store, work, matter, now)
  const requester = ticket?.mandate.actor.id
  const found = new Map<string, WorkEvidence>()
  for (const conversation of conversationsOf(store, work, selfChat)) {
    for (const message of store.read.dingTalkConversation(conversation, CONVERSATION_READ)) {
      if (message.at < start.at || (message.at === start.at && start.seen.has(message.id)) || reached.has(message.id)) continue
      const meta = dingTalkMeta(message.meta)
      const placed = store.get(attribution(message.id))
      if (placed ? !ours(placed) : meta && elsewhere.has(meta.messageId) && !mine.has(meta.messageId)) continue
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
      ? [{ id, at: trigger.at, text: clip(trigger.text.trim(), 600) }] : [])(store.triggers.get(id))),
    latest_report: report ? { state: report.state, at: report.at, summary: clip(report.summary, 1500) } : null,
    ...(waiting ? { waiting: { for: waiting.for, what: waiting.what, ...(waiting.until ? { until: waiting.until } : {}) } } : {}) } : {}),
    other_work_here: others.map(other => ({ work_id: other.id, kind: other.kind, title: other.title })),
    earlier_evidence: (record?.decisions ?? []).flatMap(entry => entry.evidence).slice(-8)
      .map(({ id, at, from, text: body }) => ({ id, at, from, text: clip(body, 300) })),
    previous_decisions: (record?.decisions ?? []).slice(-3).map(entry => ({ at: entry.at, kind: entry.decision.kind,
      ...(entry.decision.step ? { step: entry.decision.step } : {}) })),
    new_evidence: evidence,
    codex_chat: chat ? { thread_id: chat.chat.threadId, title: chat.chat.title, owner: chat.chat.owner, running: chat.turns.at(-1)?.status === 'running',
      recent_turns: chat.turns.slice(-4).map(turn => ({ by: turn.by, at: new Date(turn.startedAt).toISOString(), status: turn.status,
        ...(turn.text ? { asked: clip(turn.text, 300) } : {}), ...(turn.final ? { replied: clip(turn.final, 600) } : {}) })) } : null,
  }
}
export type FollowInput = ReturnType<typeof followInput>

/**
 * Keeps cited IDs that are in the judged evidence; a forward, advance or done without any becomes a record. Only a ticket
 * takes forwarded messages, and only ones the operator did not write: their own words to others are their work.
 */
export function groundedDecision(decision: FollowDecision, evidence: readonly WorkEvidence[], kind: Work['kind'] = 'ticket'): FollowDecision {
  if (decision.kind === 'record') return decision
  const ids = new Set(evidence.filter(item => decision.kind !== 'forward' || (kind === 'ticket' && item.from !== 'operator')).map(item => item.id))
  const cited = (decision.evidence_ids ?? []).filter(id => ids.has(id))
  if (!cited.length || (decision.kind === 'advance' && !decision.step)) {
    return { ...decision, kind: 'record', reason: `未引用本次消息：${decision.reason ?? ''}`.slice(0, 300) }
  }
  return { ...decision, evidence_ids: cited }
}

export interface FollowHost {
  store: Store
  effects: Pick<Effects, 'handle' | 'enqueue' | 'pending'>
  judge(input: FollowInput): Promise<FollowDecision>
  authorized(ticket: Ticket): boolean
  paused(): boolean
  /** The Codex chat DSH bound to a ticket. */
  ticketChat?(ticket: Ticket): { threadId: string; workspace: string } | undefined
  /** Recent Codex chats in authorized workspaces, read from local history, to find a matter's chat. */
  activities?(): Promise<CodexActivity[]>
  /** The latest turns of a Codex chat, the operator's own included. */
  turns?(chat: Pick<WorkChat, 'workspace' | 'threadId'>): Promise<readonly ThreadTurn[] | undefined>
  /** Whether the operator works in a ticket's chat. */
  operatorActive?(ticket: Ticket): boolean
  /** Sends a person's messages to a ticket's Codex chat as they were written; returns the IDs that reached it. */
  forward?(ticket: Ticket, triggerIds: readonly string[]): string[]
  /** Announces a step; returns false when the work already counts one down. */
  propose?(step: Omit<WorkStep, 'proposedAt' | 'dueAt' | 'state'>): boolean
  now?(): number
}

/** The chat a piece of work is pushed in: a ticket's own, or the latest chat a matter picked up or the operator carried text from. */
async function chatOf(host: FollowHost, work: Work, ticket: Ticket | undefined, evidence: readonly WorkEvidence[], time: number) {
  if (ticket) {
    const bound = host.ticketChat?.(ticket)
    return bound ? { ...bound, title: ticket.title, owner: 'dsh' as const } : undefined
  }
  const picked = (host.store.get(workChats(work.id)) ?? []).at(-1)
  if (picked) return { threadId: picked.threadId, workspace: picked.workspace, title: picked.title ?? picked.threadId.slice(0, 8), owner: 'operator' as const }
  if (!host.activities || !host.turns) return undefined
  const earlier = (host.store.get(workFollowup(work.id))?.decisions ?? []).flatMap(entry => entry.evidence)
  const found = await findOperatorChat([...earlier, ...evidence], await host.activities(),
    activity => host.turns!({ workspace: activity.workspace, threadId: activity.threadId }))
  if (found) {
    host.store.set(workChats(work.id), [...host.store.get(workChats(work.id)) ?? [], { threadId: found.threadId, workspace: found.workspace,
      title: found.title, by: 'pasted', at: new Date(time).toISOString() }])
  }
  return found
}

/**
 * Registers the follow-up. Every minute each open piece of work with new messages quiet for two minutes gets one look,
 * unless its daily judgments are used up, or, for a ticket, Codex runs a turn for it or the operator works in its chat.
 */
export function followWork(host: FollowHost): void {
  const { store, effects } = host
  const now = host.now ?? Date.now
  const memory = new MatterMemory(store)
  if (!store.get(followingSince('all'))) store.set(followingSince('all'), new Date(now()).toISOString())
  const ticketOf = (work: Work) => work.ticketId ? store.tickets.get(work.ticketId) : undefined
  const eligible = (work: Work) => {
    const ticket = ticketOf(work)
    if (work.kind === 'matter') return true
    return !!ticket && !ticket.ended && host.authorized(ticket) && ticketStage(ticket).stage !== 'working' && !host.operatorActive?.(ticket)
  }
  const exhausted = (work: Work, time: number) => {
    const record = store.get(workFollowup(work.id))
    return !!record && record.day === beijingDay(time) && record.judged >= (store.settings().eval.followDailyJudgments ?? FOLLOW_DAILY_JUDGMENTS)
  }
  effects.handle('work-followup-scan', async () => {
    if (host.paused()) throw new PollAgain('Follow-up is paused', SCAN_MS)
    const time = now()
    const works = openWorks(store, time)
    for (const work of works) {
      if (effects.pending('work-followup', work.id) || !eligible(work) || exhausted(work, time)) continue
      const latest = workEvidence(store, work, works, time).at(-1)
      if (latest && time - Date.parse(latest.at) >= FOLLOW_QUIET_MS) effects.enqueue('work-followup', work.id, { workId: work.id, through: latest.at })
    }
    throw new PollAgain('Next follow-up scan', SCAN_MS)
  }, { limit: () => host.paused() ? 0 : 1 })

  effects.handle('work-followup', async ({ workId, through }) => {
    const time = now()
    const works = openWorks(store, time)
    const work = works.find(item => item.id === workId)
    if (!work || !eligible(work)) return
    const evidence = workEvidence(store, work, works, time).filter(item => item.at <= through).slice(-FOLLOW_EVIDENCE_LIMIT)
    if (!evidence.length) return
    const ticket = ticketOf(work)
    const matter = work.kind === 'matter' ? memory.list().find(item => item.id === work.id) : undefined
    const chat = await chatOf(host, work, ticket, evidence, time)
    const turns = chat && host.turns ? await host.turns(chat).catch(() => undefined) ?? [] : []
    const others = works.filter(other => other.id !== work.id && other.conversations.some(id => work.conversations.includes(id)))
    const record = store.get(workFollowup(workId))
    const decision = groundedDecision(await host.judge(followInput(store, work, { ...(ticket ? { ticket } : {}), ...(matter ? { matter } : {}) },
      evidence, record, others, chat ? { chat, turns } : undefined)), evidence, work.kind)
    store.atomic(() => {
      const saved = store.get(workFollowup(workId))
      if (saved && saved.through > through) return
      if (ticket && store.tickets.get(ticket.id)?.ended) return
      const last = evidence.at(-1)!.at
      const day = beijingDay(time)
      const today = saved?.day === day
      const acted = today ? saved.acted : 0
      if (matter) {
        const filed = evidence.flatMap(message => {
          const trigger = store.triggers.get(message.id)
          const meta = dingTalkMeta(trigger?.meta)
          return trigger && meta ? [{ evidenceId: key('matter-dingtalk', trigger.id), source: 'DingTalk' as const, at: trigger.at,
            group: meta.conversationId, reference: meta.messageId, content: trigger.text.slice(0, 1000), triggerId: trigger.id,
            sender: trigger.actor.id, ...(trigger.addressed ? { addressed: trigger.addressed } : {}) }] : []
        })
        const merges = (decision.merge_ids ?? []).filter(id => others.some(other => other.kind === 'matter' && other.id === id))
        memory.applyFollowup(matter.id, { title: matter.title, progress: decision.state?.progress || matter.progress || clip(evidence.at(-1)!.text, 300),
          next: decision.state?.next ?? matter.next, action: decision.kind === 'done' ? 'none' : decision.state?.action ?? matter.action,
          ...(decision.reason ? { reason: decision.reason } : {}) }, filed, merges)
      }
      // A forward, and a confirmation that the ticket is done, reach its Codex chat as written; never the operator's own words.
      if ((decision.kind === 'forward' || decision.kind === 'done') && ticket && host.forward) {
        const own = new Set(evidence.filter(item => item.from === 'operator').map(item => item.id))
        const ids = decision.evidence_ids!.filter(id => !own.has(id))
        if (ids.length) host.forward(ticket, ids)
      }
      const step = decision.kind === 'advance' && decision.step && acted < (store.settings().eval.followDailySteps ?? FOLLOW_DAILY_STEPS) && !currentStep(store, workId)
        && (ticket || chat) && host.propose ? decision.step : undefined
      const proposed = step ? host.propose!({ id: key('work-step', workId, last), workId, kind: work.kind, title: work.title,
        ...(chat ? { chat } : {}), step, reason: decision.reason ?? '',
        evidence: evidence.filter(item => decision.evidence_ids!.includes(item.id)) }) : false
      const seen = [...(saved?.through === last ? saved.seen : []), ...evidence.filter(item => item.at === last).map(item => item.id)]
      store.set(workFollowup(workId), { through: last, seen: [...new Set(seen)], day, judged: (today ? saved.judged : 0) + 1,
        acted: acted + (proposed ? 1 : 0),
        decisions: [...saved?.decisions ?? [], { at: new Date(time).toISOString(), through: last, decision, evidence,
          ...(chat ? { chat: chat.threadId } : {}) }].slice(-KEPT_DECISIONS) })
    })
  }, { limit: () => host.paused() ? 0 : 1, retry: [30_000, 600_000] })

  if (!effects.pending('work-followup-scan', 'scan')) effects.enqueue('work-followup-scan', 'scan', {})
}

/** Attaches each message to the ticket without following its thread; one the ticket cannot take is skipped. */
export function forwardTo(engine: { attach(ticketId: string, triggerId: string, note?: string, subscribe?: boolean): unknown }) {
  return (ticket: Ticket, triggerIds: readonly string[]) => triggerIds.filter(id => {
    try { engine.attach(ticket.id, id, undefined, false); return true } catch { return false }
  })
}

/** The recorded judgments and latest step of a piece of work, newest last. */
export function followView(store: Pick<Store, 'get'>, workId: string, now = Date.now()) {
  const record = store.get(workFollowup(workId))
  const today = record?.day === beijingDay(now)
  return { step: store.get(workStep(workId)) ?? null, through: record?.through ?? null,
    judgedToday: today ? record.judged : 0, actedToday: today ? record.acted : 0, decisions: record?.decisions ?? [] }
}
