import { key } from '../core/index.ts'
import { messageId } from './delivery.ts'
import { randomUUID } from 'node:crypto'
import type { Store } from './store.ts'

const malformedResponse = '响应格式错误 · MALFORMED_RESPONSE'

export interface WorkerSnapshot {
  expected: { policy: string; events: Record<string, string>; matters: Record<string, string> }
  fields: Record<string, string>
}
export interface WorkerStep extends WorkerSnapshot {
  pendingVersions: Map<string, WorkerSnapshot>
  decisions: Map<string, string>
  failures: Map<string, { error: string; inputs: string[]; wait: boolean }>
  requests: string[]
  events: Batch['events']
}
export interface Batch {
  malformed?: boolean
  legacy?: boolean
  prior?: boolean
  recovery?: boolean
  notice?: string
  matter: string
  session: string
  generation: number
  request: string
  events: { id: string; value: string }[]
}
export type WorkerSend = (
  batch: Batch,
  notice: string,
  guard: () => void,
  accepted: () => void,
) => Promise<void | 'resume' | 'migrate'>

/** Durable ownership and checkpointing for matter-scoped DSH deliveries. */
export class WorkerInbox {
  send?: WorkerSend
  constructor(
    private store: Store,
    private now: () => number,
    private allowed: (mid: string) => boolean,
    private kick: () => void,
  ) {
    const db = store.db
    store.atomic(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS matter_worker(matter TEXT PRIMARY KEY REFERENCES matter(id),session TEXT UNIQUE DEFAULT ('worker-'||lower(hex(randomblob(16)))),generation INTEGER DEFAULT 1,lease TEXT,until_ms INTEGER,checkpoint TEXT);
        INSERT OR IGNORE INTO matter_worker(matter) SELECT id FROM matter;
        CREATE TRIGGER IF NOT EXISTS bind_worker AFTER INSERT ON matter BEGIN INSERT INTO matter_worker(matter) VALUES(new.id); END;
        CREATE TABLE IF NOT EXISTS worker_delivery(request TEXT PRIMARY KEY,matter TEXT,session TEXT,generation INTEGER,events TEXT,native TEXT UNIQUE,entered INTEGER,decided INTEGER,started INTEGER,accepted INTEGER,ended INTEGER,error TEXT,decision TEXT,notice TEXT);
        CREATE INDEX IF NOT EXISTS worker_history ON worker_delivery(matter,started);
        CREATE TABLE IF NOT EXISTS worker_retry(event TEXT PRIMARY KEY,attempts INTEGER,error TEXT,due INTEGER);
        CREATE TABLE IF NOT EXISTS worker_cutover(water INTEGER,at INTEGER,unresolved TEXT,inflight TEXT);
        CREATE INDEX IF NOT EXISTS worker_receipt ON command_receipt(json_extract(result,'$.decisionId'));
        CREATE INDEX IF NOT EXISTS worker_event_history ON matter_event(matter);
        UPDATE matter_worker SET lease=NULL,until_ms=NULL WHERE lease IS NOT NULL;`)
      const columns = db.prepare('PRAGMA table_info(worker_delivery)').all()
      for (const [name, type] of [
        ['visible', 'INTEGER'],
        ['snapshot', 'TEXT'],
      ] as const)
        if (!columns.some((c) => c.name === name)) db.exec(`ALTER TABLE worker_delivery ADD COLUMN ${name} ${type}`)
      db.exec(
        'CREATE INDEX IF NOT EXISTS worker_pending ON worker_delivery(session) WHERE ended IS NULL; CREATE INDEX IF NOT EXISTS event_delivery ON matter_event(lease)',
      )
      if (!db.prepare('SELECT 1 FROM worker_cutover').get()) {
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='assessment_input'").get())
          db.exec("UPDATE assessment_input SET status='pending' WHERE source='superagent' AND status='live'")
        db.prepare(
          `INSERT INTO worker_cutover SELECT coalesce(max(seq),0),?,
          (SELECT json_group_array(id) FROM change_event WHERE status='done'),
          (SELECT json_group_array(id) FROM matter_dispatch WHERE state IN ('unknown','running','pending','queued')) FROM change_event`,
        ).run(now())
        db.exec(`CREATE TABLE IF NOT EXISTS worker_previous AS SELECT scope,session FROM main_identity;
          INSERT OR IGNORE INTO matter_event(id,matter,value,due)
            SELECT 'timer:'||w.id,w.body->>'$.matter',json_object('kind','timer','watch',json(w.body)),0
              FROM main_watch w JOIN change_event c ON c.id=w.id JOIN matter m ON m.id=w.body->>'$.matter'
              WHERE c.source='timer' AND c.status='pending';
          UPDATE change_event SET status='done' WHERE source='timer' AND 'timer:'||id IN (SELECT id FROM matter_event);
          UPDATE change_event SET status='pending' WHERE source='superagent' AND status='live';
          DELETE FROM main_identity;
          UPDATE change_event SET status='done' WHERE source='fact' AND id IN (SELECT id FROM matter_event);
          UPDATE matter_dispatch SET state='held',reason='切换后需复核' WHERE state IN ('queued','pending');`)
      }
    })
  }
  rotate(mid?: string) {
    this.store.db
      .prepare(
        `UPDATE matter_worker SET session='worker-'||lower(hex(randomblob(16))),generation=generation+1,lease=NULL,until_ms=NULL WHERE ? IS NULL OR matter=?`,
      )
      .run(mid ?? null, mid ?? null)
  }
  entered(session: string, native: string) {
    this.store.db
      .prepare('UPDATE worker_delivery SET entered=coalesce(entered,?) WHERE session=? AND native=? AND ended IS NULL')
      .run(this.now(), session, native)
  }
  binding(session: string) {
    return this.store.db.prepare('SELECT matter,generation FROM matter_worker WHERE session=?').get(session)
  }
  // A lease on matter_event is a pointer to its delivery, never a processing deadline.
  private sent = new Set<string>()
  private sending = new Set<string>()
  // A write occupies the sender only until DSH accepts it. The matter
  // continues to occupy a model slot until its agent actually goes idle.
  private active = new Set<string>()
  private steps = new Map<string, WorkerStep>()
  check(session: string, request?: string) {
    const row = this.binding(session)
    if (!row || !this.allowed(String(row.matter))) throw Error('Worker 会话已更换或访问已撤销')
    if (
      request &&
      !this.store.db
        .prepare(
          `SELECT 1 FROM worker_delivery d JOIN matter_event e ON e.lease=d.request
      WHERE d.request=? AND d.session=? AND d.generation=? AND d.ended IS NULL AND e.handled IS NULL`,
        )
        .get(request, session, row.generation!)
    )
      throw Error('输入已处理或失效')
    return String(row.matter)
  }
  // A read becomes evidence only when DSH includes its result in a conversation request.
  private reads = new Map<string, Map<string, { events: Record<string, string>; snapshot?: WorkerSnapshot }>>()
  read(session: string, call: string, events: Record<string, string>, snapshot?: WorkerSnapshot) {
    this.check(session)
    const reads = this.reads.get(session) ?? new Map()
    reads.set(call, { events, snapshot })
    this.reads.set(session, reads)
  }
  step(session: string): WorkerStep {
    this.check(session)
    let step = this.steps.get(session)
    if (!step) {
      step = {
        pendingVersions: new Map(),
        decisions: new Map(),
        failures: new Map(),
        requests: [],
        events: [],
        expected: { policy: '', events: {}, matters: {} },
        fields: {},
      }
      this.steps.set(session, step)
    }
    return step
  }
  model(session: string, messages: ReadonlyMap<string, string>, tools: ReadonlySet<string> = new Set()) {
    if (!this.store.db.isOpen || !this.binding(session)) return
    const db = this.store.db
    const step = { ...this.step(session) }
    const reads = this.reads.get(session)
    for (const [call, read] of reads ?? []) {
      if (!tools.has(call)) continue
      Object.assign(step.expected.events, read.events)
      if (read.snapshot) {
        step.fields = read.snapshot.fields
        step.expected.matters = read.snapshot.expected.matters
        step.expected.policy = read.snapshot.expected.policy
      }
      reads!.delete(call)
    }
    // Accumulate only new deliveries. Compaction cannot undo a previous observation.
    const rows = db
      .prepare(
        `SELECT request,native,notice,snapshot FROM worker_delivery
      WHERE session=? AND ended IS NULL AND generation=(SELECT generation FROM matter_worker WHERE session=worker_delivery.session)
      ORDER BY rowid`,
      )
      .all(session)
    for (const row of rows) {
      const request = String(row.request)
      if (
        step.requests.includes(request) ||
        !row.snapshot ||
        !row.notice ||
        messages.get(String(row.native)) !== row.notice
      )
        continue
      db.prepare('UPDATE worker_delivery SET visible=coalesce(visible,?) WHERE request=?').run(this.now(), request)
      const snapshot: WorkerSnapshot = step.pendingVersions.get(request) ?? JSON.parse(String(row.snapshot))
      step.pendingVersions.delete(request)
      step.requests.push(request)
      Object.assign(step.expected.events, snapshot.expected.events)
      step.expected.policy = snapshot.expected.policy
      step.expected.matters = snapshot.expected.matters
      step.fields = snapshot.fields
      const delivered = db
        .prepare(
          `SELECT e.id,e.value FROM matter_event e JOIN worker_delivery d ON d.request=e.lease AND d.matter=e.matter
        WHERE e.lease=? AND e.handled IS NULL AND e.id IN (SELECT value FROM json_each(d.events)) ORDER BY e.rowid`,
        )
        .all(request) as Batch['events']
      const delta = JSON.parse(String(row.notice)).delta
      // Do not acknowledge a replacement value under an old native message ID.
      for (const event of delivered) {
        const shown = delta.find((entry: { id: string }) => entry.id === event.id)
        if (JSON.stringify(shown) === JSON.stringify({ ...JSON.parse(event.value), id: event.id }))
          step.events.push(event)
      }
    }
    this.steps.set(session, step)
  }
  checkStep(session: string, step: WorkerStep) {
    this.check(session)
    if (this.steps.get(session) !== step) throw Error('模型步骤已变化')
  }
  failed(session: string, error: string, action = 'commit', refs: string[] = [], wait = false) {
    const { events, failures } = this.step(session)
    const matched = events.filter((e) => {
      const x = JSON.parse(e.value)
      return [e.id, x.event, x.ticket].some((id) => refs.includes(id))
    })
    // A proposal without an explicit reference depends on the visible ordinary inputs.
    const inputs = (matched.length ? matched : events.filter((e) => JSON.parse(e.value).kind !== 'candidate')).map(
      (e) => e.id,
    )
    failures.set(action, { error, inputs, wait: wait && !!matched.length })
  }
  resolved(session: string, action: string) {
    this.steps.get(session)?.failures.delete(action)
  }
  // Only explicit fragment decisions settle inputs before turn/end.
  committed(
    session: string,
    step: WorkerStep,
    decision: string,
    changes: readonly { op: string; fragment?: string }[],
    before: Record<string, string>,
    after: Record<string, string>,
    stamps: Record<string, string>,
    revision: string,
  ) {
    this.checkStep(session, step)
    const mid = this.check(session)
    const fragments = changes.flatMap((a) => (a.op === 'confirm' || a.op === 'handback' ? [a.fragment] : []))
    const settled = step.events.filter((e) => fragments.includes(e.id))
    this.settle(session, settled, decision)
    this.store.afterCommit(() => {
      if (this.steps.get(session) !== step) return
      const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
        (k) => before[k] !== after[k],
      )
      const advance = (fields: Record<string, string>) => {
        for (const k of changed) {
          if (before[k] !== fields[k]) continue
          if (k in after) fields[k] = after[k]!
          else delete fields[k]
        }
      }
      advance(step.fields)
      Object.assign(step.expected.events, stamps)
      step.expected.matters[mid] = revision
      step.events = step.events.filter((e) => !fragments.includes(e.id))
      if (changes.length > fragments.length) for (const e of step.events) step.decisions.set(e.id, decision)
      // A steer or read prepared before this write can reach the model after it.
      // Keep its other versions intact and never promote it to visible here.
      for (const row of this.store.db
        .prepare(
          `SELECT request,snapshot FROM worker_delivery
        WHERE session=? AND ended IS NULL AND visible IS NULL AND snapshot IS NOT NULL`,
        )
        .all(session)) {
        const request = String(row.request)
        const pending: WorkerSnapshot = step.pendingVersions.get(request) ?? JSON.parse(String(row.snapshot))
        advance(pending.fields)
        for (const [id, stamp] of Object.entries(stamps))
          if (id in pending.expected.events) pending.expected.events[id] = stamp
        step.pendingVersions.set(request, pending)
      }
      for (const read of this.reads.get(session)?.values() ?? []) {
        if (read.snapshot) advance(read.snapshot.fields)
        for (const [id, stamp] of Object.entries(stamps)) if (id in read.events) read.events[id] = stamp
      }
      for (const request of step.requests)
        if (!this.store.db.prepare('SELECT 1 FROM worker_delivery WHERE request=? AND ended IS NULL').get(request))
          this.sent.delete(request)
    })
  }
  private settle(session: string, events: Batch['events'], decision: string) {
    const db = this.store.db
    for (const e of events) {
      const row = db
        .prepare(
          `UPDATE matter_event SET handled=? WHERE id=? AND handled IS NULL AND value=?
        AND lease IN (SELECT request FROM worker_delivery WHERE session=? AND ended IS NULL AND request IN (SELECT value FROM json_each(?))) RETURNING lease`,
        )
        .get(decision, e.id, e.value, session, JSON.stringify(this.steps.get(session)?.requests ?? []))
      if (!row) continue
      db.prepare(
        `UPDATE worker_delivery SET snapshot=json_set(snapshot,'$.outcomes.' || json_quote(?),?)
        WHERE request=?`,
      ).run(e.id, this.now(), row.lease!)
      db.prepare(
        `UPDATE worker_delivery SET decision=?,decided=?,ended=?,error=NULL WHERE request=? AND ended IS NULL
        AND NOT EXISTS (SELECT 1 FROM matter_event WHERE lease=? AND handled IS NULL)`,
      ).run(decision, this.now(), this.now(), row.lease!, row.lease!)
      db.prepare('UPDATE matter_worker SET checkpoint=? WHERE session=?').run(decision, session)
    }
  }
  end(session: string, reason: string, code?: string) {
    const db = this.store.db
    const step = this.steps.get(session)
    if (!step) return
    const waiting = new Set<string>()
    const failed = new Map<string, string>()
    for (const failure of step.failures.values()) for (const id of failure.inputs) {
      failed.set(id, failure.error)
      if (failure.wait) waiting.add(id)
    }
    this.store.atomic(() => {
      const binding = this.binding(session)
      if (!binding) return
      const completed = reason === 'completed' && this.allowed(String(binding.matter))
      if (completed) {
        for (const e of step.events) {
          if (failed.has(e.id) || JSON.parse(e.value).kind === 'candidate') continue
          this.settle(session, [e], step.decisions.get(e.id) ?? 'no-change:' + key(session, e.id))
        }
      }
      for (const request of step.requests) {
        const pending = db.prepare('SELECT id FROM matter_event WHERE lease=? AND handled IS NULL').all(request)
        const error = completed
          ? (pending.map((r) => failed.get(String(r.id))).find(Boolean) ?? '候选尚未处置或输入已变化')
          : code === 'MALFORMED_RESPONSE'
            ? malformedResponse
            : '会话中断 · ' + reason
        this.retry(request, error, true, completed ? waiting : undefined)
      }
    })
    this.steps.delete(session)
    this.reads.delete(session)
  }
  private retry(request: string, error: string, entered = false, waiting?: Set<string>) {
    const db = this.store.db
    this.sent.delete(request)
    if (
      !db
        .prepare(
          `UPDATE worker_delivery SET error=?,ended=CASE WHEN ? THEN ? END
      WHERE request=? AND ended IS NULL`,
        )
        .run(error, Number(entered), this.now(), request).changes
    )
      return
    for (const row of db.prepare('SELECT id FROM matter_event WHERE lease=? AND handled IS NULL').all(request))
      db.prepare(
        `INSERT INTO worker_retry VALUES(?,1,?,?) ON CONFLICT(event) DO UPDATE SET attempts=attempts+1,error=excluded.error,due=CASE WHEN attempts>=2 THEN 9007199254740991 ELSE excluded.due END`,
      ).run(row.id!, error, waiting?.has(String(row.id)) ? null : this.now() + 30000)
  }
  // Once idle, recheck both DSH queues and persisted history before deciding
  // whether to resume, or resend the exact same payload under its original ID.
  idle(session: string) {
    if (!this.store.db.isOpen || !this.binding(session)) return
    for (const row of this.store.db
      .prepare('SELECT request FROM worker_delivery WHERE session=? AND ended IS NULL')
      .all(session))
      this.sent.delete(String(row.request))
    this.active.delete(session)
    this.kick()
  }
  private claim(limit: number) {
    const db = this.store.db,
      now = this.now()
    return this.store.atomic(() => {
      // NULL retry due waits for fresh evidence on this matter. A manual retry deletes only its own row.
      const rows = db
        .prepare(
          `SELECT w.matter,w.session,w.generation,e.id,e.value,d.request,d.notice,d.ended,d.snapshot,d.entered,d.visible,d.error
        FROM matter_worker w JOIN matter_event e ON e.matter=w.matter JOIN matter m ON m.id=w.matter
        LEFT JOIN worker_retry r ON r.event=e.id LEFT JOIN worker_delivery d ON d.request=e.lease AND d.session=w.session AND d.generation=w.generation
        WHERE e.handled IS NULL AND e.due<=? AND (r.event IS NULL OR r.due<=? OR
          (r.due IS NULL AND EXISTS(SELECT 1 FROM matter_event n WHERE n.matter=e.matter
            AND n.handled IS NULL AND n.lease IS NULL AND n.due<=?))) AND NOT coalesce(m.value->>'$.paused',0)
        ORDER BY e.rowid`,
        )
        .all(now, now, now)
      for (const session of this.active) if (!this.binding(session)) this.active.delete(session)
      const occupied = new Set(this.active)
      const batches = new Map<string, Batch>()
      for (const row of rows) {
        const matter = String(row.matter)
        if (this.sending.has(matter) || !this.allowed(matter)) continue
        const prior = row.request && row.ended === null ? String(row.request) : undefined
        if (prior && this.sent.has(prior)) continue
        let b = batches.get(matter)
        if (!b) {
          if (batches.size >= limit || (!occupied.has(String(row.session)) && occupied.size >= 3)) continue
          occupied.add(String(row.session))
          b = {
            matter,
            session: String(row.session),
            generation: Number(row.generation),
            request: prior ?? randomUUID(),
            events: [],
            legacy: !!prior && !!row.notice && !row.snapshot,
            prior: !!prior,
            notice: prior && row.notice ? String(row.notice) : undefined,
            recovery: !!(row.entered || row.visible),
          }
          batches.set(matter, b)
        }
        if (b.events.length < 16 && (b.prior ? b.request === prior : !prior)) {
          b.malformed ||= row.error === malformedResponse
          b.recovery ||= !!(row.entered || row.visible)
          b.events.push({ id: String(row.id), value: String(row.value) })
        }
      }
      for (const b of batches.values()) {
        if (b.prior) continue
        for (const e of b.events)
          db.prepare('UPDATE matter_event SET lease=?,until_ms=NULL WHERE id=?').run(b.request, e.id)
        db.prepare(
          'INSERT INTO worker_delivery(request,matter,session,generation,events,started,native) VALUES(?,?,?,?,?,?,?)',
        ).run(
          b.request,
          b.matter,
          b.session,
          b.generation,
          JSON.stringify(b.events.map((e) => e.id)),
          now,
          messageId(key(b.request)),
        )
      }
      return [...batches.values()]
    })
  }
  private running?: Promise<void>
  private wake?: () => void
  private again = false
  async drain(card: (b: Batch) => WorkerSnapshot & object) {
    if (!this.send) return
    if (this.running) {
      this.again = true
      this.wake?.()
      return this.running
    }
    const send = this.send,
      db = this.store.db
    const deliver = async (b: Batch) => {
      const continuing = this.active.has(b.session)
      let accepted = false
      this.active.add(b.session)
      this.sending.add(b.matter)
      this.sent.add(b.request)
      const guard = () => {
        this.check(b.session, b.request)
      }
      try {
        let notice = b.notice
        if (!notice) {
          const { expected, fields, ...body } = card(b)
          notice = JSON.stringify(body)
          db.prepare('UPDATE worker_delivery SET notice=?,snapshot=? WHERE request=?').run(
            notice,
            JSON.stringify({ expected, fields }),
            b.request,
          )
        }
        const result = await send(b, notice, guard, () => {
          accepted = true
          db.prepare('UPDATE worker_delivery SET accepted=coalesce(accepted,?),error=NULL WHERE request=?').run(
            this.now(),
            b.request,
          )
        })
        if ((result === 'resume' || result === 'migrate') && db.isOpen) {
          this.sent.delete(b.request)
          this.active.delete(b.session)
          if (result === 'resume' && JSON.parse(notice).recovery) {
            this.store.atomic(() => this.retry(b.request, '恢复后仍缺少模型输入凭据', true))
            return
          }
          db.prepare(
            'UPDATE worker_delivery SET ended=?,entered=coalesce(entered,?),error=? WHERE request=? AND ended IS NULL',
          ).run(
            this.now(),
            result === 'resume' ? this.now() : null,
            result === 'resume' ? '已入历史，继续未完成部分' : '旧协议未送达，改用当前工具',
            b.request,
          )
        }
      } catch (e) {
        if (!continuing && !accepted) this.active.delete(b.session)
        if (db.isOpen && this.binding(b.session)) this.store.atomic(() => this.retry(b.request, String(e)))
      } finally {
        this.sending.delete(b.matter)
      }
    }
    const run = async () => {
      const pending = new Set<Promise<void>>()
      while (db.isOpen) {
        this.again = false
        for (const b of this.claim(3 - pending.size)) {
          const task = deliver(b).finally(() => pending.delete(task))
          pending.add(task)
        }
        if (!pending.size) return
        const incoming = new Promise<void>((resolve) => {
          this.wake = resolve
        })
        await Promise.race(pending.size === 3 ? pending : [...pending, incoming])
        this.wake = undefined
      }
    }
    this.running = run().finally(() => {
      this.running = undefined
      if (this.again && db.isOpen) return this.drain(card)
    })
    return this.running
  }
}
export function currentWorker(store: Store, matter: string) {
  const db = store.db
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='matter_worker'").get()) return undefined
  const row = db
    .prepare(
      `SELECT w.session, EXISTS (
    SELECT 1 FROM worker_delivery d WHERE d.matter=w.matter AND d.session=w.session
      AND d.generation=w.generation AND (d.accepted IS NOT NULL OR d.entered IS NOT NULL OR d.decided IS NOT NULL)
  ) AS delivered FROM matter_worker w WHERE w.matter=?`,
    )
    .get(matter)
  return row?.session ? { sessionId: String(row.session), delivered: !!row.delivered } : undefined
}

function retryState(due: unknown) {
  return due == null ? '等待新进展' : Number(due) === Number.MAX_SAFE_INTEGER ? '需手动重试' : '等待自动重试'
}

export function workerHistory(store: Store, matter?: string, event?: string) {
  const db = store.db
  // Unary + removes TEXT affinity so SQLite can probe the JSON expression index.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='worker_delivery'").get()) return []
  return db
    .prepare(
      `SELECT e.id,e.handled,e.due,e.value->>'$.kind' kind,e.value->>'$.operatorAction' operatorAction,
    e.value->>'$.fragment' fragment,e.value->>'$.ticket' ticket,d.request,d.started,d.accepted,d.visible,d.error,
    CASE WHEN e.handled=d.decision OR c.id IS NOT NULL OR e.handled LIKE 'no-change:%' THEN e.handled END decision,
    d.entered,coalesce(json_extract(d.snapshot,'$.outcomes.' || json_quote(e.id)),d.decided) decided,c.proposal->>'$.reason' reason,c.proposal->'$.changes' changes,r.attempts,r.due retryDue
    FROM matter_event e LEFT JOIN worker_delivery d ON d.request=e.lease
    LEFT JOIN worker_retry r ON r.event=e.id LEFT JOIN command_receipt c ON json_extract(c.result,'$.decisionId')=+e.handled
    WHERE (e.handled IS NOT NULL OR e.due<=?) ${matter === undefined ? '' : 'AND e.matter=?'} ${event === undefined ? '' : 'AND e.id=?'}
    ORDER BY e.rowid DESC LIMIT 50`,
    )
    .all(Date.now(), ...[matter, event].filter((id): id is string => id !== undefined))
    .map((row) => {
      const changes: { op: string; next?: string }[] = JSON.parse(String(row.changes ?? '[]'))
      const kind = String(row.kind ?? row.operatorAction ?? '')
      const labels: Record<string, string> = {
        attach: '新消息',
        correct: '归属订正',
        correction: '归属订正',
        withdrawn: '消息撤回',
        confirmed: '归属复核',
        candidate: '订阅候选',
        timer: '到期提醒',
        report: '执行报告',
        turn: '会话进展',
        follow_up: '跟进进展',
        supplement: '事项补充',
        attention: '待处理问题',
        held: '派工暂停',
        handback: '退回核对',
      }
      return {
        id: String(row.id),
        input: labels[kind] ?? '事项变化',
        fragment: row.fragment ? String(row.fragment) : undefined,
        ticket: row.ticket ? String(row.ticket) : undefined,
        entered: row.entered == null ? undefined : new Date(Number(row.entered)).toISOString(),
        visible: row.visible == null ? undefined : new Date(Number(row.visible)).toISOString(),
        decided: row.decided == null ? undefined : new Date(Number(row.decided)).toISOString(),
        at: new Date(Math.min(8640000000000000, Number(row.decided ?? row.started ?? row.due))).toISOString(),
        state: row.decision
          ? '已决定'
          : row.handled
            ? '已失效'
            : row.error
              ? retryState(row.retryDue)
              : row.visible
                ? '处理中'
                : row.entered
                  ? '已送达'
                  : row.accepted
                    ? '已入队'
                    : '待处理',
        reason: String(row.reason ?? (row.decision ? '' : row.error) ?? ''),
        attempts: Number(row.attempts ?? 0),
        next: changes.findLast((c) => c.next)?.next,
        actions: changes.map((c) => c.op),
      }
    })
}

export function workerStatus(store: Pick<Store, 'db'>, matter: string) {
  const db = store.db
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='worker_delivery'").get()) return
  const row = db
    .prepare(
      `SELECT d.error,d.entered,r.due retryDue FROM matter_event e LEFT JOIN worker_delivery d ON d.request=e.lease LEFT JOIN worker_retry r ON r.event=e.id
    WHERE e.matter=? AND e.handled IS NULL AND e.due<=? ORDER BY d.error IS NOT NULL DESC,r.due DESC LIMIT 1`,
    )
    .get(matter, Date.now())
  return !row ? undefined : row.error ? retryState(row.retryDue) : row.entered ? '正在核对新进展' : '等待处理新进展'
}
