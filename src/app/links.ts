/** Source message link resolution and candidate card assembly for the main Session. */
import type { Candidate, Ticket, Trigger } from '../core/index.ts'
import { DINGTALK, dingTalkMeta } from '../sources/dingtalk.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { triggerMessage } from './ticket-context.ts'
import { relatedTickets, ticketCard, triggerCard } from './cards.ts'
import { Store } from './store.ts'
import { waitingDingTalkResult } from './dingtalk-memory-signal.ts'
import { operatorChat } from './dingtalk-notify.ts'
import { MatterMemory } from './matter-memory.ts'

export interface LinkHost {
  readonly store: Pick<Store, 'settings' | 'triggers' | 'threads' | 'tickets' | 'read'>
  readonly sources: SourceRegistry
}

export function sourceLink(trigger: Trigger): { source_url?: string } {
  return trigger.url ? { source_url: trigger.url } : {}
}

export function repliedTo({ store, sources }: { store: Pick<Store, 'triggers'>; sources: Pick<SourceRegistry, 'repliesTo'> },
  trigger: Trigger): Trigger | undefined {
  const parent = sources.repliesTo(trigger)
  return parent === undefined ? undefined : store.triggers.get(parent)
}
/** Finds tickets subscribed to threads referenced in `trigger.text` (such as `#12` or URLs) that are not already in `known`. */
function referencedTickets(host: LinkHost, trigger: Trigger, known: readonly Ticket[]): Ticket[] {
  const threads = (trigger.text.match(/#\d+|https?:\/\/[^\s)>\]]+/g) ?? []).flatMap(reference => host.sources.find(reference).threads)
  const ids = new Set(threads.flatMap(thread => host.store.threads.get(thread)?.subscriptions ?? []))
  for (const ticket of known) ids.delete(ticket.id)
  return [...ids].flatMap(id => host.store.tickets.get(id) ?? []).slice(0, 4)
}

/** Active Codex work to compare before opening a DingTalk ticket. Prefer the same conversation, then the same requester. */
export function openDingTalkWork(store: Pick<Store, 'tickets' | 'triggers'>, trigger: Trigger) {
  const conversation = dingTalkMeta(trigger.meta)?.conversationId
  return store.tickets.open().flatMap(ticket => {
    if (ticket.executionTarget !== 'codex') return []
    const origin = store.triggers.get(ticket.origin.triggerId)
    if (!origin || origin.source !== DINGTALK) return []
    const sameConversation = !!conversation && dingTalkMeta(origin.meta)?.conversationId === conversation
    const sameRequester = origin.actor.id === trigger.actor.id
    return [{ ticket, priority: Number(sameConversation) * 2 + Number(sameRequester), sameConversation, sameRequester }]
  }).sort((a, b) => b.priority - a.priority).slice(0, 8).map(({ ticket, sameConversation, sameRequester }) => ({
    ...ticketCard(ticket), same_conversation: sameConversation, same_requester: sameRequester,
    source_request: `trigger/${ticket.origin.triggerId}`,
  }))
}

/** Completed work in the same direct conversation for the original requester, with its Codex binding intact. */
export function completedDingTalkWork(store: Pick<Store, 'tickets'>, trigger: Trigger, ticketId?: string) {
  const conversation = dingTalkMeta(trigger.meta)?.conversationId
  if (trigger.source !== DINGTALK || !trigger.human || trigger.addressed !== 'direct' || !conversation) return []
  return store.tickets.completedDingTalkCodex(conversation, trigger.actor.id, ticketId)
    .map(ticket => ({ ...ticketCard(ticket), source_request: `trigger/${ticket.origin.triggerId}` }))
}
/** Draft tickets and verified context for messages from the operator. */
function dingTalkDrafts(host: LinkHost, trigger: Trigger) {
  const conversation = dingTalkMeta(trigger.meta)?.conversationId
  const store = host.store instanceof Store ? host.store : undefined
  if (!conversation || !store) return {}
  const { selfChat, operator } = operatorChat(store)
  const fromOperator = !!operator && trigger.actor.id === operator
  return { open_matters: new MatterMemory(store).candidates(conversation),
    ...(fromOperator && conversation !== selfChat ? { operator_wrote_to_someone_else: true } : {}),
    ...(fromOperator && conversation === selfChat && trigger.addressed === 'direct' ? { operator_self_chat: true } : {}) }
}
/** Builds the main Session's candidate card with routing metadata, handback history, and related or referenced tickets. */
export async function candidateCard(host: LinkHost, candidate: Candidate, conversationContext?: object) {
  const primary = candidateTrigger(candidate)
  const settings = host.store.settings()
  const delivered = host.store.triggers.disposition(primary.id)?.fanout ?? []
  const dingTalk = primary.source === DINGTALK
  const resultFor = dingTalk && !primary.addressed ? waitingDingTalkResult(host.store, primary) : undefined
  const referenced = referencedTickets(host, primary, resultFor ? [...candidate.tickets, resultFor] : candidate.tickets)
  // Triggers that a worker Session handed back as outside its ticket's scope, with the worker's reason.
  const handedBack = candidate.triggers.flatMap(trigger => (host.store.triggers.disposition(trigger.id)?.handbacks ?? [])
    .map(item => ({ trigger_id: trigger.id, ticket_id: item.ticketId, reason: item.reason })))
  // Format the primary trigger like a worker input (including the message it replies to) and summarize earlier batch triggers as cards.
  const others = candidate.triggers.filter(trigger => trigger.id !== primary.id)
  // Earlier messages in the batch that the operator wrote to someone else carry the same mark as a primary one.
  const outbound = dingTalk && host.store instanceof Store ? operatorChat(host.store) : {}
  const wroteElsewhere = (trigger: Trigger) => !!outbound.operator && trigger.actor.id === outbound.operator
    && dingTalkMeta(trigger.meta)?.conversationId !== outbound.selfChat
  return { ...triggerMessage(primary, sourceLink(primary), undefined, repliedTo(host, primary)), strength: candidate.strength,
    mode: settings.eval.mode, ...others.length ? { batch: others.map(trigger => ({ ...triggerCard(trigger),
      ...(wroteElsewhere(trigger) ? { operator_wrote_to_someone_else: true } : {}) })) } : {},
    ...handedBack.length ? { handed_back: handedBack } : {}, ...relatedTickets(candidate.tickets),
    ...(delivered.length ? { delivered_to: delivered } : {}), ...(referenced.length ? { referenced_tickets: referenced.map(ticketCard) } : {}),
    ...(dingTalk ? { addressed: primary.addressed, open_dingtalk_work: openDingTalkWork(host.store, primary),
      completed_dingtalk_work: completedDingTalkWork(host.store, primary), ...dingTalkDrafts(host, primary) } : {}),
    ...(conversationContext ? { dingtalk_context: conversationContext } : {}),
    ...(resultFor ? { result_for_ticket: ticketCard(resultFor) } : {}),
    next_action: resultFor ? 'Check whether this result answers the existing ticket. Treat it as evidence within that ticket scope, not as a request for new work.'
      : dingTalk ? 'Use dingtalk_context to interpret the message before routing, especially short follow-ups. Check its verified quote and preceding messages for the same incident, then compare with open_dingtalk_work, completed_dingtalk_work and open_matters. Use orchestrator_dingtalk_context if you need to refresh the context. Attach a verified ticket continuation. When operator_self_chat is true and the operator explicitly asks you or Codex to carry out an open matter, use accept with that matter_id and a verified workspace. If it aligns a future task, use matter. If a plausible request remains unclear after reading context, use manual and name what is missing. For new work choose the active executor as dispatch says.'
      : candidate.strength === 'explicit' ? 'Route it with orchestrator_route as dispatch says: accept, attach, stop or ignore.'
      : 'Ignore it with orchestrator_route if the card shows it touches no enabled rule; else assess it with orchestrator_eval, orchestrator_eval_read, then orchestrator_eval_decide.' }
}

/** Use the trigger that supplied this evaluation's authority, including when a weaker message arrived later. */
export function candidateTrigger(candidate: Candidate): Trigger {
  return candidate.triggers.find(trigger => trigger.id === candidate.thread.evaluating?.primary) ?? candidate.triggers.at(-1)!
}
