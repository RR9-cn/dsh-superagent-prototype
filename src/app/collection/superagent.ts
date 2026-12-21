import type { CollectionStore } from './store.ts'

interface Projection {
  table: string
  kind: string
  id: string
  at?: string
  work?: string
  group?: string
  detail: Record<string, string>
  each?: string
  where?: string
  oldWhere?: string
}
const projections: Projection[] = [
  { table: 'disposition', kind: 'trigger-disposition', id: 'r.id', at: 'r.value ->> \'$.at\'',
    detail: { trigger: 'r.id', filtered: "json_type(r.value,'$.filtered') IS NOT NULL", recordedOnly: "r.value ->> '$.recordedOnly'",
      decision: "r.value ->> '$.decisionId'", reached: "r.value -> '$.fanout'", requeued: "r.value ->> '$.requeued'" } },
  { table: 'kv', kind: 'attribution', id: 'r.key', at: "r.value ->> '$.at'", work: "r.value ->> '$.workId'",
    group: "r.value ->> '$.chat'", where: "r.key GLOB 'attribution:*'", detail: { via: "r.value ->> '$.via'" } },
  { table: 'kv', kind: 'follow-decision', id: "json_array(r.key,j.value ->> '$.at',j.value ->> '$.through')",
    at: "j.value ->> '$.at'", work: "substr(r.key,length('work-followup:')+1)", group: "j.value ->> '$.chat'",
    where: "r.key GLOB 'work-followup:*'", each: '$.decisions',
    detail: { action: "j.value ->> '$.decision.kind'", through: "j.value ->> '$.through'" } },
  { table: 'kv', kind: 'work-step', id: "r.value ->> '$.id'", work: "r.value ->> '$.workId'",
    group: "r.value ->> '$.chat.threadId'", at: "coalesce(r.value ->> '$.settledAt',r.value ->> '$.proposedAt')",
    where: "r.key GLOB 'work-step:*'", detail: { state: "r.value ->> '$.state'", due: "r.value ->> '$.dueAt'" } },
  { table: 'ticket', kind: 'ticket', id: 'r.id', work: 'r.id', at: "r.value ->> '$.updatedAt'",
    detail: { trigger: "r.value ->> '$.origin.triggerId'", outcome: "r.value ->> '$.ended.outcome'", executor: "r.value ->> '$.assignments[#-1].target.provider'" } },
  { table: 'ticket', kind: 'assignment', id: "json_array(r.id,j.value ->> '$.id')", work: 'r.id',
    at: "coalesce(j.value ->> '$.endedAt',j.value ->> '$.startedAt',j.value ->> '$.createdAt')", each: '$.assignments',
    detail: { state: "j.value ->> '$.state'", assignment: "j.value ->> '$.id'", deliveredAt: "j.value ->> '$.deliveredAt'" } },
  { table: 'ticket', kind: 'input-delivery-failure', id: "json_array(r.id,r.value ->> '$.delivery.at')", work: 'r.id',
    at: "r.value ->> '$.delivery.at'", where: "r.value ->> '$.delivery.at' IS NOT NULL", detail: {} },
  { table: 'ticket', kind: 'report', id: "json_array(r.id,j.value ->> '$.id',j.value ->> '$.report.at')", work: 'r.id',
    at: "j.value ->> '$.report.at'", each: '$.assignments', where: "j.value ->> '$.report.state' IS NOT NULL",
    detail: { assignment: "j.value ->> '$.id'", state: "j.value ->> '$.report.state'", origin: "j.value ->> '$.report.origin'" } },
  { table: 'codex_ticket_binding', kind: 'codex-dispatch', id: 'r.ticket', work: 'r.ticket', group: "r.value ->> '$.threadId'",
    detail: { state: "r.value ->> '$.state'", turn: "r.value ->> '$.turnId'", sending: "r.value ->> '$.current.id'",
      acceptanceTurn: "r.value ->> '$.acceptanceTurn'", acceptanceChecked: "r.value ->> '$.reviewChecked'" } },
  { table: 'effect', kind: 'attempt-failed', id: "json_array(r.kind,r.key,r.seq,r.generation,r.attempts)",
    where: "r.attempts > 0 AND r.kind IN ('reply','dingtalk-notify','dingtalk-say','codex-executor','codex-acceptance')",
    work: "coalesce(r.value ->> '$.ticketId',r.value ->> '$.workId')",
    detail: { action: 'r.kind', reference: 'r.key', attempt: 'r.attempts', next: 'r.due' } },
  { table: 'outbox', kind: 'outbox', id: 'r.id', work: "r.value ->> '$.ticketId'",
    detail: { state: "r.value ->> '$.status'", reason: "r.value ->> '$.dropped.reason'" } },
  { table: 'outbox', kind: 'outbox-withdrawn', id: 'r.id', work: "r.value ->> '$.ticketId'",
    oldWhere: "r.value ->> '$.status' = 'pending'", detail: {} },
  { table: 'kv', kind: 'dingtalk-send', id: 'r.key', group: "r.value ->> '$.conversationId'",
    where: "r.key GLOB 'dingtalk-notice-receipt:*'", detail: { state: "r.value ->> '$.state'", message: "r.value ->> '$.messageId'" } },
  { table: 'kv', kind: 'dingtalk-receipt', id: 'r.key', work: "coalesce(nullif(r.value ->> '$.ticketId',''),r.value ->> '$.workId')",
    at: "r.value ->> '$.at'", group: "r.value ->> '$.conversationId'", where: "r.key GLOB 'dingtalk-notice:*'",
    detail: { message: "substr(r.key,length('dingtalk-notice:')+1)" } },
]

export const superAgentKinds = projections.map(projection => projection.kind)

function statement(p: Projection, alias: string | undefined) {
  const now = "CAST(unixepoch('subsec') * 1000 AS INTEGER)"
  const at = p.at ? `CAST(unixepoch(${p.at},'subsec') * 1000 AS INTEGER)` : 'NULL'
  const kind = `'${p.kind}'`
  const id = `json_array(${kind},${p.id})`
  const fields = { ...p.detail, timeBasis: `CASE WHEN ${at} IS NULL THEN 'observed' END` }
  const detail = Object.entries(fields).flatMap(([field, value]) => [`'${field}'`, value]).join(',')
  // Keep the original time null when the source lacks it. Use observation time only for ordering.
  const value = `json_object('id',${id},'kind',${kind},'at',coalesce(${at},${now}),
    'work',${p.work ?? 'NULL'},'group',${p.group ?? 'NULL'},'detail',json_object(${detail}))`
  const same = p.at ? ` AND json_extract(last.value,'$.at') = coalesce(${at},last.at)` : ''
  const from = `${p.table} r`
  // SQLite trigger statements cannot select NEW.*. Supply only the known columns instead.
  const cols = p.table === 'kv' ? 'key' : p.table === 'codex_ticket_binding' ? 'ticket' : 'id'
  const columns = p.table === 'effect' ? 'kind,key,seq,generation,attempts,due,value' : `${cols},value`
  const incoming = columns.split(',').map(column => `${alias}.${column} AS ${column}`).join(',')
  return `INSERT INTO collection_record(source,account,id,at,added,recovered,scope,value)
    SELECT 'superagent','local',${id},coalesce(${at},${now}),${now},${alias ? '0' : '1'},'',${value}
    FROM ${alias ? `(SELECT ${incoming}) r` : from}
    ${p.each ? `JOIN json_each(r.value,'${p.each}') j` : ''}
    WHERE ${p.id} IS NOT NULL AND (${p.oldWhere ?? p.where ?? '1'})
      AND NOT EXISTS (SELECT 1 FROM collection_record last
        WHERE last.seq=(SELECT max(seq) FROM collection_record
          WHERE source='superagent' AND account='local' AND id=${id})
        AND json_extract(last.value,'$.detail')=json_extract(${value},'$.detail')
        AND json_extract(last.value,'$.work') IS ${p.work ?? 'NULL'}
        AND json_extract(last.value,'$.group') IS ${p.group ?? 'NULL'}${same})`
}

/** Projects selected journal references in the transaction that changes the underlying domain state. */
export class SuperAgentCollection {
  readonly account = 'local'
  constructor(private journal: CollectionStore) {
    journal.store.atomic(() => {
      const exists = journal.cursor<boolean>('superagent-projected-v1')
      for (const p of projections) {
        if (!exists && !p.oldWhere) journal.store.db.exec(statement(p, undefined))
        for (const event of p.oldWhere ? ['DELETE'] : ['INSERT','UPDATE']) {
          journal.store.db.exec(`CREATE TEMP TRIGGER collection_${p.kind.replaceAll('-', '_')}_${event.toLowerCase()}
            AFTER ${event} ON main.${p.table} BEGIN ${statement(p, p.oldWhere ? 'OLD' : 'NEW')}; END`)
        }
      }
      journal.save('superagent-projected-v1', true)
    })
  }
  enabled() { return true }
  check() {
    const result = this.journal.store.db.prepare("SELECT count(*) AS total FROM temp.sqlite_schema WHERE type='trigger' AND name GLOB 'collection_*'").get()
    if (Number(result?.total) !== projections.length * 2 - 1) throw new Error('The local journal observers are incomplete')
    return 'SQLite journal observers installed'
  }
}
