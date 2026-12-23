import { composerOpening, type CollectedRecord } from './collection/store.ts'
import { indexInput, observeInputs, reconcileCopies, routeMessage } from './codex-routing.ts'
import type { ThreadTurn } from '../executor/codex-thread-log.ts'
import { turnVersion } from './matter-return.ts'
import {workerHistory} from './worker-inbox.ts'
import { createHash, randomUUID } from 'node:crypto'
import { enqueueFact } from '../core/matter-decisions.ts'
import { dingTalkMeta, type DingTalkMessage } from '../sources/dingtalk.ts'
import { imageMarker, type ImageReading } from './dingtalk-image.ts'
import { ignoredRooms, type DingTalkOrigin } from './dingtalk-origin.ts'
import { family } from '../kv.ts'
import { attribution } from './work-keys.ts'
import { key, type Ticket, type Trigger } from '../core/index.ts'
import type { Collection } from './collection/index.ts'
import type { NormalizedMessage } from './collection/normalize.ts'
import { MatterMemory } from './matter-memory.ts'
import type { Store } from './store.ts'
const assessmentPolicyVersion='main-v5'
type Fragment={input:string;references:string[];waitingFor?:string;fact?:string;factType?:'decision'|'fact'|'hypothesis';start:number;end:number;target?:string;outcome:'ignore'|'defer'|'new'|'existing';reason:string;progress?:string;request?:string;title?:string}

type Access = NonNullable<Awaited<ReturnType<Collection['assessmentAccess']>>>
type Input = {
  version?:string
  id: string
  source: Access['source']
  scope: string
  seq: number
  conversation: string
  added: number
  status: string
  attempts: number
  historical?: number
  due: number
  reason?: string
}
const scopeOf = (a: Access) => key(a.source, a.connection, a.principal, a.generation)
const matterKey = family<import('./matter-memory.ts').Matter>('matter:')
function messageVersion(message: NormalizedMessage) {
  const { seq: _seq, observedAt: _observedAt, ...semantic } = message
  return createHash('sha256').update(JSON.stringify(semantic)).digest('hex')
}
const messageText = (m: NormalizedMessage) =>
  m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : p.type === 'card' && p.preview ? [p.preview] : [])).join('\n') || (m.parts.some(p => p.type === 'image') ? '[图片]' : '')
/** Owns assessment intake, scoped checkpoints, normalized decisions and attributable matter evidence. */
export class MessageAssessmentConsumer {
  conversationNames?: () => Promise<Map<string, string>>
  readImage?: (origin: DingTalkOrigin, version: string) => Promise<ImageReading>
  onCodexAssessment?: (threadId: string) => void
  private timer?: ReturnType<typeof setTimeout>
  private stopped = true
  private busy = false
  constructor(
    private store: Store,
    private collection: Collection,
    private paused: () => boolean,
    private now = Date.now,
    private authorized?: (ticket: Ticket) => boolean,
  ) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS assessment_health (source TEXT PRIMARY KEY, at INTEGER NOT NULL, error TEXT);
      CREATE TABLE IF NOT EXISTS assessment_cursor (scope TEXT PRIMARY KEY, seq INTEGER NOT NULL, activated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS assessment_input (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, scope TEXT NOT NULL, seq INTEGER NOT NULL, historical INTEGER NOT NULL DEFAULT 0,
        ref TEXT NOT NULL, version TEXT NOT NULL, conversation TEXT NOT NULL, turn_id TEXT, added INTEGER NOT NULL, status TEXT NOT NULL,
        due INTEGER NOT NULL, lease_until INTEGER, submitted INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, reason TEXT,
        UNIQUE(scope,seq)
      );
      CREATE INDEX IF NOT EXISTS assessment_due ON assessment_input(scope,status,due);
      CREATE INDEX IF NOT EXISTS assessment_reference ON assessment_input(scope,ref,seq DESC);
      CREATE INDEX IF NOT EXISTS codex_copy_candidates ON assessment_input(status,added)
        WHERE source='codex' AND status IN ('pending','worker','receipt');
      CREATE INDEX IF NOT EXISTS codex_copy_turn ON assessment_input(conversation,turn_id) WHERE source='codex';
      CREATE INDEX IF NOT EXISTS assessment_turn ON assessment_input(scope,conversation,turn_id);
      CREATE INDEX IF NOT EXISTS assessment_conversation ON assessment_input(scope,conversation,seq DESC);
      CREATE TABLE IF NOT EXISTS assessment_admission (
        scope TEXT NOT NULL, ref TEXT NOT NULL, digest TEXT NOT NULL, value TEXT NOT NULL, control INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(scope,ref)
      );
      CREATE TABLE IF NOT EXISTS route_dispute(fragment TEXT PRIMARY KEY,event TEXT,matter TEXT,reason TEXT,resolved TEXT);
      CREATE INDEX IF NOT EXISTS pending_route_dispute ON route_dispute(event) WHERE resolved IS NULL;
      CREATE TABLE IF NOT EXISTS assessment_result (
        id TEXT PRIMARY KEY, input TEXT NOT NULL REFERENCES assessment_input(id), batch TEXT NOT NULL,
        at INTEGER NOT NULL, policy TEXT NOT NULL, value TEXT NOT NULL, effective INTEGER NOT NULL DEFAULT 1, supersedes TEXT
      );
      CREATE TABLE IF NOT EXISTS matter_citation(matter TEXT,input TEXT,PRIMARY KEY(matter,input));
      CREATE INDEX IF NOT EXISTS active_matter_fragments ON assessment_result(value->>'$.target') WHERE effective=1;
      CREATE INDEX IF NOT EXISTS assessment_by_input ON assessment_result(input,effective,at);
    `)
    store.db.exec("UPDATE assessment_input SET status='pending',lease_until=NULL WHERE status='running'")
  }
  admit(message: DingTalkMessage, control = false) {
    const access = this.collection.dingTalkAccess()
    if (!access || !this.collection.canReadDingTalkConversation(message.conversationId)) return
    const { text, ...metadata } = message
    const ref = key(message.conversationId, message.messageId)
    const scope = key('dingtalk', access.connection, '', access.generation)
    if (!this.store.db.prepare('SELECT 1 FROM assessment_cursor WHERE scope=?').get(scope)) {
      this.store.db
        .prepare('INSERT OR IGNORE INTO assessment_cursor VALUES(?,?,?)')
        .run(scope, Math.max(0, access.waterline - 1), Math.min(this.now(), Date.parse(message.at)))
    }
    const digest = createHash('sha256').update(text.trim()).digest('hex')
    const previous = this.store.db
      .prepare('SELECT digest,value FROM assessment_admission WHERE scope=? AND ref=?')
      .get(scope, ref)
    const prior = previous?.digest === digest ? (JSON.parse(String(previous.value)) as Omit<DingTalkMessage, 'text'>) : undefined
    const admitted =
      prior?.senderId === metadata.senderId
        ? {
            ...metadata,
            addressed: metadata.addressed ?? prior.addressed,
            replyToMessageId: metadata.replyToMessageId ?? prior.replyToMessageId,
          }
        : metadata
    this.store.db
      .prepare(
        `INSERT INTO assessment_admission VALUES(?,?,?,?,?) ON CONFLICT(scope,ref)
      DO UPDATE SET digest=excluded.digest,value=excluded.value,control=max(control,excluded.control)`,
      )
      .run(scope, ref, digest, JSON.stringify(admitted), +control)
    this.hint()
  }
  async excludedTurn(thread:string,turn:string,matter:string) {
    const access=await this.collection.assessmentAccess('codex')
    return !!access && this.turnDisposition(scopeOf(access),thread,turn,matter)==='excluded'
  }
  /** Both live dispatch and replay require the latest completed turn to belong to this matter. */
  async resumeTarget(link: { workspace: string; threadId: string }, latest: ThreadTurn | undefined, matter: string, at: string) {
    if (!latest || latest.by === 'other' || latest.status !== 'completed' || !latest.endedAt ||
        latest.endedAt > Date.parse(at) || !await this.ownsTurn(link.threadId, latest.id, matter)) return
    return { workspace: link.workspace, threadId: link.threadId, operatorTurn: { id: latest.id, version: turnVersion(latest) } }
  }

  // Existing bound conversations deliberately have no discovery-time author inference.
  // Recheck the assigned full opening input under current access, without changing trusted or sentBy.
  async takeoverOpening(fragment: string, matter: string, workspace: string, thread: string, turn: ThreadTurn) {
    if (!turn.text || turn.by !== 'operator' || turn.status !== 'completed') return
    const evidence = await this.evidence(fragment)
    if (!evidence || evidence.matter !== matter || evidence.text !== turn.text) return
    const db = this.store.db
    const row = db.prepare(`SELECT c.account,c.value FROM assessment_result r JOIN assessment_input i ON i.id=r.input
      JOIN collection_record c ON c.seq=i.seq AND c.id=i.ref AND c.source=i.source
      WHERE r.id=? AND r.effective=1 AND r.value->>'$.target'=? AND r.value->>'$.start'=0 AND r.value->>'$.end'=?
      AND i.source='codex' AND i.status='done' AND i.version=? AND i.conversation=? AND i.turn_id=? AND c.scope=?`)
      .get(fragment,matter,evidence.text.length,evidence.version,thread,turn.id,workspace)
    if (!row) return
    const record = JSON.parse(String(row.value)) as CollectedRecord
    if (record.group !== thread || record.detail?.turn !== turn.id || record.text !== turn.text ||
        !composerOpening(db,String(row.account),workspace,record)) return
    return { fragment, version:evidence.version }
  }

  async ownsTurn(thread:string, turn:string, matter:string) {
    const access = await this.collection.assessmentAccess('codex')
    return !!access && this.turnDisposition(scopeOf(access),thread,turn,matter) === 'candidate'
  }
  turnDisposition(scope: string, thread: string, turn: string, target: string): 'candidate' | 'assessment_pending' | 'excluded' {
    const db = this.store.db
    const inputs = db
      .prepare(
        "SELECT id,status,historical FROM assessment_input WHERE scope=? AND conversation=? AND turn_id=? AND status<>'superseded'",
      )
      .all(scope, thread, turn)
    if (!inputs.length || inputs.some((i) => ['pending', 'running', 'defer', 'blocked', 'failed','worker','receipt'].includes(String(i.status))))
      return 'assessment_pending'
    const results = inputs.flatMap((i) =>
      db.prepare('SELECT policy,value FROM assessment_result WHERE input=? AND effective=1').all(String(i.id)),
    )
    const owners = new Set(
      results.flatMap((r) => {
        const f = JSON.parse(String(r.value)) as Fragment
        return f.outcome === 'new' || f.outcome === 'existing' ? (f.target ? [f.target] : []) : []
      }),
    )
    if (inputs.some((i) => i.historical) || results.some((r) => r.policy !== assessmentPolicyVersion)) return 'excluded'
    const matter = this.store.tickets.get(target)?.matterId ?? target
    return owners.size === 1 && owners.has(matter) ? 'candidate' : 'excluded'
  }
  guard(trigger: Trigger, matterId?:string, version?:string): boolean | undefined {
    const meta = dingTalkMeta(trigger.meta)
    if (!meta) return undefined
    const db = this.store.db,
      ref = key(meta.conversationId, meta.messageId)
    if (!db.prepare("SELECT 1 FROM assessment_input WHERE source='dingtalk' AND ref=?").get(ref)) return undefined
    const access = this.collection.dingTalkAccess()
    if (!access || !this.collection.canReadDingTalkConversation(meta.conversationId)) return false
    const scope = key('dingtalk', access.connection, '', access.generation)
    const record = this.collection.readDingTalkLatest(access, meta.conversationId, meta.messageId)
    if (
      !record ||
      record.partial ||
      record.detail?.conflict ||
      record.detail?.identityConflict ||
      record.detail?.quoteConflict ||
      record.text?.trim() !== trigger.text.trim() ||
      record.detail?.sender !== meta.senderId
    )
      return false
    const row = db
      .prepare('SELECT id,status,historical,seq,version FROM assessment_input WHERE scope=? AND ref=? ORDER BY seq DESC LIMIT 1')
      .get(scope, ref)
    if (
      !row ||
      row.historical || version && version!==row.version ||
      !['done','pending','defer'].includes(String(row.status)) ||
      (this.collection.dingTalkMessageSeq &&
        this.collection.dingTalkMessageSeq(meta.conversationId,meta.messageId) !== row.seq) ||
      db
        .prepare('SELECT 1 FROM assessment_result WHERE input=? AND effective=1 AND policy<>?')
        .get(String(row.id), assessmentPolicyVersion)
    )
      return false
    const owners = db
      .prepare(
        "SELECT DISTINCT value ->> '$.target' target FROM assessment_result WHERE input=? AND effective=1 AND value ->> '$.outcome' IN ('new','existing')",
      )
      .all(String(row.id))
    const placed = this.store.get(attribution(trigger.id))
    const matter =
      placed?.kind === 'matter' ? placed.workId : placed?.ticketId ? this.store.tickets.get(placed.ticketId)?.matterId : undefined
    return matterId ? owners.some(row=>row.target===matterId) : owners.length === 1 && owners[0]?.target === matter
  }
  start() {
    this.stopped = false
    this.hint()
  }
  stop() {
    this.stopped = true
    clearTimeout(this.timer)
  }
  hint() {
    if (this.stopped || this.busy) return
    clearTimeout(this.timer)
    this.timer = setTimeout(
      () =>
        void this.tick()
          .catch(() => {})
          .finally(() => {
            if (!this.stopped) this.timer = setTimeout(() => this.hint(), 5000)
          }),
      0,
    )
  }
  private dependencies(ticket:Ticket, recheck=false){
    const latest=ticket.assignments.at(-1)
    const report=latest?.report ?? (recheck && latest?.state==='pending'?ticket.assignments.at(-2)?.report:undefined)
    const grant=ticket.mandate.grant
    if(!this.collection.completedDependencies || !ticket.matterId || ticket.ended || !grant || !report ||
      !['waiting','blocked'].includes(report.state) || !this.authorized?.(ticket)) return []
    return this.collection.completedDependencies(ticket.mandate.scope,report.summary,Date.parse(report.at))
      .map(f=>({...f,id:key('jenkins',ticket.id,f.version),source:'jenkins',ticketId:ticket.id,matter:ticket.matterId!}))
  }
  async evidence(id: string) {
    const row=this.store.db.prepare("SELECT value->>'$.dependency' ticket FROM matter_event WHERE id=?").get(id)
    const ticket=row?.ticket && this.store.tickets.get(String(row.ticket))
    if(ticket) return this.dependencies(ticket,true).find(f=>f.id===id)
    const r = this.store.db.prepare(`SELECT i.*,r.value FROM assessment_result r JOIN assessment_input i ON r.input=i.id
      WHERE r.id=? AND r.effective=1 AND r.policy=? AND i.status='done' AND i.historical=0`).get(id,assessmentPolicyVersion)
    if (!r) return
    const source = r.source as Access['source']
    const access = await this.collection.assessmentAccess(source)
    if (!access || scopeOf(access)!==r.scope) return
    const m = await this.collection.normalizedAt(source,access,Number(r.seq))
    if (!m || messageVersion(m)!==r.version) return
    const f = JSON.parse(String(r.value))
    return {id,source,text:messageText(m).slice(f.start,f.end),version:String(r.version),matter:f.target}
  }
  async tick() {
    if (this.busy) return
    this.busy = true
    try {
      for (const source of ['dingtalk', 'codex'] as const) {
        try {
          const access = await this.collection.assessmentAccess(source)
          if (!access) continue
          await this.reconcile(access)

        } catch (error) {
          this.store.db
            .prepare(
              'INSERT INTO assessment_health(source,at,error) VALUES(?,?,?) ON CONFLICT(source) DO UPDATE SET at=excluded.at,error=excluded.error',
            )
            .run(source, this.now(), String(error).slice(0, 500))
        }
      }
      if (this.publish) {
        for(const ticket of this.store.tickets.open()) for(const f of this.dependencies(ticket))
          enqueueFact(this.store.db,f.matter,f.id,{version:f.version,dependency:ticket.id},this.now())
        await this.publish()
      }
    } finally {
      this.busy = false
    }
  }
  private async visibleConversations(access: Access, from = 0) {
    const groups = this.store.db
      .prepare(
        "SELECT conversation,max(seq) seq FROM assessment_input WHERE scope=? AND status<>'superseded' AND added>=? GROUP BY conversation",
      )
      .all(scopeOf(access), from)
    if (access.source === 'dingtalk')
      return groups
        .filter((g) => this.collection.canReadDingTalkConversation?.(String(g.conversation)) !== false)
        .map((g) => String(g.conversation))
    const messages = this.collection.normalizedAtMany
      ? await this.collection
          .normalizedAtMany(
            'codex',
            access,
            groups.map((g) => Number(g.seq)),
          )
          .catch(() => new Map())
      : new Map(
          await Promise.all(
            groups.map(async (g) => [Number(g.seq), await this.collection.normalizedAt('codex', access, Number(g.seq))] as const),
          ),
        )
    return groups.filter((g) => messages.has(Number(g.seq)) && messages.get(Number(g.seq))).map((g) => String(g.conversation))
  }
  async view(source?: Access['source'], status?: string, before?: number, from = 0, q = '', target?: string) {
    const db = this.store.db
    const rows: Input[] = []
    const counts: Record<string, number> = {}
    const outcomes: Record<string, number> = {}
    const targets = new Set<string>()
    let oldestPending: number | undefined
    let lastSuccess: number | undefined
    let submissions = 0,
      calls = 0,
      corrected = 0,
      conflicts = 0,
      latency = 0,
      evaluated = 0
    let oldestDeferred: number | undefined
    for (const name of ['dingtalk', 'codex'] as const) {
      if (source && source !== name) continue
      const access = await this.collection.assessmentAccess(name)
      if (!access) continue
      const scope = scopeOf(access)
      const groups = JSON.stringify(await this.visibleConversations(access, from))
      // Count each submitted version once and each judge invocation once (on its first input), including retries.
      const stats = db
        .prepare(
          `WITH inputs AS (
        SELECT i.id,i.status,i.added,i.calls,i.submitted,
          min(CASE WHEN r.policy NOT IN ('manual-correction-v1','manual-undo-v1') THEN r.at END) first_result,
          max(CASE WHEN r.policy NOT IN ('manual-correction-v1','manual-undo-v1') THEN r.at END) latest,
          max(CASE WHEN r.policy='manual-correction-v1' THEN 1 ELSE 0 END) corrected,
          max(CASE WHEN r.effective=1 AND r.value ->> '$.objectConflict'=1 THEN 1 ELSE 0 END) conflicts
        FROM assessment_input i LEFT JOIN assessment_result r ON i.id=r.input
        WHERE i.scope=? AND i.conversation IN (SELECT value FROM json_each(?)) AND i.status<>'superseded' AND i.added>=?
        GROUP BY i.id
      ) SELECT sum(calls) calls,sum(submitted) submitted,sum(corrected) corrected,sum(conflicts) conflicts,
        sum(max(0,first_result-added)) latency,count(first_result) evaluated,max(latest) latest,
        min(CASE WHEN status IN ('pending','running') THEN added END) oldest,
        min(CASE WHEN status='defer' THEN added END) deferred FROM inputs`,
        )
        .get(scope, groups, from)!
      submissions += Number(stats.submitted)
      calls += Number(stats.calls)
      corrected += Number(stats.corrected)
      conflicts += Number(stats.conflicts)
      latency += Number(stats.latency)
      evaluated += Number(stats.evaluated)
      if (typeof stats.deferred === 'number') oldestDeferred = Math.min(oldestDeferred ?? stats.deferred, stats.deferred)
      if (typeof stats.oldest === 'number') oldestPending = Math.min(oldestPending ?? stats.oldest, stats.oldest)
      if (typeof stats.latest === 'number') lastSuccess = Math.max(lastSuccess ?? 0, stats.latest)
      for (const row of db
        .prepare(
          "SELECT status,count(*) count FROM assessment_input WHERE scope=? AND conversation IN (SELECT value FROM json_each(?)) AND status<>'superseded' AND added>=? GROUP BY status",
        )
        .all(scope, groups, from)) {
        counts[String(row.status)] = (counts[String(row.status)] ?? 0) + Number(row.count)
      }
      for (const row of db
        .prepare(
          `SELECT r.value ->> '$.outcome' outcome,r.value ->> '$.target' target
       FROM assessment_result r JOIN assessment_input i ON i.id=r.input WHERE i.scope=? AND i.conversation IN (SELECT value FROM json_each(?)) AND i.status<>'superseded' AND i.added>=? AND r.effective=1`,
        )
        .all(scope, groups, from)) {
        outcomes[String(row.outcome)] = (outcomes[String(row.outcome)] ?? 0) + 1
        if (row.target) targets.add(String(row.target))
      }
      rows.push(
        ...(db
          .prepare(
            `SELECT i.* FROM assessment_input i WHERE scope=? AND conversation IN (SELECT value FROM json_each(?)) AND status<>'superseded' AND seq<? AND added>=?
        AND (? IS NULL OR status=? OR (?='pending' AND status='running') OR (?='failed' AND status='blocked') OR EXISTS(SELECT 1 FROM assessment_result r WHERE r.input=i.id AND r.effective=1 AND r.value ->> '$.outcome'=?))
        AND (? IS NULL OR EXISTS(SELECT 1 FROM assessment_result r WHERE r.input=i.id AND r.effective=1 AND r.value ->> '$.target'=?))
        AND (?='' OR EXISTS(SELECT 1 FROM collection_record c WHERE c.seq=i.seq AND instr(lower(c.value ->> '$.text'),lower(?))>0)
          OR EXISTS(SELECT 1 FROM assessment_result r WHERE r.input=i.id AND r.effective=1 AND instr(lower(r.value),lower(?))>0))
        ORDER BY seq DESC LIMIT 50`,
          )
          .all(
            scope,
            groups,
            before ?? Number.MAX_SAFE_INTEGER,
            from,
            status ?? null,
            status ?? null,
            status ?? null,
            status ?? null,
            status ?? null,
            target ?? null,
            target ?? null,
            q,
            q,
            q,
          ) as unknown as Input[]),
      )
    }
    const shown = rows.sort((a, b) => b.seq - a.seq).slice(0, 50)
    const hydrated = new Map<number, NormalizedMessage>()
    for (const name of ['dingtalk', 'codex'] as const) {
      const access = await this.collection.assessmentAccess(name)
      const selected = shown.filter((row) => row.source === name && access && scopeOf(access) === row.scope)
      if (!access || !selected.length) continue
      const messages = this.collection.normalizedAtMany
        ? await this.collection
            .normalizedAtMany(
              name,
              access,
              selected.map((row) => row.seq),
            )
            .catch(() => new Map())
        : new Map(
            await Promise.all(
              selected.map(async (row) => [row.seq, await this.collection.normalizedAt(name, access, row.seq)] as const),
            ),
          )
      for (const [seq, message] of messages) if (message) hydrated.set(seq, message)
    }
    const items = shown.map((row) => {
      const message = hydrated.get(row.seq)
      if (!message) return undefined
      const results = db
        .prepare('SELECT id,batch,at,policy,value,effective,supersedes FROM assessment_result WHERE input=? ORDER BY at DESC')
        .all(row.id)
        .map((r) => ({
          id: String(r.id),
          batch: String(r.batch),
          at: Number(r.at),
          policy: String(r.policy),
          effective: !!r.effective,
          supersedes: r.supersedes ? String(r.supersedes) : undefined,
          worker:r.effective?workerHistory(this.store,undefined,String(r.id))[0]:undefined,
          fragment: JSON.parse(String(r.value)) as Fragment,
        }))
      const delivery=this.publish?db.prepare(`SELECT d.request,d.attempt,d.queued,d.accepted,d.persisted,d.started,d.progress,d.ended,d.outcome,d.error,m.version
        FROM main_member m JOIN main_delivery d USING(request) WHERE m.event=? ORDER BY d.rowid DESC LIMIT 1`).get(row.id):undefined
      const operations=this.publish?db.prepare(`SELECT DISTINCT d.id,d.state,d.turn,d.reason FROM matter_dispatch d JOIN ticket t ON t.id=d.ticket
        JOIN json_each(t.value,'$.brief.evidence') e JOIN assessment_result r ON e.value=r.id WHERE r.input=?`).all(row.id):[]
      const destination=row.status==='filtered'?'订阅已过滤':row.status==='ignore'?'回声或回执覆盖':row.status==='receipt'?'执行器':row.status==='worker'||
        results.some(r=>r.effective && r.id===key('candidate',row.id))?'事项 Worker':'Main 归属'
      return { ...row,destination, message, text: messageText(message), results, delivery,operations }
    })
    outcomes.ignore = (outcomes.ignore ?? 0) + (counts.ignore ?? 0)
    const metrics = {
      calls,
      submissions,
      corrected,
      conflicts,
      oldestDeferred,
      callsPerHundred: submissions ? Math.round((calls * 1000) / submissions) / 10 : undefined,
      meanDelayMs: evaluated ? Math.round(latency / evaluated) : undefined,
    }
    return {
      counts,
      outcomes,
      metrics,
      oldestPending,
      lastSuccess,
      matters: targets.size,
      items: items.filter((item) => item !== undefined),
      next: shown.length === 50 ? shown.at(-1)?.seq : undefined,
    }
  }
  async retry(id: string,fragment?:string) {
    const row = this.store.db.prepare('SELECT source,scope,status,seq FROM assessment_input WHERE id=?').get(id)
    if(fragment){
      if(!row||!this.publish||row.status==='superseded')return false
      const access=await this.collection.assessmentAccess(row.source as Access['source'])
      if(!access||scopeOf(access)!==row.scope)return false
      const result=this.store.db.prepare(`DELETE FROM worker_retry WHERE event IN
        (SELECT e.id FROM matter_event e JOIN assessment_result a ON e.id=a.id JOIN matter_worker w ON e.matter=w.matter
          WHERE a.input=? AND a.id=? AND a.effective=1 AND e.handled IS NULL)`).run(id,fragment)
      if(result.changes)await this.publish()
      return !!result.changes
    }
    if (!row || !['failed', 'defer'].includes(String(row.status))&&!(row.status==='pending'&&this.publish&&this.store.db.prepare(
      "SELECT d.error FROM main_delivery d JOIN main_member m USING(request) WHERE m.event=? ORDER BY d.rowid DESC LIMIT 1").get(id)?.error==='retry_limit'))return false
    const access = await this.collection.assessmentAccess(row.source as Access['source'])
    if (!access || scopeOf(access) !== row.scope) return false
    const message = await this.collection.normalizedAt(row.source as Access['source'], access, Number(row.seq))
    if (!message || (message.issues?.includes('conflict') && !message.attributionUncertain)) return false
    this.store.atomic(()=>{
      this.store.db.prepare("UPDATE assessment_input SET status='pending',due=?,attempts=0 WHERE id=?").run(this.now(), id)
      if(this.publish){
        this.store.db.prepare("UPDATE change_event SET status='pending' WHERE id=? AND status='defer'").run(id)
        this.store.db.prepare("UPDATE main_delivery SET error='manual_retry' WHERE request=(SELECT request FROM main_member WHERE event=? ORDER BY rowid DESC LIMIT 1)").run(id)
      }
    })
    this.hint()
    return true
  }
  async matters() {
    const current = await Promise.all((['dingtalk', 'codex'] as const).map((s) => this.collection.assessmentAccess(s)))
    const authorizedGroups = new Map<string, Set<string>>()
    for (const access of current)
      if (access) authorizedGroups.set(scopeOf(access), new Set(await this.visibleConversations(access)))
    const all = this.store.db
      .prepare(
        `SELECT i.scope,i.source,i.conversation, r.value ->> '$.target' target FROM assessment_result r
      JOIN assessment_input i ON i.id=r.input WHERE r.effective=1 AND i.status<>'superseded'`,
      )
      .all()
    const authorized = (r: (typeof all)[number]) => authorizedGroups.get(String(r.scope))?.has(String(r.conversation)) === true
    const blocked = new Set(all.filter((r) => !authorized(r)).map((r) => String(r.target)))
    const visible = new Set(all.filter((r) => authorized(r) && !blocked.has(String(r.target))).map((r) => String(r.target)))
    return new MatterMemory(this.store)
      .list(true)
      .filter((m) => visible.has(m.id))
      .map((m) => ({
        id: m.id,
        title: m.title,
        progress: m.progress,
        action: m.action,
        tracking: m.tracking,
        closed: !!m.closed,
      }))
  }
  async correct(inputId: string, resultId: string, target: string | undefined, reason: string, undo = false) {
    const db = this.store.db
    const row = db.prepare("SELECT * FROM assessment_input WHERE id=? AND status<>'superseded'").get(inputId) as unknown as
      Input | undefined
    if (!row) return false
    const access = await this.collection.assessmentAccess(row.source)
    if (!access || scopeOf(access) !== row.scope) return false
    const message = await this.collection.normalizedAt(row.source, access, row.seq)
    if (!message) return false
    const existing = db
      .prepare('SELECT value,policy,supersedes FROM assessment_result WHERE input=? AND id=? AND effective=1')
      .get(inputId, resultId)
    if (!existing) return false
    const fragment = JSON.parse(String(existing.value)) as Fragment
    const memory = new MatterMemory(this.store)
    // Undo is another audited decision. Resolve the previous version server-side, never accept
    // a client-supplied destination as permission to revive a dismissed matter.
    const previous = undo && existing.policy === 'manual-correction-v1' && existing.supersedes
      ? db.prepare('SELECT value FROM assessment_result WHERE input=? AND id=? AND effective=0')
        .get(inputId, String(existing.supersedes)) : undefined
    const restore = previous ? JSON.parse(String(previous.value)) as Fragment : undefined
    if (undo && !restore) return false
    if (restore) target = restore.target
    const desired = target ? memory.list().find(m => m.id === target) : undefined
    const revive = !!restore && desired?.dismissed && !memory.hasTickets(desired.id) && !desired.sources.length &&
      desired.reason === '消息归属已人工订正'
    if (target && (!desired || (!revive && (desired.dismissed || !(await this.matters()).some(m=>m.id===target))))) return false
    const prior = fragment.target && memory.list(true).find((m) => m.id === fragment.target)
    const ref = message.nativeId ?? message.ref.id,
      at = new Date(message.occurredAt ?? message.observedAt).toISOString()
    const source = message.ref.source === 'codex' ? ('Codex' as const) : ('DingTalk' as const)
    return this.store.atomic(() => {
      if (
        !db
          .prepare(
            "SELECT 1 FROM assessment_result r JOIN assessment_input i ON i.id=r.input WHERE r.id=? AND r.effective=1 AND i.status<>'superseded'",
          )
          .get(resultId)
      )
        return false
      if (desired && JSON.stringify(memory.list().find((m) => m.id === desired.id)) !== JSON.stringify(desired)) return false
      if (prior && JSON.stringify(memory.list(true).find((m) => m.id === prior.id)) !== JSON.stringify(prior)) return false
      const id = key('correction', resultId, randomUUID())
      db.prepare('UPDATE assessment_result SET effective=0 WHERE id=?').run(resultId)
      if(this.publish){
        db.prepare("UPDATE route_dispute SET resolved=? WHERE fragment=? AND resolved IS NULL").run(reason,resultId)
        db.prepare("UPDATE matter_event SET handled='corrected' WHERE id=? AND handled IS NULL").run(resultId)
        if(prior){
          db.prepare("UPDATE matter_worker SET generation=generation+1,session='worker-'||lower(hex(randomblob(16))),lease=NULL,until_ms=NULL WHERE matter=?").run(prior.id)
          enqueueFact(db,prior.id,key(id,'removed'),{kind:'correction',removed:resultId},this.now())
          db.prepare(`UPDATE matter_dispatch SET state='held',reason='归属已订正' WHERE state IN ('pending','queued') AND ticket IN
            (SELECT t.id FROM ticket t,json_each(t.value,'$.brief.evidence') f WHERE f.value=?)`).run(resultId)
        }
        if(target&&!row.historical)enqueueFact(db,target,id,{kind:'correction',event:inputId,fragment:id,version:row.version,content:messageText(message).slice(fragment.start,fragment.end)},this.now())
      }
      const next = restore ? { ...restore, reason } :
        { ...fragment, objectConflict: false, waitingFor: undefined, outcome: target ? 'existing' : 'ignore', target, reason }
      db.prepare('INSERT INTO assessment_result(id,input,batch,at,policy,value,supersedes) VALUES(?,?,?,?,?,?,?)').run(
        id,
        inputId,
        id,
        this.now(),
        undo ? 'manual-undo-v1' : 'manual-correction-v1',
        JSON.stringify(next),
        resultId,
      )
      if (
        prior &&
        prior.id !== target &&
        !db
          .prepare(
            `SELECT 1 FROM assessment_result r JOIN assessment_input i ON r.input=i.id
        WHERE i.scope=? AND i.seq=? AND r.effective=1 AND r.value ->> '$.target'=?`,
          )
          .get(row.scope, row.seq, prior.id)
      ) {
        const moved = (s: { source: string; reference: string; group: string }) =>
          s.source === source && s.reference === ref && s.group === message.conversationId
        const remaining = prior.sources.filter((s) => !moved(s))
        const entries = prior.entries?.flatMap((entry) => {
          const versions = entry.versions
            .map((v) => ({ ...v, sources: v.sources.filter((s) => !moved(s)) }))
            .filter((v) => v.sources.length)
          return versions.length ? [{ ...entry, versions: versions as typeof entry.versions }] : []
        })
        const latest = db
          .prepare(
            `SELECT r.value FROM assessment_result r JOIN assessment_input i ON r.input=i.id
          WHERE r.effective=1 AND i.status<>'superseded' AND r.value ->> '$.target'=? ORDER BY i.seq DESC,r.at DESC LIMIT 1`,
          )
          .get(prior.id)
        const summary = latest && (JSON.parse(String(latest.value)) as Fragment)
        const untracked = !memory.hasTickets(prior.id) && !remaining.length
        this.store.set(matterKey(prior.id), {
          ...prior,
          sources: remaining,
          entries,
          reason: '消息归属已人工订正',
          ...(memory.hasTickets(prior.id)
            ? {}
            : {
                progress: summary?.progress ?? entries?.[0]?.versions[0].text ?? '消息归属已订正',
                ...(untracked ? { dismissed: true as const, action: 'none' as const, next: '' } : {}),
              }),
        })
      }
      if (desired && desired.id !== fragment.target) {
        if (revive) this.store.set(matterKey(desired.id), { ...desired, dismissed: undefined, tracking: 'record' })
        memory.observe(id, {
          source,
          reference: ref,
          group: message.conversationId,
          at,
          content: messageText(message).slice(fragment.start, fragment.end),
        })
        memory.save({
          id: desired.id,
          evidence_id: id,
          title: desired.title,
          background: desired.background,
          progress: revive ? restore?.progress ?? messageText(message).slice(fragment.start, fragment.end).slice(0, 500) : desired.progress,
          next: desired.next,
          action: desired.action,
          tracking: revive ? 'record' : desired.tracking,
          reason,
          entry_changes:
            fragment.fact || fragment.progress
              ? [{ op: 'add', type: fragment.factType ?? 'fact', text: (fragment.fact ?? fragment.progress)! }]
              : undefined,
        })
      }
      if (row.source === 'dingtalk' && message.nativeId) {
        const triggerId = key('dingtalk', message.conversationId, message.nativeId)
        const owners = db
          .prepare(
            "SELECT DISTINCT value ->> '$.target' owner FROM assessment_result WHERE input=? AND effective=1 AND value ->> '$.outcome' IN ('new','existing')",
          )
          .all(inputId)
        if (owners.length === 1 && owners[0]?.owner)
          this.store.set(attribution(triggerId), {
            workId: String(owners[0].owner),
            kind: 'matter',
            via: 'judgment',
            at: new Date(this.now()).toISOString(),
          })
        else this.store.delete(attribution(triggerId))
      }
      const defer = db
        .prepare("SELECT 1 FROM assessment_result WHERE input=? AND effective=1 AND value ->> '$.outcome'='defer'")
        .get(inputId)
      db.prepare('UPDATE assessment_input SET status=?,reason=NULL,lease_until=NULL WHERE id=?').run(
        defer ? 'defer' : 'done',
        inputId,
      )
      if (row.source === 'codex') this.store.afterCommit(() => this.onCodexAssessment?.(row.conversation))
      return true
    })
  }
  /** Explicit, record-only import. Never replay a superseded version or take ownership from live intake. */
  async backfillCodex(from: number, to: number, threadId?: string) {
    const access = await this.collection.assessmentAccess('codex')
    if (!access) return { scanned: 0, queued: 0 }
    const db = this.store.db,
      scope = scopeOf(access)
    let after = 0,
      scanned = 0,
      queued = 0
    const latest = new Map<string, NormalizedMessage>()
    while (after < access.waterline) {
      const page = await this.collection.normalizedChanges('codex', access, after, access.waterline)
      if (page.next <= after) throw new Error('Codex 回填游标未推进')
      for (const m of page.items) {
        if (threadId && threadId !== m.conversationId) continue
        latest.delete(m.ref.id)
        const at = m.occurredAt ?? m.observedAt
        if (at < from || at >= to) continue
        scanned++
        if (
          m.sentBy === 'superagent' ||
          m.sentBy === 'tool' ||
          !messageText(m).trim() ||
          (m.issues?.includes('conflict') && !m.attributionUncertain)
        )
          continue
        latest.set(m.ref.id, m)
      }
      after = page.next
    }
    const current = await this.collection.assessmentAccess('codex')
    if (!current || scopeOf(current) !== scope || this.paused()) return { scanned, queued: 0 }
    this.store.atomic(() => {
      const claimed = db.prepare('SELECT 1 FROM assessment_input WHERE scope=? AND ref=?')
      const insert =
        db.prepare(`INSERT OR IGNORE INTO assessment_input(id,source,scope,seq,historical,ref,version,conversation,turn_id,added,status,due)
        VALUES(?,?,?,?,1,?,?,?,?,?,?,?)`)
      for (const m of latest.values()) {
        if (claimed.get(scope, m.ref.id)) continue
        const id = key(scope, m.ref.id, String(m.seq))
        queued += Number(
          insert.run(
            id,
            'codex',
            scope,
            m.seq,
            m.ref.id,
            messageVersion(m),
            m.conversationId,
            m.turnId ?? null,
            m.observedAt,
            'pending',
            this.now(),
          ).changes,
        )
      }
    })
    this.hint()
    return { scanned, queued }
  }
  // Restore pre-upgrade and unresolved references without replaying messages or granting a subscription.
  private restoredScopes=new Set<string>()
  private async restoreTurns(access:Access,scope:string){
    if(!this.publish || access.source!=='codex' || !this.collection.normalizedAtMany || this.restoredScopes.has(scope))return
    const db=this.store.db
    const rows=db.prepare(`SELECT i.id,i.version,i.seq FROM assessment_input i LEFT JOIN codex_observation o ON o.input=i.id
      WHERE i.scope=? AND i.historical=0 AND i.status NOT IN ('ignore','superseded')
        AND coalesce(o.value->>'$.status','unknown') NOT IN ('completed','interrupted')
        AND (i.status='worker' OR EXISTS(SELECT 1 FROM assessment_result r WHERE r.input=i.id AND r.effective=1 AND r.value->>'$.target' IS NOT NULL))`).all(scope)
    const threads=new Map<string,{workspace:string;thread:string;turns:Set<string>}>()
    for(let i=0;i<rows.length;i+=100){
      const batch=rows.slice(i,i+100)
      const messages=await this.collection.normalizedAtMany('codex',access,batch.map(r=>Number(r.seq)))
      for(const r of batch){
        const m=messages.get(Number(r.seq))
        if(!m?.workspace || messageVersion(m)!==r.version)continue
        indexInput(db,String(r.id),m)
        if(!m.turnId)continue
        const ref=key(m.workspace,m.conversationId)
        const group=threads.get(ref)??{workspace:m.workspace,thread:m.conversationId,turns:new Set<string>()}
        group.turns.add(m.turnId)
        threads.set(ref,group)
      }
    }
    let complete=true
    for(const group of threads.values()){
      const {workspace,thread}=group,affected=[...group.turns]
      const turns=await this.collection.readCodexTurns(access,workspace,thread,access.waterline,affected).catch(()=>{complete=false;return []})
      this.store.atomic(()=>observeInputs(db,scope,thread,workspace,turns,this.now(),affected))
    }
    if(complete)this.restoredScopes.add(scope)
  }
  private async reconcile(access: Access) {
    const db = this.store.db,
      scope = scopeOf(access)
    await this.restoreTurns(access,scope)
    const prior = db.prepare('SELECT seq,activated FROM assessment_cursor WHERE scope=?').get(scope)
    if (!prior) {
      db.prepare('INSERT INTO assessment_cursor VALUES(?,?,?)').run(scope, access.waterline, this.now())
      return
    }
    let after = Number(prior.seq)
    const snapshots=new Map<string,import('./collection/codex-turns.ts').CodexTurn[]>()
    while (after < access.waterline) {
      const page = await this.collection.normalizedChanges(access.source, access, after, access.waterline)
      let ignored = new Set<string>()
      if (access.source === 'dingtalk') {
        const rooms = page.items.filter(m => m.addressed !== 'direct').map(m => m.conversationId)
        const matches = await ignoredRooms(this.store, this.conversationNames, rooms)
        if (matches.size) ignored = this.collection.confirmedDingTalkGroups(access, [...matches])
      }
      const changes: {workspace:string;thread:string;affected:string[];turns:import('./collection/codex-turns.ts').CodexTurn[]}[] = []
      if(this.publish && access.source==='codex')for(const group of page.changed??[]){
        const {workspace,thread}=group,affected=[...group.turns]
        const ref=key(workspace,thread,...affected)
        const turns=snapshots.get(ref)??await this.collection.readCodexTurns(access,workspace,thread,access.waterline,affected).catch(()=>{this.restoredScopes.delete(scope);return []})
        snapshots.set(ref,turns)
        changes.push({workspace,thread,turns,affected})
      }
      this.store.atomic(() => {
        for (const m of page.items) {
          const version = messageVersion(m)
          const previous = db
            .prepare('SELECT version FROM assessment_input WHERE scope=? AND ref=? ORDER BY seq DESC LIMIT 1')
            .get(scope, m.ref.id)
          if (previous?.version === version) continue
          const id = key(scope, m.ref.id, String(m.seq))
          const conflict = m.issues?.includes('conflict') && !m.attributionUncertain
          const handledControl = !!db
            .prepare('SELECT 1 FROM assessment_admission WHERE scope=? AND ref=? AND control=1')
            .get(scope, m.ref.id)
          const filtered = m.addressed !== 'direct' && ignored.has(m.conversationId)
          const echo = m.sentBy === 'superagent' && !m.partial && m.parts.every(p=>p.type==='text')
          db.prepare(
            'INSERT OR IGNORE INTO assessment_input(id,source,scope,seq,historical,ref,version,conversation,turn_id,added,status,due,reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
          ).run(
            id,
            access.source,
            scope,
            m.seq,
            +(!!m.historical||m.occurredAt !== null && m.occurredAt < Number(prior.activated)),
            m.ref.id,
            version,
            m.conversationId,
            m.turnId ?? null,
            m.observedAt,
            echo ? 'ignore' : filtered ? 'filtered' : 'pending',
            this.now(),
            filtered && !echo ? '这个群在忽略名单中' : conflict ? '来源身份或正文发生冲突' : handledControl ? '控制路径已处理' : echo ? '回执或无可用正文' : null,
          )
          if(this.publish && access.source==='codex')indexInput(db,id,m)
          // Fence old evidence and its pending operations in the same transaction as the new version.
          if(this.publish){
            const previous=db.prepare(`SELECT r.id,r.value->>'$.target' matter,i.historical FROM assessment_input i
              JOIN assessment_result r ON r.input=i.id WHERE i.scope=? AND i.ref=? AND i.seq<? AND i.status!='superseded'
              AND r.effective=1 AND r.value->>'$.target' IS NOT NULL`).all(scope,m.ref.id,m.seq)
            for(const row of previous){
              const decision=String(row.id),mid=String(row.matter)
              db.prepare("UPDATE matter_event SET handled='withdrawn' WHERE id=? AND handled IS NULL").run(decision)
              db.prepare("UPDATE route_dispute SET resolved='来源已更新' WHERE fragment=? AND resolved IS NULL").run(decision)
              db.prepare("UPDATE matter_worker SET generation=generation+1,session='worker-'||lower(hex(randomblob(16))),lease=NULL,until_ms=NULL WHERE matter=?").run(mid)
              db.prepare(`UPDATE matter_dispatch SET state='held',reason='证据版本已变化' WHERE state IN ('pending','queued') AND ticket IN
                (SELECT t.id FROM ticket t,json_each(t.value,'$.brief.evidence') f WHERE f.value=?)`).run(decision)
              if(!row.historical&&!m.historical)enqueueFact(db,mid,key(id,'withdrawn',decision),{kind:'withdrawn',removed:decision},this.now())
            }
          }
          db.prepare(
            "UPDATE assessment_input SET status='superseded' WHERE scope=? AND ref=? AND seq<? AND status NOT IN ('superseded')",
          ).run(scope, m.ref.id, m.seq)
        }
        if(this.publish && access.source==='codex'){
          for(const {thread,workspace,turns,affected} of changes)observeInputs(db,scope,thread,workspace,turns,this.now(),affected)
          reconcileCopies(db,this.now())
          for(const m of page.items)routeMessage(db,scope,key(scope,m.ref.id,String(m.seq)),m,messageText(m),this.now())
        }
        db.prepare('INSERT INTO assessment_cursor VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET seq=excluded.seq').run(
          scope,
          page.next,
          Number(prior.activated),
        )
      })
      after = page.next
    }
  }

  private scopes=new Set<string>()
  permitsScope(scope:string){return scope===this.nativeScope?.()||this.scopes.has(scope)}
  inaccessible(){
    const rows=this.store.db.prepare(`SELECT DISTINCT i.scope,r.value->>'$.target' target FROM assessment_input i
      JOIN assessment_result r ON r.input=i.id WHERE r.effective=1 AND r.value->>'$.target' IS NOT NULL UNION SELECT i.scope,c.matter FROM matter_citation c JOIN assessment_input i ON i.id=c.input`).all()
    return new Set(rows.filter(r=>!this.permitsScope(String(r.scope))).map(r=>String(r.target)))
  }
  async fingerprint(){
    const scopes=await Promise.all((['dingtalk','codex'] as const).map(async source=>{
      const access=await this.collection.assessmentAccess(source)
      if(!access&&this.collection.requiresPrincipal?.(source))throw Error('Source principal not verified')
      return access?scopeOf(access):'disabled'
    }))
    this.scopes=new Set(scopes)
    return key(...scopes)
  }
  publish?:()=>Promise<void>
  /** A single visibility check and local projection per source and page. Never used for execution authorization. */
  async page(ids:string[]){
    const result=new Map<string,NonNullable<Awaited<ReturnType<MessageAssessmentConsumer['read']>>>>()
    const rows=this.store.db.prepare("SELECT * FROM assessment_input WHERE id IN (SELECT value FROM json_each(?)) AND status!='superseded'").all(JSON.stringify(ids))
    for(const row of rows.filter(r=>r.source==='superagent')){
      const input=await this.read(String(row.id))
      if(input)result.set(String(row.id),input)
    }
    for(const name of ['dingtalk','codex'] as const){
      const selected=rows.filter(r=>r.source===name)
      if(!selected.length)continue
      const access=await this.collection.assessmentAccess(name)
      if(!access)continue
      const allowed=selected.filter(r=>r.scope===scopeOf(access))
      const seqs=allowed.map(r=>Number(r.seq))
      const messages=this.collection.normalizedAtMany?
        await this.collection.normalizedAtMany(name,access,seqs):
        new Map(await Promise.all(seqs.map(async n=>[n,await this.collection.normalizedAt(name,access,n)] as const)))
      for(const row of allowed){
        const m=messages.get(Number(row.seq))
        if(m&&messageVersion(m)===row.version)result.set(String(row.id),{m:this.collection.accountFacts?.(m) ?? m,row,text:messageText(m)})
      }
    }
    return result
  }
  async read(id:string,image=false):Promise<{m:NormalizedMessage;text:string;row:Record<string,import('node:sqlite').SQLOutputValue>;reading?:ImageReading}|undefined>{
    const row=this.store.db.prepare("SELECT * FROM assessment_input WHERE id=? AND status!='superseded'").get(id)
    if(!row) return
    if(row.source==='superagent'){
      if(row.scope!==this.nativeScope?.())return
      const n=this.store.db.prepare('SELECT * FROM main_message WHERE id=? AND version=?').get(id,row.version!)
      if(!n)return
      return {row,text:String(n.text),m:JSON.parse(String(n.value))}
    }
    const source=row.source as Access['source']
    const access=await this.collection.assessmentAccess(source)
    if(!access || scopeOf(access)!==row.scope) return
    const m=await this.collection.normalizedAt(source,access,Number(row.seq))
    if(!m || messageVersion(m)!==row.version) return
    const text=messageText(m)
    const reading=image && this.readImage && source==='dingtalk' && m.nativeId && m.sender.id && (m.parts.some(p=>p.type==='image')||imageMarker(text))
      ? await this.readImage({conversationId:m.conversationId,messageId:m.nativeId,senderId:m.sender.id},key(String(row.scope),String(m.seq))) : undefined
    if(reading){
      const check=await this.read(id,false)
      if(!check||check.row.version!==row.version)return
    }
    return {m:this.collection.accountFacts?.(m) ?? m,text,row,reading}
  }
  nativeScope?:()=>string
}
