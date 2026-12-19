/**
 * Messages: every message that came in, newest first, with what DSH did with it in one word and the work it went to. The
 * results are mutually exclusive: filtered by its Source, started new work, filed with existing work, needed nothing from
 * the operator, could not be judged, or is being judged now.
 */
import { threadKey, type Reason, type Trigger } from '../../core/index.ts'
import { dingTalkMeta } from '../../sources/dingtalk.ts'
import { attribution } from '../attribution.ts'
import { operatorChat } from '../dingtalk-notify.ts'
import { MatterMemory, type Matter } from '../matter-memory.ts'
import type { MessageResult } from '../api.ts'
import { snapshot, type ViewHost } from './records.ts'
import { preview } from './text.ts'

/** How many of the newest messages the page reads; filters and counts cover this window. */
const WINDOW = 500

type Result = Exclude<MessageResult, 'all'>
export interface MessageWork { kind: 'ticket' | 'matter'; id: string; title: string }

export function messageList(host: ViewHost, result: MessageResult, offset: number, limit: number) {
  const view = snapshot(host)
  const { store } = view
  const matters = new Map(new MatterMemory(store).list(true).map(matter => [matter.id, matter]))
  const ticketWork = (id: string): MessageWork | undefined => (ticket => ticket ? { kind: 'ticket', id, title: ticket.title } : undefined)(store.tickets.get(id))
  const matterWork = (matter: Matter | undefined): MessageWork | undefined => matter
    ? matter.ticketId ? ticketWork(matter.ticketId) ?? { kind: 'matter', id: matter.id, title: matter.title } : { kind: 'matter', id: matter.id, title: matter.title }
    : undefined
  /** A matter this message began: its earliest source is this message. */
  const began = (matter: Matter | undefined, trigger: Trigger) => !!matter && [...matter.sources].sort((a, b) => a.at.localeCompare(b.at))[0]?.triggerId === trigger.id
  const classify = (trigger: Trigger): { result: Result; work?: MessageWork; reason?: Reason | readonly Reason[]; decision?: string; via?: string } => {
    const disposition = store.triggers.disposition(trigger.id)
    if (disposition?.filtered) return { result: 'filtered', reason: disposition.filtered }
    const decision = disposition?.decisionId ? store.decisions.get(disposition.decisionId) : undefined
    const placed = store.get(attribution(trigger.id))
    // `Kept with matter …` is how the host records filing, which the work link already says.
    const filing = [decision?.reason ?? []].flat().every(item => item.code === 'said' && item.values?.text?.startsWith('Kept with matter'))
    const reason = decision?.reason && !filing ? decision.reason : undefined
    const base = { ...(reason ? { reason } : {}), ...(decision ? { decision: decision.kind } : {}), ...(placed ? { via: placed.via } : {}) }
    if (decision?.kind === 'accept' && decision.ticketId) return { result: 'new', ...base, ...(w => w ? { work: w } : {})(ticketWork(decision.ticketId)) }
    const matterId = typeof decision?.audit?.matter === 'string' ? decision.audit.matter : undefined
    if (matterId) {
      const matter = matters.get(matterId)
      return { result: began(matter, trigger) && !placed ? 'new' : 'filed', ...base, ...(w => w ? { work: w } : {})(matterWork(matter)) }
    }
    if (placed) {
      const work = placed.kind === 'ticket' || placed.ticketId ? ticketWork(placed.ticketId ?? placed.workId) : matterWork(matters.get(placed.workId))
      return { result: 'filed', ...base, ...(work ? { work } : {}) }
    }
    const reached = decision?.ticketId ?? disposition?.fanout.find(id => !disposition.context?.includes(id))
    if (reached && decision?.kind !== 'ignore' && decision?.kind !== 'unavailable') return { result: 'filed', ...base, ...(w => w ? { work: w } : {})(ticketWork(reached)) }
    if (decision?.kind === 'unavailable') return { result: 'failed', ...base }
    if (decision) return { result: 'ignored', ...base }
    if (disposition?.evalId) return { result: 'judging' }
    return { result: 'ignored', ...(disposition?.recordedOnly ? { decision: 'recorded' } : {}) }
  }
  const { operator } = operatorChat(store)
  const rows = store.read.recentTriggers(0, WINDOW).map(trigger => ({ trigger, ...classify(trigger) }))
  const counts = { all: 0, new: 0, filed: 0, ignored: 0, failed: 0, judging: 0, filtered: 0 } satisfies Record<MessageResult, number>
  // All counts every message but the filtered ones, as its list shows them.
  for (const row of rows) { counts[row.result]++; if (row.result !== 'filtered') counts.all++ }
  const shown = rows.filter(row => result === 'all' ? row.result !== 'filtered' : row.result === result)
  const items = shown.slice(offset, offset + limit).map(({ trigger, ...row }) => ({ id: trigger.id, at: trigger.at, source: trigger.source,
    actor: view.actor(trigger.actor, trigger.human), human: trigger.human, text: preview(trigger.text, 240),
    ...(operator && trigger.actor.id === operator ? { operator: true as const } : {}),
    ...(trigger.threads[0] ? { thread: threadKey(trigger.threads[0]) } : {}), ...(trigger.addressed ? { addressed: trigger.addressed } : {}),
    ...(meta => meta ? { origin: { conversationId: meta.conversationId, messageId: meta.messageId, senderId: meta.senderId } } : {})(dingTalkMeta(trigger.meta)),
    ...row, ...({} as { senderName?: string }) }))
  return { items, counts, since: rows.at(-1)?.trigger.at ?? null, next_offset: offset + limit < shown.length ? offset + limit : null }
}
export type MessageListView = ReturnType<typeof messageList> & { namesPending?: boolean }
