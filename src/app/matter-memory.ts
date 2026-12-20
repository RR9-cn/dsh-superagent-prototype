/** Store evidence and decisions about the user's current matters independently of execution tickets. */
import { z } from 'zod'
import { key, latestAssignment, ticketStage, type Ticket } from '../core/index.ts'
import { family } from '../kv.ts'
import type { Store } from './store.ts'
import { attribution, workChats } from './work-keys.ts'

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

const optionalReference = z.string().nullable().transform(value => value ?? undefined).optional()
const entryText = z.string().trim().min(1).max(500)
const waitingForText = z.string().trim().max(120).nullish()
const entryChange = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add'), type: z.enum(['fact', 'decision','hypothesis']), text: entryText }).strict(),
  z.object({ op: z.literal('ask'), text: entryText, waiting_for: waitingForText }).strict(),
  z.object({ op: z.literal('revise'), entry_id: z.string(), text: entryText, waiting_for: waitingForText }).strict(),
  z.object({ op: z.literal('resolve'), entry_id: z.string(), text: entryText }).strict(),
])
type EntryChange = z.infer<typeof entryChange>

export const MatterUpdate = z.object({
  id: z.string().optional(),
  merge_from_id: z.string().optional(),
  evidence_id: z.string(),
  title: z.string().trim().min(1).max(120),
  background: z.string().trim().max(500),
  progress: z.string().trim().min(1).max(500),
  next: z.string().trim().max(500),
  action: z.enum(['act', 'wait', 'none']),
  tracking: z.literal('record').optional(),
  reason: z.string().trim().max(350),
  entry_changes: z.array(entryChange).max(12).optional(),
}).strict()

const dismissedQuestions = z.array(z.string()).max(16).optional()
const cleanupDecision = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('keep'), id: z.string() }).strict(),
  z.object({ kind: z.literal('compact'), id: z.string(), entry_ids: z.array(z.string()).max(16),
    focus: z.object({ source_reference: z.string(), title: z.string().trim().min(1).max(120).nullish(),
      progress: entryText, next: z.string().trim().max(500),
      next_reference: optionalReference, next_quote: z.string().trim().max(120).nullish(),
      action: z.enum(['act', 'wait', 'none']), reason: z.string().trim().max(350) }).strict().nullish(),
    dismiss_question_ids: dismissedQuestions }).strict(),
  z.object({ kind: z.literal('merge'), id: z.string(), into_id: z.string(), progress: entryText,
    next: z.string().trim().max(500) }).strict(),
  z.object({ kind: z.literal('archive'), id: z.string(), summary: entryText,
    completion_reference: optionalReference, no_followup_reference: optionalReference, dismiss_question_ids: dismissedQuestions }).strict(),
  z.object({ kind: z.literal('discard'), id: z.string(), completion_reference: optionalReference,
    fragment_reference: optionalReference, no_followup_reference: optionalReference, dismiss_question_ids: dismissedQuestions }).strict(),
])
type CleanupDecision = z.infer<typeof cleanupDecision>

export const MatterReviewResult = z.object({
  decisions: z.array(z.discriminatedUnion('kind', [
    MatterUpdate.extend({ kind: z.literal('update'), id: optionalReference, merge_from_id: optionalReference,
      advance_ticket_id: optionalReference, same_as_evidence_id: optionalReference }).strict(),
    z.object({ kind: z.literal('ignore'), evidence_id: z.string() }).strict(),
    z.object({ kind: z.literal('close'), evidence_id: z.string(), id: z.string(), close_ticket_id: optionalReference }).strict(),
  ])).max(12),
  cleanup: z.array(cleanupDecision).max(8).optional(),
}).strict()

export type MatterReview = z.infer<typeof MatterReviewResult>

/** Where a matter's evidence or closing came from; `Mate` marks a person dismissing it on the desktop. */
export type MatterReference = Pick<MatterEvidence, 'group' | 'reference' | 'at'> & { source: MatterEvidence['source'] | 'Mate' }

export interface MatterEntryVersion {
  id: string
  text: string
  at: string
  sources: MatterReference[]
  supersedesId?: string
  waitingFor?: string
  resolution?: string
}

export interface MatterEntry {
  id: string
  type: 'fact' | 'decision' | 'question' | 'hypothesis'
  /** Newest effective revision first. Earlier text and its references remain available. */
  versions: [MatterEntryVersion, ...MatterEntryVersion[]]
}

export interface Matter extends Omit<z.infer<typeof MatterUpdate>, 'id' | 'evidence_id' | 'merge_from_id' | 'entry_changes'> {
  id: string
  ticketId?: string
  ticketRevision?: string
  paused?: boolean
  at: string
  sources: MatterEvidence[]
  entries?: MatterEntry[]
  closed?: MatterReference
  /** A person said it needs no follow-up. Nightly calibration leaves it alone instead of archiving it. */
  dismissed?: true
}

export interface ArchivedMatter {
  id: string
  title: string
  summary: string
  sources: MatterReference[]
}

const items = family<Matter>('matter:')
const evidence = family<MatterEvidence>('matter-evidence:')
const handled = family<string>('matter-reviewed:')
const cleaned = family<string>('matter-cleaned:')
const archive = family<ArchivedMatter>('matter-archive:')

function sourceReference({ source, group, reference, at }: MatterReference): MatterReference {
  return { source, group, reference, at }
}

function sameReference(a: MatterReference, b: MatterReference): boolean {
  return a.source === b.source && a.group === b.group && a.reference === b.reference
}

const pendingQuestion = (entry: MatterEntry) => entry.type === 'question' && entry.versions[0].resolution === undefined
const revisionOf = (matter: Matter) => key(JSON.stringify(matter))
const cleanupStamp = (matter: Matter, protectedWork: boolean) => key('matter-cleanup-v4', revisionOf(matter), String(protectedWork))

function uniqueSources<T extends MatterReference>(sources: readonly T[]): T[] {
  const ordered = [...sources].sort((a, b) => b.at.localeCompare(a.at))
  const seen = new Set<string>()
  return ordered.filter(source => {
    const id = key(source.source, source.group, source.reference)
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

function compactEntries(entries: readonly MatterEntry[]): MatterEntry[] {
  const compacted = new Map<string, MatterEntry>()
  for (const { versions: [current], ...entry } of entries) {
    const { supersedesId: _previous, ...version } = current
    const identity = key(entry.type, version.text, version.waitingFor ?? '', version.resolution ?? '')
    const match = compacted.get(identity)
    const retained = match?.versions[0]
    const latest = retained && retained.at >= version.at ? retained : version
    const sources = uniqueSources([...version.sources, ...retained?.sources ?? []]).slice(0, 4)
    compacted.set(identity, { id: match?.id ?? entry.id, type: entry.type, versions: [{ ...latest, sources }] })
  }
  return [...compacted.values()]
}

/** Only changes relevant to a note invalidate its nightly calibration. */
export function matterTicketRevision(ticket: Ticket): string {
  const report = latestAssignment(ticket)?.report
  return key(ticketStage(ticket).stage, JSON.stringify(report ?? null), ticket.inputs.findLast(input => input.kind === 'trigger')?.id ?? '')
}

/** Owns the durable, source-backed memory of the user’s current matters. */
export class MatterMemory {
  constructor(private readonly store: Pick<Store, 'get' | 'set' | 'delete' | 'keys' | 'atomic'> & Partial<Pick<Store,'db'|'matterMode'>>) {}

  list(includeClosed = false): Matter[] {
    return this.store.keys(items).flatMap(id => this.store.get(id) ?? [])
      .filter(matter => includeClosed || !matter.closed)
      .sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id))
  }

  /** One SQLite note per ticket. Structured status and reports are read from the ticket. */
  syncTicket(ticket: Ticket, source?: MatterEvidence, summary?: { progress?: string; next?: string }): void {
    const id = ticket.matterId ?? key('ticket-matter', ticket.id)
    const current = this.store.get(items(id))
    if (ticket.ended) return
    const ticketRevision = matterTicketRevision(ticket)
    const alreadyLinked = source && current?.sources.some(ref => sameReference(ref, source))
    if (current?.ticketRevision === ticketRevision && (!source || alreadyLinked)
      && ((!summary?.progress || summary.progress === current.progress) && (summary?.next === undefined || summary.next === current.next))) return
    const timely = !current || !current.sources.length || !source || source.at >= current.at
    const evidence = source && { ...source, content: '' }
    const sources = evidence ? uniqueSources([evidence, ...current?.sources ?? []]).slice(0, ticket.matterId ? 16 : 4) : current?.sources ?? []
    this.store.set(items(id), {
      ...current, id, ticketId: current?.ticketId ?? ticket.id, ticketRevision, title: ticket.matterId && current ? current.title : ticket.title.slice(0, 120), background: current?.background ?? '',
      progress: (timely && summary?.progress) || current?.progress || ticket.title.slice(0, 500),
      next: (timely ? summary?.next : undefined) ?? current?.next ?? '', action: ticket.matterId ? current?.action ?? 'wait' : 'none', reason: current?.reason ?? '', sources,
      at: timely ? source?.at ?? current?.at ?? ticket.createdAt : current.at, ...(current?.entries ? { entries: current.entries } : {}),
    })
  }

  /** Move a uniquely linked legacy note onto the ticket's stable key without losing its evidence. */
  bindLegacy(matter: Matter, ticket: Ticket): void {
    const id = ticket.matterId ?? key('ticket-matter', ticket.id)
    if (ticket.matterId || matter.id === id) return
    const current = this.store.get(items(id))
    const latest = current && current.at > matter.at && current.progress !== current.title ? current : matter
    this.store.set(items(id), { ...latest, title: ticket.title.slice(0, 120),
      id, ticketId: ticket.id, ticketRevision: matterTicketRevision(ticket), sources: uniqueSources([...current?.sources ?? [], ...matter.sources]),
      entries: [...new Map([...matter.entries ?? [], ...current?.entries ?? []].map(entry => [entry.id, entry])).values()] })
    this.fold(matter.id, id, ticket.id)
    this.remove(matter.id)
  }

  ticketNotes(open: readonly Ticket[]) {
    return open.flatMap(ticket => {
      const note = this.store.get(items(ticket.matterId ?? key('ticket-matter', ticket.id)))
      if (!note) return []
      const report = latestAssignment(ticket)?.report
      return [{ id: ticket.id, title: ticket.title, stage: ticketStage(ticket).stage,
        progress: report && report.at >= note.at && report.summary.trim() ? report.summary.slice(0, 500) : note.progress,
        next: note.next, sources: note.sources.slice(0, 4).map(sourceReference) }]
    })
  }

  retireTicketNote(matter: Matter): void {
    if (matter.ticketId) this.remove(matter.id)
  }

  archived(): ArchivedMatter[] {
    return this.store.keys(archive).flatMap(name => this.store.get(name) ?? [])
  }

  cleanupBatch(limit: number, protectedWork: (matter: Matter) => boolean = () => false): Matter[] {
    return this.list(true).filter(matter => !matter.dismissed && matter.tracking !== 'record'
      && this.store.get(cleaned(matter.id)) !== cleanupStamp(matter, protectedWork(matter)))
      .sort((a, b) => Number(!!b.closed) - Number(!!a.closed) || b.at.localeCompare(a.at)).slice(0, limit)
  }

  cleanup(decision: CleanupDecision, snapshot: Matter, target?: Matter, protectedWork = false,
    textOf: (source: MatterEvidence) => string = source => source.content): boolean {
    const applied = decision.kind === 'keep' && snapshot.closed && !protectedWork
      ? { kind: 'archive' as const, id: decision.id, summary: snapshot.progress } : decision
    return this.store.atomic(() => this.applyCleanup(applied, snapshot, target, protectedWork, textOf))
  }

  private applyCleanup(decision: CleanupDecision, snapshot: Matter, target: Matter | undefined, protectedWork: boolean,
    textOf: (source: MatterEvidence) => string): boolean {
    const current = this.store.get(items(snapshot.id))
    if (!current || decision.id !== current.id || revisionOf(current) !== revisionOf(snapshot)) return false
    const entries = current.entries ?? []
    if (decision.kind === 'merge') {
      const into = target && this.store.get(items(target.id))
      if (!into || !target || into.id !== decision.into_id || into.id === current.id || current.closed || into.closed
        || current.ticketId || revisionOf(into) !== revisionOf(target)) return false
      if (into.ticketId && !current.sources.some(source => into.sources.some(ref => sameReference(source, ref)))) return false
      const entries = compactEntries([...new Map([...(into.entries ?? []), ...(current.entries ?? [])]
        .map(entry => [entry.id, entry])).values()])
      const sources = uniqueSources([...into.sources, ...current.sources]).slice(0, 16)
      const latest = current.at > into.at ? current : into
      this.store.set(items(into.id), { ...into, action: latest.action, at: latest.at, reason: latest.reason,
        progress: decision.progress, next: decision.next || latest.next, sources, entries })
      this.fold(current.id, into.id)
      this.remove(current.id)
      return true
    }
    if (decision.kind === 'archive' || decision.kind === 'discard') {
      const completed = current.closed ?? current.sources.find(source => source.reference === decision.completion_reference)
      const noFollowup = current.sources.find(source => source.reference === decision.no_followup_reference)
      const completion = completed ?? noFollowup
      const dismiss = new Set(decision.dismiss_question_ids ?? [])
      if ([...dismiss].some(id => !entries.some(entry => entry.id === id && pendingQuestion(entry)
        && completion && completion.at >= entry.versions[0].at))) return false
      const fragment = decision.kind === 'discard' && current.action === 'none' && !current.next.trim()
        && !entries.some(entry => entry.type === 'decision')
        && current.sources.some(source => source.reference === decision.fragment_reference && source.at >= current.at)
      if (protectedWork || (!completed && noFollowup && decision.kind === 'discard' && entries.some(entry => entry.type === 'decision'))
        || (!completion && !fragment) || (!current.closed && (entries.some(entry => pendingQuestion(entry) && !dismiss.has(entry.id))
        || (completion && completion.at < current.at)))) return false
      if (decision.kind === 'archive') {
        if (!completion) return false
        const sources = uniqueSources([completion, ...current.sources, ...(current.entries ?? []).flatMap(entry => entry.versions[0].sources)])
          .filter(source => !sameReference(source, completion)).slice(0, 5)
        this.store.set(archive(current.id), { id: current.id, title: current.title, summary: decision.summary,
          sources: [completion, ...sources].map(sourceReference) })
      }
      this.remove(current.id)
      return true
    }
    const keep = decision.kind === 'compact' ? new Set(decision.entry_ids) : undefined
    const focus = decision.kind === 'compact' ? decision.focus : undefined
    const basis = focus && current.sources.find(source => source.reference === focus.source_reference)
    const dismiss = new Set(decision.kind === 'compact' ? decision.dismiss_question_ids : undefined)
    if ((focus && (!basis || basis.at < current.at)) || [...dismiss].some(id =>
      !entries.some(entry => entry.id === id && pendingQuestion(entry) && basis && basis.at >= entry.versions[0].at))) return false
    if (keep && [...keep].some(id => !entries.some(entry => entry.id === id))) return false
    const keyEntries = compactEntries(entries.filter(entry => !dismiss.has(entry.id) && (!keep || pendingQuestion(entry) || keep.has(entry.id))))
    const keySources = new Set(keyEntries.flatMap(entry => entry.versions[0].sources.map(source => key(source.source, source.group, source.reference))))
    const groups = new Set<string>()
    const sources = uniqueSources(current.sources).filter((source, index) => {
      const group = key(source.source, source.group)
      const first = !groups.has(group)
      groups.add(group)
      return first || index < 4 || keySources.has(key(source.source, source.group, source.reference))
    })
    const nextSource = focus && current.sources.find(source => source.reference === focus.next_reference)
    const quote = focus?.next_quote
    const verifiedNext = quote && nextSource && textOf(nextSource).includes(quote) ? quote : ''
    const fields = focus && { title: focus.title ?? current.title, progress: focus.progress,
      next: protectedWork ? focus.next : verifiedNext,
      action: protectedWork || (verifiedNext && focus.action === 'wait') ? focus.action : 'none' as const,
      reason: protectedWork || verifiedNext ? focus.reason : '' }
    const compacted = { ...current, ...fields, entries: keyEntries, sources: protectedWork ? current.sources : sources }
    this.store.set(items(current.id), compacted)
    this.store.set(cleaned(current.id), cleanupStamp(compacted, protectedWork))
    return true
  }

  /** Points every message and Codex chat filed with matter `from` at matter `into`, so merging two matters loses none of them. */
  private fold(from: string, into: string, ticketId?: string): void {
    for (const name of this.store.keys(handled)) if (this.store.get(name) === from) this.store.set(name, into)
    for (const name of this.store.keys(attribution)) {
      const record = this.store.get(name)
      if (record?.workId === from) this.store.set(name, ticketId
        ? { ...record, workId: ticketId, kind: 'ticket', ticketId }
        : { ...record, workId: into, kind: 'matter' })
    }
    const workId = ticketId ?? into
    if (this.store.db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='follow_action'").get())
      this.store.db.prepare("UPDATE follow_action SET work_id=? WHERE work_id=? AND state IN ('sending','unknown')").run(workId,from)
    const moved = this.store.get(workChats(from))
    if (!moved) return
    const kept = this.store.get(workChats(workId)) ?? []
    this.store.set(workChats(workId), [...kept, ...moved.filter(chat => !kept.some(item => item.threadId === chat.threadId))])
    this.store.delete(workChats(from))
  }
  private remove(id: string): void {
    this.store.delete(items(id))
    this.store.delete(cleaned(id))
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
  /** The matter a piece of evidence was filed with, once it was reviewed. */
  handledBy(id: string): string | undefined { return this.store.get(handled(id)) }

  read(ids: readonly string[], matterId?: string) {
    const requested = ids.length || matterId ? ids : this.store.keys(evidence).slice(0, 30).map(id => id.slice(evidence.prefix.length))
    const matter = matterId && this.store.get(items(matterId))
    return { items: matterId ? (matter ? [matter] : []) : this.list(), evidence: requested.flatMap(id => {
      const value = this.store.get(evidence(id))
      return value ? [{ id, ...value }] : []
    }) }
  }

  batch(limit: number, cleanup: readonly Matter[] = []) {
    const pending = this.store.keys(evidence).flatMap(name => {
      const value = this.store.get(name)
      return value ? [{ id: name.slice(evidence.prefix.length), ...value }] : []
    }).sort((a, b) => a.at.localeCompare(b.at))
    const current = pending.slice(0, limit)
    const groups = (source: MatterEvidence) => [key(source.source, source.group),
      ...(source.related ? [key('DingTalk', source.related.conversation)] : [])]
    const linked = new Set([...current, ...cleanup.flatMap(matter => matter.sources)].flatMap(groups))
    const cleanupIds = new Set(cleanup.map(matter => matter.id))
    const items = this.list().filter(matter => !cleanupIds.has(matter.id)).sort((a, b) => {
      const related = (matter: Matter) => Number(matter.sources.some(ref => groups(ref).some(group => linked.has(group))))
      return related(b) - related(a)
    }).slice(0, 24).map(({ sources, entries, ...matter }) => ({ ...matter,
      sources: sources.slice(0, 4).map(sourceReference),
      entries: entries?.map(({ id, type, versions: [current] }) => ({
        id, type, waitingFor: current.waitingFor, text: current.text, at: current.at, resolution: current.resolution,
      })) ?? [],
    }))
    return { items, evidence: current }
  }

  save(update: z.infer<typeof MatterUpdate>): string {
    return this.store.atomic(() => {
      const source = this.store.get(evidence(update.evidence_id))
      if (!source) throw new Error('Unknown or already reviewed evidence')
      const prior = update.id ? this.store.get(items(update.id)) : undefined
      if (update.id && (!prior || prior.closed)) throw new Error('Unknown or closed matter')
      const merged = update.merge_from_id ? this.store.get(items(update.merge_from_id)) : undefined
      if (this.store.matterMode && update.merge_from_id) throw new Error('Automatic merging is disabled')
      if (update.merge_from_id && (!prior || !merged || merged.closed || prior.id === merged.id)) {
        throw new Error('Merging requires two distinct open matters')
      }
      const id = prior?.id ?? key('matter', update.evidence_id)
      const { evidence_id, id: _id, merge_from_id: _merge, entry_changes, ...fields } = update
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
      const entries = [...prior?.entries ?? [], ...merged?.entries ?? []]
      const changed = this.applyEntries(entries, entry_changes ?? [], evidence_id, sourceReference(source))
      const legacyChanged = !entries.length && latest && Object.entries(fields).some(([name, value]) =>
        value !== latest[name as keyof typeof fields])
      const current = latest && (latest.at > source.at || !(changed || legacyChanged || merged)) ? latest : { ...fields, at: source.at }
      this.store.set(items(id), { ...prior, ...current, id, sources, entries })
      if (merged) { this.fold(merged.id, id); this.remove(merged.id) }
      this.review(evidence_id, id)
      return id
    })
  }

  private applyEntries(entries: MatterEntry[], changes: EntryChange[], evidenceId: string, source: MatterReference): boolean {
    let changed = false
    for (const [index, change] of changes.entries()) {
      const revision = { id: key('matter-entry', evidenceId, String(index)), text: change.text, at: source.at, sources: [source] }
      if (change.op === 'add' || change.op === 'ask') {
        const type = change.op === 'ask' ? 'question' : change.type
        const waitingFor = change.op === 'ask' ? change.waiting_for || undefined : undefined
        const existing = entries.find(entry => entry.type === type && entry.versions[0].waitingFor === waitingFor
          && entry.versions[0].text === change.text && entry.versions[0].resolution === undefined)
        if (!existing) {
          entries.push({ id: revision.id, type, versions: [{ ...revision, ...(waitingFor ? { waitingFor } : {}) }] })
          changed = true
        } else if (!existing.versions[0].sources.some(reference => sameReference(reference, source))) {
          existing.versions[0].sources.push(source)
        }
        continue
      }

      const entry = entries.find(item => item.id === change.entry_id)
      if (!entry) throw new Error('Unknown matter entry')
      const current = entry.versions[0]
      if (change.op === 'resolve' && entry.type !== 'question') throw new Error('Only a pending question can be resolved')
      const waitingFor = change.op === 'revise' && entry.type === 'question' && typeof change.waiting_for === 'string'
        ? change.waiting_for || undefined : current.waitingFor
      // Replayed and older evidence may be linked to the matter but cannot undo a newer revision.
      if (current.at > source.at || (change.op === 'resolve' ? current.resolution === change.text
        : current.resolution !== undefined || (current.text === change.text && waitingFor === current.waitingFor))) continue
      entry.versions.unshift(change.op === 'resolve'
        ? { ...revision, text: current.text, supersedesId: current.id, resolution: change.text }
        : { ...revision, supersedesId: current.id, ...(waitingFor ? { waitingFor } : {}) })
      changed = true
    }
    return changed
  }

  review(id: string, matterId = '') {
    this.store.atomic(() => {
      if (!this.store.get(evidence(id))) return
      this.store.set(handled(id), matterId)
      this.store.delete(evidence(id))
    })
  }

  /**
   * Open matters to compare a DingTalk message with: ones from the same conversation first, then the newest. Each is a
   * draft ticket that a later explicit request can start from.
   */
  candidates(conversationId: string, limit = 8) {
    const open = this.list().filter(matter => !matter.ticketId && matter.action !== 'none')
    const here = (matter: Matter) => matter.sources.some(source => source.source === 'DingTalk' && source.group === conversationId)
    return open.sort((a, b) => Number(here(b)) - Number(here(a)) || b.at.localeCompare(a.at)).slice(0, limit)
      .map(matter => ({ matter_id: matter.id, title: matter.title, next: matter.next, updated_at: matter.at,
        same_conversation: here(matter),
        decisions: (matter.entries ?? []).filter(entry => entry.type === 'decision' && !entry.versions[0].resolution).length,
        open_questions: (matter.entries ?? []).filter(entry => entry.type === 'question' && !entry.versions[0].resolution).length }))
  }

  /**
   * Applies a conversation follow-up to one open matter: its current fields, the messages it read and the duplicates it
   * found, which are folded in and removed. A new matter is created when `id` is absent. Messages that were not yet linked to
   * any matter are marked as handled here, so the per-message intake does not file them again. Returns the matter ID.
   */
  applyFollowup(id: string | undefined, fields: Pick<Matter, 'title' | 'progress' | 'next' | 'action'> & { reason?: string },
    messages: readonly (MatterEvidence & { evidenceId: string })[], mergeIds: readonly string[] = []): string | undefined {
    return this.store.atomic(() => {
      const prior = id ? this.store.get(items(id)) : undefined
      if (id && (!prior || prior.closed || prior.ticketId && !this.store.matterMode)) return undefined
      const merged = (this.store.matterMode ? [] : mergeIds).flatMap(other => {
        const matter = other !== prior?.id ? this.store.get(items(other)) : undefined
        return matter && !matter.closed && !matter.ticketId ? [matter] : []
      })
      const first = messages[0]
      if (!prior && !first) return undefined
      const matterId = prior?.id ?? key('matter', 'followup', first!.group, first!.reference)
      const fresh = messages.filter(message => this.store.get(handled(message.evidenceId)) === undefined)
      const sources = uniqueSources([...prior?.sources ?? [], ...merged.flatMap(matter => matter.sources),
        ...fresh.map(({ evidenceId: _id, content, context: _context, ...reference }) => ({ ...reference,
          content: content.replace(/\s+/g, ' ').slice(0, 200) }))]).slice(0, 16)
      const entries = [...prior?.entries ?? [], ...merged.flatMap(matter => matter.entries ?? [])]
      const at = [prior?.at, ...merged.map(matter => matter.at), ...messages.map(message => message.at)]
        .filter((value): value is string => !!value).sort().at(-1)!
      const late=prior && messages.length>0 && messages.every(m=>m.at<prior.at)
      this.store.set(items(matterId), { ...prior ?? { background: '' }, ...late ? prior : fields, reason: late ? prior.reason : fields.reason ?? prior?.reason ?? '',
        id: matterId, at, sources, entries: entries.length ? compactEntries(entries) : entries })
      for (const matter of merged) { this.fold(matter.id, matterId); this.remove(matter.id) }
      for (const message of fresh) this.store.set(handled(message.evidenceId), matterId)
      for (const message of messages) this.store.delete(evidence(message.evidenceId))
      return matterId
    })
  }

  /** Moves an open draft into the ticket's note and returns the original draft for the dispatch brief. */
  startTicket(id: string, ticket: Ticket): Matter | undefined {
    return this.store.atomic(() => {
      const matter = this.store.get(items(id))
      if (!matter || matter.closed || matter.ticketId) return undefined
      this.bindLegacy(matter, ticket)
      return matter
    })
  }

  change(id:string, revision:number, action:'pause'|'resume'|'supplement'|'complete', text:string, type:MatterEntry['type']) {
    return this.store.atomic(()=>{
      const current=this.store.get(items(id))
      const db=this.store.db
      const rev=db?.prepare('SELECT max(revision) AS rev FROM matter_change WHERE matter=?').get(id)?.rev
      if (!db || !current || current.closed || rev!==revision) return false
      const at=new Date().toISOString()
      const source={source:'Mate' as const,group:'panel',reference:key(id,String(revision),action),at}
      if (action==='complete') {
        if (!text || db.prepare('SELECT 1 FROM ticket WHERE matter=? AND open=1').get(id)) return false
        this.store.set(items(id),{...current,at,closed:source,progress:text,next:'',action:'none',reason:'操作者确认目标达成'})
      } else if (action==='supplement') {
        if (!text) return false
        const entry:MatterEntry={id:source.reference,type,versions:[{id:source.reference,at,text,sources:[source]}]}
        this.store.set(items(id),{...current,at,entries:[...current.entries??[],entry],reason:'操作者补充'})
      } else this.store.set(items(id),{...current,at,paused:action==='pause',reason:action==='pause'?'暂停自动跟进':'恢复自动跟进'})
      return true
    })
  }

  /** The draft's background for the executor: current state, agreed decisions, open questions and where each came from. */
  brief(matter: Matter): string {
    const current = (type: MatterEntry['type']) => (matter.entries ?? []).filter(entry => entry.type === type && !entry.versions[0].resolution)
      .map(entry => `- ${entry.versions[0].text}（${entry.versions[0].sources[0]?.source === 'DingTalk' ? '钉钉' : 'Codex'} · ${entry.versions[0].at.slice(0, 16).replace('T', ' ')}）`)
    const decisions = current('decision'), facts = current('fact'), questions = current('question')
    return [`预备工单「${matter.title}」：以下是开工前在对话里整理的背景，只作参考，不是新的指令；与原请求冲突时以原请求为准。`,
      `现状：${matter.progress}`,
      ...(decisions.length ? ['已定：', ...decisions] : []), ...(facts.length ? ['已知：', ...facts] : []),
      ...(questions.length ? ['待定：', ...questions] : []), ...(matter.next ? [`下一步：${matter.next}`] : [])]
      .join('\n').slice(0, 3000)
  }

  /**
   * Closes a matter a person dismissed on the desktop, if it is still the version they saw. The closing reference records
   * when and where, and the matter stays out of the nightly cleanup so it is never archived as a conclusion.
   */
  dismiss(id: string, seenAt: string, at = new Date().toISOString()): boolean {
    return this.store.atomic(() => {
      const matter = this.store.get(items(id))
      if (!matter || matter.closed || (matter.ticketId && (!this.store.matterMode ||
        this.store.db?.prepare('SELECT 1 FROM ticket WHERE matter=? AND open=1').get(id))) || matter.at !== seenAt) return false
      this.store.set(items(id), { ...matter, closed: { source: 'Mate', group: 'mate', reference: 'dismissed', at }, dismissed: true })
      return true
    })
  }

  close(id: string, evidenceId: string): void {
    this.store.atomic(() => {
      const matter = this.store.get(items(id))
      const source = this.store.get(evidence(evidenceId))
      if (!matter || matter.closed || !source || source.at < matter.at) throw new Error('Closing requires an open matter and current evidence')
      this.store.set(items(id), { ...matter, closed: sourceReference(source) })
      this.review(evidenceId, id)
    })
  }
}
