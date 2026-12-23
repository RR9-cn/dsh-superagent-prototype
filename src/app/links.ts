/** Source message link resolution and candidate card assembly for the main Session. */
import type { Trigger } from '../core/index.ts'

import type { SourceRegistry } from '../sources/registry.ts'
import type { Store } from './store.ts'
import type { NormalizedMessage } from './collection/normalize.ts'
export interface LinkHost {
  readonly store: Pick<Store, 'settings' | 'triggers' | 'threads' | 'tickets' | 'read'>
  readonly sources: SourceRegistry
}

export function sourceLink(trigger: Trigger): { source_url?: string } {
  return trigger.url ? { source_url: trigger.url } : {}
}

export function repliedTo(
  { store, sources }: { store: Pick<Store, 'triggers'>; sources: Pick<SourceRegistry, 'repliesTo'> },
  trigger: Trigger,
): Trigger | undefined {
  const parent = sources.repliesTo(trigger)
  return parent === undefined ? undefined : store.triggers.get(parent)
}
/** Preserve normalized observations, including unknown speakers, across compact and expanded reads. */
export function messageFacts(m: NormalizedMessage) {
  return {
    addressed: m.addressed,
    accountName: m.accountName,
    firstOperatorInput: m.firstOperatorInput,
    historical: m.historical,
    issues: m.issues,
    sender: m.sender,
    self: m.self,
    role: m.role,
    sentBy: m.sentBy,
    at: m.occurredAt,
    workspace: m.workspace,
    turn: m.turnId,
    replyTo: m.replyTo,
    partial: m.partial,
    attributionUncertain: m.attributionUncertain,
  }
}

/** Keep original UTF-16 coordinates. Attachments are references, never inline payloads. */
export function candidateCard(m: NormalizedMessage, text: string, limit = 400) {
  return {
    ...messageFacts(m),
    parts: m.parts.map((p) => (p.type === 'text' ? { type: p.type } : { type: p.type, ref: p.ref, name: p.name })),
    text: text.slice(0, limit),
    length: text.length,
    truncated: text.length > limit,
  }
}
