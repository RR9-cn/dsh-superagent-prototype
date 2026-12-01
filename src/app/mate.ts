/** Read-only desktop companion data and loopback endpoint discovery. */
import { randomUUID } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { latestReport, ticketStage, type Ticket } from '../core/index.ts'
import type { Store } from './store.ts'
import { newestFirst } from './views/records.ts'
import { preview } from './views/text.ts'

function mateTicket(ticket: Ticket) {
  const report = latestReport(ticket)
  return { id: ticket.id, title: ticket.title, ...ticketStage(ticket), executionTarget: ticket.executionTarget,
    source: ticket.mandate.actor.source, updatedAt: ticket.updatedAt, reportAt: report?.at, endedAt: ticket.ended?.at,
    summary: preview(ticket.attention?.question ?? ticket.delivery?.error ?? report?.summary ?? '', 220) }
}

export function mateSnapshot(store: Store) {
  return {
    tickets: store.tickets.open().sort(newestFirst).map(mateTicket),
    results: store.tickets.recentCompleted(8).map(mateTicket),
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
