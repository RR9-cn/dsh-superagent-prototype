/** One reminder for a Codex ticket that waited for a person too long, or whose awaited reply is overdue, without any change. */
import { following, primaryTickets } from './matter-return.ts'
import { ticketStage, type Ticket } from '../core/index.ts'
import { family } from '../kv.ts'
import { PollAgain, type Effects } from './effects.ts'
import type { Store } from './store.ts'
import { currentWaiting, waitingDue } from './ticket-waiting.ts'

/** Reminders go out between 09:00 and 21:00 Beijing time; a later due waits for the next morning. */
const DAY_START = 9, DAY_END = 21

const HOUR = 3_600_000
const BEIJING = 8 * HOUR
export const ticketReminder = family<{ key: string; at: string }>('ticket-reminder:')

export function reminderState(store: Pick<Store, 'get'>, ticket: Ticket): { key: string; overdue: boolean } | undefined {
  if (ticket.ended || following(store,ticket) || ticket.executionTarget !== 'codex') return undefined
  const stage = ticketStage(ticket)
  if (stage.stage === 'person') {
    return {key:`${stage.action}:${ticket.updatedAt}`,overdue:false}
  }
  const waiting = stage.stage === 'idle' ? currentWaiting(store, ticket) : undefined
  if (!waiting) return undefined
  const due = waitingDue(waiting)
  return { key: `overdue:${ticket.updatedAt}:${due}`, overdue: true }
}

/** The key of the ticket's current reminder state, if it has one. */
export function waitingKey(store: Pick<Store, 'get'>, ticket: Ticket): string | undefined {
  return reminderState(store, ticket)?.key
}

/** The reminder recorded for the ticket's current waiting state, if it was sent. */
export function currentReminder(store: Pick<Store, 'get'>, ticket: Ticket): { key: string; at: string } | undefined {
  const key = waitingKey(store, ticket)
  const reminder = key && store.get(ticketReminder(ticket.id))
  return reminder && reminder.key === key ? reminder : undefined
}

/** Milliseconds until reminders may go out again, or 0 inside the daytime window. */
export function untilDaytime(now: number): number {
  const local = now + BEIJING
  const hour = new Date(local).getUTCHours()
  if (hour >= DAY_START && hour < DAY_END) return 0
  const midnight = local - (local % (24 * HOUR))
  const next = midnight + DAY_START * HOUR + (hour >= DAY_END ? 24 * HOUR : 0)
  return next - local
}
