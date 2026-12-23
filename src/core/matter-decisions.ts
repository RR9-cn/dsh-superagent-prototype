import { key } from './ids.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Ticket } from './model.ts'

// One current MainInbox owns a database. The owner schedules its kick after
// the outer transaction commits. Duplicate inserts have no side effects.
const consumers = new WeakMap<DatabaseSync, () => void>()
export function onMatterFact(db: DatabaseSync, afterInsert: () => void) {
  consumers.set(db, afterInsert)
}

export function enqueueFact(db: DatabaseSync, matter: string, id: string, ref: object, due: number) {
  const inserted = db.prepare('INSERT INTO matter_event(id,matter,value,due) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING').run(
    id,
    matter,
    JSON.stringify(ref),
    due,
  )
  if (inserted.changes) consumers.get(db)?.()
}

export function queueDispatch(
  db: DatabaseSync,
  ticket: Ticket,
  decision: string,
  kind: string,
  operation: string = randomUUID(),
  deferredInput?: { id: string; at: string },
) {
  const assignment = ticket.assignments.at(-1)
  if (!assignment || assignment.state === 'ended' || !ticket.matterId || !assignment.target || !ticket.mandate.grant)
    throw new Error('缺少有效派工或授权')
  db.prepare(
    `INSERT INTO matter_dispatch(id,matter,ticket,assignment,state,at,decision,kind,batch,target)
    VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    operation,
    ticket.matterId,
    ticket.id,
    assignment.id,
    deferredInput ? 'queued' : 'pending',
    deferredInput?.at ?? ticket.updatedAt,
    decision,
    kind,
    JSON.stringify(deferredInput ? [deferredInput.id] : ticket.undelivered),
    JSON.stringify(assignment.target),
  )
  db.prepare('UPDATE matter_dispatch SET execution_version=? WHERE id=?').run(
    executionVersion(db, ticket.matterId, ticket.id),
    operation,
  )
  return operation
}

// Unsent plans (including legacy unparented held supplements) are evidence, not execution results.
export function latestExecution(db: DatabaseSync, ticket: string, assignment: string) {
  return ticketExecution(db, ticket, assignment).primary
}

/** A receipt may only advance the operation that was actually sent. */
export function recordReceipt(
  db: DatabaseSync,
  id: string,
  ticket: string,
  assignment: string,
  turn: string,
  status: string,
) {
  const state = status === 'inProgress' ? 'running' : status
  if (!turn || !['running', 'completed', 'failed', 'aborted', 'interrupted', 'cancelled'].includes(state)) return false
  return !!db
    .prepare(
      `UPDATE matter_dispatch SET state=?,turn=? WHERE id=? AND ticket=? AND assignment=?
    AND parent_dispatch IS NULL AND state IN ('unknown','running') AND (turn IS NULL OR turn=?)`,
    )
    .run(state, turn, id, ticket, assignment, turn).changes
}

// Live execution and isolated replay retain the same immutable delivery version.
export function recordResult(db: DatabaseSync, operation: string, matter: string, ticketId: string,
  assignment: string, threadId: string, turn: string, final: string) {
  const digest=key(final)
  const prior=db.prepare('SELECT * FROM codex_result WHERE operation=? OR (thread=? AND turn=?)').get(operation,threadId,turn)
  if(!prior)db.prepare('INSERT INTO codex_result VALUES(?,?,?,?,?,?,?)')
    .run(operation,matter,ticketId,assignment,threadId,turn,digest)
  else if(prior.digest!==digest || prior.operation!==operation || prior.matter!==matter || prior.ticket!==ticketId || prior.assignment!==assignment || prior.thread!==threadId || prior.turn!==turn){
    db.prepare("UPDATE matter_dispatch SET receipt=json_set(coalesce(receipt,'{}'),'$.resultConflict',1),reason='结果版本冲突，请核对原会话' WHERE id=?").run(operation)
    enqueueFact(db,matter,key(operation,digest),{kind:'conflict',operation,digest},0)
  }
}

/** The view contains references only. Body reads must recheck scope and fragment boundaries. */
export function directExecution(db: DatabaseSync, matter: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='assessment_result'").get()) return []
  return db
    .prepare(
      `WITH links AS (
    SELECT id fragment,input,0 candidate FROM assessment_result r WHERE effective=1 AND value->>'$.target'=?
      AND NOT EXISTS (SELECT 1 FROM route_dispute WHERE fragment=r.id AND resolved IS NULL)
    UNION SELECT id,value->>'$.event',1 FROM matter_event WHERE matter=? AND handled IS NULL AND value->>'$.kind'='candidate' AND NOT EXISTS(SELECT 1 FROM assessment_result r WHERE r.id=matter_event.id))
    SELECT l.*,i.scope,i.version,i.conversation,i.turn_id,i.seq,i.added,o.workspace,o.role,o.value,o.trusted
    FROM links l JOIN assessment_input i ON i.id=l.input LEFT JOIN codex_observation o ON o.input=i.id
    WHERE i.source='codex' AND i.status!='superseded' AND i.historical=0 ORDER BY i.seq,l.fragment`,
    )
    .all(matter, matter)
    .map((r) => {
      const observation = JSON.parse(String(r.value ?? '{}'))
      return {
        fragment: String(r.fragment),
        event: String(r.input),
        candidate: !!r.candidate,
        scope: String(r.scope),
        version: String(r.version),
        thread: String(r.conversation),
        turn: String(r.turn_id ?? ''),
        workspace: String(r.workspace ?? ''),
        role: String(r.role ?? 'unknown'),
        at: Number(r.added),
        trusted: !!r.trusted,
        status: String(observation.status ?? 'unknown'),
        gaps: observation.gaps as string[] | undefined,
        position: observation.position as number | undefined,
        final: observation.final as string | undefined,
        ended: observation.ended as number | undefined,
      }
    })
}

export function ticketExecution(db: DatabaseSync, ticket: string, assignment: string) {
  const history = db
    .prepare(
      `SELECT d.id,d.assignment,d.kind,d.state,d.reason,d.turn,d.at,d.batch,d.parent_dispatch parent,
    coalesce(d.receipt->>'$.subscription.thread',d.receipt->>'$.threadId',r.thread,d.target->>'$.threadId') thread,
    r.digest result,d.receipt->>'$.resultConflict' conflict,m.value->'$.plan.evidence' evidence FROM matter_dispatch d
    JOIN matter_decision m ON m.id=d.decision LEFT JOIN codex_result r ON r.operation=d.id
    WHERE d.ticket=? ORDER BY d.rowid`,
    )
    .all(ticket)
  const primary =
    history.findLast(
      (r) =>
        r.assignment === assignment &&
        !r.parent &&
        r.state !== 'queued' &&
        (r.turn || ['pending', 'unknown', 'running'].includes(String(r.state))),
    ) ?? history.findLast((r) => r.assignment === assignment && !r.parent && r.state !== 'queued')
  const additions = history.filter(
    (r) => r.parent || r.state === 'queued' || (!r.turn && r.state === 'held' && r !== primary),
  )
  const decisions = db.prepare('SELECT * FROM result_decision WHERE ticket=? ORDER BY rowid').all(ticket)
  return { primary, additions, history, decisions }
}

// Keep the proposal's user-input boundary through countdown, retry and restart.
// A later decision may consume the input, but cannot retroactively authorize an old plan.
export function dispatchInputVersion(db: DatabaseSync, matter: string) {
  const goal = db
    .prepare("SELECT value->>'$.title' title,value->>'$.background' background FROM matter WHERE id=?")
    .get(matter)
  const latest = db
    .prepare(
      `SELECT id FROM matter_event WHERE matter=? AND (
    value->>'$.operatorAction' IS NOT NULL OR value->>'$.kind' IN ('correction','withdrawn','confirmed','supplement')
    OR (value->>'$.kind' IN ('attach','correct') AND coalesce(value->>'$.role','')!='assistant'))
    ORDER BY rowid DESC LIMIT 1`,
    )
    .get(matter)
  return key(JSON.stringify(goal), String(latest?.id ?? ''))
}

// Bind only external changes. The outbox, polling cursors and the Worker's own writes are not new evidence.
export function executionVersion(db: DatabaseSync, matter: string, ticket?: string) {
  return key(
    JSON.stringify(
      directExecution(db, matter)
        .filter((x) => !ticket || x.role !== 'assistant')
        .map(({ candidate, ...facts }) => facts),
    ),
    JSON.stringify(
      db
        .prepare(
          `SELECT d.id,d.turn,d.state,r.digest,d.receipt->>'$.resultConflict' conflict FROM matter_dispatch d
      LEFT JOIN codex_result r ON r.operation=d.id WHERE d.matter=? AND (? IS NULL OR d.ticket=?) AND d.parent_dispatch IS NULL
      AND d.turn IS NOT NULL AND d.state IN ('completed','failed','interrupted','cancelled','aborted') ORDER BY d.id`,
        )
        .all(matter, ticket ?? null, ticket ?? null),
    ),
  )
}
export function executionCurrent(db: DatabaseSync, id: string) {
  const row = db.prepare(`SELECT d.matter,d.ticket,d.execution_version,m.value->>'$.inputVersion' inputVersion
    FROM matter_dispatch d JOIN matter_decision m ON m.id=d.decision WHERE d.id=?`).get(id)
  return !!row && (!row.inputVersion || row.inputVersion === dispatchInputVersion(db,String(row.matter))) &&
    row.execution_version === executionVersion(db, String(row.matter), String(row.ticket))
}
