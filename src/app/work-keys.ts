/**
 * The records that tie messages and Codex chats to a piece of work: attribution writes them, and the matter memory moves them
 * onto the surviving matter when two matters merge.
 */
import type { Store } from './store.ts'
import { family } from '../kv.ts'
import type { Via, Work } from './attribution.ts'

export interface Attribution { existingMatter?: boolean; requestQuote?: string; workId: string; kind: Work['kind']; ticketId?: string; via: Via; at: string; chat?: string; detail?: string }
/** A message's attribution, by its Trigger ID. */
export const attribution = family<Attribution>('attribution:')
/** Codex chats a piece of work picked up from attribution, by work ID. */
export const workChats = family<{ role?:'ended'|'reference'|'execution'|'waiting';conversationRef?:string;evidence?:string;threadId: string; workspace: string; title?: string; by: string; at: string }[]>('work-chats:')

/** Validate the specific conversation chosen by Main, including at send time. */
export function selectedMatterChat(store: Store, matterId: string, at: string, ref?: string, ownTicket?: string) {
  if (!ref) return
  const links = (store.get(workChats(matterId)) ?? []).filter(l => l.threadId === ref && l.role !== 'ended')
  const link = links[0]
  if (!link || links.length !== 1 || !['operator', 'judgment','Main'].includes(link.by) ||

      store.keys(workChats).some(k => k !== workChats(matterId) &&
        store.get(k)?.some(other => other.threadId === link.threadId)) ||
      store.tickets.open().some(t => t.id !== ownTicket && t.codexTarget?.threadId === link.threadId)) return
  return link
}
