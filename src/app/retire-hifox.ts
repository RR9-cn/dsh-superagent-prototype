import type { Ticket } from '../core/index.ts'
import type { Store } from './store.ts'
type RetiredTicket = Ticket & { executionTarget?: string; hiFoxAgent?: unknown; hiFoxQuote?: unknown; hiFoxRoutingNote?: unknown }
/**
 * Removes the retired HiFox executor's state while keeping its tickets as ordinary history. Runs inside the schema
 * transaction on every open, before any effect handler can run, and changes nothing once the state is gone.
 */
export function retireHiFox(store: Store, now = new Date().toISOString()): void {
  const { db } = store
  db.exec(`
    DELETE FROM effect WHERE kind IN ('hifox', 'dingtalk-clarifications');
    DELETE FROM kv WHERE key GLOB 'hifox-*' OR key GLOB 'ding-clarification:*' OR key GLOB 'ding-clarification-answer:*';
  `)
  const rows = db.prepare("SELECT id FROM ticket WHERE value ->> '$.executionTarget' = 'hifox'").all()
  if (!rows.length) return
  const retired = new Set(rows.map(row => String(row.id)))
  for (const id of retired) {
    const ticket = store.tickets.get(id) as RetiredTicket | undefined
    if (!ticket) continue
    delete ticket.executionTarget
    delete ticket.hiFoxAgent
    delete ticket.hiFoxQuote
    delete ticket.hiFoxRoutingNote
    if (!ticket.ended) {
      // No executor can continue it, so it ends without waiting for a person.
      ticket.ended = { at: now, by: 'executor', outcome: 'stopped', reason: 'The HiFox executor was removed.' }
      delete ticket.attention
      ticket.undelivered = []
      for (const assignment of ticket.assignments) {
        if (assignment.state === 'ended') continue
        assignment.state = 'ended'
        assignment.endedAt = now
        assignment.endedReason = 'The HiFox executor was removed.'
      }
      ticket.updatedAt = now
    }
    store.tickets.save(ticket)
  }
  // A reply to a retired card must not reopen it.
  for (const thread of store.threads.list()) {
    if (!thread.subscriptions.some(id => retired.has(id)) && !thread.context?.some(id => retired.has(id))) continue
    store.threads.save({ ...thread, subscriptions: thread.subscriptions.filter(id => !retired.has(id)),
      ...(thread.context ? { context: thread.context.filter(id => !retired.has(id)) } : {}) })
  }
}
