/**
 * The records that tie messages and Codex chats to a piece of work: attribution writes them, and the matter memory moves them
 * onto the surviving matter when two matters merge.
 */
import { family } from '../kv.ts'
import type { Via, Work } from './attribution.ts'

export interface Attribution { workId: string; kind: Work['kind']; ticketId?: string; via: Via; at: string; chat?: string; detail?: string }
/** A message's attribution, by its Trigger ID. */
export const attribution = family<Attribution>('attribution:')
/** Codex chats a piece of work picked up from attribution, by work ID. */
export const workChats = family<{ threadId: string; workspace: string; title?: string; by: string; at: string }[]>('work-chats:')
