/** Store evidence and decisions about the user's current matters independently of execution tickets. */
import { z } from 'zod'
import { key } from '../core/index.ts'
import { family } from '../kv.ts'
import type { Store } from './store.ts'

export interface MatterEvidence {
  source: 'DingTalk' | 'Codex'
  at: string
  reference: string
  group: string
  content: string
  context?: string[]
  sender?: string
  addressed?: string
  quoted?: string
  triggerId?: string
  historical?: boolean
  related?: { conversation: string; message: string }
}

export const MatterUpdate = z.object({
  id: z.string().optional(),
  merge_from_id: z.string().optional(),
  evidence_id: z.string(),
  title: z.string().trim().min(1).max(120),
  background: z.string().trim().max(500),
  progress: z.string().trim().min(1).max(500),
  next: z.string().trim().max(500),
  action: z.enum(['act', 'wait', 'none']),
  reason: z.string().trim().max(350),
}).strict()

const optionalReference = z.string().nullable().transform(value => value ?? undefined).optional()

export const MatterReviewResult = z.object({
  decisions: z.array(z.discriminatedUnion('kind', [
    MatterUpdate.extend({ kind: z.literal('update'), id: optionalReference, merge_from_id: optionalReference,
      advance_ticket_id: optionalReference, same_as_evidence_id: optionalReference }).strict(),
    z.object({ kind: z.literal('ignore'), evidence_id: z.string() }).strict(),
    z.object({ kind: z.literal('close'), evidence_id: z.string(), id: z.string(), close_ticket_id: optionalReference }).strict(),
  ])).min(1).max(12),
}).strict()

export type MatterReview = z.infer<typeof MatterReviewResult>

export interface Matter extends Omit<z.infer<typeof MatterUpdate>, 'id' | 'evidence_id' | 'merge_from_id'> {
  id: string
  at: string
  sources: MatterEvidence[]
}

const items = family<Matter>('matter:')
const evidence = family<MatterEvidence>('matter-evidence:')
const handled = family<string>('matter-reviewed:')

/** Owns the durable, source-backed memory of the user’s current matters. */
export class MatterMemory {
  constructor(private readonly store: Pick<Store, 'get' | 'set' | 'delete' | 'keys' | 'atomic'>) {}

  list(): Matter[] {
    return this.store.keys(items).flatMap(id => this.store.get(id) ?? [])
      .sort((a, b) => b.at.localeCompare(a.at))
  }

  linked(source: MatterEvidence['source'], group: string): boolean {
    return this.list().some(item => item.sources.some(ref => ref.source === source && ref.group === group))
  }

  observe(id: string, value: MatterEvidence): boolean {
    if (this.store.get(handled(id)) !== undefined || this.store.get(evidence(id))) return false
    // A still-running Codex turn can change its commentary in every poll. Keep its latest unread revision.
    if (value.source === 'Codex' && !value.historical && value.content.startsWith('running · ')) {
      for (const name of this.store.keys(evidence)) {
        const previous = this.store.get(name)
        if (previous?.source === 'Codex' && !previous.historical && previous.group === value.group
          && previous.reference === value.reference && previous.content.startsWith('running · ') && previous.at <= value.at) {
          this.review(name.slice(evidence.prefix.length))
        }
      }
    }
    this.store.set(evidence(id), value)
    return true
  }

  pending(id: string): MatterEvidence | undefined { return this.store.get(evidence(id)) }

  read(ids: readonly string[]) {
    const requested = ids.length ? ids : this.store.keys(evidence).slice(0, 30).map(id => id.slice(evidence.prefix.length))
    return { items: this.list(), evidence: requested.flatMap(id => {
      const value = this.store.get(evidence(id))
      return value ? [{ id, ...value }] : []
    }) }
  }

  batch(limit: number) {
    const pending = this.store.keys(evidence).flatMap(name => {
      const value = this.store.get(name)
      return value ? [{ id: name.slice(evidence.prefix.length), ...value }] : []
    }).sort((a, b) => a.at.localeCompare(b.at))
    const current = pending.slice(0, limit)
    const linked = new Set(current.map(item => key(item.source, item.group)))
    const items = this.list().sort((a, b) => {
      const related = (matter: Matter) => Number(matter.sources.some(ref => linked.has(key(ref.source, ref.group))))
      return related(b) - related(a)
    }).slice(0, 24).map(({ sources, ...matter }) => ({ ...matter,
      sources: sources.slice(0, 4).map(({ source, group, reference }) => ({ source, group, reference })) }))
    return { items, evidence: current }
  }

  save(update: z.infer<typeof MatterUpdate>): string {
    return this.store.atomic(() => {
      const source = this.store.get(evidence(update.evidence_id))
      if (!source) throw new Error('Unknown or already reviewed evidence')
      const prior = update.id ? this.store.get(items(update.id)) : undefined
      if (update.id && !prior) throw new Error('Unknown matter')
      const merged = update.merge_from_id ? this.store.get(items(update.merge_from_id)) : undefined
      if (update.merge_from_id && (!prior || !merged || prior.id === merged.id)) throw new Error('Merging requires two distinct matters')
      const id = prior?.id ?? key('matter', update.evidence_id)
      const { evidence_id, id: _id, merge_from_id: _merge, ...fields } = update
      const { content: _content, context: _context, ...reference } = source
      const unique = new Map<string, MatterEvidence>()
      for (const item of [...prior?.sources ?? [], ...merged?.sources ?? [],
        { ...reference, content: source.content.replace(/\s+/g, ' ').slice(0, 200) }]) {
        const ref = key(item.source, item.group, item.reference)
        const previous = unique.get(ref)
        if (!previous || item.at >= previous.at) unique.set(ref, item)
      }
      const sources = [...unique.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 16)
      const latest = [prior, merged].flatMap(item => item ?? []).sort((a, b) => b.at.localeCompare(a.at))[0]
      const current = latest && latest.at > source.at ? latest : { ...fields, at: source.at }
      this.store.set(items(id), { ...current, id, sources })
      if (merged) this.store.delete(items(merged.id))
      this.review(evidence_id, id)
      return id
    })
  }

  review(id: string, matterId = '') {
    this.store.atomic(() => {
      if (!this.store.get(evidence(id))) return
      this.store.set(handled(id), matterId)
      this.store.delete(evidence(id))
    })
  }

  close(id: string, evidenceId: string): void {
    this.store.atomic(() => {
      const matter = this.store.get(items(id))
      const source = this.store.get(evidence(evidenceId))
      if (!matter || !source || source.at < matter.at) throw new Error('Closing requires an existing matter and current evidence')
      this.store.delete(items(id))
      this.review(evidenceId, id)
    })
  }
}
