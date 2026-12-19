/** One reminder for a Codex ticket that waited for a person too long, or whose awaited reply is overdue, without any change. */
import { following, primaryTickets } from './matter-return.ts'
import { ticketStage, type Ticket } from '../core/index.ts'
import { family } from '../kv.ts'
import { PollAgain, type Effects } from './effects.ts'
import type { Store } from './store.ts'
import { currentWaiting, waitingDue } from './ticket-waiting.ts'

/** A person-stage ticket unchanged this long gets its one reminder. */
export const REMINDER_AFTER_MS = 4 * 3_600_000
/** Reminders go out between 09:00 and 21:00 Beijing time; a later due waits for the next morning. */
const DAY_START = 9, DAY_END = 21
const SCAN_MS = 5 * 60_000
const HOUR = 3_600_000
const BEIJING = 8 * HOUR
export const ticketReminder = family<{ key: string; at: string }>('ticket-reminder:')

/**
 * What a reminder would be about and when it falls due: a person stage left unchanged four hours, or the time an awaited
 * reply was promised by, a day after the wait began without one. Any change to the ticket or its due starts a new state.
 */
export function reminderState(store: Pick<Store, 'get'>, ticket: Ticket, operatorAt?: number): { key: string; due: number; overdue: boolean } | undefined {
  if (ticket.ended || following(store,ticket) || ticket.executionTarget !== 'codex') return undefined
  const stage = ticketStage(ticket)
  if (stage.stage === 'person') {
    // The operator working in the ticket's Codex chat is attention too: the four hours count from their last turn there.
    const since = Math.max(Date.parse(ticket.updatedAt), operatorAt ?? 0)
    return { key: `${stage.action}:${ticket.updatedAt}`, due: since + REMINDER_AFTER_MS, overdue: false }
  }
  const waiting = stage.stage === 'idle' ? currentWaiting(store, ticket) : undefined
  if (!waiting) return undefined
  const due = waitingDue(waiting)
  return { key: `overdue:${ticket.updatedAt}:${due}`, due, overdue: true }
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

export function ticketReminders(host: {
  store: Pick<Store, 'tickets' | 'get' | 'set' | 'atomic'>
  effects: Pick<Effects, 'handle' | 'enqueue' | 'pending'>
  paused(): boolean
  /** Called inside the transaction that records the reminder. */
  remind(ticket: Ticket, key: string): void
  /** When the operator last worked in the ticket's Codex chat. */
  operatorAt?(ticket: Ticket): number | undefined
  now?(): number
}): void {
  const { store, effects } = host
  const now = host.now ?? Date.now
  effects.handle('ticket-reminders', async () => {
    if (host.paused()) throw new PollAgain('Ticket reminders are paused', SCAN_MS)
    const time = now()
    const wait = untilDaytime(time)
    if (wait) throw new PollAgain('Ticket reminders resume at 09:00 Beijing time', wait)
    let next = Infinity
    store.atomic(() => {
      for (const ticket of primaryTickets(store,store.tickets.open())) {
        const state = reminderState(store, ticket, host.operatorAt?.(ticket))
        if (!state || store.get(ticketReminder(ticket.id))?.key === state.key) continue
        const { key, due } = state
        if (due > time) { next = Math.min(next, due); continue }
        store.set(ticketReminder(ticket.id), { key, at: new Date(time).toISOString() })
        host.remind(ticket, key)
      }
    })
    throw new PollAgain('Next ticket reminder check', Math.max(1000, Math.min(SCAN_MS, next - time)))
  }, { limit: () => host.paused() ? 0 : 1 })
  if (!effects.pending('ticket-reminders', 'scan')) effects.enqueue('ticket-reminders', 'scan', {})
}
