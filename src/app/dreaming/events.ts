import { z } from 'zod'
import { key } from '../../core/ids.ts'
import type { MemoryCleanupPort, MemorySnapshot } from './duplicates.ts'
import { memoryUri } from './memory.ts'

export function isEventMemory(uri: string): boolean {
  return memoryUri.safeParse(uri).success && /^viking:\/\/~\/(?:peers\/[\w.@-]+\/)?memories\/events\//u.test(uri)
}

const reason = z.string().trim().min(1).max(600)
export const DreamingEventResult = z.object({ result: z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('discard'), reason }).strict(),
  z.object({ outcome: z.literal('defer'), reason }).strict(),
  ...(['case', 'experience', 'preference'] as const).map(outcome => z.object({
    outcome: z.literal(outcome), reason, title: z.string().trim().min(1).max(100),
    summary: z.string().trim().min(1).max(1600), quote: z.string().trim().min(4).max(400),
  }).strict()),
]) }).strict()

export type DreamingEventDecision = z.infer<typeof DreamingEventResult>['result']

export type EventPromotion = Extract<DreamingEventDecision, { quote: string }>
export type EventMigration = { status: 'pending' | 'removing' | 'complete' | 'blocked'; destination?: string; error?: string }
export interface EventMemoryPort extends Pick<MemoryCleanupPort, 'readForDeletion' | 'deleteExact'> {
  createEventMemory(uri: string, content: string): Promise<void>
}

const eventFolders = { case: 'cases', experience: 'experiences', preference: 'preferences' } as const
const archiveReference = /viking:\/\/(?:~|user\/[^/\s]+)\/sessions\/[\w.@-]+\/history\/archive_\d+\/messages\.jsonl#L\d+\b/gu

/** Leaves durable provenance readable after the original event is removed. */
export function eventDestination(source: MemorySnapshot, decision: EventPromotion) {
  if (!isEventMemory(source.uri) || !source.content.includes(decision.quote)) {
    throw new Error('Cannot migrate an event without an exact source quote')
  }
  const root = source.uri.slice(0, source.uri.indexOf('/memories/') + '/memories'.length)
  const id = key('dreaming-event', source.uri, source.digest).slice(0, 40)
  const uri = `${root}/${eventFolders[decision.outcome]}/event-${id}.md`
  const evidence = [...new Set(source.content.match(archiveReference) ?? [])].slice(0, 12)
  const quote = decision.quote.split(/\r?\n/u).map(line => `> ${line}`).join('\n')
  const content = [`# ${decision.title.replace(/\s+/gu, ' ')}`, decision.summary, '## 来源', source.uri,
    `原事件指纹 ${source.digest}`, quote, ...evidence.map(uri => `- ${uri}`)].join('\n\n')
  return { uri, content }
}
