import { createHmac, randomBytes } from 'node:crypto'
import { key, type Ticket } from '../core/index.ts'
import { dingTalkMeta } from '../sources/dingtalk.ts'
import { attribute, openWorks, type Work } from './attribution.ts'
import type { Collection } from './collection/index.ts'
import type { CollectedRecord, CollectionStore } from './collection/store.ts'
import { operatorChat, isOwnNotice } from './dingtalk-notify.ts'
import { routineAcknowledgement } from './dingtalk-memory-signal.ts'
import { conversationsOf, followLegacyBoundary, initialFollowStart, workFollowup, type FollowBatch, type FollowDecision } from './work-followup.ts'
import { MatterMemory } from './matter-memory.ts'
import { attribution } from './work-keys.ts'
import { workStep, type CollectionStepProof, type WorkEvidence } from './work-steps.ts'

type Access = NonNullable<ReturnType<Collection['dingTalkAccess']>>
type Scope = { id: string; work: Work; targets?: Work[]; group: string; access: Access; live: boolean }
type Progress = { bindingSeq?: number; bindingAt?: number; legacyThrough?: string; legacySeen?: string[]; initial?: boolean; phase?: 'active' | 'frozen'; ruleVersion?: number; generation: string; start: number; lastSeq: number; through: number; at: number; versions: number; maxDelay: number; recovered: number }
type Difference = { raw: number; selected: number; actualSelectedMissing?: number; oldMissingRecord: number; oldExcluded: number; oldDeferred: number; oldIds: string[]; actualIds?: string[]; at: number; waterline: number; old: number; actual?: number; shadow: number; oldOnly: number; shadowOnly: number; actualMissing?: number; comparable: boolean }
type Row = { message_id: string; first_seq: number; latest_seq: number; event_at: number; state: string; reason: string; trigger_id: string; updated_at: number; revision: string }

const prefix = 'follow-consumer-v1:'
export type ConsumerView = ReturnType<FollowConsumer['view']>

/** The source checkpoint belongs to the matter. Each confirmed version has at most one delivery target. */
export class FollowConsumer {
  private unsubscribe?: () => void
  private unsubscribeWork?: () => void
  private bindingTimer?: ReturnType<typeof setTimeout>
  private comparisons = new Set<ReturnType<typeof setTimeout>>()
  private timer?: ReturnType<typeof setTimeout>
  private minute?: ReturnType<typeof setInterval>
  private stopped = true
  private pending = new Set<string>()
  private hinted = new Set<string>()
  private scopes: Scope[] = []
  private reviews = new Map<string, number>()
  private retries = new Map<string, { count: number; timer?: ReturnType<typeof setTimeout> }>()
  private metrics = { push: 0, pullFound: 0, initialRead: 0, lastPush: 0, lastPull: 0, merged: 0, pull: 0, errors: 0, lastError: '', lastSuccess: 0 }
  private secret: string
  constructor(private journal: CollectionStore, private collection: Collection, private paused: () => boolean,
    private authorized: (ticket: Ticket) => boolean, private push: boolean, private now = Date.now, readonly live = false, private liveWorks?: readonly string[], private discoveryWork?: (work: Work)=>boolean) {
    journal.store.db.exec(`
      CREATE TABLE IF NOT EXISTS follow_consumption (
        scope_key TEXT NOT NULL, message_id TEXT NOT NULL, first_seq INTEGER NOT NULL, latest_seq INTEGER NOT NULL,
        event_at INTEGER, revision TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','deferred','excluded')), reason TEXT NOT NULL,
        trigger_id TEXT NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY(scope_key,message_id), CHECK(first_seq<=latest_seq)
      );
      CREATE INDEX IF NOT EXISTS follow_consumption_pending ON follow_consumption(scope_key,state,first_seq);
    `)
    journal.store.db.exec(`CREATE TABLE IF NOT EXISTS follow_target (
      scope_key TEXT NOT NULL, message_id TEXT NOT NULL, target TEXT NOT NULL,
      PRIMARY KEY(scope_key,message_id), FOREIGN KEY(scope_key,message_id) REFERENCES follow_consumption ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS follow_target_work ON follow_target(scope_key,target);
      CREATE TABLE IF NOT EXISTS follow_confirmation (
      scope_key TEXT NOT NULL, message_id TEXT NOT NULL, revision TEXT NOT NULL, generation TEXT NOT NULL,
      batch_id TEXT NOT NULL, confirmed_at INTEGER NOT NULL, PRIMARY KEY(scope_key,message_id,revision,generation));
      CREATE TABLE IF NOT EXISTS follow_batch (
        batch_id TEXT PRIMARY KEY, work_id TEXT NOT NULL, generation TEXT NOT NULL, partition_key TEXT NOT NULL,
        inputs TEXT NOT NULL, decision TEXT NOT NULL, more INTEGER NOT NULL, confirmed_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS follow_batch_work ON follow_batch(work_id,generation,partition_key,confirmed_at);
      CREATE TABLE IF NOT EXISTS follow_action (
        intent_id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, work_id TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL,
        state TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS follow_action_work ON follow_action(work_id,state);
      CREATE TABLE IF NOT EXISTS follow_binding (
        scope_key TEXT NOT NULL,work_id TEXT NOT NULL,connection TEXT NOT NULL,group_id TEXT NOT NULL,generation TEXT NOT NULL,
        phase TEXT NOT NULL,binding_seq INTEGER NOT NULL,binding_at INTEGER NOT NULL,
        PRIMARY KEY(scope_key,generation));
      CREATE UNIQUE INDEX IF NOT EXISTS follow_binding_owner ON follow_binding(work_id,connection,group_id,generation);`)
    journal.store.db.prepare("UPDATE follow_action SET state='unknown' WHERE state='sending'").run()
    if (this.live) journal.save('follow-live-v1:ever', true)
    this.secret = journal.cursor<string>(prefix+'key') ?? randomBytes(32).toString('hex')
    journal.save(prefix+'key', this.secret)
  }
  private owner(work: Work) {
    return this.journal.store.matterMode ? work.matterId ?? work.id : work.id
  }
  private listed(work: Work) {
    return !this.liveWorks?.length || this.liveWorks.includes(work.id) || this.liveWorks.includes(this.owner(work)) || this.discoveryWork?.(work)
  }
  usesLive(work: Work) {
    if (!this.live) return false
    if (this.listed(work)) return true
    if (this.journal.store.matterMode && this.journal.store.tickets.list().some(t =>
      t.matterId === this.owner(work) && this.liveWorks?.includes(t.id))) return true
    const access = this.collection.dingTalkAccess()
    return !!access && !!this.journal.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_route'").get() &&
      !!this.journal.store.db.prepare(`SELECT 1 FROM message_route_history WHERE connection=? AND generation=? AND mode='live'
        AND owner=? AND state='matter'`).get(access.connection, access.generation, this.owner(work))
  }
  private active(): Scope[] {
    if (this.stopped) return []
    const access = this.collection.dingTalkAccess()
    if (this.paused()) return []
    if (!access) return []
    const store = this.journal.store
    const { selfChat } = operatorChat(store)
    if (store.matterMode) {
      const works = openWorks(store, this.now(), true)
      const tickets = store.tickets.list()
      const notes = new MatterMemory(store).list()
      return works.filter(w => w.kind === 'matter').flatMap(work => {
        const note = notes.find(n => n.id === work.id)
        const children = tickets.filter(t => t.matterId === work.id)
        // The combined context cannot safely be read under a revoked child mandate.
        if (!note || note.paused || note.tracking==='record' || children.some(t => !this.authorized(t))) return []
        const members = works.filter(w => this.owner(w) === work.id)
        const live = members.some(w => this.usesLive(w))
        if (live && store.db.prepare("SELECT 1 FROM follow_binding WHERE work_id=? AND connection!=? AND phase!='reconciled'").get(work.id,access.connection)) return []
        return conversationsOf(store, work, selfChat).filter(group => this.collection.canReadDingTalkConversation(group)).map(group => ({
          id: key(live ? 'follow-live-v1:' : prefix, 'matter', work.id, access.connection, group), work, group, access, live,
          targets: members.filter(w => conversationsOf(store,w,selfChat).includes(group))
        }))
      })
    }
    return openWorks(store, this.now()).filter(work => {
      const ticket = work.ticketId && store.tickets.get(work.ticketId)
      if (this.usesLive(work) && store.db.prepare("SELECT 1 FROM follow_binding WHERE work_id=? AND connection!=? AND phase!='reconciled'").get(work.id,access.connection)) return false
      return work.kind === 'matter' || !!ticket && this.authorized(ticket)
    }).flatMap(work => conversationsOf(store, work, selfChat).filter(group => this.collection.canReadDingTalkConversation(group)).map(group => ({
      id: key(this.usesLive(work) ? 'follow-live-v1:' : prefix, work.kind, work.id, access.connection, group), work, group, access, live: this.usesLive(work)
    })))
  }
  start() {
    if (!this.stopped) return
    this.stopped = false
    if (this.push) this.unsubscribe = this.collection.subscribeDingTalk(group => {
      // Registration only; no reads or business work in the commit callback.
      if (!this.scopes.some(scope => scope.group === group)) return
      this.metrics.push++
      this.metrics.lastPush = this.now()
      this.hinted.add(group)
      if (this.pending.has(group)) this.metrics.merged++
      if (!this.retries.get(group)?.timer) this.pending.add(group)
      this.schedule()
    })
    this.unsubscribeWork = this.journal.store.onWorkChange(() => {
      if (this.bindingTimer) return
      this.bindingTimer = setTimeout(() => {
        this.bindingTimer = undefined
        this.refresh(false)
      }, 0)
      this.bindingTimer.unref()
    })
    this.refresh()
    this.minute = setInterval(() => this.refresh(), 60_000)
    this.minute.unref()
  }
  stop() {
    this.stopped = true
    this.unsubscribe?.()
    this.unsubscribeWork?.()
    for (const comparison of this.comparisons) clearTimeout(comparison)
    this.comparisons.clear()
    clearTimeout(this.bindingTimer)
    this.bindingTimer = undefined
    clearTimeout(this.timer)
    this.timer = undefined
    clearInterval(this.minute)
    this.pending.clear()
    this.hinted.clear()
    this.reviews.clear()
    for (const retry of this.retries.values()) clearTimeout(retry.timer)
    this.retries.clear()
    this.scopes = []
  }
  refresh(periodic = true) {
    try {
      const scopes = this.active()
      if (!this.paused() && this.collection.dingTalkAccess()) {
        for (const previous of this.scopes) {
          if (scopes.some(scope => scope.id === previous.id)) continue
          // An operator pause preserves the exact frontier, including late arrivals.
          if (previous.targets && new MatterMemory(this.journal.store).list().some(n => n.id === previous.work.id && n.paused)) {
            this.journal.store.db.prepare("UPDATE follow_binding SET phase='paused' WHERE scope_key=? AND generation=?").run(previous.id,previous.access.generation)
            continue
          }
          const progress = this.journal.cursor<Progress>(prefix+previous.id)
          if (progress) {
            this.journal.save(prefix+previous.id, { ...progress, phase: 'frozen' })
            if (previous.live) this.journal.store.db.prepare("UPDATE follow_binding SET phase='frozen' WHERE scope_key=? AND generation=?")
              .run(previous.id,progress.generation)
          }
          this.reviews.delete(previous.id)
        }
      }
      const changed = scopes.filter(scope => !this.scopes.some(previous => previous.id === scope.id &&
        previous.access.generation === scope.access.generation && JSON.stringify(previous.targets) === JSON.stringify(scope.targets)))
      this.scopes = scopes
      const groups = new Set(scopes.map(scope => scope.group))
      for (const group of this.pending) if (!groups.has(group)) this.pending.delete(group)
      for (const group of this.hinted) if (!groups.has(group)) this.hinted.delete(group)
      for (const [group, retry] of this.retries) {
        if (!groups.has(group)) { clearTimeout(retry.timer); this.retries.delete(group) }
      }
      const recheck = periodic || this.push ? scopes : changed
      for (const scope of recheck) {
        this.reviews.set(scope.id, 0)
        if (!this.retries.get(scope.group)?.timer) this.pending.add(scope.group)
      }
      if (periodic) { this.metrics.pull++; this.metrics.lastPull = this.now() }
      this.schedule()
    } catch { this.failure() }
  }
  private failure() {
    this.metrics.errors++
    this.metrics.lastError = '消费读取或持久化失败'
  }
  private schedule(delay = 0) {
    if (this.timer || this.stopped || !this.pending.size) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      const group = this.pending.values().next().value
      if (!group) return
      this.pending.delete(group)
      try {
        this.scopes = this.active()
        for (const scope of this.scopes.filter(scope => scope.group === group)) {
          if (this.page(scope, this.hinted.has(group)) || this.review(scope)) this.pending.add(group)
        }
        if (!this.pending.has(group)) this.hinted.delete(group)
        this.retries.delete(group)
        this.metrics.lastSuccess = this.now()
      } catch {
        this.failure()
        this.pending.delete(group)
        const count = (this.retries.get(group)?.count ?? 0) + 1
        const retry = { count, timer: setTimeout(() => {
          this.retries.set(group, { count })
          if (!this.stopped) { this.pending.add(group); this.schedule() }
        }, 1000 * 2 ** Math.min(count - 1, 5)) }
        retry.timer.unref()
        this.retries.set(group, retry)
      }
      this.schedule()
    }, delay)
    this.timer.unref()
  }
  private progress(scope: Scope): Progress {
    const previous = this.journal.cursor<Progress>(prefix+scope.id)
    if (previous && previous.phase !== 'frozen' && previous.ruleVersion === 1 && previous.generation === scope.access.generation && previous.through <= scope.access.waterline) return previous
    const time = this.now()
    const legacy = followLegacyBoundary(this.journal.store,scope.work)
    return { bindingSeq: scope.access.waterline, bindingAt: time, legacyThrough: legacy?.through, legacySeen: legacy?.seen,
      initial: true, phase: 'active', ruleVersion: 1, generation: scope.access.generation, start: Date.parse(initialFollowStart(this.journal.store, scope.work,
        new MatterMemory(this.journal.store).list().find(matter => matter.id === scope.work.id), time).at),
      lastSeq: 0, through: scope.access.waterline, at: 0, versions: 0, maxDelay: 0, recovered: 0 }
  }
  private classify(scope: Scope, record: CollectedRecord | undefined, start: number, observedAt: number, progress?: Progress, firstSeq?: number) {
    const store = this.journal.store
    const detail = record?.detail
    const message = detail?.message
    const triggerId = typeof message === 'string' ? key('dingtalk', scope.group, message) : ''
    let target = scope.work.id
    const result = (state: string, reason: string) => ({ state, reason, triggerId, target })
    if (!record || record.kind !== 'message' || !triggerId || record.id !== key(scope.group, message as string)) return result('deferred', 'invalid-record')
    if (detail?.identityConflict || detail?.conflict || detail?.quoteConflict) return result('deferred', 'conflict')
    if (Array.isArray(detail?.channels) && detail.channels.includes('receipt') || isOwnNotice(record.text ?? '')) return result('excluded', 'assistant-notice')
    if (!record.text?.trim() || routineAcknowledgement(record.text)) return result('excluded', 'empty-or-ack')
    if (record.partial || detail?.truncated || detail?.unsupported) return result('deferred', 'partial-record')
    const trigger = store.triggers.get(triggerId)
    const evidence = trigger ?? store.read.dingTalkPulledMessage(triggerId)
    const meta = dingTalkMeta(evidence?.meta)
    if (!evidence || !meta || meta.conversationId !== scope.group || meta.messageId !== message ||
      meta.senderId !== detail?.sender || evidence.text.trim() !== record.text.trim()) return result('deferred', 'unverified-business-reference')
    if (trigger && !store.triggers.disposition(triggerId)) return result('deferred', 'unadmitted')
    if (trigger && store.triggers.disposition(triggerId)?.filtered) return result('excluded', 'filtered')
    const ticket = scope.work.ticketId && store.tickets.get(scope.work.ticketId)
    if (ticket && [ticket.origin.triggerId, ...ticket.origin.triggerIds, ...ticket.inputs.flatMap(input => input.kind === 'trigger' ? [input.triggerId] : [])].includes(triggerId))
      return result('excluded', 'already-delivered')
    const placement = store.get(attribution(triggerId))
    if (this.collection.assessment && trigger && this.collection.assessment.guard(trigger)===false) return result('deferred','assessment-version-changed')
    if (this.collection.assessment && !placement) return result('deferred','unresolved-attribution')
    if (scope.targets) {
      const children = store.tickets.list().filter(t => t.matterId === scope.work.id)
      if (children.some(t => t.origin.triggerId === triggerId || t.origin.triggerIds.includes(triggerId) ||
        t.inputs.some(i => i.kind === 'trigger' && i.triggerId === triggerId))) return result('excluded','already-delivered')
      const quote = meta.quotedMessageId ?? meta.replyToMessageId
      const quoted = scope.work.references?.filter(r => r.group === scope.group && r.message === quote) ?? []
      const matches = [...new Set(quoted.flatMap(r => r.ticket ? [r.ticket] : []))]
      const assigned = placement?.ticketId ?? (placement?.kind === 'ticket' ? placement.workId : undefined)
      if (placement && placement.workId !== scope.work.id && !children.some(t => t.id === placement.workId))
        return result('excluded','other-work')
      if (assigned && !children.some(t => t.id === assigned)) return result('excluded','other-work')
      if (placement?.via === 'conversation') return result('deferred','unresolved-attribution')
      if (!placement && (!quote || !quoted.length ||
        this.scopes.some(s => s.group === scope.group && s.work.id !== scope.work.id && s.work.references?.some(r => r.group === scope.group && r.message === quote))))
        return result('deferred','unresolved-attribution')
      // Ambiguous quotes remain matter evidence, never a fan-out or an inferred sibling action.
      const selected = placement ? assigned : matches.length === 1 ? matches[0] : undefined
      const destination = scope.targets.find(w => w.id === selected)
      if (destination && scope.live && !this.listed(destination) && this.usesLive(scope.work))
        return result('deferred','target-not-enabled')
      if (selected && destination && placement?.via !== 'token' &&
        (placement?.via !== 'quote' || matches.length === 1 && matches[0] === selected)) target = selected
    }
    if (!scope.targets && placement && placement.workId !== scope.work.id && (!scope.work.ticketId || placement.ticketId !== scope.work.ticketId))
      return result('excluded', 'other-work')
    const hasMessage = (work:Work)=>work.references?.some(ref=>ref.group===scope.group && ref.message===message)
    if (!placement && !hasMessage(scope.work) && this.scopes.some(other =>
      other.work.id !== scope.work.id && hasMessage(other.work))) return result('excluded', 'other-work')
    if (scope.live) {
      const disposition = store.triggers.disposition(triggerId)
      if (!trigger || !disposition?.recordedOnly && !disposition?.decisionId) return result('deferred', 'business-route-pending')
      if (disposition?.decisionId && store.decisions.get(disposition.decisionId)?.kind === 'unavailable')
        return result('deferred', 'business-route-unavailable')
      if (!this.collection.assessment && scope.work.kind === 'matter' && new MatterMemory(store).list().find(matter => matter.id === scope.work.id)?.sources.some(source =>
          source.source === 'DingTalk' && source.group === scope.group && source.reference === message))
        return result('excluded', 'already-used-source')
      const linked = !scope.targets && !placement && trigger && attribute(store, trigger, [], this.now())
      if (!scope.targets && (placement?.via === 'conversation' || (!placement && (!linked || linked.via !== 'quote' || linked.work?.id !== scope.work.id))))
        return result('deferred', 'unresolved-attribution')
      const child = scope.targets?.find(w=>w.id===target && w.ticketId)
      const boundary = child && followLegacyBoundary(store,child)
      const legacy = boundary?.through ?? progress?.legacyThrough
      const newlyObserved=firstSeq!==undefined && progress?.bindingSeq!==undefined && firstSeq>progress.bindingSeq
      if (!newlyObserved && legacy && (evidence.at < legacy || evidence.at === legacy && (boundary?.seen ?? progress?.legacySeen)?.includes(triggerId)))
        return result('deferred', 'legacy-boundary')
    }
    const body = record.text.trim()
    const legacyInput = store.get(workFollowup(target))?.decisions.some(decision =>
      Date.parse(decision.at) >= observedAt && decision.evidence.some(item => item.id === triggerId &&
        item.at === evidence.at && item.text === (body.length > 800 ? body.slice(0, 800)+'…' : body)))
    if (legacyInput) return result('excluded', 'legacy-input-recorded')
    if (detail?.timeBasis === 'observed' || record.at < start && (!scope.live || firstSeq===undefined || progress?.bindingSeq===undefined || firstSeq<=progress.bindingSeq)) return result('deferred', 'historical-review')
    return result('pending', 'candidate')
  }
  private revision(record: CollectedRecord | undefined, classified: ReturnType<FollowConsumer['classify']>, live = false) {
    const detail = record?.detail
    return createHmac('sha256', this.secret).update(JSON.stringify([
      record?.at, record?.text, record?.partial, detail?.message, detail?.sender, detail?.direct, detail?.mention,
      detail?.quote, detail?.quoteConflict, detail?.conflict, detail?.identityConflict, detail?.truncated,
      Array.isArray(detail?.channels) && detail.channels.includes('receipt'), live ? classified.triggerId : classified
    ])).digest('hex')
  }
  private page(scope: Scope, pushed: boolean) {
    const store = this.journal.store
    const result = store.atomic(() => {
      const progress = this.progress(scope)
      const previous = this.journal.cursor<Progress>(prefix+scope.id)
      if (previous?.generation !== progress.generation || previous.through > scope.access.waterline || previous.phase === 'frozen' || previous.ruleVersion !== 1) {
        store.db.prepare('DELETE FROM follow_consumption WHERE scope_key=?').run(scope.id)
        this.journal.save(prefix+'diff:'+scope.id+':scan', null)
        this.journal.save(prefix+'diff:'+scope.id+':actual', null)
      }
      if (scope.live) {
        store.db.prepare("UPDATE follow_binding SET phase='superseded' WHERE scope_key=? AND generation!=?").run(scope.id,progress.generation)
        store.db.prepare('INSERT OR IGNORE INTO follow_binding VALUES(?,?,?,?,?,?,?,?)')
          .run(scope.id,scope.work.id,scope.access.connection,scope.group,progress.generation,'active',progress.bindingSeq??scope.access.waterline,progress.bindingAt??this.now())
        store.db.prepare("UPDATE follow_binding SET phase='active' WHERE scope_key=? AND generation=?").run(scope.id,progress.generation)
      }
      if (progress.lastSeq === progress.through) progress.through = scope.access.waterline
      const initial = !!progress.initial
      const page = this.collection.readDingTalkEvidencePage(scope.access, scope.group, progress.lastSeq, progress.through, 100, initial)
      const put = store.db.prepare(`INSERT INTO follow_consumption VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(scope_key,message_id) DO UPDATE SET latest_seq=excluded.latest_seq,event_at=excluded.event_at,
        revision=excluded.revision,state=excluded.state,reason=excluded.reason,trigger_id=excluded.trigger_id,updated_at=excluded.updated_at
        WHERE excluded.latest_seq>=follow_consumption.latest_seq`)
      for (const item of page.items) {
        const classified = this.classify(scope, item.record, progress.start, item.added, progress, item.firstSeq)
        const rev = this.revision(item.record, classified, scope.live)
        put.run(scope.id, item.id, item.firstSeq, item.seq, item.record?.at ?? null, rev, classified.state, classified.reason, classified.triggerId, this.now())
        this.saveTarget(scope, item.id, classified.target)
        progress.maxDelay = Math.max(progress.maxDelay, this.now()-item.added)
        progress.versions++
        if (item.recovered) progress.recovered++
      }
      progress.lastSeq = page.through
      if (!page.more) progress.initial = false
      progress.at = this.now()
      this.journal.save(prefix+scope.id, progress)
      return { more: page.more || progress.lastSeq < scope.access.waterline, count: page.items.length, initial }
    })
    if (result.initial) this.metrics.initialRead += result.count
    else if (!pushed) this.metrics.pullFound += result.count
    return result.more
  }
  private saveTarget(scope: Scope, message: string, target: string) {
    // Reclassification after attachment must not replace the historical recipient with the owner.
    this.journal.store.db.prepare(`INSERT OR REPLACE INTO follow_target
      SELECT f.scope_key,f.message_id,coalesce(b.work_id,?) FROM follow_consumption f
      LEFT JOIN follow_confirmation c ON c.scope_key=f.scope_key AND c.message_id=f.message_id
        AND c.revision=f.revision AND c.generation=?
      LEFT JOIN follow_batch b ON b.batch_id=c.batch_id
      WHERE f.scope_key=? AND f.message_id=?`).run(target,scope.access.generation,scope.id,message)
  }
  private review(scope: Scope) {
    const after = this.reviews.get(scope.id)
    if (after === undefined) return false
    const progress = this.progress(scope)
    const page = this.collection.readDingTalkEvidencePage(scope.access, scope.group, after, progress.lastSeq, 100, true)
    const db = this.journal.store.db
    this.journal.store.atomic(() => {
      const update = db.prepare('UPDATE follow_consumption SET revision=?,state=?,reason=?,trigger_id=?,updated_at=? WHERE scope_key=? AND message_id=? AND latest_seq=?')
      for (const item of page.items) {
        const classified = this.classify(scope, item.record, progress.start, item.added, progress, item.firstSeq)
        const updated = update.run(this.revision(item.record, classified, scope.live), classified.state, classified.reason, classified.triggerId, this.now(), scope.id, item.id, item.seq)
        if (updated.changes) this.saveTarget(scope, item.id, classified.target)
      }
    })
    if (page.more) this.reviews.set(scope.id, page.through)
    else this.reviews.delete(scope.id)
    return page.more
  }
  private rows(scope: Scope, limit = 30, offset = 0): Row[] {
    return this.journal.store.db.prepare(`SELECT message_id,first_seq,latest_seq,event_at,state,reason,trigger_id,updated_at,revision
      FROM follow_consumption WHERE scope_key=? ORDER BY first_seq DESC LIMIT ? OFFSET ?`).all(scope.id, limit, offset) as unknown as Row[]
  }
  /** Select the earliest unconfirmed semantic versions, only after all current scopes are caught up. */
  private includes(scope: Scope, id: string) {
    return scope.targets ? scope.targets.some(target => target.id === id) : scope.work.id === id
  }
  private recoveryScopes(work: Work) {
    if (this.usesLive(work)) return []
    return this.active().filter(scope=>this.includes(scope,work.id)).map(scope=>({...scope,live:true,
      id:key('follow-live-v1:',scope.work.kind,scope.work.id,scope.access.connection,scope.group)})).filter(scope=>{
      const progress=this.journal.cursor<Progress>(prefix+scope.id)
      return progress && progress.generation===scope.access.generation && this.journal.store.db.prepare("SELECT 1 FROM follow_binding WHERE scope_key=? AND generation=? AND phase IN ('active','frozen','paused')").get(scope.id,progress.generation)
    })
  }
  needsRecovery(work: Work) {
    if (this.usesLive(work)) return false
    return this.recoveryScopes(work).length>0 || !!this.journal.store.db.prepare("SELECT 1 FROM follow_binding WHERE work_id=? AND phase IN ('active','frozen','paused')")
      .get(this.owner(work))
  }
  liveBatch(work: Work): FollowBatch | undefined {
    if (this.stopped || this.paused()) return undefined
    const rollback = !this.usesLive(work)
    const scopes = rollback ? this.recoveryScopes(work) : this.active().filter(scope => this.includes(scope,work.id))
    if (rollback) {
      // Finish the positively identified backlog before the old timestamp reader owns the work again.
      for (const scope of scopes) {
        this.page(scope,false)
        this.reviews.set(scope.id,0)
        while (this.review(scope)) { /* Reconcile actual admission and attribution at the current boundary. */ }
      }
    }
    if (!scopes.length) return undefined
    const store = this.journal.store
    const access = scopes[0]!.access
    if (scopes.some(scope => {
      const progress = this.journal.cursor<Progress>(prefix+scope.id)
      return !progress || progress.generation !== access.generation || progress.phase === 'frozen' ||
        this.collection.dingTalkBacklog(scope.access, scope.group, progress.lastSeq).count > 0 || this.reviews.has(scope.id)
    })) return undefined
    const rows = scopes.flatMap(scope => (store.db.prepare(`SELECT message_id,first_seq,latest_seq,event_at,state,reason,trigger_id,updated_at,revision
      FROM follow_consumption f WHERE scope_key=? AND state='pending'
      AND EXISTS (SELECT 1 FROM follow_target t WHERE t.scope_key=f.scope_key AND t.message_id=f.message_id AND t.target=?)
      AND NOT EXISTS
      (SELECT 1 FROM follow_confirmation c WHERE c.scope_key=f.scope_key AND c.message_id=f.message_id AND c.revision=f.revision AND c.generation=?)
      ORDER BY first_seq LIMIT 31`).all(scope.id, work.id, access.generation) as unknown as Row[]).map(row => ({ scope, row })))
      .sort((a,b) => a.row.first_seq-b.row.first_seq || a.row.message_id.localeCompare(b.row.message_id))
    const selected = rows.slice(0,30)
    if (rollback && !selected.length && scopes.every(scope => !store.db.prepare(`SELECT 1 FROM follow_consumption f
      WHERE scope_key=? AND state='pending' AND NOT EXISTS(SELECT 1 FROM follow_confirmation c WHERE c.scope_key=f.scope_key
        AND c.message_id=f.message_id AND c.revision=f.revision AND c.generation=?)`).get(scope.id, access.generation))) {
      this.journal.store.atomic(()=>{
        for (const scope of scopes) {
          const progress=this.journal.cursor<Progress>(prefix+scope.id)
          if (progress) {
            this.journal.save(prefix+scope.id,{...progress,phase:'frozen'})
            this.journal.store.db.prepare("UPDATE follow_binding SET phase='reconciled' WHERE scope_key=? AND generation=?").run(scope.id,progress.generation)
          }
        }
      })
    }
    const groupIds = scopes.map(scope => scope.group).sort()
    const partitionKey = key(...scopes.map(scope => scope.id).sort())
    const earlier = store.db.prepare(`SELECT batch_id,inputs,decision,more FROM follow_batch WHERE work_id=? AND generation=?
      AND partition_key=? ORDER BY rowid DESC`).all(work.id, access.generation, partitionKey)
    const chain = earlier.slice(0, earlier.findIndex(item => !item.more) < 0 ? earlier.length : earlier.findIndex(item => !item.more)).reverse()
    const prior = chain.map(item => JSON.parse(String(item.decision)) as FollowDecision)
    const priorValid = prior.every(item => !!item.constraints && !!item.unresolved) && chain.every(item =>
      (JSON.parse(String(item.inputs)) as { scope: string; message: string; revision: string }[]).every(input =>
        (() => {
          const row=store.db.prepare('SELECT revision,reason FROM follow_consumption WHERE scope_key=? AND message_id=?').get(input.scope,input.message)
          return row?.revision===input.revision && !['other-work','conflict','unresolved-attribution','unverified-business-reference'].includes(String(row.reason))
        })()))
    const latest = Math.max(0, ...scopes.map(scope => Number(store.db.prepare(`SELECT max(event_at) AS latest FROM follow_consumption f
      WHERE scope_key=? AND state='pending'
        AND EXISTS (SELECT 1 FROM follow_target t WHERE t.scope_key=f.scope_key AND t.message_id=f.message_id AND t.target=?)
        AND NOT EXISTS(SELECT 1 FROM follow_confirmation c WHERE c.scope_key=f.scope_key
        AND c.message_id=f.message_id AND c.revision=f.revision AND c.generation=?)`).get(scope.id, work.id, access.generation)?.latest ?? 0)))
    const { operator } = operatorChat(store)
    const ticket = work.ticketId && store.tickets.get(work.ticketId)
    const evidence = selected.flatMap(({ row }) => {
      const trigger = store.triggers.get(row.trigger_id)
      if (!trigger) return []
      const sender = trigger.actor.id
      const from = sender === operator ? 'operator' as const : ticket && sender === ticket.mandate.actor.id ? 'requester' as const : 'other' as const
      const body = trigger.text.trim()
      return [{ id: trigger.id, at: trigger.at, from, ...(from === 'other' && { sender }), text: body.length > 800 ? body.slice(0,800)+'…' : body }]
    }).sort((a,b) => a.at.localeCompare(b.at))
    if (evidence.length !== selected.length) return undefined
    const version = JSON.stringify(scopes.map(s => [s.id,s.work,s.targets]))
    const policy = JSON.stringify(store.settings())
    const step = JSON.stringify(store.get(workStep(work.id)))
    const ticketVersion = ticket ? JSON.stringify(ticket) : undefined
    const valid = () => {
      const current = this.collection.dingTalkAccess()
      return !this.stopped && !this.paused() && current?.generation === access.generation && current.connection === access.connection &&
        groupIds.every(group => this.collection.dingTalkBacklog(access, group, access.waterline).count === 0) &&
        JSON.stringify((rollback ? this.recoveryScopes(work) : this.active().filter(s=>this.includes(s,work.id))).map(s => [s.id,s.work,s.targets])) === version &&
        JSON.stringify(store.settings()) === policy && JSON.stringify(store.get(workStep(work.id))) === step &&
        (!ticket || JSON.stringify(store.tickets.get(ticket.id)) === ticketVersion) &&
        selected.every(({ scope, row }) => {
          const record = this.collection.readDingTalkLatest(access, scope.group, dingTalkMeta(this.journal.store.triggers.get(row.trigger_id)?.meta)?.messageId ?? '')
          const progress = this.journal.cursor<Progress>(prefix+scope.id)
          if (!progress) return false
          const classified = this.classify(scope, record, progress.start, row.updated_at, progress, row.first_seq)
          return classified.state === 'pending' && classified.target === work.id &&
            !store.db.prepare('SELECT 1 FROM follow_confirmation WHERE scope_key=? AND message_id=? AND revision=? AND generation=?')
              .get(scope.id,row.message_id,row.revision,access.generation) && this.revision(record, classified, true) === row.revision
        })
    }
    if (store.matterMode && selected.length && !valid()) return undefined
    const batchId = key('follow-batch-v1', work.id, ...selected.map(({ scope, row }) => key(scope.id, row.message_id, row.revision)))
    const more = rows.length > selected.length
    return { evidence, more, latest, prior, priorValid, rollback, proof: { connection: access.connection, generation: access.generation,
      waterline: access.waterline, groups: groupIds, batchId }, valid, confirm: (decision, action) => {
      store.db.prepare('INSERT OR IGNORE INTO follow_batch VALUES(?,?,?,?,?,?,?,?)').run(batchId, work.id, access.generation, partitionKey,
        JSON.stringify(selected.map(({ scope, row }) => ({ scope: scope.id, message: row.message_id, revision: row.revision, trigger: row.trigger_id }))),
        JSON.stringify(decision), +more, this.now())
      const intent=store.db.prepare('INSERT OR IGNORE INTO follow_action VALUES(?,?,?,?,?,?,?)')
      for (const triggerId of action?.forwarded??[]) intent.run(key('follow-intent-v1',work.id,triggerId,'forward'),batchId,work.id,'forward',triggerId,'attached',this.now())
      if (action?.stepId) intent.run(action.stepId,batchId,work.id,'step',action.stepId,'pending',this.now())
      const put = store.db.prepare('INSERT OR IGNORE INTO follow_confirmation VALUES(?,?,?,?,?,?)')
      for (const { scope, row } of selected) put.run(scope.id, row.message_id, row.revision, access.generation, batchId, this.now())
    } }
  }
  canAct(work: Work) {
    if (this.journal.store.matterMode && (work.kind === 'matter' || !this.listed(work))) return false
    const db=this.journal.store.db
    if (db.prepare("SELECT 1 FROM follow_action WHERE work_id=? AND state IN ('unknown','sending') LIMIT 1").get(work.id)) return false
    // A matter created by unaddressed discovery carries evidence, not a new execution mandate.
    return work.kind!=='matter' || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_route_history'").get() ||
      !db.prepare("SELECT 1 FROM message_route_history WHERE state='matter' AND owner=? LIMIT 1").get(work.id)
  }
  receiptAllowed(proof: CollectionStepProof) {
    const access=this.collection.dingTalkAccess()
    return !!access && !this.stopped && !this.paused() && access.connection===proof.connection &&
      access.generation===proof.generation && proof.groups.every(group=>this.collection.canReadDingTalkConversation(group))
  }
  stepValid(workId: string, proof: CollectionStepProof) {
    const access = this.collection.dingTalkAccess()
    if (!access || access.connection !== proof.connection || access.generation !== proof.generation || proof.waterline>access.waterline || this.paused() || this.stopped) return false
    const scopes = this.active().filter(scope => this.includes(scope, workId) && scope.live)
    if (this.journal.store.matterMode) {
      const target = scopes[0]?.targets?.find(w => w.id === workId)
      if (!target?.ticketId || !this.canAct(target)) return false
      const batch = this.journal.store.db.prepare('SELECT inputs FROM follow_batch WHERE batch_id=? AND generation=? AND work_id=?')
        .get(proof.batchId, proof.generation, workId)
      if (!batch) return false
      const inputs = JSON.parse(String(batch.inputs)) as {scope:string;message:string;revision:string;trigger:string}[]
      if (!inputs.length || !inputs.every(input => {
        const scope = scopes.find(s => s.id === input.scope)
        const meta = dingTalkMeta(this.journal.store.triggers.get(input.trigger)?.meta)
        if (!scope || !meta) return false
        const record = this.collection.readDingTalkLatest(access,scope.group,meta.messageId)
        const progress = this.progress(scope)
        const row = this.journal.store.db.prepare('SELECT first_seq,updated_at FROM follow_consumption WHERE scope_key=? AND message_id=?').get(scope.id,input.message)
        if (!row) return false
        const result = this.classify(scope,record,progress.start,Number(row.updated_at),progress,Number(row.first_seq))
        return result.target === workId && (result.state === 'pending' || result.reason === 'legacy-input-recorded') && this.revision(record,result,true) === input.revision
      })) return false
    }
    return scopes.length === proof.groups.length && scopes.every(scope => proof.groups.includes(scope.group) &&
      this.collection.dingTalkBacklog(scope.access, scope.group, proof.waterline).count === 0) &&
      !!this.journal.store.db.prepare('SELECT 1 FROM follow_batch WHERE batch_id=? AND generation=? AND work_id=?').get(proof.batchId, proof.generation, workId)
  }
  observe(work: Work, time: number, candidates: readonly WorkEvidence[], actual?: readonly WorkEvidence[]) {
    if (this.stopped || this.paused()) return
    const access = this.collection.dingTalkAccess()
    if (!access) return
    const revision = this.journal.store.workRevision
    const timer = setTimeout(() => {
      this.comparisons.delete(timer)
      try { this.compare(work, time, access, revision, candidates, actual) } catch { this.failure() }
    }, 0)
    timer.unref()
    this.comparisons.add(timer)
  }
  private compare(work: Work, time: number, observed: Access, revision: number, candidates: readonly WorkEvidence[], actual?: readonly WorkEvidence[]) {
    const scopes = this.active().filter(scope => this.includes(scope,work.id))
    if (!scopes.length || scopes.some(scope => scope.access.generation !== observed.generation || scope.access.connection !== observed.connection)) return
    const raw = new Set(scopes.flatMap(scope => this.journal.store.read.dingTalkConversation(scope.group, 200).map(item => item.id)))
    const rows = scopes.flatMap(scope => {
      const saved = this.journal.cursor<Progress>(prefix+scope.id)
      return saved?.generation === scope.access.generation && saved.phase !== 'frozen' && saved.through <= scope.access.waterline
        ? this.rows(scope, -1) : []
    })
    const states = new Map(rows.map(row => [row.trigger_id, row.state]))
    const pending = rows.filter(row => row.state === 'pending').sort((a,b) => a.first_seq-b.first_seq || a.message_id.localeCompare(b.message_id))
    const shadow = new Set(pending.map(row => row.trigger_id))
    const selected = new Set([...shadow].slice(0, 30))
    const old = new Set(candidates.map(item => item.id))
    const comparable = !this.bindingTimer && revision === this.journal.store.workRevision && scopes.every(scope => scope.access.waterline === observed.waterline && !this.reviews.has(scope.id) && this.progress(scope).lastSeq === observed.waterline)
    const diff: Difference = { raw: raw.size, selected: selected.size,
      oldMissingRecord: [...old].filter(id => !states.has(id)).length,
      oldExcluded: [...old].filter(id => states.get(id) === 'excluded').length,
      oldDeferred: [...old].filter(id => states.get(id) === 'deferred').length,
      ...(actual && { actualSelectedMissing: actual.filter(item => !selected.has(item.id)).length }), oldIds: [...old], ...(actual && { actualIds: actual.map(item => item.id) }), at: time, waterline: observed.waterline, old: old.size, shadow: shadow.size,
      oldOnly: [...old].filter(id => !shadow.has(id)).length, shadowOnly: [...shadow].filter(id => !old.has(id)).length,
      comparable, ...(actual && { actual: actual.length, actualMissing: actual.filter(item => !shadow.has(item.id)).length }) }
    for (const scope of scopes) {
      this.journal.save(prefix+'diff:'+scope.id+(actual ? ':actual' : ':scan'), diff)
      if (this.push && !this.retries.get(scope.group)?.timer) this.pending.add(scope.group)
    }
    this.schedule()
  }
  view(offset = 0) {
    try { return this.snapshot(offset) } catch {
      this.failure()
      return { actions: [], enabled: true, live: this.live, pushEnabled: this.push, paused: true, authorized: false, ...this.metrics, scopes: [] }
    }
  }
  private snapshot(offset: number) {
    const scopes=this.active().map(scope=>scope.live ? scope : this.recoveryScopes(scope.work).find(recovery=>recovery.group===scope.group)??scope)
    const store=this.journal.store
    const actions = [...new Set(scopes.flatMap(scope=>(scope.targets ?? [scope.work]).map(w=>w.id)))].flatMap(workId=>{
      const ticket=store.tickets.get(workId)
      return store.db.prepare('SELECT intent_id,kind,ref,state,updated_at FROM follow_action WHERE work_id=? ORDER BY updated_at DESC LIMIT 30')
        .all(workId).map(action=>{
          let state=String(action.state)
          if (state==='attached' && ticket) {
            const input=ticket.inputs.find(item=>action.kind==='forward' ? item.kind==='trigger'&&item.triggerId===action.ref : item.id===action.ref)
            if (input && !ticket.undelivered.includes(input.id)) state='delivered'
            else if (!input) state='unknown'
          }
          return {workId,...(ticket?.matterId?{matterId:ticket.matterId}:{}),intent:String(action.intent_id),kind:String(action.kind),state,updated:Number(action.updated_at)}
        })
    })
    return { actions, enabled: true, live: this.live, pushEnabled: this.push, paused: this.paused(), authorized: !!this.collection.dingTalkAccess(), ...this.metrics,
      scopes: scopes.map(scope => {
        const progress = this.progress(scope)
        const stored = this.journal.cursor<Progress>(prefix+scope.id)
        const valid = stored?.generation === scope.access.generation && stored.phase !== 'frozen' && stored.ruleVersion === 1 && stored.through <= scope.access.waterline
        const scan = valid ? this.journal.cursor<Difference>(prefix+'diff:'+scope.id+':scan') : undefined
        const actual = valid ? this.journal.cursor<Difference>(prefix+'diff:'+scope.id+':actual') : undefined
        const rows = valid ? this.rows(scope, 30, offset).map(({ revision, ...row }) => ({ ...row,
          confirmedBatch: scope.live ? this.journal.store.db.prepare('SELECT batch_id FROM follow_confirmation WHERE scope_key=? AND message_id=? AND revision=? AND generation=?')
            .get(scope.id,row.message_id,revision,scope.access.generation)?.batch_id as string|undefined : undefined,
          oldCandidate: scan?.oldIds?.includes(row.trigger_id), actualInput: actual?.actualIds?.includes(row.trigger_id) })) : []
        const summary = (diff?: Difference) => {
          if (!diff) return undefined
          const { oldIds, actualIds, ...rest } = diff
          return rest
        }
        const confirmed = valid && scope.live ? Number(this.journal.store.db.prepare(`SELECT count(*) AS n FROM follow_consumption f
          WHERE scope_key=? AND EXISTS(SELECT 1 FROM follow_confirmation c WHERE c.scope_key=f.scope_key AND c.message_id=f.message_id
          AND c.revision=f.revision AND c.generation=?)`).get(scope.id, scope.access.generation)?.n ?? 0) : 0
        const stats = valid ? this.journal.store.db.prepare(`SELECT count(*) AS total,
          sum(state='pending' AND NOT EXISTS(SELECT 1 FROM follow_confirmation c WHERE c.scope_key=f.scope_key AND
            c.message_id=f.message_id AND c.revision=f.revision AND c.generation=?)) AS pending,
          sum(state='deferred') AS deferred,
          min(CASE WHEN state='pending' THEN event_at END) AS oldest FROM follow_consumption f WHERE scope_key=?`).get(scope.access.generation, scope.id) : undefined
        return { work: scope.work.id, ...(scope.targets ? {matterId:scope.work.id} : scope.work.matterId?{matterId:scope.work.matterId}:{}), title: scope.work.title, group: scope.group, ...progress, waterline: scope.access.waterline,
          backlog: this.collection.dingTalkBacklog(scope.access, scope.group, progress.lastSeq),
          offset, confirmed, total: Number(stats?.total ?? 0), pending: Number(stats?.pending ?? 0), deferred: Number(stats?.deferred ?? 0),
          oldest: Number(stats?.oldest ?? 0), rows,
          scan: summary(scan), actual: summary(actual) }
      }) }
  }
}
