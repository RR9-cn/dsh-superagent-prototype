import { createHash, randomUUID } from 'node:crypto'
import { dingTalkMeta, type DingTalkMessage } from '../sources/dingtalk.ts'
import { family } from '../kv.ts'
import { attribution, workChats } from './work-keys.ts'
import { key, type Ticket, type Trigger } from '../core/index.ts'
import type { Collection } from './collection/index.ts'
import type { NormalizedMessage } from './collection/normalize.ts'
import { MatterMemory } from './matter-memory.ts'
import type { Store } from './store.ts'
import { assessmentPolicyVersion, MessageAssessmentResult, type MessageAssessment } from './message-assessment-contract.ts'

type Access = NonNullable<Awaited<ReturnType<Collection['assessmentAccess']>>>
type Input = {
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
const scopeOf = (a: Access) => key(a.connection, a.principal, a.generation)
const matterKey = family<import('./matter-memory.ts').Matter>('matter:')
function messageVersion(message: NormalizedMessage) {
  const { seq: _seq, observedAt: _observedAt, ...semantic } = message
  return createHash('sha256').update(JSON.stringify(semantic)).digest('hex')
}
const stableObjectKeys = (text: string) =>
  [
    ...new Set(
      text.match(
        /(?:\b[A-Z][A-Z0-9]{1,20}-[0-9]{1,12}\b|https?:\/\/[^\s<>()]+\/(?:issues|pull|tickets|orders|tasks)\/[A-Za-z0-9_-]+)\b/g,
      ) ?? [],
    ),
  ].slice(0, 8)
const messageText = (m: NormalizedMessage) =>
  m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : p.type === 'card' && p.preview ? [p.preview] : [])).join('\n')
/** Owns assessment intake, scoped checkpoints, normalized decisions and attributable matter evidence. */
export class MessageAssessmentConsumer {
  onCodexAssessment?: (threadId: string) => void
  private timer?: ReturnType<typeof setTimeout>
  private stopped = true
  private busy = false
  constructor(
    private store: Store,
    private collection: Collection,
    private paused: () => boolean,
    private judge: (input: object) => Promise<MessageAssessment>,
    private now = Date.now,
    private receive?: (message: DingTalkMessage) => unknown,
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
      CREATE INDEX IF NOT EXISTS assessment_conversation ON assessment_input(scope,conversation,seq DESC);
      CREATE TABLE IF NOT EXISTS assessment_admission (
        scope TEXT NOT NULL, ref TEXT NOT NULL, digest TEXT NOT NULL, value TEXT NOT NULL, control INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(scope,ref)
      );
      CREATE TABLE IF NOT EXISTS assessment_result (
        id TEXT PRIMARY KEY, input TEXT NOT NULL REFERENCES assessment_input(id), batch TEXT NOT NULL,
        at INTEGER NOT NULL, policy TEXT NOT NULL, value TEXT NOT NULL, effective INTEGER NOT NULL DEFAULT 1, supersedes TEXT
      );
      CREATE INDEX IF NOT EXISTS assessment_by_input ON assessment_result(input,effective,at);
    `)
    store.db.exec("UPDATE assessment_input SET status='pending',lease_until=NULL WHERE status='running'")
  }
  admit(message: DingTalkMessage, control = false) {
    const access = this.collection.dingTalkAccess()
    if (!access || !this.collection.canReadDingTalkConversation(message.conversationId)) return
    const { text, ...metadata } = message
    const ref = key(message.conversationId, message.messageId)
    const scope = key(access.connection, '', access.generation)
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
  turnDisposition(scope: string, thread: string, turn: string, target: string): 'candidate' | 'assessment_pending' | 'excluded' {
    const db = this.store.db
    const inputs = db
      .prepare(
        "SELECT id,status,historical FROM assessment_input WHERE scope=? AND conversation=? AND turn_id=? AND status<>'superseded'",
      )
      .all(scope, thread, turn)
    if (!inputs.length || inputs.some((i) => ['pending', 'running', 'defer', 'blocked', 'failed'].includes(String(i.status))))
      return 'assessment_pending'
    const results = inputs.flatMap((i) =>
      db.prepare('SELECT policy,value FROM assessment_result WHERE input=? AND effective=1').all(String(i.id)),
    )
    const owners = new Set(
      results.flatMap((r) => {
        const f = JSON.parse(String(r.value)) as MessageAssessment['fragments'][number]
        return f.outcome === 'new' || f.outcome === 'existing' ? (f.target ? [f.target] : []) : []
      }),
    )
    if (inputs.some((i) => i.historical) || results.some((r) => r.policy !== assessmentPolicyVersion)) return 'excluded'
    const matter = this.store.tickets.get(target)?.matterId ?? target
    return owners.size === 1 && owners.has(matter) ? 'candidate' : 'excluded'
  }
  guard(trigger: Trigger): boolean | undefined {
    const meta = dingTalkMeta(trigger.meta)
    if (!meta) return undefined
    const db = this.store.db,
      ref = key(meta.conversationId, meta.messageId)
    if (!db.prepare("SELECT 1 FROM assessment_input WHERE source='dingtalk' AND ref=?").get(ref)) return undefined
    const access = this.collection.dingTalkAccess()
    if (!access || !this.collection.canReadDingTalkConversation(meta.conversationId)) return false
    const scope = key(access.connection, '', access.generation)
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
      .prepare('SELECT id,status,historical FROM assessment_input WHERE scope=? AND ref=? ORDER BY seq DESC LIMIT 1')
      .get(scope, ref)
    if (
      !row ||
      row.historical ||
      row.status !== 'done' ||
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
    return owners.length === 1 && owners[0]?.target === matter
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
  async tick() {
    if (this.busy) return
    this.busy = true
    try {
      for (const source of ['dingtalk', 'codex'] as const) {
        try {
          const access = await this.collection.assessmentAccess(source)
          if (!access) continue
          await this.reconcile(access)
          if (!this.paused()) await this.evaluate(access)
        } catch (error) {
          this.store.db
            .prepare(
              'INSERT INTO assessment_health(source,at,error) VALUES(?,?,?) ON CONFLICT(source) DO UPDATE SET at=excluded.at,error=excluded.error',
            )
            .run(source, this.now(), String(error).slice(0, 500))
        }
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
          fragment: JSON.parse(String(r.value)) as MessageAssessment['fragments'][number],
        }))
      return { ...row, message, text: messageText(message), results }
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
  async retry(id: string) {
    const row = this.store.db.prepare('SELECT source,scope,status,seq FROM assessment_input WHERE id=?').get(id)
    if (!row || !['failed', 'defer'].includes(String(row.status))) return false
    const access = await this.collection.assessmentAccess(row.source as Access['source'])
    if (!access || scopeOf(access) !== row.scope) return false
    const message = await this.collection.normalizedAt(row.source as Access['source'], access, Number(row.seq))
    if (!message || (message.issues?.includes('conflict') && !message.attributionUncertain)) return false
    this.store.db.prepare("UPDATE assessment_input SET status='pending',due=?,attempts=0 WHERE id=?").run(this.now(), id)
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
    const fragment = JSON.parse(String(existing.value)) as MessageAssessment['fragments'][number]
    const memory = new MatterMemory(this.store)
    // Undo is another audited decision. Resolve the previous version server-side, never accept
    // a client-supplied destination as permission to revive a dismissed matter.
    const previous = undo && existing.policy === 'manual-correction-v1' && existing.supersedes
      ? db.prepare('SELECT value FROM assessment_result WHERE input=? AND id=? AND effective=0')
        .get(inputId, String(existing.supersedes)) : undefined
    const restore = previous ? JSON.parse(String(previous.value)) as MessageAssessment['fragments'][number] : undefined
    if (undo && !restore) return false
    if (restore) target = restore.target
    const desired = target ? memory.list().find(m => m.id === target) : undefined
    const revive = !!restore && desired?.dismissed && !desired.ticketId && !desired.sources.length &&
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
        const summary = latest && (JSON.parse(String(latest.value)) as MessageAssessment['fragments'][number])
        const untracked = !prior.ticketId && !remaining.length
        this.store.set(matterKey(prior.id), {
          ...prior,
          sources: remaining,
          entries,
          reason: '消息归属已人工订正',
          ...(prior.ticketId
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
  private async reconcile(access: Access) {
    const db = this.store.db,
      scope = scopeOf(access)
    const prior = db.prepare('SELECT seq,activated FROM assessment_cursor WHERE scope=?').get(scope)
    if (!prior) {
      db.prepare('INSERT INTO assessment_cursor VALUES(?,?,?)').run(scope, access.waterline, this.now())
      return
    }
    let after = Number(prior.seq)
    while (after < access.waterline) {
      const page = await this.collection.normalizedChanges(access.source, access, after, access.waterline)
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
          const echo = handledControl || m.sentBy === 'superagent' || m.sentBy === 'tool' || !messageText(m).trim()
          db.prepare(
            'INSERT OR IGNORE INTO assessment_input(id,source,scope,seq,historical,ref,version,conversation,turn_id,added,status,due,reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
          ).run(
            id,
            access.source,
            scope,
            m.seq,
            +(m.occurredAt !== null && m.occurredAt < Number(prior.activated)),
            m.ref.id,
            version,
            m.conversationId,
            m.turnId ?? null,
            m.observedAt,
            conflict ? 'defer' : echo ? 'ignore' : 'pending',
            this.now() + (m.replyTo || m.addressed || m.role === 'assistant' ? 0 : 15000),
            conflict ? '来源身份或正文发生冲突' : handledControl ? '控制路径已处理' : echo ? '回执或无可用正文' : null,
          )
          if (!echo && !conflict)
            db.prepare(
              "UPDATE assessment_input SET status='pending',due=? WHERE scope=? AND conversation=? AND status='defer' AND reason IS NULL",
            ).run(this.now(), scope, m.conversationId)
          db.prepare(
            "UPDATE assessment_input SET status='superseded' WHERE scope=? AND ref=? AND seq<? AND status NOT IN ('superseded')",
          ).run(scope, m.ref.id, m.seq)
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
  private async evaluate(access: Access) {
    const db = this.store.db,
      scope = scopeOf(access),
      now = this.now()
    const oldest = db
      .prepare("SELECT conversation FROM assessment_input WHERE scope=? AND status='pending' AND due<=? ORDER BY seq LIMIT 1")
      .get(scope, now)
    if (!oldest) return
    let rows = db
      .prepare("SELECT * FROM assessment_input WHERE scope=? AND conversation=? AND status='pending' AND (attempts=0 OR due<=?) ORDER BY seq LIMIT 12")
      .all(scope, String(oldest.conversation), now) as unknown as Input[]
    const contextRows = db
      .prepare(
        "SELECT * FROM assessment_input WHERE scope=? AND conversation=? AND status NOT IN ('pending','superseded','running') ORDER BY seq DESC LIMIT 30",
      )
      .all(scope, String(oldest.conversation)) as unknown as Input[]
    const availableRows = [...rows, ...contextRows]
    const material = this.collection.normalizedAtMany
      ? await this.collection.normalizedAtMany(
          access.source,
          access,
          availableRows.map((r) => r.seq),
        )
      : new Map(
          await Promise.all(
            availableRows.map(async (r) => [r.seq, await this.collection.normalizedAt(access.source, access, r.seq)] as const),
          ),
        )
    const load = (row: Input) => {
      const message = material.get(row.seq)
      if (!message) throw new Error('消息权限或版本失效')
      return { id: row.id, message, text: messageText(message) }
    }
    const unavailable = rows.filter((row) => !material.has(row.seq))
    for (const row of unavailable)
      db.prepare(
        "UPDATE assessment_input SET status='blocked',reason='来源权限或消息版本不可用' WHERE id=? AND status='pending'",
      ).run(row.id)
    rows = rows.filter((row) => material.has(row.seq))
    if (!rows.length) return
    const inputs = rows.map(load)
    const recent = contextRows.filter((row) => material.has(row.seq)).map(load)
    const history =
      (await this.collection
        .normalizedContext?.(access.source, access, String(oldest.conversation), rows[0]!.seq)
        .catch(() => [])) ?? []
    const quoteMessages: NormalizedMessage[] = []
    const pendingQuotes = new Set(inputs.flatMap((i) => (i.message.replyTo ? [i.message.replyTo.id] : [])))
    for (let depth = 0; depth < 3 && pendingQuotes.size; depth++) {
      const requested = [...pendingQuotes].slice(0, 12)
      pendingQuotes.clear()
      const seqs = requested.flatMap((ref) =>
        db
          .prepare('SELECT seq FROM collection_record WHERE source=? AND id=? AND seq<=? ORDER BY seq DESC LIMIT 10')
          .all(access.source, ref, access.waterline)
          .map((row) => Number(row.seq)),
      )
      const linked = this.collection.normalizedAtMany
        ? await this.collection.normalizedAtMany(access.source, access, seqs)
        : new Map<number, NormalizedMessage>()
      for (const ref of requested) {
        const quote = [...linked.values()]
          .filter((m) => m.ref.id === ref && m.ref.connection === access.connection)
          .sort((a, b) => b.seq - a.seq)[0]
        if (
          !quote ||
          quoteMessages.some((m) => m.ref.id === quote.ref.id) ||
          inputs.some((i) => i.message.ref.id === quote.ref.id)
        )
          continue
        quoteMessages.push(quote)
        if (quote.replyTo) pendingQuotes.add(quote.replyTo.id)
      }
    }
    const contextual = [...quoteMessages, ...recent.map((r) => r.message), ...history]
    const seen = new Set<number>()
    const context = contextual
      .filter((m) => {
        if (seen.has(m.seq) || inputs.some((i) => i.message.seq === m.seq)) return false
        seen.add(m.seq)
        return true
      })
      .slice(0, 30)
      .map((m) => ({ id: key(scope, m.ref.id, String(m.seq)), message: m, text: messageText(m) }))
    const memory = new MatterMemory(this.store)
    const liveScopes = new Set<string>()
    const visibleGroups = new Map<string, Set<string>>()
    for (const source of ['dingtalk', 'codex'] as const) {
      const current = await this.collection.assessmentAccess(source)
      if (current) {
        liveScopes.add(scopeOf(current))
        visibleGroups.set(scopeOf(current), new Set(await this.visibleConversations(current)))
      }
    }
    const admitted = db
      .prepare(
        `SELECT DISTINCT i.scope,i.source,i.conversation, r.value ->> '$.target' AS target
      FROM assessment_result r JOIN assessment_input i ON i.id=r.input
      WHERE r.effective=1 AND r.value ->> '$.target' IS NOT NULL`,
      )
      .all()
    const blockedTargets = new Set(
      admitted
        .filter((row) => !visibleGroups.get(String(row.scope))?.has(String(row.conversation)))
        .map((row) => String(row.target)),
    )
    const visible = new Set(
      admitted
        .filter((row) => liveScopes.has(String(row.scope)) && !blockedTargets.has(String(row.target)))
        .map((row) => String(row.target)),
    )
    const authorizedTickets = this.store.tickets.list().filter((ticket) => !this.authorized || this.authorized(ticket))
    const bound =
      access.source === 'codex' &&
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='codex_ticket_binding'").get()
        ? new Set(
            authorizedTickets
              .filter((ticket) => {
                const binding = db.prepare('SELECT value FROM codex_ticket_binding WHERE ticket=?').get(ticket.id)
                if (!binding) return false
                const parsed = JSON.parse(String(binding.value))
                return (
                  parsed.threadId === String(oldest.conversation) &&
                  inputs.some((item) => item.message.workspace === parsed.workspace)
                )
              })
              .map((ticket) => ticket.matterId),
          )
        : new Set<string | undefined>()
    const sameConversation = (m: import('./matter-memory.ts').Matter) =>
      m.sources.some((ref) =>
        access.source === 'codex'
          ? ref.source === 'Codex' && ref.group === String(oldest.conversation)
          : ref.source === 'DingTalk' && ref.group === String(oldest.conversation),
      ) || bound.has(m.id)
    const candidates = memory
      .list()
      .filter(
        (m) =>
          !m.dismissed &&
          !blockedTargets.has(m.id) &&
          !this.store.tickets
            .list()
            .some((ticket) => ticket.matterId === m.id && !authorizedTickets.some((t) => t.id === ticket.id)) &&
          (visible.has(m.id) ||
            sameConversation(m) ||
            (access.source === 'codex' &&
              this.store.get(workChats(m.id))?.some((chat) => chat.threadId === String(oldest.conversation)))),
      )
      .sort((a, b) => Number(sameConversation(b)) - Number(sameConversation(a)) || b.at.localeCompare(a.at))
      .slice(0, 100)
    const versions = new Map(candidates.map((m) => [m.id, JSON.stringify(m)]))

    const previousResults = rows.flatMap((row) =>
      db
        .prepare('SELECT id FROM assessment_result WHERE input=? AND effective=1 ORDER BY id')
        .all(row.id)
        .map((r) => String(r.id)),
    )
    const batch = key(assessmentPolicyVersion, ...rows.map((r) => r.id), ...previousResults)
    db.prepare(
      "UPDATE assessment_input SET status='running',lease_until=?,submitted=1,calls=calls+(id=?) WHERE id IN (" +
        rows.map(() => '?').join(',') +
        ')',
    ).run(now + 150000, rows[0]!.id, ...rows.map((r) => r.id))
    try {
      const result = MessageAssessmentResult.parse(
        await this.judge({
          policy: assessmentPolicyVersion,
          inputs,
          context: context.map((item) => ({ ...item, text: item.text.slice(0, 2000), message: { ...item.message, parts: [] } })),
          candidates: candidates.map((m) => ({
            id: m.id,
            title: m.title,
            progress: m.progress,
            next: m.next,
            action: m.action,
            references: m.sources.map(({ source, group, reference, at }) => ({ source, group, reference, at })),
          })),
        }),
      )
      const current = await this.collection.assessmentAccess(access.source)
      if (!current || scopeOf(current) !== scope || this.paused()) throw new Error('评估授权已变化')
      await this.reconcile(current)
      const cited = [...inputs, ...context.filter((item) => result.fragments.some((f) => f.references.includes(item.id)))]
      const verified = this.collection.normalizedAtMany
        ? await this.collection.normalizedAtMany(
            current.source,
            current,
            cited.map((item) => item.message.seq),
          )
        : new Map(
            await Promise.all(
              cited.map(
                async (item) =>
                  [item.message.seq, await this.collection.normalizedAt(current.source, current, item.message.seq)] as const,
              ),
            ),
          )
      if (
        cited.some(
          (item) =>
            !verified.get(item.message.seq) || messageVersion(verified.get(item.message.seq)!) !== messageVersion(item.message),
        )
      )
        throw new Error('消息或引用权限已变化')
      const currentScopes = new Set<string>()
      for (const source of ['dingtalk', 'codex'] as const) {
        const next = await this.collection.assessmentAccess(source)
        if (next) currentScopes.add(scopeOf(next))
      }
      if ([...liveScopes].some((scope) => !currentScopes.has(scope))) throw new Error('候选事项来源授权已变化')
      for (const candidate of candidates) {
        if (
          result.fragments.some((f) => f.target === candidate.id && f.outcome === 'existing') &&
          JSON.stringify(memory.list().find((m) => m.id === candidate.id)) !== versions.get(candidate.id)
        )
          throw new Error('目标事项评估期间有变化')
      }
      for (const item of context) {
        if (!result.fragments.some((f) => f.references.includes(item.id))) continue
        if (
          db
            .prepare('SELECT 1 FROM assessment_input WHERE scope=? AND ref=? AND seq>?')
            .get(scope, item.message.ref.id, item.message.seq)
        )
          throw new Error('引用消息评估期间有变化')
      }
      const available = new Set([...inputs, ...context].map((m) => m.id))
      const targets = new Map<string, string>()
      for (const input of inputs) {
        const fragments = result.fragments.filter((f) => f.input === input.id).sort((a, b) => a.start - b.start)
        if (
          !fragments.length ||
          input.text.slice(0, fragments[0]!.start).trim() ||
          input.text.slice(fragments.at(-1)!.end).trim() ||
          fragments.some(
            (f, i) =>
              f.end > input.text.length ||
              f.end <= f.start ||
              (i > 0 && (fragments[i - 1]!.end > f.start || input.text.slice(fragments[i - 1]!.end, f.start).trim())) ||
              f.references.some((r) => !available.has(r)) ||
              (f.outcome === 'existing' && !candidates.some((m) => m.id === f.target)) ||
              (f.action &&
                f.action !== 'none' &&
                (!f.next || !f.commitment || !input.text.slice(f.start, f.end).includes(f.commitment))) ||
              (f.outcome === 'new' && (!f.target || !f.title || !f.progress)) ||
              (f.outcome === 'defer' && !f.waitingFor),
          )
        )
          throw new Error('无效评估结果')
      }
      if (result.fragments.some((f) => !inputs.some((i) => i.id === f.input))) throw new Error('未知输入')
      this.store.atomic(() => {
        for (const input of inputs) {
          if (db.prepare('SELECT status FROM assessment_input WHERE id=?').get(input.id)?.status !== 'running') continue
          const fragments = result.fragments.filter((f) => f.input === input.id)
          const existing = db
            .prepare('SELECT id,value FROM assessment_result WHERE input=? AND effective=1')
            .all(input.id)
            .map((r) => ({ id: String(r.id), fragment: JSON.parse(String(r.value)) as MessageAssessment['fragments'][number] }))
          // Coverage has already been validated. One deferred range may split into several results,
          // and several deferred ranges may become one. Retire the whole old pending set atomically.
          for (const old of existing)
            if (old.fragment.outcome === 'defer') db.prepare('UPDATE assessment_result SET effective=0 WHERE id=?').run(old.id)
          let assigned: string | undefined
          for (const original of fragments) {
            const keys = stableObjectKeys(input.text.slice(original.start, original.end))
            let fragment = {
              ...original,
              objectConflict: false,
              objectKeys: [...new Set([...keys, ...(original.objectKeys ?? []).filter((value) => keys.includes(value))])],
            }
            if (fragment.outcome === 'new' && fragment.objectKeys.length) {
              const claims = db
                .prepare(
                  `SELECT i.scope,i.conversation,r.value ->> '$.target' target FROM assessment_result r JOIN assessment_input i ON i.id=r.input
                WHERE r.effective=1 AND i.status<>'superseded' AND r.value ->> '$.outcome' IN ('new','existing')
                AND EXISTS(SELECT 1 FROM json_each(r.value,'$.objectKeys') WHERE value IN (SELECT value FROM json_each(?)))`,
                )
                .all(JSON.stringify(fragment.objectKeys))
              const competing = claims.filter(
                (row) =>
                  visibleGroups.get(String(row.scope))?.has(String(row.conversation)) &&
                  row.target !== targets.get(fragment.target!),
              )
              if (competing.length)
                fragment = {
                  ...fragment,
                  objectConflict: true,
                  outcome: 'defer',
                  target: undefined,
                  reason: '明确业务对象已有归属，需要核对',
                  waitingFor: '核对已关联对象的事项',
                }
            }
            const previous =
              existing.find((r) => r.fragment.start === fragment.start && r.fragment.end === fragment.end) ??
              existing.find(
                (r) => r.fragment.outcome === 'defer' && r.fragment.start < fragment.end && r.fragment.end > fragment.start,
              )
            if (previous && previous.fragment.outcome !== 'defer') {
              if (previous.fragment.outcome === 'new' || previous.fragment.outcome === 'existing')
                assigned = previous.fragment.target
              continue
            }
            if (
              existing.some(
                (r) => r.fragment.outcome !== 'defer' && r.fragment.start < fragment.end && r.fragment.end > fragment.start,
              )
            )
              throw new Error('重评不能覆盖已确定片段')
            const id = key(batch, input.id, String(fragment.start))
            const outcome = fragment.outcome === 'new' && targets.has(fragment.target!) ? 'existing' : fragment.outcome
            let target = outcome === 'defer' || outcome === 'ignore' ? undefined : fragment.target
            if (fragment.outcome === 'new' || fragment.outcome === 'existing') {
              const prior = memory.list().find((m) => m.id === (fragment.outcome === 'new' ? targets.get(target!) : target))
              if (fragment.outcome === 'existing' && !prior) throw new Error('事项已变化')
              const m = input.message
              memory.observe(id, {
                source: access.source === 'codex' ? 'Codex' : 'DingTalk',
                reference: m.nativeId ?? m.ref.id,
                group: m.conversationId,
                at: new Date(m.occurredAt ?? m.observedAt).toISOString(),
                content: input.text.slice(fragment.start, fragment.end),
                sender: m.sender.id,
              })
              const reliableAuthor =
                !m.attributionUncertain && m.role !== 'assistant' && !rows.find((row) => row.id === input.id)?.historical
              const planned =
                reliableAuthor && fragment.action && fragment.action !== 'none' && fragment.next && fragment.commitment
                  ? ({ next: fragment.next, action: fragment.action, tracking: undefined } as const)
                  : ({
                      next: prior?.next ?? '',
                      action: prior?.action ?? 'none',
                      tracking: prior?.tracking ?? (!prior ? 'record' : undefined),
                    } as const)
              const actual = memory.save({
                id: prior?.id,
                evidence_id: id,
                title: prior?.title ?? fragment.title!,
                background: prior?.background ?? '',
                progress: fragment.progress ?? prior?.progress ?? input.text.slice(fragment.start, fragment.end).slice(0, 500),
                ...planned,
                reason: fragment.reason.slice(0, 350),
                entry_changes:
                  fragment.fact || fragment.progress
                    ? [
                        {
                          op: 'add',
                          type: reliableAuthor
                            ? (fragment.factType ?? 'fact')
                            : fragment.factType === 'hypothesis'
                              ? 'hypothesis'
                              : 'fact',
                          text: (fragment.fact ?? fragment.progress)!,
                        },
                      ]
                    : undefined,
              })
              if (fragment.outcome === 'new') targets.set(target!, actual)
              target = actual
              if (m.ref.source === 'codex' && m.workspace) {
                const chats = this.store.get(workChats(actual)) ?? []
                if (!chats.some((chat) => chat.threadId === m.conversationId && chat.workspace === m.workspace))
                  this.store.set(workChats(actual), [
                    ...chats,
                    {
                      threadId: m.conversationId,
                      workspace: m.workspace,
                      by: 'judgment',
                      at: new Date(m.occurredAt ?? m.observedAt).toISOString(),
                    },
                  ])
              }
              assigned = actual
            }
            db.prepare('INSERT INTO assessment_result(id,input,batch,at,policy,value,supersedes) VALUES(?,?,?,?,?,?,?)').run(
              id,
              input.id,
              batch,
              this.now(),
              assessmentPolicyVersion,
              JSON.stringify({ ...fragment, outcome, target }),
              previous?.id ?? null,
            )
          }
          if (
            this.receive &&
            input.message.ref.source === 'dingtalk' &&
            assigned &&
            fragments.length === 1 &&
            input.message.nativeId &&
            input.message.sender.id &&
            !input.message.partial &&
            input.text.length <= 4000
          ) {
            const m = input.message
            const receipt = db
              .prepare('SELECT digest,value,control FROM assessment_admission WHERE scope=? AND ref=?')
              .get(scope, m.ref.id)
            let metadata = receipt && (JSON.parse(String(receipt.value)) as Omit<DingTalkMessage, 'text'>)
            if (!metadata && fragments[0]?.outcome === 'existing' && !rows.find((row) => row.id === input.id)?.historical) {
              const ding = this.collection.dingTalkAccess()
              const raw = ding && this.collection.readDingTalkLatest(ding, m.conversationId, m.nativeId!)
              if (
                raw &&
                !raw.partial &&
                raw.detail?.sender === m.sender.id &&
                raw.text?.trim() === input.text.trim() &&
                m.occurredAt !== null
              ) {
                metadata = {
                  conversationId: m.conversationId,
                  messageId: m.nativeId!,
                  senderId: m.sender.id!,
                  human: true,
                  at: new Date(m.occurredAt).toISOString(),
                  replyToMessageId: typeof raw.detail?.quote === 'string' ? raw.detail.quote : undefined,
                }
              }
            }
            if (
              !receipt?.control &&
              metadata &&
              metadata.senderId === m.sender.id &&
              (!receipt || receipt.digest === createHash('sha256').update(input.text.trim()).digest('hex')) &&
              !rows.find((row) => row.id === input.id)?.historical
            ) {
              const triggerId = key('dingtalk', m.conversationId, m.nativeId!)
              const quoted =
                metadata.replyToMessageId &&
                this.store.get(attribution(key('dingtalk', m.conversationId, metadata.replyToMessageId)))
              const quotedTicket = quoted && quoted.ticketId && this.store.tickets.get(quoted.ticketId)
              if (quotedTicket && quotedTicket.matterId === assigned)
                this.store.set(attribution(triggerId), {
                  workId: quotedTicket.id,
                  ticketId: quotedTicket.id,
                  kind: 'ticket',
                  via: 'quote',
                  at: new Date(now).toISOString(),
                })
              else
                this.store.set(attribution(triggerId), {
                  workId: assigned,
                  kind: 'matter',
                  via: 'judgment',
                  at: new Date(now).toISOString(),
                })
              this.receive({ ...metadata, text: input.text })
            }
          }
          const deferred = db
            .prepare("SELECT 1 FROM assessment_result WHERE input=? AND effective=1 AND value ->> '$.outcome'='defer'")
            .get(input.id)
          db.prepare('UPDATE assessment_input SET status=?,reason=NULL,lease_until=NULL WHERE id=?').run(
            deferred ? 'defer' : 'done',
            input.id,
          )
          if (access.source === 'codex') this.store.afterCommit(() => this.onCodexAssessment?.(input.message.conversationId))
        }
      })
    } catch (error) {
      for (const row of rows)
        db.prepare(
          "UPDATE assessment_input SET status=CASE WHEN attempts>=3 THEN 'failed' ELSE 'pending' END, attempts=attempts+1,due=?,reason=?,lease_until=NULL WHERE id=? AND status='running'",
        ).run(this.now() + 60000, String(error).slice(0, 500), row.id)
    }
  }
}
