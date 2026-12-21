import { key } from '../core/index.ts'
import type { DatabaseSync } from 'node:sqlite'
import { messageId } from './delivery.ts'

export type Ref = { id: string; version: string }
export type Wake = { requestId: string; accepted: () => void; authorize: () => void; mode: 'queue' | 'steer' }
type Attempt = {
  request: string
  attempt: number
  refs: string
  accepted: number | null
  persisted: number | null
  started: number | null
  ended: number | null
  queued: number
  retry: number
  error: string | null
}

/** No message bodies. Delivery, turn boundaries and disposition are independent facts. */
export class MainDelivery {
  constructor(
    private db: DatabaseSync,
    private now: () => number,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS main_delivery(
      request TEXT PRIMARY KEY, logical TEXT, scope TEXT, session TEXT, attempt INTEGER, refs TEXT, native TEXT UNIQUE,
      queued INTEGER, accepted INTEGER, persisted INTEGER, started INTEGER, progress INTEGER, ended INTEGER,
      outcome TEXT, error TEXT, retry INTEGER DEFAULT 0, paused INTEGER, frozen INTEGER DEFAULT 0);
      CREATE INDEX IF NOT EXISTS main_open ON main_delivery(session,ended);
      CREATE TABLE IF NOT EXISTS main_member(event TEXT,version TEXT,request TEXT,shown INTEGER,PRIMARY KEY(event,version,request));
      CREATE INDEX IF NOT EXISTS main_member_request ON main_member(request);
      CREATE INDEX IF NOT EXISTS change_topic ON change_event(conversation,seq);
      CREATE INDEX IF NOT EXISTS change_due ON change_event(status,seq);`)
  }
  pause(paused: boolean) {
    this.db
      .prepare(
        paused
          ? 'UPDATE main_delivery SET paused=? WHERE paused IS NULL AND ended IS NULL'
          : 'UPDATE main_delivery SET frozen=frozen+max(0,?-paused),paused=NULL WHERE paused IS NOT NULL',
      )
      .run(this.now())
  }
  entered(session: string, native: string) {
    this.db
      .prepare('UPDATE main_delivery SET started=coalesce(started,?) WHERE session=? AND native=?')
      .run(this.now(), session, native)
  }
  end(session: string, outcome: string) {
    this.db
      .prepare(
        "UPDATE main_delivery SET error='no_progress' WHERE session=? AND progress IS NULL AND started IS NOT NULL AND ended IS NULL",
      )
      .run(session)
    this.db
      .prepare('UPDATE main_delivery SET ended=?,outcome=? WHERE session=? AND started IS NOT NULL AND ended IS NULL')
      .run(this.now(), outcome, session)
  }
  progress(event: string) {
    this.db
      .prepare(
        'UPDATE main_delivery SET progress=? WHERE request IN (SELECT request FROM main_member WHERE event=?) AND ended IS NULL',
      )
      .run(this.now(), event)
  }
  latest(scope: string, session: string, r: Ref) {
    return this.db
      .prepare(
        `SELECT d.* FROM main_member m JOIN main_delivery d USING(request)
      WHERE m.event=? AND m.version=? AND d.scope=? AND d.session=? ORDER BY d.rowid DESC LIMIT 1`,
      )
      .get(r.id, r.version, scope, session) as Attempt | undefined
  }
  due(last?: Attempt) {
    if (!last) return true
    const now = this.now()
    if (last.retry > now) return false
    if (last.persisted === null && last.ended === null) return true // AgentDelivery checks history and both inboxes with the same id
    if (last.ended === null) {
      const row = this.db.prepare('SELECT frozen FROM main_delivery WHERE request=?').get(last.request)!
      if (now - (last.started ?? last.persisted ?? last.queued) - Number(row.frozen) < 180000) return false
      if (last.started === null) {
        this.db.prepare("UPDATE main_delivery SET error='queue_delay' WHERE request=?").run(last.request)
        return false
      }
      this.endOne(last.request, 'deadline')
      return false
    }
    if (last.error === 'manual_retry') return true
    if (last.attempt >= 3) {
      this.db.prepare("UPDATE main_delivery SET error='retry_limit' WHERE request=?").run(last.request)
      return false
    }
    return now >= last.ended + 5000 * 2 ** last.attempt
  }
  record(scope: string, session: string, refs: Ref[], attempt: number, shown: Map<string, number>) {
    const logical = key(scope, JSON.stringify(refs)),
      request = key(session, logical, String(attempt))
    this.db
      .prepare(
        `INSERT OR IGNORE INTO main_delivery(request,logical,scope,session,attempt,refs,native,queued)
      VALUES(?,?,?,?,?,?,?,?)`,
      )
      .run(request, logical, scope, session, attempt, JSON.stringify(refs), messageId(key(request)), this.now())
    for (const r of refs)
      this.db.prepare('INSERT OR IGNORE INTO main_member VALUES(?,?,?,?)').run(r.id, r.version, request, shown.get(r.id) ?? 0)
    return request
  }
  mark(request: string, field: 'accepted' | 'persisted') {
    this.db
      .prepare('UPDATE main_delivery SET ' + field + '=coalesce(' + field + ',?),error=NULL WHERE request=?')
      .run(this.now(), request)
  }
  endOne(request: string, outcome: string) {
    this.db
      .prepare('UPDATE main_delivery SET ended=?,outcome=? WHERE request=? AND ended IS NULL')
      .run(this.now(), outcome, request)
  }
  fail(request: string) {
    this.db.prepare("UPDATE main_delivery SET error='delivery_unknown',retry=? WHERE request=?").run(this.now() + 10000, request)
  }
}
