/**
 * Work views: every Ticket and every matter not started as a Ticket in one list, grouped by whom it waits on, and one piece
 * of work's course: the DingTalk messages that belong to it with what DSH did with each, its follow-up judgments, its step,
 * its Codex reports and the turns of its Codex chats, in time order.
 */
import { key, ticketStage, type Ticket, type WorkerReport } from '../../core/index.ts'
import type { ThreadTurn } from '../../executor/codex-thread-log.ts'
import { dingTalkMeta } from '../../sources/dingtalk.ts'
import { attribution, workChats } from '../attribution.ts'
import { operatorChat } from '../dingtalk-notify.ts'
import { MatterMemory, type Matter } from '../matter-memory.ts'
import type { Store } from '../store.ts'
import { workFollowup, type FollowDecision } from '../work-followup.ts'
import { WORK_GROUPS, type WorkGroup } from '../api.ts'
import { currentStep, stepQuote, workStep, type WorkStep } from '../work-steps.ts'
import { page, snapshot, type ActorView, type ViewHost } from './records.ts'
import { preview } from './text.ts'
import { ticketRow } from './tickets.ts'

type Group = Exclude<WorkGroup, 'active'>
const ENDED_SHOWN = 200
const TURNS_SHOWN = 30

function stepView(step: WorkStep | undefined) {
  return step ? { id: step.id, text: preview(step.step, 200), quote: stepQuote(step), dueAt: step.dueAt,
    ...(step.chat ? { chat: step.chat.title } : {}) } : undefined
}
/** A Ticket waits on a person, works, waits between turns or ended; a step counting down always needs the operator. */
function ticketGroup(store: Store, ticket: Ticket): Group {
  if (currentStep(store, ticket.id)) return 'you'
  const { stage } = ticketStage(ticket)
  return stage === 'person' ? 'you' : stage === 'working' ? 'working' : stage === 'idle' ? 'waiting' : 'done'
}
/** A matter the operator can move is watched, one waiting on someone or something waits, and one settled is done. */
function matterGroup(store: Store, matter: Matter): Group {
  if (currentStep(store, matter.id)) return 'you'
  if (matter.closed || matter.dismissed || matter.action === 'none') return 'done'
  return matter.action === 'act' ? 'watch' : 'waiting'
}

export function workList(host: ViewHost, group: WorkGroup, offset: number, limit: number) {
  const view = snapshot(host)
  const { store } = view
  const memory = new MatterMemory(store)
  const ended = store.tickets.list().filter(ticket => ticket.ended).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, ENDED_SHOWN)
  const tickets = [...store.tickets.open(), ...ended].map(ticket => ({ group: ticketGroup(store, ticket), at: ticket.updatedAt,
    row: { kind: 'ticket' as const, id: ticket.id, ticket: ticketRow(view, ticket),
      ...(step => step ? { step } : {})(stepView(currentStep(store, ticket.id))) } }))
  const matters = memory.list(true).filter(matter => !matter.ticketId).map(matter => {
    const people = [...new Set(matter.sources.flatMap(source => source.sender ? [source.sender] : []))]
    return { group: matterGroup(store, matter), at: matter.at,
      row: { kind: 'matter' as const, id: matter.id, title: matter.title, at: matter.at, action: matter.action,
        next: preview(matter.next || matter.progress, 160), messages: matter.sources.length, people: people.length,
        chats: (store.get(workChats(matter.id)) ?? []).map(chat => chat.title ?? chat.threadId.slice(0, 8)),
        ...(step => step ? { step } : {})(stepView(currentStep(store, matter.id))) } }
  })
  const all = [...tickets, ...matters].sort((a, b) => b.at.localeCompare(a.at))
  const counts = Object.fromEntries(WORK_GROUPS.map(name => [name, all.filter(item => name === 'active' ? item.group !== 'done'
    : item.group === name).length])) as Record<WorkGroup, number>
  const shown = all.filter(item => group === 'active' ? item.group !== 'done' : item.group === group)
  // Within a group, what needs the operator comes first, then newest first.
  const result = page(shown.sort((a, b) => Number(b.group === 'you') - Number(a.group === 'you')), offset, limit)
  return { ...result, items: result.items.map(item => ({ ...item.row, group: item.group })), counts }
}
export type WorkListView = ReturnType<typeof workList>

/**
 * What DSH did with a message at intake: its Decision, and the work attribution placed it in. An ignore that kept the message
 * with a matter, or with the work attribution found, is `filed` rather than ignored.
 */
function intakeOf(store: Store, triggerId: string) {
  const decisionId = store.triggers.disposition(triggerId)?.decisionId
  const decision = decisionId ? store.decisions.get(decisionId) : undefined
  const placed = store.get(attribution(triggerId))
  const reason = typeof decision?.reason === 'string' ? decision.reason : undefined
  const kind = decision?.kind === 'ignore' && (placed || typeof decision.audit?.matter === 'string') ? 'filed' as const : decision?.kind
  return decision || placed ? { ...(kind ? { decision: kind, ...(reason ? { reason: preview(reason, 240) } : {}) } : {}),
    ...(placed ? { via: placed.via } : {}) } : undefined
}

export type WorkEvent = { at: string } & (
  | { kind: 'message'; id: string; actor: ActorView; operator: boolean; text: string; intake?: ReturnType<typeof intakeOf>
      origin?: { conversationId: string; messageId: string; senderId: string }; senderName?: string }
  | { kind: 'turn'; chat: string; by: string; status: string; asked?: string; replied?: string }
  | { kind: 'followup'; decision: FollowDecision['kind']; reason?: string; step?: string; cited: number }
  | { kind: 'step'; text: string; state: WorkStep['state']; why?: string; settledAt?: string }
  | { kind: 'report'; state: WorkerReport['state']; summary: string })

/** The Codex chats a piece of work is pushed in: DSH's own chat for a Ticket and the operator's chats it picked up. */
export function chatsOf(store: Store, workId: string): { threadId: string; workspace: string; title: string; owner: 'dsh' | 'operator' }[] {
  const row = store.db.prepare("SELECT json_extract(value, '$.workspace') AS workspace, json_extract(value, '$.threadId') AS thread FROM codex_ticket_binding WHERE ticket = ?")
    .get(workId) as { workspace?: unknown; thread?: unknown } | undefined
  const bound = typeof row?.workspace === 'string' && typeof row.thread === 'string'
    ? [{ threadId: row.thread, workspace: row.workspace, title: store.tickets.get(workId)?.title ?? row.thread.slice(0, 8), owner: 'dsh' as const }] : []
  const picked = (store.get(workChats(workId)) ?? []).filter(chat => !bound.some(item => item.threadId === chat.threadId))
    .map(chat => ({ threadId: chat.threadId, workspace: chat.workspace, title: chat.title ?? chat.threadId.slice(0, 8), owner: 'operator' as const }))
  return [...bound, ...picked]
}

/** One piece of work with its course, newest last; `turns` are the latest turns of each of its Codex chats. */
export function workDetail(host: ViewHost, id: string, turns: Record<string, readonly ThreadTurn[]> = {}) {
  const view = snapshot(host)
  const { store } = view
  const ticket = store.tickets.get(id)
  const matter = ticket ? undefined : new MatterMemory(store).list(true).find(item => item.id === id)
  if (!ticket && !matter) return undefined
  const { operator } = operatorChat(store)
  const messages = new Set<string>(ticket ? [ticket.origin.triggerId, ...ticket.origin.triggerIds,
    ...ticket.inputs.flatMap(input => input.kind === 'trigger' ? [input.triggerId] : [])]
    : matter!.sources.flatMap(source => source.triggerId ? [source.triggerId] : source.source === 'DingTalk' ? [key('dingtalk', source.group, source.reference)] : []))
  for (const name of store.keys(attribution)) {
    if (store.get(name)?.workId === id || store.get(name)?.ticketId === id) messages.add(name.slice(attribution.prefix.length))
  }
  const record = store.get(workFollowup(id))
  for (const entry of record?.decisions ?? []) for (const item of entry.evidence) messages.add(item.id)
  const events: WorkEvent[] = []
  for (const triggerId of messages) {
    const trigger = store.triggers.get(triggerId)
    if (!trigger) continue
    const intake = intakeOf(store, triggerId)
    const meta = dingTalkMeta(trigger.meta)
    events.push({ kind: 'message', at: trigger.at, id: trigger.id, actor: view.actor(trigger.actor, trigger.human),
      ...(meta ? { origin: { conversationId: meta.conversationId, messageId: meta.messageId, senderId: meta.senderId } } : {}),
      operator: !!operator && trigger.actor.id === operator, text: preview(trigger.text, 600), ...(intake ? { intake } : {}) })
  }
  for (const entry of record?.decisions ?? []) {
    events.push({ kind: 'followup', at: entry.at, decision: entry.decision.kind, cited: entry.decision.evidence_ids?.length ?? 0,
      ...(entry.decision.reason ? { reason: preview(entry.decision.reason, 300) } : {}),
      ...(entry.decision.step ? { step: preview(entry.decision.step, 300) } : {}) })
  }
  const step = store.get(workStep(id))
  if (step) events.push({ kind: 'step', at: step.proposedAt, text: preview(step.step, 300), state: step.state,
    ...(step.why ? { why: step.why } : {}), ...(step.settledAt ? { settledAt: step.settledAt } : {}) })
  for (const assignment of ticket?.assignments ?? []) {
    if (assignment.report) events.push({ kind: 'report', at: assignment.report.at, state: assignment.report.state, summary: preview(assignment.report.summary, 600) })
  }
  const chats = chatsOf(store, id)
  for (const chat of chats) {
    for (const turn of (turns[chat.threadId] ?? []).slice(-TURNS_SHOWN)) {
      events.push({ kind: 'turn', at: new Date(turn.startedAt).toISOString(), chat: chat.title, by: turn.by, status: turn.status,
        ...(turn.text ? { asked: preview(turn.text, 400) } : {}), ...(turn.final ? { replied: preview(turn.final, 600) } : {}) })
    }
  }
  events.sort((a, b) => a.at.localeCompare(b.at))
  return { id, kind: ticket ? 'ticket' as const : 'matter' as const, title: ticket?.title ?? matter!.title,
    group: ticket ? ticketGroup(store, ticket) : matterGroup(store, matter!),
    ...(matter ? { matter: { at: matter.at, action: matter.action, progress: matter.progress, next: matter.next,
      background: matter.background, reason: matter.reason ?? '' } } : {}),
    ...(step => step ? { step } : {})(stepView(currentStep(store, id))),
    chats: chats.map(({ threadId, title, owner }) => ({ threadId, title, owner })), events }
}
export type WorkDetailView = NonNullable<ReturnType<typeof workDetail>>
