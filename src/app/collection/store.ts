import { KV } from '../../kv.ts'
import { correctDeletion } from './codex-correction.ts'
import type { SQLInputValue } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { within } from '../../executor/codex-history.ts'
import type { Store } from '../store.ts'
import { key } from '../../core/index.ts'
import { createCodexEvidence } from './codex-evidence.ts'
import { messageKinds, normalize, recognizedKinds } from './normalize.ts'

export const COLLECTION_SOURCES = ['dingtalk', 'codex', 'superagent', 'jenkins'] as const
export type CollectionSource = typeof COLLECTION_SOURCES[number]
export type CollectionStatus = 'disabled' | 'pending' | 'ready' | 'attention'
export type Coverage = 'unknown' | 'checked' | 'recovered' | 'gap'
export interface CollectedRecord {
  id: string
  at: number
  kind: string
  group?: string
  work?: string
  build?: number
  text?: string
  direction?: 'in' | 'out'
  partial?: boolean
  detail?: Record<string, unknown>
}
export interface CollectionFilter {
  source?: CollectionSource
  normalized?: boolean
  group?: string
  work?: string
  build?: number
  instance?: string
  sourceEnvironment?: string
  from?: number
  to?: number
  after?: number
  offset: number
  limit: number
}

export type CollectionAccounts = Partial<Record<CollectionSource, string>>
export interface MessageScope {
  source?: CollectionSource
  connection?: string
  conversationId?: string
}
export interface MessageFilter extends MessageScope {
  from?: number
  to?: number
  replyTo?: string
  limit: number
}
export interface MessagePosition { time: number; seq: number }
const messageTime = "(CASE WHEN value ->> '$.detail.timeBasis' = 'observed' THEN added ELSE at END)"

function kindsSQL(kinds: Partial<Record<CollectionSource, readonly string[]>>) {
  return '(' + Object.entries(kinds).map(([source, values]) =>
    "(source='" + source + "' AND value ->> '$.kind' IN (" + values.map(value => "'" + value + "'").join(',') + '))').join(' OR ') + ')'
}
const messagesSQL = kindsSQL(messageKinds)
const recognizedSQL = kindsSQL(recognizedKinds)

export const minute = 60_000
export const day = 1440 * minute
export const canonical = (path: string) => { try { return realpathSync(path) } catch { return undefined } }
export function readableDirectory(path: string) {
  try {
    if (!statSync(path).isDirectory()) return false
    accessSync(path, constants.R_OK | constants.X_OK)
    return true
  } catch { return false }
}

/** A Codex thread key may never move existing records to a different workspace. */
export class CodexScopeConflict extends Error {}

/** Owns the local index, source cursors and coverage ledger in the existing state database. */
export class CollectionStore {
  private listeners = new Set<(hint: { source: CollectionSource; account: string; group: string; seq: number }) => void>()
  subscribe(listener: (hint: { source: CollectionSource; account: string; group: string; seq: number }) => void) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private codexEvidenceListeners=new Set<(threadId:string)=>void>()
  subscribeCodexEvidence(listener:(threadId:string)=>void) {
    this.codexEvidenceListeners.add(listener)
    return ()=>{this.codexEvidenceListeners.delete(listener)}
  }
  notifyCodexEvidence(threadIds:readonly string[]) {
    this.store.afterCommit(()=>{
      for (const thread of new Set(threadIds)) for (const listener of this.codexEvidenceListeners) {
        try {listener(thread)} catch {/* Collection is independent of consumers. */}
      }
    })
  }
  private verifiedScopes = new Map<string, boolean>()
  private readonly collectFrom: number | undefined
  constructor(readonly store: Store) {
    this.collectFrom = store.get(KV.store.collectFrom)
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS collection_record (
        seq INTEGER PRIMARY KEY, source TEXT NOT NULL, account TEXT NOT NULL, id TEXT NOT NULL,
        at INTEGER NOT NULL, added INTEGER NOT NULL, recovered INTEGER NOT NULL,
        scope TEXT NOT NULL, value TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS collection_record_id ON collection_record(source, account, id, seq DESC);
      CREATE INDEX IF NOT EXISTS collection_record_time ON collection_record(source, account, at DESC, seq DESC);
      CREATE INDEX IF NOT EXISTS collection_record_group_seq ON collection_record(source, account, (value ->> '$.group'), seq);
      CREATE TABLE IF NOT EXISTS collection_cursor (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS collection_log (
        seq INTEGER PRIMARY KEY, source TEXT NOT NULL, account TEXT NOT NULL, at INTEGER NOT NULL,
        kind TEXT NOT NULL, detail TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS collection_codex_turn ON collection_record(account, (value ->> '$.group'), (value ->> '$.detail.turn'), seq)
        WHERE source='codex';
      CREATE INDEX IF NOT EXISTS collection_log_source ON collection_log(source, account, seq DESC);
      CREATE TABLE IF NOT EXISTS collection_coverage (
        seq INTEGER PRIMARY KEY, source TEXT NOT NULL, account TEXT NOT NULL, start INTEGER NOT NULL,
        end INTEGER NOT NULL, state TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS collection_coverage_window ON collection_coverage(source, account, end);
    `)
    createCodexEvidence(this)
    store.db.function('collection_reply', { deterministic: true }, (group, quote) =>
      typeof group === 'string' && typeof quote === 'string' && quote.length ? key(group, quote) : null)
    // Recheck the real workspace on every exposed row. A removed or redirected workspace loses access.
    store.db.function('collection_within', { deterministic: false }, (scope, roots) => {
      if (typeof scope !== 'string' || typeof roots !== 'string') return 0
      const existing = this.verifiedScopes.get(scope)
      if (existing !== undefined) return Number(existing)
      const authorized = (JSON.parse(roots) as string[]).some(root => within(root, scope)) && canonical(scope) === scope && readableDirectory(scope)
      this.verifiedScopes.set(scope, authorized)
      return Number(authorized)
    })
  }
  cursor<T>(key: string): T | undefined {
    const row = this.store.db.prepare('SELECT value FROM collection_cursor WHERE key=?').get(key)
    return row ? JSON.parse(String(row.value)) as T : undefined
  }
  save(key: string, data: unknown) {
    this.store.db.prepare('INSERT INTO collection_cursor VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(data))
  }
  latest(source: CollectionSource, account: string, id: string, scope?: string): CollectedRecord | undefined {
    const row = this.store.db.prepare('SELECT value,scope FROM collection_record WHERE source=? AND account=? AND id=? ORDER BY seq DESC LIMIT 1')
      .get(source, account, id)
    return row && (scope === undefined || row.scope === scope) ? JSON.parse(String(row.value)) as CollectedRecord : undefined
  }
  beforeStart(at: number) { return this.collectFrom !== undefined && at < this.collectFrom }
  put(source: CollectionSource, account: string, record: CollectedRecord, scope = '', recovered = false, now = Date.now()) {
    // A reset starts a new journal even when upstream sources replay their history.
    if (this.beforeStart(record.at)) return false
    const value = JSON.stringify(record)
    const last = this.store.db.prepare('SELECT value,scope FROM collection_record WHERE source=? AND account=? AND id=? ORDER BY seq DESC LIMIT 1')
      .get(source, account, record.id)
    if (source === 'codex' && last && last.scope !== scope) throw new CodexScopeConflict('Codex record belongs to a different workspace')
    if (last?.value === value) return false
    if ((source === 'dingtalk' || source === 'jenkins') && last && isDeepStrictEqual(JSON.parse(String(last.value)), JSON.parse(value))) return false
    const inserted = this.store.db.prepare('INSERT INTO collection_record (source,account,id,at,added,recovered,scope,value) VALUES (?,?,?,?,?,?,?,?)')
      .run(source, account, record.id, record.at, now, +recovered, scope, value)
    if (record.group && this.listeners.size) {
      const hint = { source, account, group: record.group, seq: Number(inserted.lastInsertRowid) }
      this.store.afterCommit(() => {
        for (const listener of this.listeners) {
          try { listener(hint) } catch { /* Consumers cannot fail collection. */ }
        }
      })
    }
    return !last
  }
  log(source: CollectionSource, account: string, kind: string, detail: string, now = Date.now()) {
    this.store.db.prepare('INSERT INTO collection_log (source,account,at,kind,detail) VALUES (?,?,?,?,?)').run(source, account, now, kind, detail)
  }
  cover(source: CollectionSource, account: string, from: number, to: number, state: Exclude<Coverage, 'unknown'>) {
    if (to > from) this.store.db.prepare('INSERT INTO collection_coverage (source,account,start,end,state) VALUES (?,?,?,?,?)')
      .run(source, account, from, to, state)
  }
  correctCodexDeletion(incident: string, since: number, until: number, correctedAt = until) {
    return this.store.atomic(() => {
      const count = correctDeletion(this.store.db, incident, since, until, correctedAt)
      if (count) this.log('codex', 'local', 'correction', `${count} historical workspace deletion gaps corrected to unknown; original ledger retained`, correctedAt)
      return count
    })
  }
  coverage(source: CollectionSource, account: string, now: number) {
    const rows = this.store.db.prepare(`SELECT seq,start,end,state FROM collection_coverage
      WHERE source=? AND account=? AND end>? AND start<? ORDER BY start`)
      .all(source, account, now - day, now) as unknown as { seq: number; start: number; end: number; state: Coverage }[]
    const start = now - day
    const edges = [...new Set([start, now, ...rows.flatMap(row => [row.start, row.end].filter(at => at > start && at < now))])].sort((a,b) => a-b)
    let index = 0
    let active: typeof rows = []
    const segments = edges.slice(0,-1).map((from, i) => {
      active = active.filter(row => row.end > from)
      while (rows[index] && rows[index]!.start <= from) active.push(rows[index++]!)
      const newest = active.reduce<(typeof rows)[number] | undefined>((latest, row) =>
        row.end > from && (!latest || row.seq > latest.seq) ? row : latest, undefined)
      const state = newest?.state === 'unknown' && active.some(row => row.state === 'gap' && row.end > from)
        ? 'gap' : newest?.state ?? 'unknown'
      return { from, to: edges[i+1]!, state }
    })
    const periods: { from: number; to: number }[] = []
    for (const segment of segments) {
      if (segment.state !== 'gap') continue
      const previous = periods.at(-1)
      if (previous?.to === segment.from) previous.to = segment.to
      else periods.push({ from: segment.from, to: segment.to })
    }
    const strip = Array.from({ length: 48 }, (_, i) => {
      const from = start + i * 30 * minute
      const to = from + 30 * minute
      const states = segments.filter(segment => segment.from < to && segment.to > from).map(segment => segment.state)
      const state: Coverage = states.includes('gap') ? 'gap' : states.includes('unknown') ? 'unknown'
        : states.includes('recovered') ? 'recovered' : 'checked'
      return { from, to, state }
    })
    return { strip, gaps: periods.length, periods }
  }
  private access(accounts: CollectionAccounts, roots: string[], source?: CollectionSource, jenkinsScopes?: string[]) {
    this.verifiedScopes.clear()
    const args: SQLInputValue[] = []
    const clauses = COLLECTION_SOURCES.flatMap(name => {
      const account = accounts[name]
      if (account === undefined || (source && source !== name)) return []
      args.push(name, account)
      if (name === 'jenkins' && jenkinsScopes !== undefined) {
        args.push(JSON.stringify(jenkinsScopes))
        return ['(source=? AND account=? AND scope IN (SELECT value FROM json_each(?)))']
      }
      return ['(source=? AND account=?)']
    })
    return { filter: clauses.length ? `(${clauses.join(' OR ')}) AND (source!='codex' OR collection_within(scope,?))` : '0',
      args: clauses.length ? [...args, JSON.stringify(roots)] : args }
  }
  codexThreads(account: string, principal: string, roots: string[], from: number, to: number) {
    const { filter,args } = this.access({codex:account},roots,'codex')
    return this.store.db.prepare(`SELECT scope,value ->> '$.group' thread,max(at) at FROM collection_record
      WHERE ${filter} AND value ->> '$.detail.principal'=? AND at>=? AND at<? AND thread IS NOT NULL
      GROUP BY scope,thread ORDER BY at DESC LIMIT 100`).all(...args,principal,from,to)
      .map(row => ({workspace:String(row.scope),threadId:String(row.thread),at:Number(row.at)}))
  }
  /** Exact versions for assessment. Reuse the same account and workspace predicate as the change feed. */
  assessmentRows(source: 'codex' | 'dingtalk', account: string, principal: string, roots: string[], seqs: number[]) {
    const { filter, args } = this.access({ [source]: account }, roots, source)
    const rows = this.store.db.prepare(`SELECT seq,scope,added,value FROM collection_record
      WHERE seq IN (SELECT value FROM json_each(?)) AND ${filter}
      ${source === 'codex' ? "AND value ->> '$.detail.principal'=?" : ''} ORDER BY seq`)
      .all(JSON.stringify(seqs), ...args, ...(source === 'codex' ? [principal] : []))
    return rows.map(row => ({ seq: Number(row.seq), scope: String(row.scope), added: Number(row.added),
      record: JSON.parse(String(row.value)) as CollectedRecord }))
  }
  /** Turn origin may support its opening input, never subsequent replies or a later clean revision alone. */
  firstOperatorInput(account: string, scope: string, record: CollectedRecord) {
    const { turn, nativeId, rolloutIdentity, principal } = record.detail ?? {}
    if (!record.group || !turn || !nativeId || !rolloutIdentity || !principal || record.work) return false
    const db = this.store.db
    if (db.prepare(`SELECT 1 FROM codex_ticket_binding WHERE value ->> '$.threadId'=? AND value ->> '$.workspace'=?`)
      .get(record.group, scope)) return false
    return composerOpening(db, account, scope, record)
  }
  /** task_complete can repeat a response_item. Match only inside the same verified rollout and turn. */
  hasAssistantBody(account: string, record: CollectedRecord, seq: number) {
    const { turn, rolloutIdentity, principal } = record.detail ?? {}
    if (!record.group || !turn || !rolloutIdentity || !principal) return false
    return !!this.store.db.prepare(`SELECT 1 FROM collection_record WHERE source='codex' AND account=?
      AND value ->> '$.group'=? AND seq<? AND value ->> '$.kind'='assistant-message'
      AND value ->> '$.detail.turn'=? AND value ->> '$.detail.rolloutIdentity'=?
      AND value ->> '$.detail.principal'=? AND trim(value ->> '$.text')=? LIMIT 1`)
      .get(account, record.group, seq, String(turn), String(rolloutIdentity), String(principal), record.text?.trim() ?? '')
  }
  // Fetch the complete revision chain of just the affected turns at the same verified waterline.
  codexTurnChanges(account:string,principal:string,roots:string[],workspace:string,thread:string,turns:string[],through:number) {
    const {filter,args}=this.access({codex:account},roots,'codex')
    return this.store.db.prepare(`SELECT seq,scope,added,recovered,value FROM collection_record INDEXED BY collection_codex_turn
      WHERE source='codex' AND ${filter} AND scope=? AND value->>'$.detail.principal'=? AND value->>'$.group'=?
        AND value->>'$.detail.turn' IN (SELECT value FROM json_each(?)) AND seq<=? ORDER BY seq`)
      .all(...args,workspace,principal,thread,JSON.stringify(turns),through)
      .map(row=>({seq:Number(row.seq),scope:String(row.scope),added:Number(row.added),recovered:!!row.recovered,record:JSON.parse(String(row.value)) as CollectedRecord}))
  }
  codexChanges(account: string, principal: string, roots: string[], after: number, through: number, limit: number, thread?: string) {
    const { filter, args } = this.access({ codex: account }, roots, 'codex')
    const rows = this.store.db.prepare(`SELECT seq,scope,added,recovered,value FROM collection_record
      WHERE ${filter} AND value ->> '$.detail.principal'=? AND seq>? AND seq<=?
      ${thread === undefined ? '' : "AND value ->> '$.group'=?"} ORDER BY seq LIMIT ?`)
      .all(...args, principal, after, through, ...(thread === undefined ? [] : [thread]), limit + 1)
    const items = rows.slice(0,limit).map(row => ({ seq: Number(row.seq), scope: String(row.scope), added: Number(row.added),
      recovered: !!row.recovered, record: JSON.parse(String(row.value)) as CollectedRecord }))
    const more = rows.length > limit
    return { items, more, next: more ? items.at(-1)!.seq : through }
  }
  dingTalkPage(accounts: CollectionAccounts, group: string | undefined, after: number, through: number, limit: number, latestOnly = false) {
    const { filter, args } = this.access(accounts, [], 'dingtalk')
    const rows = this.store.db.prepare(`SELECT seq,id,added,recovered,value,
      (SELECT min(first.seq) FROM collection_record first WHERE first.source=collection_record.source
       AND first.account=collection_record.account AND first.id=collection_record.id) AS firstSeq
      FROM collection_record
      WHERE ${filter} ${group === undefined ? '' : "AND value ->> '$.group'=?"} AND seq>? AND seq<=?
      ${latestOnly ? 'AND seq=(SELECT max(newer.seq) FROM collection_record newer WHERE newer.source=collection_record.source AND newer.account=collection_record.account AND newer.id=collection_record.id AND newer.seq<=?)' : ''}
      ORDER BY seq LIMIT ?`)
      .all(...args, ...(group === undefined ? [] : [group]), after, through, ...(latestOnly ? [through] : []), limit + 1)
    const items = rows.slice(0, limit).map(row => {
      let record: CollectedRecord | undefined
      try { record = JSON.parse(String(row.value)) as CollectedRecord } catch { /* Keep the sequence. */ }
      return { seq: Number(row.seq), firstSeq: Number(row.firstSeq), id: String(row.id), added: Number(row.added), recovered: !!row.recovered, record }
    })
    const more = rows.length > limit
    return { items, more, through: more ? items.at(-1)!.seq : through }
  }
  dingTalkVersionStats(accounts: CollectionAccounts, from: number) {
    const { filter,args }=this.access(accounts,[],'dingtalk')
    return this.store.db.prepare(`SELECT value ->> '$.group' AS group_id,count(DISTINCT id) AS messages,count(*) AS versions
      FROM collection_record WHERE ${filter} AND added>=? GROUP BY group_id`).all(...args,from)
  }
  dingTalkBacklog(accounts: CollectionAccounts, group: string, after: number) {
    const { filter, args } = this.access(accounts, [], 'dingtalk')
    const row = this.store.db.prepare(`SELECT count(*) AS count,min(added) AS oldest FROM collection_record
      WHERE ${filter} AND value ->> '$.group'=? AND seq>?`).get(...args, group, after)
    return { count: Number(row?.count ?? 0), oldest: row?.oldest == null ? undefined : Number(row.oldest) }
  }
  latestCodexInsert(account: string, roots: string[]) {
    const { filter, args } = this.access({ codex: account }, roots, 'codex')
    const row = this.store.db.prepare(`SELECT added FROM collection_record WHERE ${filter} ORDER BY seq DESC LIMIT 1`).get(...args)
    return row ? Number(row.added) : undefined
  }
  counts(source: CollectionSource, account: string, roots: string[], from: number, jenkinsScopes?: string[]) {
    const { filter, args } = this.access({ [source]: account }, roots, source, jenkinsScopes)
    const buckets = this.store.db.prepare(`SELECT min(47, CAST((added-?)/? AS INTEGER)) AS bucket,
      count(DISTINCT id) AS count, count(DISTINCT CASE WHEN recovered=1 THEN id END) AS recovered
      FROM collection_record WHERE ${filter} AND added>=? AND added<=?
      AND seq=(SELECT min(first.seq) FROM collection_record first WHERE first.source=collection_record.source
        AND first.account=collection_record.account AND first.id=collection_record.id)
      GROUP BY bucket`).all(from, 30 * minute, ...args, from, from + day) as { bucket: number; count: number; recovered: number }[]
    const volume = Array<number>(48).fill(0)
    for (const bucket of buckets) volume[bucket.bucket] = bucket.count
    return { count: buckets.reduce((sum, row) => sum + row.count, 0),
      recovered: buckets.reduce((sum, row) => sum + row.recovered, 0), volume }
  }
  records(accounts: Partial<Record<CollectionSource, string>>, roots: string[], query: CollectionFilter, jenkinsScopes?: string[]) {
    const { filter, args } = this.access(accounts, roots, query.source, jenkinsScopes)
    const clauses = [filter]
    const fields = { group: "value ->> '$.group' =", work: "value ->> '$.work' =", build: "value ->> '$.build' =",
      instance: "value ->> '$.detail.instance' =", sourceEnvironment: "value ->> '$.detail.sourceEnvironment' =", from: 'at >=', to: 'at <', after: 'seq >' }
    for (const field of Object.keys(fields) as (keyof typeof fields)[]) {
      if (query[field] === undefined) continue
      clauses.push(`${fields[field]} ?`)
      args.push(query[field])
    }
    if (query.after === undefined) clauses.push(`seq=(SELECT max(newer.seq) FROM collection_record newer
      WHERE newer.source=collection_record.source AND newer.account=collection_record.account AND newer.id=collection_record.id)`)
    const rows = this.store.db.prepare(`SELECT seq,source,account,added,recovered,value FROM collection_record WHERE ${clauses.join(' AND ')}
      ORDER BY ${query.after === undefined ? 'at DESC, seq DESC' : 'seq'} LIMIT ? OFFSET ?`).all(...args, query.limit + 1, query.offset)
    const items = rows.slice(0, query.limit).map(row => {
      const record = { ...JSON.parse(String(row.value)) as CollectedRecord, seq: Number(row.seq),
        source: row.source as CollectionSource, added: Number(row.added), recovered: !!row.recovered }
      return { ...record, ...(query.normalized ? { normalized: normalize(record, String(row.account)) } : {}) }
    })
    const unsupported = query.normalized ? Number(this.store.db.prepare(`SELECT count(*) AS total FROM collection_record
      WHERE ${clauses.join(' AND ')} AND NOT coalesce(${recognizedSQL},0)`).get(...args)?.total) : undefined
    return { items, more: rows.length > query.limit,
      ...(query.after !== undefined && { nextAfter: items.at(-1)?.seq ?? query.after }),
      ...(unsupported === undefined ? {} : { unsupported }) }
  }
  waterline() {
    return Number(this.store.db.prepare('SELECT coalesce(max(seq),0) AS seq FROM collection_record').get()?.seq)
  }
  deniedWorkspaces(account: string, roots: string[]) {
    this.verifiedScopes.clear()
    return this.store.db.prepare(`SELECT scope FROM (SELECT DISTINCT scope FROM collection_record WHERE source='codex' AND account=?)
      WHERE NOT collection_within(scope,?) ORDER BY scope`).all(account, JSON.stringify(roots)).map(row => String(row.scope))
  }
  messageRows(accounts: CollectionAccounts, roots: string[], query: MessageFilter, through: number,
    position?: MessagePosition, after?: number) {
    const { filter, args } = this.access(accounts, roots, query.source)
    const clauses = [filter, messagesSQL, "json_type(value,'$.group')='text' AND length(value ->> '$.group') > 0", 'seq <= ?']
    args.push(through)
    if (query.conversationId !== undefined) {
      clauses.push("value ->> '$.group' = ?")
      args.push(query.conversationId)
    }
    if (query.replyTo !== undefined) {
      clauses.push("source='dingtalk' AND coalesce(value ->> '$.detail.quoteConflict',0)=0 AND collection_reply(value ->> '$.group',value ->> '$.detail.quote') = ?")
      args.push(query.replyTo)
    }
    if (query.from !== undefined) { clauses.push(`${messageTime} >= ?`); args.push(query.from) }
    if (query.to !== undefined) { clauses.push(`${messageTime} < ?`); args.push(query.to) }
    if (after === undefined) {
      clauses.push(`seq=(SELECT max(version.seq) FROM collection_record version WHERE version.source=collection_record.source
        AND version.account=collection_record.account AND version.id=collection_record.id AND version.seq <= ?)`)
      args.push(through)
      if (position) {
        clauses.push(`(${messageTime}, seq) < (?, ?)`)
        args.push(position.time, position.seq)
      }
    } else {
      clauses.push('seq > ?')
      args.push(after)
    }
    // A historical Codex version must still have the same workspace as the current version.
    clauses.push(`(source!='codex' OR scope=(SELECT current.scope FROM collection_record current WHERE current.source=collection_record.source
      AND current.account=collection_record.account AND current.id=collection_record.id ORDER BY current.seq DESC LIMIT 1))`)
    const rows = this.store.db.prepare(`SELECT seq,source,account,added,value,${messageTime} AS sortTime FROM collection_record
      WHERE ${clauses.join(' AND ')} ORDER BY ${after === undefined ? 'sortTime DESC, seq DESC' : 'seq ASC'} LIMIT ?`).all(...args, query.limit + 1)
    const items = rows.slice(0, query.limit).flatMap(row => {
      const item = normalize({ ...JSON.parse(String(row.value)) as CollectedRecord,
        source: row.source as CollectionSource, seq: Number(row.seq), added: Number(row.added) }, String(row.account))
      return item?.kind === 'message' ? [item] : []
    })
    const last = rows[Math.min(query.limit, rows.length) - 1]
    return { items, more: rows.length > query.limit, position: last ? { seq: Number(last.seq), time: Number(last.sortTime) } : undefined }
  }
  logs(accounts: Partial<Record<CollectionSource, string>>, source: CollectionSource | undefined, offset: number, limit: number) {
    const args: SQLInputValue[] = []
    const conditions = COLLECTION_SOURCES.flatMap(name => {
      if (accounts[name] === undefined || (source && source !== name)) return []
      args.push(name, accounts[name]!)
      return ['(source=? AND account=?)']
    }).join(' OR ') || '0'
    const total = Number(this.store.db.prepare(`SELECT count(*) AS count FROM collection_log WHERE ${conditions}`).get(...args)?.count)
    const items = this.store.db.prepare(`SELECT seq, source, at, kind, detail FROM collection_log WHERE ${conditions}
      ORDER BY seq DESC LIMIT ? OFFSET ?`).all(...args, limit, offset) as unknown as
      { seq: number; source: CollectionSource; at: number; kind: string; detail: string }[]
    return { items, total }
  }
}

/** Recheck every recorded revision. This proves only the opening message, never dispatch authority. */
export function composerOpening(db: Store['db'], account: string, scope: string, record: CollectedRecord) {
  const { turn, nativeId, rolloutIdentity, principal } = record.detail ?? {}
  if (record.kind !== 'user-message' || !record.group || !turn || !record.id || !rolloutIdentity || !principal || record.work) return false
  const rows = db.prepare(`SELECT value FROM collection_record WHERE source='codex' AND account=?
    AND value ->> '$.group'=? AND value ->> '$.detail.turn'=? AND scope=? ORDER BY seq`)
    .all(account, record.group, String(turn), scope)
  let start: string | undefined
  let found = false
  for (const row of rows) {
    const item = JSON.parse(String(row.value)) as CollectedRecord
    const d = item.detail
    if (item.work || d?.rolloutIdentity !== rolloutIdentity || d.principal !== principal) return false
    if (item.kind === 'turn-started' || item.id === record.id) {
      if (item.partial || d.origin !== 'operator' || d.initiatedBy !== 'operator' || d.identityConflict ||
        d.conflict || d.quoteConflict || d.sentBy || item.at > record.at) return false
      if (item.kind === 'turn-started') {
        if (start && start !== item.id) return false
        start = item.id
      } else {
        if (!start || d.nativeId !== nativeId || item.text !== record.text || item.at !== record.at) return false
        found = true
      }
    } else if (!found || (item.kind === 'user-message' && (item.at <= record.at || (nativeId && d.nativeId === nativeId)))) return false
  }
  return found
}
