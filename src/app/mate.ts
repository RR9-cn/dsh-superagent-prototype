import {workerStatus} from './worker-inbox.ts'
/** Read-only desktop companion data and loopback endpoint discovery. */
import { record } from '../kv.ts'
import { primaryTickets, following,nextForMatter,operatorWorking } from './matter-return.ts'
import { matterProtocol } from './matter-schema.ts'
import { randomUUID } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { latestAssignment, latestReport, ticketStage, type Decision, type Ticket } from '../core/index.ts'
import { MatterMemory, type Matter } from './matter-memory.ts'
import type { Store } from './store.ts'
import { newestFirst } from './views/records.ts'
import { preview } from './views/text.ts'
import { currentReminder, reminderState } from './ticket-reminders.ts'
import { currentWaiting, messagesSince, waitingDue } from './ticket-waiting.ts'
import { dingTalkMeta } from '../sources/dingtalk.ts'
import { initiative, currentStep, stepQuote, type WorkStep } from './work-steps.ts'

/** At most this many matters and proposals reach the panel; the rest are counted. */
export const quietMode = record<boolean>('mate-quiet')
const MATTER_LIMIT = 6
const PROPOSAL_LIMIT = 4
const PROPOSAL_WINDOW_MS = 3 * 24 * 3_600_000
/** A matter not updated for this long is folded away as stale. */
const STALE_AFTER_MS = 3 * 24 * 3_600_000
/** Stale matters are listed for clearing up, up to this many. */
const STALE_LIMIT = 100
/** Only recent Decisions can hold an open proposal, so the 4-second poll reads a bounded tail. */
const RECENT_DECISIONS = 300

type MateWaiting = { for: string; what: string; until?: string; due: string; overdue: boolean; newMessages: number; latestMessage?: string }

function mateTicket(ticket: Ticket, codexThreadId?: string, remindedAt?: string, next?: string, waiting?: MateWaiting, step?: WorkStep) {
  const report = latestReport(ticket)
  const startedAt = latestAssignment(ticket)?.startedAt
  const stage = ticketStage(ticket)
  const summary = ticket.attention?.question ?? ticket.delivery?.error ?? report?.summary ?? ''
  return { id: ticket.id, title: ticket.title, ...stage, executionTarget: ticket.executionTarget,
    source: (ticket.mandate.authorization?.facts[0] as {source?:string}|undefined)?.source??ticket.mandate.actor.source, strength: ticket.mandate.strength,
    ...(ticket.mandate.scope ? { scope:ticket.mandate.authorization?[ticket.mandate.authorization.workspace,ticket.mandate.authorization.environment,'委托 Codex','v'+ticket.mandate.authorization.version].join(' · '):preview(ticket.mandate.scope,160) } : {}), updatedAt: ticket.updatedAt, reportAt: report?.at, endedAt: ticket.ended?.at,
    summary: preview(stage.stage === 'person' && stage.action === 'acceptance_failed'
      ? summary.replace(/^自动验收未通过\n/, '') : summary, 220),
    ...(codexThreadId ? { codexThreadId } : {}), ...(remindedAt ? { remindedAt } : {}),
    ...(next ? { next: preview(next, 160) } : {}), ...(startedAt ? { startedAt } : {}), ...(waiting ? { waiting } : {}),
    ...(step ? { step: { id: step.id, preference:step.preference, proposedAt:step.proposedAt, visibleAt:step.visibleAt, text: preview(step.step, 200), quote: stepQuote(step), reason: preview(step.reason, 200), dueAt: step.dueAt } } : {}) }
}

/** What an idle ticket waits for from someone else, and whether its reminder already says it is overdue. */
function waitingOf(store: Store, ticket: Ticket): MateWaiting | undefined {
  const waiting = currentWaiting(store, ticket)
  if (!waiting) return undefined
  const conversation = dingTalkMeta(store.triggers.get(ticket.origin.triggerId)?.meta)?.conversationId
  const messages = conversation ? messagesSince(store, conversation, waiting.since) : { count: 0 }
  const reminded = currentReminder(store, ticket)
  return { for: waiting.for, what: waiting.what, ...(waiting.until ? { until: waiting.until } : {}),
    due: new Date(waitingDue(waiting)).toISOString(), overdue: !!reminded && reminderState(store, ticket)?.overdue === true,
    newMessages: messages.count, ...(messages.latest ? { latestMessage: preview(messages.latest, 120) } : {}) }
}

/**
 * Matters it noticed that are not tickets yet: ready to move first, then the ones waiting on a change, newest first.
 * Ones not updated for three days are listed apart, so they can be cleared up without crowding the current ones.
 */
function watchedMatters(store: Store, matters: readonly Matter[], now: number) {
  const open = matters.filter(matter => (!matter.closed&&!matter.dismissed&&(matter.action === 'act' || matter.action === 'wait'||workerStatus(store,matter.id))))
    .sort((a, b) => (a.action === b.action ? 0 : a.action === 'act' ? -1 : 1) || b.at.localeCompare(a.at))
  const since = new Date(now - STALE_AFTER_MS).toISOString()
  const fresh = open.filter(matter => matter.at >= since)
  const stale = open.filter(matter => matter.at < since)
  const card = (matter: Matter) => {
    const open = (type: 'decision' | 'question') => (matter.entries ?? []).filter(entry => entry.type === type && !entry.versions[0].resolution).length
    const question = matter.entries?.find(entry => entry.type === 'question' && !entry.versions[0].resolution)?.versions[0]
    return { id: matter.id, title: matter.title, judgement: matter.action === 'act' ? 'ready' as const : 'waiting' as const,
      next: preview(nextForMatter(store,matter) || matter.progress, 160), at: matter.at,
      ...(question?.waitingFor ? { waitingFor: preview(question.waitingFor, 60) } : {}),
      ...(matter.sources[0] ? { source: matter.sources[0].source } : {}),
      decisions: open('decision'), questions: open('question'), messages: matter.sources.length,
      ...((step => step ? { step: { id: step.id, workId: matter.id, text: preview(step.step, 200), quote: stepQuote(step),
        reason: preview(step.reason, 200), dueAt: step.dueAt, ...(step.chat ? { chat: step.chat.title } : {}) } } : {})(currentStep(store, matter.id))) }
  }
  return {
    matters: fresh.slice(0, MATTER_LIMIT).map(card),
    mattersMore: Math.max(0, fresh.length - MATTER_LIMIT),
    staleMatters: stale.slice(0, STALE_LIMIT).map(card),
    staleCount: stale.length,
  }
}

/** Requests the assessment would have accepted in observe mode, still the latest decision on their Trigger. */
function proposals(store: Store, now: number) {
  const rows = store.db.prepare(`SELECT value FROM decision WHERE rowid > (SELECT coalesce(max(rowid), 0) - ${RECENT_DECISIONS} FROM decision)
    ORDER BY rowid DESC`).all()
  const since = new Date(now - PROPOSAL_WINDOW_MS).toISOString()
  return rows.flatMap(row => {
    const decision = JSON.parse(String(row.value)) as Decision
    const proposal = decision.audit?.proposal as { title?: unknown; scope?: unknown } | undefined
    const triggerId = decision.triggerIds[0]
    if (decision.kind !== 'ignore' || decision.audit?.would_accept !== true || decision.at < since
      || typeof proposal?.title !== 'string' || !triggerId) return []
    if (store.triggers.disposition(triggerId)?.decisionId !== decision.id) return []
    const trigger = store.triggers.get(triggerId)
    return [{ id: decision.id, title: preview(proposal.title, 120), at: decision.at,
      ...(typeof proposal.scope === 'string' && proposal.scope !== proposal.title ? { scope: preview(proposal.scope, 160) } : {}),
      ...(trigger ? { source: trigger.source, request: preview(trigger.text, 160) } : {}) }]
  }).slice(0, PROPOSAL_LIMIT)
}

export function mateSnapshot(store: Store, now = Date.now(), denied=new Set<string>()) {
  const memory = new MatterMemory(store)
  const notes = new Map(memory.ticketNotes(store.tickets.open()).map(note => [note.id, note]))
  const boundThread = store.db.prepare("SELECT json_extract(value, '$.threadId') AS threadId FROM codex_ticket_binding WHERE ticket = ?")
  const all=store.tickets.list().filter(t=>!t.matterId||!denied.has(t.matterId))
  const open=all.filter(t=>!t.ended)
  const active=new Set(open.map(t=>t.matterId))
  const matters=memory.list().filter(m=>!denied.has(m.id))
  const index=new Map(matters.map(m=>[m.id,m]))
  const rules=store.matterMode ? new Map(store.settings().policy.rules.map(rule=>[rule.id,rule.name])):new Map<string,string>()
  const present = (ticket: Ticket, primary=true) => {
    const row = ticket.executionTarget === 'codex' ? boundThread.get(ticket.id) as { threadId?: unknown } | undefined : undefined
    const card = mateTicket(ticket, typeof row?.threadId === 'string' ? row.threadId : undefined, currentReminder(store, ticket)?.at,
      notes.get(ticket.id)?.next, waitingOf(store, ticket), currentStep(store, ticket.id))
    const owner=ticket.matterId && index.get(ticket.matterId)
    return { ...card,...(store.matterMode?{policyVersion:ticket.mandate.policyVersion,
      ruleNames:(ticket.mandate.basis.rules??[]).map(id=>rules.get(id)??id),initiative:ticket.mandate.authorization?.level??store.get(initiative)??'announce'}:{}), ...(owner ? {matterId:owner.id,matterTitle:owner.title,matterProgress:owner.progress,paused:!!owner.paused} : {}),
      ...(!primary || !owner ? {} : {next:nextForMatter(store,owner,ticket),...(following(store,ticket)?{summary:owner.progress}:{})}),
      ...(primary && following(store,ticket) ? {stage:'idle' as const,action:undefined,mine:operatorWorking(store,ticket)} : {}) }
  }
  return {
    ...(store.matterMode ? {version:matterProtocol,quiet:store.get(quietMode),initiative:store.get(initiative)??'scope',linkedTickets:all.filter(t=>t.matterId && index.has(t.matterId)).map(t=>present(t,false))} : {}),
    tickets: primaryTickets(store,open).sort(newestFirst).map(t=>present(t)),
    results: primaryTickets(store,store.tickets.recentCompleted(8).filter(t=>!t.matterId || !denied.has(t.matterId)&&!index.has(t.matterId))).map(t=>present(t)),
    ...watchedMatters(store, matters.filter(m=>!active.has(m.id)), now),
    proposals: proposals(store, now),
  }
}

/** Announces the actual port after the web service is registered. The state-directory lock serializes owners. */
export function publishMateEndpoint(directory: string, port: number, token: string): () => void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return () => {}
  const path = join(directory, 'mate-endpoint.json')
  const temporary = join(directory, `.mate-endpoint-${randomUUID()}`)
  try {
    writeFileSync(temporary, JSON.stringify({ version: 2, port, token }), { mode: 0o600, flag: 'wx' })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
  return () => rmSync(path, { force: true })
}
