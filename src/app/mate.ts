/** Read-only desktop companion data and loopback endpoint discovery. */
import { randomUUID } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { latestReport, ticketStage, type Ticket } from '../core/index.ts'
import type { Store } from './store.ts'
import { newestFirst } from './views/records.ts'
import { preview } from './views/text.ts'
import { currentReminder } from './ticket-reminders.ts'

function mateTicket(ticket: Ticket, codexThreadId?: string, remindedAt?: string) {
  const report = latestReport(ticket)
  const stage = ticketStage(ticket)
  const summary = ticket.attention?.question ?? ticket.delivery?.error ?? report?.summary ?? ''
  return { id: ticket.id, title: ticket.title, ...stage, executionTarget: ticket.executionTarget,
    source: ticket.mandate.actor.source, updatedAt: ticket.updatedAt, reportAt: report?.at, endedAt: ticket.ended?.at,
    summary: preview(stage.stage === 'person' && stage.action === 'acceptance_failed'
      ? summary.replace(/^自动验收未通过\n/, '') : summary, 220),
    ...(codexThreadId ? { codexThreadId } : {}), ...(remindedAt ? { remindedAt } : {}) }
}

export function mateSnapshot(store: Store) {
  const boundThread = store.db.prepare("SELECT json_extract(value, '$.threadId') AS threadId FROM codex_ticket_binding WHERE ticket = ?")
  const present = (ticket: Ticket) => {
    const row = ticket.executionTarget === 'codex' ? boundThread.get(ticket.id) as { threadId?: unknown } | undefined : undefined
    return mateTicket(ticket, typeof row?.threadId === 'string' ? row.threadId : undefined, currentReminder(store, ticket)?.at)
  }
  return {
    tickets: store.tickets.open().sort(newestFirst).map(present),
    results: store.tickets.recentCompleted(8).map(present),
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
