import { createHash } from 'node:crypto'
import { key, type Ticket, type Trigger } from '../core/index.ts'
import { dingTalkMeta, type DingTalkMessage, type DingTalkIntakeResult } from '../sources/dingtalk.ts'
import { attribution, openWorks, recordAttribution, type Work } from './attribution.ts'
import type { Collection } from './collection/index.ts'
import type { CollectionStore, CollectedRecord } from './collection/store.ts'
import { isOwnNotice, operatorChat, stopRequest } from './dingtalk-notify.ts'
import { imageMarker, safeBody } from './dingtalk-image.ts'
import { shortAddition, memorySignal, routineAcknowledgement } from './dingtalk-memory-signal.ts'
import type { DiscoveryReview } from './discovery-review.ts'
import { MatterMemory } from './matter-memory.ts'
import { holdRequest } from './work-steps.ts'

export type ConsumerMode = 'legacy' | 'shadow' | 'live'
type Access = NonNullable<ReturnType<Collection['dingTalkAccess']>>
type Admission = Omit<DingTalkMessage, 'text'> & { hash: string }
type DiscoveryProgress = { lastSeq: number; through: number; bindingSeq: number; bindingAt: number }
type Route = { group: string; id: string; seq: number; state: string; admission: string | null; updated: number; owner: string | null; retry_at: number; failures: number }
type Options = { matterEnabled?: boolean; groups?: readonly string[]; projects?(): string[] | Promise<string[]> }
const digest = (body: string) => createHash('sha256').update(body.trim()).digest('hex')
const QUIET = 120_000, MAX_WAIT = 600_000, DAILY_REVIEWS = 48
const discoverySignal = (text:string) => memorySignal(text) ||
  /明天|明早|今晚|截止|负责|需要|请|麻烦|安排|跟进|对账|变更|新增|调整/.test(text)
const ROUTE_FIELDS = "group_id AS 'group',message_id AS id,seq,state,admission,updated,owner,retry_at,failures"

/** Within a single authorized conversation, group references first. Topic hints never grant authority. */
export function discoveryTopics(messages: readonly { message_id: string; text: string; quote?: string }[], names: readonly string[]) {
  const parents = new Map<string, string>()
  const root = (id: string) => {
    while (parents.has(id)) id = parents.get(id)!
    return id
  }
  for (const item of messages) {
    if (!item.quote) continue
    const from = root(item.message_id), to = root(item.quote)
    if (from !== to) parents.set(from, to)
  }
  const threads = new Map<string, string[]>()
  const topics = new Map<string, string[]>()
  const labels = [...new Set(names.map(name => name.trim().toLowerCase()).filter(name => name.length >= 4))]
  for (const item of messages) {
    const thread = root(item.message_id)
    const chain = threads.get(thread) ?? []
    chain.push(item.message_id)
    threads.set(thread, chain)
    const text = item.text.toLowerCase()
    const matches = labels.filter(name => text.includes(name))
    if (matches.length !== 1) continue
    const topic = topics.get(matches[0]!) ?? []
    topic.push(item.message_id)
    topics.set(matches[0]!, topic)
  }
  return { references: [...threads.values()].filter(ids => ids.length > 1),
    topics: [...topics.values()].filter(ids => ids.length > 1) }
}

/** Connection-wide discovery. The transport is the only producer of trusted admission metadata. */
export class DiscoveryConsumer {
  private timer?: ReturnType<typeof setTimeout>
  private interval?: ReturnType<typeof setInterval>
  private unsubscribe?: () => void
  private running = false
  private reviewing = false
  private stopped = true
  private dirty = false
  private metrics = { push: 0, scans: 0, errors: 0, lastSuccess: 0 }
  constructor(private journal: CollectionStore, private collection: Collection, readonly mode: ConsumerMode,
    private host: { paused(): boolean; receive(message: DingTalkMessage): DingTalkIntakeResult; judge(input: object): Promise<DiscoveryReview>; authorized?(ticket: Ticket): boolean },
    private push = true, private now = Date.now, private options: Options = {}) {
    journal.store.db.exec(`CREATE TABLE IF NOT EXISTS message_route (
      connection TEXT NOT NULL, generation TEXT NOT NULL, mode TEXT NOT NULL, group_id TEXT NOT NULL, message_id TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, admission TEXT, updated INTEGER NOT NULL, owner TEXT,
      retry_at INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(connection,generation,mode,group_id,message_id));
      CREATE INDEX IF NOT EXISTS message_route_pending ON message_route(connection,generation,mode,state,retry_at,updated);
      CREATE TABLE IF NOT EXISTS discovery_review_batch (
        batch_id TEXT PRIMARY KEY,connection TEXT NOT NULL,generation TEXT NOT NULL,mode TEXT NOT NULL,group_id TEXT NOT NULL,
        inputs TEXT NOT NULL,decisions TEXT NOT NULL,completed_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS discovery_eval_proof (
        eval_id TEXT PRIMARY KEY,connection TEXT NOT NULL,generation TEXT NOT NULL,group_id TEXT NOT NULL,message_id TEXT NOT NULL,
        admission TEXT NOT NULL,semantic TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS message_route_history (
        connection TEXT NOT NULL,generation TEXT NOT NULL,mode TEXT NOT NULL, group_id TEXT NOT NULL,message_id TEXT NOT NULL,
        seq INTEGER NOT NULL,state TEXT NOT NULL,owner TEXT,at INTEGER NOT NULL,
        PRIMARY KEY(connection,generation,mode,group_id,message_id,seq,state));`)
  }
  owns(group: string) { return this.mode === 'live' && (!this.options.groups?.length || this.options.groups.includes(group)) }
  private partition(access: Access) { return [access.connection, access.generation, this.mode] as const }
  private cursor(access: Access) { return key('discovery-v1', ...this.partition(access)) }
  private budget(access: Access) { return key('discovery-budget-v1', ...this.partition(access), new Date(this.now()+8*3600000).toISOString().slice(0,10)) }
  private row(access: Access, group: string, id: string) {
    return this.journal.store.db.prepare(`SELECT ${ROUTE_FIELDS} FROM message_route WHERE connection=? AND generation=? AND mode=? AND group_id=? AND message_id=?`)
      .get(...this.partition(access), group, id) as unknown as Route | undefined
  }
  private connectionConflict(access: Access,group:string,id:string) {
    return !!this.journal.store.db.prepare(`SELECT 1 FROM message_route WHERE connection!=? AND group_id=? AND message_id=?
      AND admission IS NOT NULL LIMIT 1`).get(access.connection,group,id)
  }
  start() {
    if (!this.stopped) return
    this.stopped = false
    if (this.push) this.unsubscribe = this.collection.subscribeDingTalk(() => { this.metrics.push++; this.wake() })
    this.interval = setInterval(() => this.wake(), 60_000)
    this.interval.unref()
    this.wake()
  }
  stop() { this.stopped = true; clearTimeout(this.timer); this.timer = undefined; clearInterval(this.interval); this.unsubscribe?.() }
  private wake() {
    this.dirty = true
    if (this.stopped || this.running || this.timer) return
    this.timer = setTimeout(() => { this.timer = undefined; void this.scan() }, 0)
    this.timer.unref()
  }
  /** Called after authenticated decode, including late mentions. Controls have already used the real-time path. */
  admit(message: DingTalkMessage, handled: boolean): boolean {
    const access = this.collection.dingTalkAccess()
    if (!access || !this.collection.canReadDingTalkConversation(message.conversationId)) return false
    if (this.connectionConflict(access,message.conversationId,message.messageId)) {
      this.rejected({conversation_id:message.conversationId,message_id:message.messageId},'cross-account');return false
    }
    const { text } = message
    const old = this.row(access, message.conversationId, message.messageId)
    const prior: Admission | undefined = old?.admission ? JSON.parse(old.admission) : undefined
    const admission: Admission = { conversationId: message.conversationId, messageId: message.messageId, senderId: message.senderId,
      human: true, at: message.at, addressed: message.addressed, replyToMessageId: message.replyToMessageId, hash: digest(text) }
    if (prior?.senderId === admission.senderId && prior.hash === admission.hash && prior.addressed && !admission.addressed)
      admission.addressed = prior.addressed
    const conflicting = prior && (prior.senderId !== admission.senderId || prior.hash !== admission.hash ||
      prior.replyToMessageId !== admission.replyToMessageId)
    const control = holdRequest(text) || stopRequest(text) || isOwnNotice(text)
    const state = conflicting ? 'pending-proof' : handled ? (control ? 'control' : 'realtime') : 'admitted'
    const encoded = JSON.stringify(admission)
    this.journal.store.db.prepare(`INSERT INTO message_route(connection,generation,mode,group_id,message_id,state,admission,updated)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(connection,generation,mode,group_id,message_id) DO UPDATE SET
      admission=excluded.admission, state=CASE WHEN excluded.state='control' THEN 'control'
        WHEN message_route.admission IS excluded.admission THEN message_route.state ELSE excluded.state END,
      updated=CASE WHEN message_route.admission IS excluded.admission THEN message_route.updated ELSE excluded.updated END,
      retry_at=0,failures=0`)
      .run(...this.partition(access), message.conversationId, message.messageId, state, encoded, this.now())
    if (old?.admission !== encoded) this.journal.store.db.prepare(`UPDATE message_route SET state='candidate',retry_at=0 WHERE connection=? AND generation=? AND mode=?
      AND group_id=? AND message_id!=? AND state='deferred-context' AND admission IS NOT NULL`)
      .run(...this.partition(access),message.conversationId,message.messageId)
    this.wake()
    return true
  }
  /** An authenticated subscription delivered an envelope that could not be decoded as a business request. */
  rejected(event: unknown, state: 'decode-rejected' | 'cross-account'='decode-rejected') {
    if (!event || typeof event!=='object') return
    const raw=event as Record<string,unknown>, group=raw.conversation_id, message=raw.message_id
    if (typeof group!=='string'||typeof message!=='string'||!(/^[\w:@.+=/-]{1,160}$/.test(group))||!(/^[\w:@.+=/-]{1,160}$/.test(message))) return
    const access=this.collection.dingTalkAccess()
    if (!access || !this.collection.canReadDingTalkConversation(group)) return
    this.journal.store.db.prepare(`INSERT OR IGNORE INTO message_route(connection,generation,mode,group_id,message_id,state,updated)
      VALUES(?,?,?,?,?,?,?)`).run(...this.partition(access),group,message,state,this.now())
    this.wake()
  }
  private async scan() {
    if (this.stopped || this.running) return
    this.running = true
    this.dirty = false
    try {
      if (this.host.paused()) return
      const access = this.collection.dingTalkAccess()
      if (!access) return
      this.rollback(access)
      if (this.mode === 'legacy') { this.metrics.scans++; this.metrics.lastSuccess=this.now(); return }
      const store = this.journal.store, cursor = this.cursor(access)
      const prior=this.journal.cursor<DiscoveryProgress|number>(cursor)
      const progress:DiscoveryProgress=typeof prior==='number' ? {lastSeq:prior,through:access.waterline,bindingSeq:prior,bindingAt:this.now()} :
        prior ?? {lastSeq:0,through:access.waterline,bindingSeq:access.waterline,bindingAt:this.now()}
      if (progress.lastSeq>access.waterline || progress.through>access.waterline) throw new Error('Discovery cursor requires reconciliation')
      if (progress.lastSeq===progress.through) progress.through=access.waterline
      if (!prior) this.journal.save(cursor,progress)
      let after=progress.lastSeq
      const put = store.db.prepare(`INSERT INTO message_route(connection,generation,mode,group_id,message_id,seq,state,updated)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(connection,generation,mode,group_id,message_id) DO UPDATE SET
        seq=excluded.seq, state=CASE
          WHEN message_route.state IN ('control','decode-rejected','cross-account') THEN message_route.state
          WHEN excluded.state='background' THEN CASE WHEN message_route.admission IS NULL THEN 'background' ELSE 'pending-proof' END
          WHEN message_route.state IN ('pending-proof','background','historical') AND message_route.admission IS NOT NULL THEN 'admitted'
          WHEN message_route.state IN ('background','pending-proof') THEN excluded.state ELSE message_route.state END
        WHERE excluded.seq>message_route.seq`)
      const history = store.db.prepare('INSERT OR IGNORE INTO message_route_history VALUES(?,?,?,?,?,?,?,?,?)')
      let pages=0
      while (after<progress.through && this.current(access) && pages++<10) {
        const page=this.collection.readDingTalkChangesPage(access,after,progress.through)
        store.atomic(() => {
          for (const item of page.items) {
            const record = item.record, message = record?.detail?.message
            if (!record?.group || typeof message !== 'string') continue
            const state = this.usable(record) ? (item.firstSeq<=progress.bindingSeq || item.recovered ? 'historical' : 'pending-proof') : 'background'
            put.run(...this.partition(access), record.group, message, item.seq, state, this.now())
            history.run(...this.partition(access), record.group, message, item.seq, state, null, this.now())
          }
          this.journal.save(cursor,{...progress,lastSeq:page.through})
        })
        after = page.through
      }
      if (after<progress.through || progress.through<access.waterline) this.dirty=true
      this.metrics.scans++
      await this.process(access)
      if (this.current(access)) this.metrics.lastSuccess = this.now()
    } catch { this.metrics.errors++ }
    finally { this.running = false; if (this.dirty) this.wake() }
  }
  private usable(record: CollectedRecord) {
    return record.kind === 'message' && !!record.text && !record.partial && !record.detail?.conflict &&
      !record.detail?.identityConflict && !record.detail?.quoteConflict && !record.detail?.truncated && !record.detail?.unsupported &&
      !isOwnNotice(record.text) && !(Array.isArray(record.detail?.channels) && record.detail.channels.includes('receipt'))
  }
  private current(access: Access) {
    if (this.stopped || this.host.paused()) return false
    const now = this.collection.dingTalkAccess()
    return now?.connection === access.connection && now.generation === access.generation
  }
  private verified(access: Access, row: Route) {
    if (!this.collection.canReadDingTalkConversation(row.group) || this.connectionConflict(access,row.group,row.id)) return undefined
    const record = this.collection.readDingTalkLatest(access, row.group, row.id)
    const admission: Admission | undefined = row.admission ? JSON.parse(row.admission) : undefined
    if (!record || !admission || !this.usable(record) || digest(record.text!) !== admission.hash ||
        record.detail?.sender !== admission.senderId) return undefined
    if (admission.replyToMessageId && record.detail?.quote !== admission.replyToMessageId) return undefined
    return { record, admission }
  }
  /** Explicit Intake keeps the real host (including the model fallback). Guard its eventual result against source revisions. */
  guard(trigger: Trigger, evalId?: string, bind = false): (() => boolean) | undefined {
    const meta=dingTalkMeta(trigger.meta), access=this.collection.dingTalkAccess()
    if (!meta || !this.owns(meta.conversationId)) return undefined
    if (!access) return ()=>false
    const row=this.row(access,meta.conversationId,meta.messageId)
    if (!row?.admission) {
      // Only legacy evaluations without a collection proof may bypass this guard.
      if (evalId && this.journal.store.db.prepare('SELECT 1 FROM discovery_eval_proof WHERE eval_id=?').get(evalId)) return () => false
      return undefined
    }
    const source=this.verified(access,row)
    if (!source || digest(trigger.text)!==source.admission.hash) return ()=>false
    // at-me omits direct. Group delivery and history supply false. Preserve the old
    // omitted-field digest and also accept old proofs bound after group enrichment.
    const semantic = (record: CollectedRecord, legacy = false) => {
      const detail = record.detail
      const direct = !legacy && detail?.direct === false ? undefined : detail?.direct
      return digest(JSON.stringify([record.text, record.at, record.partial, detail?.sender, detail?.quote, direct,
        detail?.mention, detail?.conflict, detail?.identityConflict, detail?.quoteConflict,
        Array.isArray(detail?.channels) && detail.channels.includes('receipt')]))
    }
    const db=this.journal.store.db
    const signature=semantic(source.record)
    if (evalId && bind) db.prepare('INSERT OR IGNORE INTO discovery_eval_proof VALUES(?,?,?,?,?,?,?)')
      .run(evalId,access.connection,access.generation,row.group,row.id,row.admission,signature)
    const proof=evalId ? db.prepare('SELECT * FROM discovery_eval_proof WHERE eval_id=?').get(evalId) : undefined
    if (evalId && (!proof || proof.connection !== access.connection || proof.generation !== access.generation ||
      proof.group_id !== row.group || proof.message_id !== row.id || proof.admission !== row.admission ||
      (proof.semantic !== signature && proof.semantic !== semantic(source.record, true)))) return () => false
    return ()=>{
      if (!this.current(access)) return false
      const latest=this.row(access,row.group,row.id)
      const verified=latest&&this.verified(access,latest)
      return !!verified&&latest.admission===row.admission&&semantic(verified.record)===signature
    }
  }
  private transition(access: Access, row: Route, state: string, owner?: string, retryAt = 0, failures = 0) {
    const store = this.journal.store
    return store.atomic(() => {
      const changed = store.db.prepare(`UPDATE message_route SET state=?,owner=coalesce(?,owner),retry_at=?,failures=?
        WHERE connection=? AND generation=? AND mode=? AND group_id=? AND message_id=? AND seq=? AND admission IS ?`)
        .run(state, owner ?? null, retryAt, failures, ...this.partition(access), row.group, row.id, row.seq, row.admission).changes > 0
      if (changed) store.db.prepare('INSERT OR IGNORE INTO message_route_history VALUES(?,?,?,?,?,?,?,?,?)')
        .run(...this.partition(access), row.group, row.id, row.seq, state, owner ?? row.owner, this.now())
      return changed
    })
  }
  private async process(access: Access) {
    const store = this.journal.store
    // Explicit admissions are processed before low-priority reviews. An unavailable room or model cannot block another row.
    const immediate = store.db.prepare(`SELECT ${ROUTE_FIELDS} FROM message_route
      WHERE connection=? AND generation=? AND mode=? AND state IN ('admitted','realtime') AND retry_at<=?
      ORDER BY CASE WHEN state='admitted' THEN 0 ELSE 1 END,seq LIMIT 100`).all(...this.partition(access), this.now()) as unknown as Route[]
    for (const row of immediate) {
      if (!this.current(access)) return
      if (!this.collection.canReadDingTalkConversation(row.group)) { this.transition(access, row, 'pending-proof'); continue }
      try { this.admitted(access, row) }
      catch {
        this.metrics.errors++
        this.transition(access, row, row.state, undefined, this.now() + Math.min(600_000, 1000*2**Math.min(row.failures+1,9)), row.failures+1)
      }
    }
    if (immediate.length === 100) this.dirty = true
    const intakes = store.db.prepare(`SELECT ${ROUTE_FIELDS} FROM message_route WHERE connection=? AND generation=? AND mode=? AND state='intake'
      ORDER BY updated`).all(...this.partition(access)) as unknown as Route[]
    for (const row of intakes) {
      if (!this.collection.canReadDingTalkConversation(row.group)) continue
      const disposition = store.triggers.disposition(key('dingtalk',row.group,row.id))
      if (disposition?.filtered) this.transition(access,row,'filtered')
      else if (disposition?.decisionId) {
        const decision = store.decisions.get(disposition.decisionId)
        if (decision) this.transition(access,row,decision.kind==='unavailable'?'route-failed':'intake-decided',
          decision.ticketId ?? (typeof decision.audit?.matter==='string'?decision.audit.matter:undefined))
      } else if (disposition?.fanout.some(id=>!disposition.context?.includes(id))) this.transition(access,row,'intake-delivered')
    }
    if (!this.options.matterEnabled || this.mode !== 'live' || this.reviewing) return
    this.reviewing = true
    void this.reviewCandidates(access).catch(() => { this.metrics.errors++ }).finally(() => { this.reviewing = false })
  }
  private async reviewCandidates(access: Access) {
    const store = this.journal.store
    const budget = this.budget(access)
    let spent = this.journal.cursor<number>(budget) ?? 0
    if (spent >= DAILY_REVIEWS) return
    const candidates = store.db.prepare(`SELECT ${ROUTE_FIELDS} FROM message_route r
      WHERE connection=? AND generation=? AND mode=? AND state='candidate' AND retry_at<=?
      AND seq>0 AND updated<=? AND (updated<=? OR NOT EXISTS(SELECT 1 FROM message_route n WHERE n.connection=r.connection
        AND n.generation=r.generation AND n.mode=r.mode AND n.group_id=r.group_id AND n.updated>? AND n.state IN ('candidate','admitted','realtime')))
      ORDER BY updated,seq LIMIT ?`).all(...this.partition(access), this.now(), this.now()-QUIET, this.now()-MAX_WAIT,
      this.now()-QUIET, Math.min(30, DAILY_REVIEWS-spent)) as unknown as Route[]
    const groups = new Map<string,Route[]>()
    for (const row of candidates) {
      if (!this.current(access)) return
      if (!this.owns(row.group)) { this.transition(access, row, 'background'); continue }
      if (!this.collection.canReadDingTalkConversation(row.group)) { this.transition(access, row, 'pending-proof'); continue }
      const group = groups.get(row.group) ?? []
      group.push(row)
      groups.set(row.group, group)
    }
    for (const group of groups.values()) {
      if (!this.current(access) || spent >= DAILY_REVIEWS) return
      try {
        this.journal.save(budget, ++spent)
        await this.review(access, group)
      } catch {
        if (!this.current(access)) return
        this.metrics.errors++
        for (const row of group) this.transition(access, row, 'candidate', undefined,
          this.now() + Math.min(600_000, 30_000*2**Math.min(row.failures,4)), row.failures+1)
      }
    }
    if (candidates.length === 30 && spent < DAILY_REVIEWS && !this.stopped) this.wake()
  }
  /** A rollback hands back only positively admitted, still-unapplied input. Unknown results stay visible in the live ledger. */
  private rollback(access: Access) {
    const store = this.journal.store
    if (this.mode === 'live' && !this.options.groups?.length) return
    const groups = this.mode === 'live' ? this.options.groups ?? [] : []
    const exclude = groups.length ? `AND group_id NOT IN (${groups.map(() => '?').join(',')})` : ''
    const rows = store.db.prepare(`SELECT ${ROUTE_FIELDS} FROM message_route WHERE connection=? AND generation=? AND mode='live'
      AND state='admitted' ${exclude} ORDER BY seq LIMIT 100`).all(access.connection,access.generation,...groups) as unknown as Route[]
    for (const row of rows) {
      if (this.owns(row.group) || !this.collection.canReadDingTalkConversation(row.group)) continue
      const proof = this.verified(access,row)
      if (!proof) {
        store.db.prepare(`UPDATE message_route SET state='rollback-proof' WHERE connection=? AND generation=? AND mode='live'
          AND group_id=? AND message_id=? AND seq=?`).run(access.connection,access.generation,row.group,row.id,row.seq)
        continue
      }
      try {
        store.atomic(() => {
          const { hash: _hash, ...message } = proof.admission
          this.host.receive({ ...message, text: proof.record.text! })
          store.db.prepare(`UPDATE message_route SET state='rollback-intake' WHERE connection=? AND generation=? AND mode='live'
            AND group_id=? AND message_id=? AND seq=? AND admission IS ?`).run(access.connection,access.generation,row.group,row.id,row.seq,row.admission)
        })
      } catch { this.metrics.errors++ }
    }
  }
  private admitted(access: Access, row: Route) {
    const store = this.journal.store
    const verified = this.verified(access, row)
    if (!verified) { this.transition(access, row, 'pending-proof'); return }
    const { record, admission } = verified
    store.atomic(() => {
      if (row.state === 'admitted' && this.owns(row.group)) {
        const { hash: _hash, ...fields } = admission
        this.host.receive({ ...fields, text: record.text! })
      }
      const triggerId = key('dingtalk', row.group, row.id)
      const trigger = store.triggers.get(triggerId), disposition = store.triggers.disposition(triggerId)
      if (trigger && digest(trigger.text) !== admission.hash) { this.transition(access, row, 'pending-proof'); return }
      if (!trigger || !disposition?.recordedOnly || trigger.addressed || disposition.filtered || disposition.fanout.length) {
        this.transition(access, row, 'intake'); return
      }
      const placed = store.get(attribution(triggerId))
      if (placed && placed.via !== 'conversation') { this.transition(access, row, 'existing', placed.workId); return }
      const operator=operatorChat(store).operator
      const fragment = shortAddition(trigger.text) || imageMarker(trigger.text)
      const signal = discoverySignal(trigger.text) || admission.replyToMessageId || record.direction==='out' ||
        trigger.actor.id===operator || fragment && (this.works().some(work=>work.conversations.includes(row.group)) ||
          store.read.dingTalkConversation(row.group,8,trigger.at).some(item=>dingTalkMeta(item.meta)?.senderId===trigger.actor.id &&
            Date.parse(trigger.at)-Date.parse(item.at)<MAX_WAIT && discoverySignal(item.text)))
      if (routineAcknowledgement(trigger.text) || !signal) { this.transition(access,row,'background'); return }
      this.transition(access, row, 'candidate')
    })
  }
  private works(): Work[] {
    const access=this.collection.dingTalkAccess()
    if (!access) return []
    return openWorks(this.journal.store, this.now()).filter(work => {
      if (!work.conversations.length || !work.conversations.every(group => this.collection.canReadDingTalkConversation(group))) return false
      if (!work.references?.some(({group,message})=>{
        const record=this.collection.readDingTalkLatest(access,group,message)
        const trigger=this.journal.store.triggers.get(key('dingtalk',group,message))
        return record && trigger && this.usable(record) && record.detail?.sender===trigger.actor.id && record.text?.trim()===trigger.text.trim()
      })) return false
      const ticket = work.ticketId && this.journal.store.tickets.get(work.ticketId)
      return work.kind === 'matter' || !!ticket && !!this.host.authorized?.(ticket)
    })
  }
  private async review(access: Access, rows: Route[]) {
    const store = this.journal.store
    const batch = rows.flatMap(row => {
      const verified = this.verified(access,row)
      const triggerId = key('dingtalk',row.group,row.id)
      const trigger = store.triggers.get(triggerId)
      if (!verified || !trigger || digest(trigger.text) !== verified.admission.hash || trigger.addressed ||
          !store.triggers.disposition(triggerId)?.recordedOnly) {
        this.transition(access,row,'pending-proof'); return []
      }
      return [{ row, verified, trigger }]
    }).sort((a,b)=>a.trigger.at.localeCompare(b.trigger.at) || a.row.seq-b.row.seq)
    if (!batch.length) return
    const projects = await this.options.projects?.() ?? []
    if (!this.current(access)) return
    const works = this.works(), operator = operatorChat(store).operator
    const group = batch[0]!.row.group
    const ids = new Set(batch.map(item=>item.trigger.id))
    const context = (works: Work[]) => store.read.dingTalkConversation(group,30+batch.length,new Date(Date.parse(batch.at(-1)!.trigger.at)+1).toISOString()).filter(item => {
      if (ids.has(item.id) || store.triggers.disposition(item.id)?.filtered) return false
      const meta = dingTalkMeta(item.meta), record = meta && this.collection.readDingTalkLatest(access,group,meta.messageId)
      return record && this.usable(record) && record.detail?.sender === meta?.senderId && record.text?.trim() === item.text.trim()
    }).slice(0,30).reverse().map(item => {
      const meta = dingTalkMeta(item.meta)!
      const placed = store.get(attribution(item.id))
      const linked = works.filter(w=>w.references?.some(ref=>ref.group===group && ref.message===meta.messageId))
      const owner = placed && placed.via !== 'conversation' ? placed.workId : !placed && linked.length===1 ? linked[0]?.id : undefined
      return { message_id:meta.messageId,conversation:group,sender:meta.senderId,quote:meta.quotedMessageId,
        work_id:owner && works.some(w=>w.id===owner) ? owner : undefined,at:item.at,text:safeBody(item.text).slice(0,400) }
    })
    const nearby = context(works)
    const messages = batch.map(({ row, trigger, verified }) => ({ message_id:row.id,conversation:group,text:safeBody(trigger.text),
      at:trigger.at,sender:trigger.actor.id,operator_wrote:trigger.actor.id === operator || verified.record.direction==='out',
      quote:verified.admission.replyToMessageId }))
    const groups = discoveryTopics(messages, [...projects, ...works.map(work => work.title)])
    const decision = await this.host.judge({ messages, groups, context:nearby, known_projects:projects,
      open_work:works.map(work=>({work_id:work.id,title:work.title,kind:work.kind,here:work.conversations.includes(group),next:work.next})) })
    if (!this.current(access) || !this.collection.canReadDingTalkConversation(group)) return
    if (JSON.stringify(context(this.works())) !== JSON.stringify(nearby)) return
    const decisions = new Map(decision.decisions.map(item=>[item.message_id,item]))
    if (decisions.size !== batch.length || decisions.size !== decision.decisions.length || batch.some(item=>!decisions.has(item.row.id)))
      throw new Error('Incomplete discovery batch result')
    // A changed member invalidates the batch that used it as context.
    for (const { row, verified, trigger } of batch) {
      const current = this.row(access,row.group,row.id)
      const latest = this.verified(access,row)
      if (!current || current.admission !== row.admission || current.seq !== row.seq || !latest ||
          JSON.stringify(latest.record) !== JSON.stringify(verified.record) || !store.triggers.disposition(trigger.id)?.recordedOnly ||
          store.triggers.get(trigger.id)?.addressed) return
    }
    const receiptId=key('discovery-batch-v1',...this.partition(access),group,...batch.map(item=>key(item.row.id,String(item.row.seq),item.row.admission??'')))
    store.atomic(() => {
      store.db.prepare('INSERT OR IGNORE INTO discovery_review_batch VALUES(?,?,?,?,?,?,?,?)')
        .run(receiptId,...this.partition(access),group,JSON.stringify(batch.map(item=>({message:item.row.id,seq:item.row.seq}))),
          JSON.stringify(decision.decisions),this.now())
      const owners = new Map<string,string>()
      for (const { row, verified, trigger } of batch) {
        const result = decisions.get(row.id)!
        if (!this.transition(access,row,'background')) throw new Error('Discovery route changed')
        const memory = new MatterMemory(store)
        const existing = memory.handledBy(key('matter-dingtalk',trigger.id)) ?? memory.list(true).find(matter=>matter.sources.some(source=>
          source.source==='DingTalk' && source.group===row.group && source.reference===row.id))?.id
        if (existing) {
          this.transition(access,row,'existing',existing); owners.set(row.id,existing); continue
        }
        const currentWorks = this.works()
        if (shortAddition(trigger.text) || imageMarker(trigger.text)) {
          // A judgment must agree with a unique recent referent. Never create work from a fragment.
          const anchors = [...nearby.filter(m=>m.at<trigger.at && !routineAcknowledgement(m.text)),
            ...messages.slice(0,batch.findIndex(item=>item.row===row)).map(m=>({...m,work_id:owners.get(m.message_id)}))]
            .filter(m=>m.message_id!==row.id && m.at<=trigger.at && (verified.admission.replyToMessageId
              ? m.message_id===verified.admission.replyToMessageId
              : m.sender===trigger.actor.id && Date.parse(trigger.at)-Date.parse(m.at)<=MAX_WAIT))
            .sort((a,b)=>a.at.localeCompare(b.at)).slice(-6)
          const possible = new Set(anchors.map(m=>m.work_id).filter(Boolean))
          const chosen = result.kind==='existing' && (result.work_id ?? owners.get(result.same_as_message_id ?? ''))
          if (!chosen || possible.size!==1 || !possible.has(chosen) || anchors.at(-1)?.work_id!==chosen) {
            if (result.kind!=='background') this.transition(access,row,'deferred-context')
            continue
          }
        }
        if (result.kind==='deferred') { this.transition(access,row,'deferred-context'); continue }
        if (result.kind==='existing') {
          const owner = result.work_id ?? (result.same_as_message_id ? owners.get(result.same_as_message_id) : undefined)
          const work = currentWorks.find(item=>item.id===owner)
          if (work && work.conversations.includes(row.group)) {
            recordAttribution(store,trigger,{work,candidates:[],via:'judgment'},new Date(this.now()).toISOString())
            this.transition(access,row,'existing',work.id)
            owners.set(row.id,work.id)
          } else this.transition(access,row,'deferred-context')
        } else if (result.kind==='matter') {
          const relevant = trigger.actor.id===operator || verified.record.direction==='out' ||
            [...projects,...currentWorks.map(work=>work.title)].some(name=>name.length>=4 && trigger.text.toLowerCase().includes(name.toLowerCase()))
          if (!relevant) continue
          const meta = dingTalkMeta(trigger.meta)!
          const id = memory.applyFollowup(undefined,{title:result.title,progress:result.progress,
            next:result.next,reason:result.reason,action:'wait'},[{evidenceId:key('matter-dingtalk',trigger.id),source:'DingTalk',
            group:meta.conversationId,reference:meta.messageId,at:trigger.at,content:trigger.text.slice(0,1000),triggerId:trigger.id,sender:trigger.actor.id}])
          if (id) { this.transition(access,row,'matter',id); owners.set(row.id,id) }
        }
      }
    })
  }
  view() {
    const access = this.collection.dingTalkAccess()
    const counts = access ? this.journal.store.db.prepare(`SELECT group_id,state,count(*) AS count FROM message_route
      WHERE connection=? AND generation=? AND mode=? GROUP BY group_id,state`).all(access.connection,access.generation,this.mode === 'legacy' ? 'live' : this.mode) : []
    const visible = new Map<string,number>()
    for (const row of counts) if (this.collection.canReadDingTalkConversation(String(row.group_id))) {
      const state = String(row.state); visible.set(state, (visible.get(state) ?? 0)+Number(row.count))
    }
    const rows = access ? this.journal.store.db.prepare(`SELECT ${ROUTE_FIELDS} FROM message_route
      WHERE connection=? AND generation=? AND mode=? ORDER BY seq DESC`).all(access.connection,access.generation,this.mode==='legacy'?'live':this.mode) as unknown as Route[] : []
    const recent = rows.filter(row=>this.collection.canReadDingTalkConversation(row.group)).slice(0,30).map(row=>{
      const disposition = this.journal.store.triggers.disposition(key('dingtalk',row.group,row.id))
      const receipt=this.journal.store.db.prepare(`SELECT batch_id FROM discovery_review_batch b WHERE connection=? AND generation=? AND mode=?
        AND group_id=? AND EXISTS(SELECT 1 FROM json_each(b.inputs) WHERE value ->> '$.message'=? AND value ->> '$.seq'=?)
        ORDER BY completed_at DESC LIMIT 1`).get(access!.connection,access!.generation,this.mode==='legacy'?'live':this.mode,row.group,row.id,row.seq)
      const admission = row.admission ? JSON.parse(row.admission) as Admission : undefined
      return { group:row.group, message:row.id, record:key(row.group,row.id), seq:row.seq, state:row.state, owner:row.owner,
        admission:admission ? admission.addressed ?? 'group' : 'unverified', decision:disposition?.decisionId??(receipt?.batch_id?String(receipt.batch_id):undefined),
        failures:row.failures, retryAt:row.retry_at, updated:row.updated }
    })
    return { mode: this.mode, matterEnabled: !!this.options.matterEnabled, lastDay:access ? this.collection.dingTalkVersionStats(access,this.now()-86_400_000) : {messages:0,versions:0}, ...this.metrics, counts: [...visible].map(([state,count]) => ({ state,count })), recent }
  }
}
