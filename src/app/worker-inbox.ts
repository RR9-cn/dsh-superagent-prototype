import { key } from '../core/index.ts'
import { messageId } from './delivery.ts'
import { randomUUID } from 'node:crypto'
import type { Store } from './store.ts'

export interface Batch {
  matter: string
  session: string
  generation: number
  request: string
  events: { id: string; value: string }[]
}
export type WorkerSend = (batch: Batch, notice: string, guard: () => void, accepted: () => void) => Promise<void>

/** Durable ownership and checkpointing for matter-scoped DSH deliveries. */
export class WorkerInbox {
  send?: WorkerSend
  constructor(
    private store: Store,
    private now: () => number,
    private allowed: (mid: string) => boolean,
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
        UPDATE worker_delivery SET ended=started,error='宿主中断，等待重新投递' WHERE ended IS NULL AND decision IS NULL;
        UPDATE matter_worker SET lease=NULL,until_ms=NULL;
        UPDATE matter_event SET until_ms=NULL WHERE handled IS NULL;`)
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
      .prepare('UPDATE worker_delivery SET entered=? WHERE session=? AND native=?')
      .run(this.now(), session, native)
  }
  binding(session: string) {
    return this.store.db.prepare('SELECT matter,generation,lease FROM matter_worker WHERE session=?').get(session)
  }
  check(session: string, request: string) {
    const row = this.store.db
      .prepare('SELECT matter FROM matter_worker WHERE session=? AND lease=? AND until_ms>?')
      .get(session, request, this.now())
    if (!row || !this.allowed(String(row.matter))) throw Error('Worker lease expired or access revoked')
    return String(row.matter)
  }
  finish(session: string, request: string, decision: string, fragment?: string) {
    const mid = this.check(session, request),
      db = this.store.db
    const n = db
      .prepare('UPDATE matter_event SET handled=? WHERE matter=? AND lease=? AND handled IS NULL')
      .run(decision, mid, request).changes
    if (
      !n ||
      !db
        .prepare(
          'UPDATE worker_delivery SET decision=?,decided=?,error=NULL WHERE request=? AND json_array_length(events)=?',
        )
        .run(decision, this.now(), request, n).changes
    )
      throw Error('Worker batch changed')
    if (fragment) {
      if (!db.prepare('SELECT 1 FROM matter_event WHERE id=? AND lease=?').get(fragment, request))
        throw Error('handback requires a current fragment')
      db.prepare('UPDATE matter_event SET handled=NULL,lease=NULL,until_ms=NULL WHERE lease=? AND id<>?').run(
        request,
        fragment,
      )
    }
    db.prepare('UPDATE matter_worker SET checkpoint=?,lease=NULL,until_ms=NULL WHERE matter=?').run(decision, mid)
  }
  private claim(limit: number) {
    const db = this.store.db,
      now = this.now()
    return this.store.atomic(() => {
      const rows = db
        .prepare(
          `SELECT w.matter,w.session,w.generation FROM matter_worker w JOIN matter_event e ON e.matter=w.matter
        JOIN matter m ON m.id=w.matter LEFT JOIN worker_retry r ON r.event=e.id
        WHERE e.handled IS NULL AND e.due<=? AND coalesce(r.due,0)<=? AND coalesce(w.until_ms,0)<=?
        AND NOT coalesce(m.value->>'$.paused',0) GROUP BY w.matter ORDER BY min(e.rowid)`,
        )
        .all(now, now, now)
      const batches: Batch[] = []
      for (const row of rows) {
        const matter = String(row.matter)
        if (!this.allowed(matter)) continue
        const request = randomUUID(),
          until = now + 300000
        const events = db
          .prepare(
            `SELECT e.id,e.value FROM matter_event e LEFT JOIN worker_retry r ON r.event=e.id WHERE e.matter=? AND handled IS NULL AND e.due<=? AND coalesce(r.due,0)<=? ORDER BY e.rowid LIMIT 16`,
          )
          .all(matter, now, now) as Batch['events']
        db.prepare('UPDATE matter_worker SET lease=?,until_ms=? WHERE matter=?').run(request, until, matter)
        for (const e of events)
          db.prepare('UPDATE matter_event SET lease=?,until_ms=? WHERE id=?').run(request, until, e.id)
        db.prepare(
          'INSERT INTO worker_delivery(request,matter,session,generation,events,started,native) VALUES(?,?,?,?,?,?,?)',
        ).run(
          request,
          matter,
          row.session!,
          row.generation!,
          JSON.stringify(events.map((e) => e.id)),
          now,
          messageId(key(request)),
        )
        batches.push({ matter, session: String(row.session), generation: Number(row.generation), request, events })
        if (batches.length === limit) break
      }
      return batches
    })
  }
  private running?: Promise<void>
  private wake?: () => void
  async drain(card: (b: Batch) => object) {
    if (!this.send) return
    if (this.running) {
      this.wake?.()
      return this.running
    }
    const send = this.send,
      db = this.store.db
    const run = async () => {
      const pending = new Set<Promise<void>>()
      const deliver = async (b: Batch) => {
        const guard = () => {
          this.check(b.session, b.request)
        }
        let error = '本轮未提交事项决定'
        try {
          const notice = JSON.stringify(card(b))
          db.prepare('UPDATE worker_delivery SET notice=? WHERE request=?').run(notice, b.request)
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              send(b, notice, guard, () => {
                db.prepare('UPDATE worker_delivery SET accepted=? WHERE request=?').run(this.now(), b.request)
              }),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(Error('事项处理租约到期')), 300000)
              }),
            ])
          } finally {
            clearTimeout(timer)
          }
        } catch (e) {
          error = String(e)
        }
        if (!this.store.db.isOpen) return
        this.store.atomic(() => {
          db.prepare(
            'UPDATE worker_delivery SET ended=?,error=CASE WHEN decision IS NULL THEN coalesce(error,?) END WHERE request=?',
          ).run(this.now(), error, b.request)
          if (!db.prepare('UPDATE matter_worker SET lease=NULL,until_ms=NULL WHERE lease=?').run(b.request).changes)
            return
          for (const e of b.events)
            db.prepare(
              `INSERT INTO worker_retry VALUES(?,1,?,?) ON CONFLICT(event) DO UPDATE SET attempts=attempts+1,error=excluded.error,due=CASE WHEN attempts>=2 THEN 9007199254740991 ELSE excluded.due END`,
            ).run(e.id, error, this.now() + 30000)
        })
      }
      for (let pass = 0; pass < 24 && db.isOpen; pass++) {
        for (const b of this.claim(3 - pending.size)) {
          const task = deliver(b).finally(() => pending.delete(task))
          pending.add(task)
        }
        if (!pending.size) return
        // A new matter may arrive while the oldest transport is still busy.
        if (pending.size === 3) await Promise.race(pending)
        else {
          const incoming = new Promise<void>((resolve) => { this.wake = resolve })
          try {
            await Promise.race([...pending, incoming])
          } finally {
            this.wake = undefined
          }
        }
      }
      await Promise.all(pending)
    }
    this.running = run().finally(() => {
      this.running = undefined
    })
    return this.running
  }
}

export function workerHistory(store: Store, matter?: string, event?: string) {
  const db = store.db
  // Unary + removes TEXT affinity so SQLite can probe the JSON expression index.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='worker_delivery'").get()) return []
  return db
    .prepare(
      `SELECT e.id,e.handled,e.due,d.request,d.started,d.accepted,d.error,d.decision,
    d.entered,d.decided,c.proposal->>'$.reason' reason,c.proposal->'$.changes' changes,r.attempts
    FROM matter_event e LEFT JOIN worker_delivery d ON d.request=e.lease
    LEFT JOIN worker_retry r ON r.event=e.id LEFT JOIN command_receipt c ON json_extract(c.result,'$.decisionId')=+d.decision
    WHERE (e.handled IS NOT NULL OR e.due<=?) ${matter === undefined ? '' : 'AND e.matter=?'} ${event === undefined ? '' : 'AND e.id=?'}
    ORDER BY e.rowid DESC LIMIT 50`,
    )
    .all(Date.now(), ...[matter, event].filter((id): id is string => id !== undefined))
    .map((row) => {
      const changes: { op: string; next?: string }[] = JSON.parse(String(row.changes ?? '[]'))
      return {
        id: String(row.id),
        at: new Date(Math.min(8640000000000000, Number(row.decided ?? row.started ?? row.due))).toISOString(),
        state: row.decision
          ? '已决定'
          : row.handled
            ? '已失效'
            : row.error
              ? '处理失败'
              : row.entered
                ? '已送达'
                : row.accepted
                  ? '已入队'
                  : '待处理',
        reason: String(row.reason ?? row.error ?? ''),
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
      `SELECT d.error,d.entered FROM matter_event e LEFT JOIN worker_delivery d ON d.request=e.lease
    WHERE e.matter=? AND e.handled IS NULL AND e.due<=? ORDER BY d.error IS NOT NULL DESC LIMIT 1`,
    )
    .get(matter, Date.now())
  return !row ? undefined : row.error ? '事项处理失败，可在面板重试' : row.entered ? '正在核对新进展' : '等待处理新进展'
}
