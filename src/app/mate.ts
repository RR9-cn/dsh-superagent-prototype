/** Read-only desktop companion data and loopback endpoint discovery. */
import { randomUUID } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { latestAssignment, latestReport, ticketStage, type Decision, type Ticket } from '../core/index.ts'
import { MatterMemory, type Matter } from './matter-memory.ts'
import type { Store } from './store.ts'
import { newestFirst } from './views/records.ts'
import { preview } from './views/text.ts'
import { currentReminder } from './ticket-reminders.ts'

/** At most this many matters and proposals reach the panel; the rest are counted. */
const MATTER_LIMIT = 6
const PROPOSAL_LIMIT = 4
const PROPOSAL_WINDOW_MS = 3 * 24 * 3_600_000
/** Only recent Decisions can hold an open proposal, so the 4-second poll reads a bounded tail. */
const RECENT_DECISIONS = 300

function mateTicket(ticket: Ticket, codexThreadId?: string, remindedAt?: string, next?: string) {
  const report = latestReport(ticket)
  const startedAt = latestAssignment(ticket)?.startedAt
  const stage = ticketStage(ticket)
  const summary = ticket.attention?.question ?? ticket.delivery?.error ?? report?.summary ?? ''
  return { id: ticket.id, title: ticket.title, ...stage, executionTarget: ticket.executionTarget,
    source: ticket.mandate.actor.source, updatedAt: ticket.updatedAt, reportAt: report?.at, endedAt: ticket.ended?.at,
    summary: preview(stage.stage === 'person' && stage.action === 'acceptance_failed'
      ? summary.replace(/^自动验收未通过\n/, '') : summary, 220),
    ...(codexThreadId ? { codexThreadId } : {}), ...(remindedAt ? { remindedAt } : {}),
    ...(next ? { next: preview(next, 160) } : {}), ...(startedAt ? { startedAt } : {}) }
}

/** Matters it noticed that are not tickets yet: ready to move first, then the ones waiting on a change, newest first. */
function watchedMatters(matters: readonly Matter[]) {
  const open = matters.filter(matter => !matter.ticketId && (matter.action === 'act' || matter.action === 'wait'))
    .sort((a, b) => (a.action === b.action ? 0 : a.action === 'act' ? -1 : 1) || b.at.localeCompare(a.at))
  return {
    matters: open.slice(0, MATTER_LIMIT).map(matter => {
      const question = matter.entries?.find(entry => entry.type === 'question' && !entry.versions[0].resolution)?.versions[0]
      return { id: matter.id, title: matter.title, judgement: matter.action === 'act' ? 'ready' as const : 'waiting' as const,
        next: preview(matter.next || matter.progress, 160), at: matter.at,
        ...(question?.waitingFor ? { waitingFor: preview(question.waitingFor, 60) } : {}),
        ...(matter.sources[0] ? { source: matter.sources[0].source } : {}) }
    }),
    mattersMore: Math.max(0, open.length - MATTER_LIMIT),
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

export function mateSnapshot(store: Store, now = Date.now()) {
  const memory = new MatterMemory(store)
  const notes = new Map(memory.ticketNotes(store.tickets.open()).map(note => [note.id, note]))
  const boundThread = store.db.prepare("SELECT json_extract(value, '$.threadId') AS threadId FROM codex_ticket_binding WHERE ticket = ?")
  const present = (ticket: Ticket) => {
    const row = ticket.executionTarget === 'codex' ? boundThread.get(ticket.id) as { threadId?: unknown } | undefined : undefined
    return mateTicket(ticket, typeof row?.threadId === 'string' ? row.threadId : undefined, currentReminder(store, ticket)?.at,
      notes.get(ticket.id)?.next)
  }
  return {
    tickets: store.tickets.open().sort(newestFirst).map(present),
    results: store.tickets.recentCompleted(8).map(present),
    ...watchedMatters(memory.list()),
    proposals: proposals(store, now),
  }
}

/** Announces the actual port after the web service is registered. The state-directory lock serializes owners. */
export function publishMateEndpoint(directory: string, port: number): () => void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return () => {}
  const path = join(directory, 'mate-endpoint.json')
  const temporary = join(directory, `.mate-endpoint-${randomUUID()}`)
  try {
    writeFileSync(temporary, JSON.stringify({ version: 1, port }), { mode: 0o600, flag: 'wx' })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
  return () => rmSync(path, { force: true })
}
