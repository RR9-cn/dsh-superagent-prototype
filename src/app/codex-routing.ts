import type { DatabaseSync } from 'node:sqlite'
import { key } from '../core/ids.ts'
import { enqueueFact } from '../core/matter-decisions.ts'
import type { NormalizedMessage } from './collection/normalize.ts'
import type { CodexTurn } from './collection/codex-turns.ts'
import { messageFacts } from './links.ts'

type Location = { scope: string; workspace: string; thread: string; seq: number; at: number }

// Run after receipt reconciliation and Worker routing. Only gate new automatic Main
// deliveries, never a handback, retry, explicit backfill or the underlying evidence.
export function filterIndependentCodex(db: DatabaseSync, scope: string, now: number) {
  db.prepare(`UPDATE assessment_input AS i SET status='filtered',reason='Codex 仅跟进已关联会话'
    WHERE i.source='codex' AND i.status='pending'
      AND (i.historical=0 OR EXISTS (SELECT 1 FROM codex_observation WHERE input=i.id))
      AND NOT EXISTS (SELECT 1 FROM change_event e WHERE e.id=i.id)
      AND NOT EXISTS (
        SELECT 1 FROM main_watch w WHERE w.scope=? AND w.state='active'
          AND w.body->>'$.conversationRef'=topic_ref(i.source,i.scope,i.conversation)
          AND (w.body->>'$.until' IS NULL OR julianday(w.body->>'$.until')>julianday(?)))
      AND NOT EXISTS (
        SELECT 1 FROM change_event e JOIN assessment_result r ON r.input=e.id AND r.effective=1
        JOIN matter m ON m.id=r.value->>'$.target'
        WHERE e.conversation=topic_ref(i.source,i.scope,i.conversation) AND e.status!='superseded'
          AND coalesce(m.value->>'$.closed',0)=0 AND coalesce(m.value->>'$.dismissed',0)=0)
      AND NOT EXISTS (
        SELECT 1 FROM codex_observation o JOIN codex_ticket_binding b ON b.value->>'$.workspace'=o.workspace
        JOIN ticket t ON t.id=b.ticket JOIN matter m ON m.id=t.matter
        WHERE o.input=i.id AND b.value->>'$.threadId'=i.conversation
          AND coalesce(m.value->>'$.closed',0)=0 AND coalesce(m.value->>'$.dismissed',0)=0)`)
    .run(scope, new Date(now).toISOString())
}

export function subscription(db: DatabaseSync, p: Location) {
  const rows = db
    .prepare(
      `SELECT d.matter,max(d.receipt->>'$.subscription.after'<? AND d.receipt->>'$.subscription.at'<?) eligible FROM matter_dispatch d
    JOIN codex_ticket_binding b ON b.ticket=d.ticket JOIN ticket t ON t.id=d.ticket JOIN matter m ON m.id=d.matter
    WHERE d.parent_dispatch IS NULL AND d.turn IS NOT NULL AND d.state IN ('running','completed','failed','interrupted','aborted') AND d.receipt->>'$.sourceConflict' IS NULL
    AND d.target->>'$.provider'='codex' AND (d.target->>'$.threadId' IS NULL OR d.target->>'$.threadId'=?)
    AND d.assignment=t.value->>'$.assignments[#-1].id'
    AND d.receipt->>'$.subscription.scope'=? AND d.receipt->>'$.subscription.thread'=?
    AND b.value->>'$.threadId'=? AND b.value->>'$.workspace'=? AND d.target->>'$.workspace'=?
    AND coalesce(m.value->>'$.closed',0)=0 AND coalesce(m.value->>'$.dismissed',0)=0
    AND coalesce(d.receipt->>'$.subscription.retired',0)=0 GROUP BY d.matter`,
    )
    .all(p.seq, p.at, p.thread, p.scope, p.thread, p.thread, p.workspace, p.workspace)
  if (rows.length !== 1 || !rows[0]?.eligible) return
  if (
    db
      .prepare(
        `SELECT 1 FROM route_dispute r JOIN assessment_input i ON i.id=r.event
    WHERE i.scope=? AND i.conversation=? AND r.resolved IS NULL AND i.status!='superseded'`,
      )
      .get(p.scope, p.thread)
  )
    return
  return String(rows[0]!.matter)
}

export function recheckRoutes(db: DatabaseSync) {
  for (const row of db
    .prepare(
      `SELECT e.id,e.matter,e.value,i.status FROM matter_event e JOIN assessment_input i ON i.id=e.value->>'$.event'
    WHERE e.handled IS NULL AND e.value->>'$.kind'='candidate'`,
    )
    .all()) {
    const { event, location } = JSON.parse(String(row.value))
    if (row.status === 'worker' && subscription(db, location) === row.matter) continue
    db.prepare("UPDATE matter_event SET handled='rerouted' WHERE id=?").run(row.id!)
    if (row.status !== 'worker') continue
    db.prepare("UPDATE assessment_input SET status='pending',reason='订阅变化，交 Main 核对' WHERE id=?").run(event)
    db.prepare("UPDATE change_event SET status='pending' WHERE id=?").run(event)
  }
}

export function resolveRoute(db: DatabaseSync, event: string, reason: string) {
  const dispute = db
    .prepare(
      `SELECT r.*,i.scope,i.conversation,i.seq FROM route_dispute r JOIN assessment_input i ON i.id=r.event
    WHERE r.event=? AND r.resolved IS NULL AND NOT EXISTS(SELECT 1 FROM assessment_result WHERE id=r.fragment)`,
    )
    .get(event)
  if (!dispute) return
  db.prepare('UPDATE route_dispute SET resolved=? WHERE fragment=?').run(reason, dispute.fragment!)
  const owners = db
    .prepare("SELECT DISTINCT value->>'$.target' target FROM assessment_result WHERE input=? AND effective=1")
    .all(event)
  if (owners.length === 1 && owners[0]?.target === dispute.matter) return true
  db.prepare(
    `UPDATE matter_dispatch SET receipt=json_set(receipt,'$.subscription.retired',1)
    WHERE matter=? AND receipt->>'$.subscription.scope'=? AND receipt->>'$.subscription.thread'=? AND receipt->>'$.subscription.after'<?`,
  ).run(dispute.matter!, dispute.scope!, dispute.conversation!, dispute.seq!)
  return true
}

export function routeMessage(db: DatabaseSync, scope: string, id: string, m: NormalizedMessage, text: string, now: number) {
  if (!m.workspace || !m.occurredAt || m.deleted || m.issues?.includes('conflict') || (!text && !m.parts.length)) return
  const location = { scope, workspace: m.workspace, thread: m.conversationId, seq: m.seq, at: m.occurredAt }
  const mid = subscription(db, location)
  if (!mid) return
  const fragment = key('candidate', id)
  const row = db
    .prepare(
      `UPDATE assessment_input SET status='worker',reason='已直送事项 Worker'
    WHERE id=? AND historical=0 AND status='pending'
      AND NOT EXISTS(SELECT 1 FROM change_event c WHERE c.id=assessment_input.id) RETURNING version`,
    )
    .get(id)
  if (!row) return
  db.prepare(
    `INSERT INTO change_event(id,source,version,conversation,status)
    VALUES(?,'codex',?,topic_ref('codex',?,?),'worker')`,
  ).run(id, row.version!, scope, m.conversationId)
  enqueueFact(
    db,
    mid,
    fragment,
    {
      kind: 'candidate',
      fragment,
      event: id,
      version: row.version,
      location,
      ...messageFacts(m),
      text,
      attachments: m.parts.filter((p) => p.type !== 'text'),
    },
    now,
  )
}

// Only the verified terminal text may be covered. Never collapse attachments or partial messages.
export function reconcileCopies(db: DatabaseSync, now: number) {
  for (const row of db
    .prepare(
      `SELECT i.id,i.status,i.version,i.added,o.digest,d.id operation,d.state,d.ticket,r.digest result
    FROM assessment_input i JOIN codex_observation o ON o.input=i.id
    JOIN matter_dispatch d ON d.turn=i.turn_id AND d.parent_dispatch IS NULL
      AND d.receipt->>'$.subscription.scope'=i.scope AND d.receipt->>'$.subscription.thread'=i.conversation
      AND d.target->>'$.workspace'=o.workspace
    LEFT JOIN codex_result r ON r.operation=d.id AND r.ticket=d.ticket AND r.assignment=d.assignment
      AND r.thread=i.conversation AND r.turn=i.turn_id AND r.matter=d.matter
    WHERE o.digest IS NOT NULL AND o.digest=o.value->>'$.final' AND o.value->>'$.status'='completed'
      AND i.id IN (
        SELECT id FROM assessment_input WHERE source='codex' AND status IN ('pending','worker','receipt')
        UNION SELECT a.id FROM codex_result_check c CROSS JOIN assessment_input a
          WHERE a.source='codex' AND a.conversation=c.thread AND a.turn_id=c.turn AND a.status!='superseded'
      )`,
    )
    .all()) {
    if (row.result && row.result !== row.digest) {
      const conflict = db
        .prepare(
          `UPDATE matter_dispatch SET receipt=json_set(receipt,'$.resultConflict',1),
        reason='结果版本冲突，请核对原会话' WHERE id=? AND receipt->>'$.resultConflict' IS NULL RETURNING matter`,
        )
        .get(row.operation!)
      if (conflict)
        enqueueFact(
          db,
          String(conflict.matter),
          key('result-conflict', String(row.operation)),
          { kind: 'conflict', operation: row.operation },
          now,
        )
      continue
    }
    // Lease owners and unresolved handbacks must finish on their original path.
    if (
      !['pending', 'worker', 'receipt'].includes(String(row.status)) ||
      db.prepare('SELECT 1 FROM route_dispute WHERE event=? AND resolved IS NULL').get(row.id!)
    )
      continue
    if (row.state === 'completed' && row.result === row.digest) {
      if (
        db
          .prepare(
            `SELECT 1 FROM main_member m JOIN main_delivery d USING(request)
        WHERE m.event=? AND d.ended IS NULL`,
          )
          .get(row.id!) ||
        db
          .prepare('SELECT 1 FROM matter_event WHERE id=? AND lease IS NOT NULL AND handled IS NULL')
          .get(key('candidate', String(row.id)))
      )
        continue
      db.prepare("UPDATE assessment_input SET status='ignore',reason=? WHERE id=?").run(
        '工单 ' + row.ticket + ' 的回执已覆盖 ' + row.operation,
        row.id!,
      )
      db.prepare("UPDATE change_event SET status='done' WHERE id=?").run(row.id!)
      db.prepare("UPDATE matter_event SET handled='covered' WHERE id=? AND handled IS NULL").run(
        key('candidate', String(row.id)),
      )
    } else if (
      row.state === 'running' &&
      now - Number(row.added) < 60000 &&
      row.status === 'pending' &&
      !db.prepare('SELECT 1 FROM change_event WHERE id=?').get(row.id!)
    ) {
      db.prepare("UPDATE assessment_input SET status='receipt',reason='等原派工回执核对' WHERE id=?").run(row.id!)
    }
  }
  db.exec('DELETE FROM codex_result_check')
  db.prepare(
    `UPDATE assessment_input SET status='pending',reason='未核实原回执，交 Main 核对'
    WHERE source='codex' AND status='receipt' AND added<=?`,
  ).run(now - 60000)
}

export function indexInput(db: DatabaseSync, id: string, m: NormalizedMessage) {
  if (!m.workspace) return
  const digest =
    m.role === 'assistant' && !m.partial && !m.deleted && m.parts.length === 1 && m.parts[0]?.type === 'text'
      ? key(m.parts[0].text)
      : null
  db.prepare('INSERT OR IGNORE INTO codex_observation VALUES(?,?,?,?,?,NULL)').run(
    id,
    m.workspace,
    m.role ?? null,
    +(!m.partial && (m.sentBy === 'operator' || !!m.firstOperatorInput)),
    digest,
  )
}

export function observeInputs(
  db: DatabaseSync,
  scope: string,
  thread: string,
  workspace: string,
  turns: CodexTurn[],
  now: number,
  affected: string[],
) {
  const byId = new Map(turns.map((t) => [t.id, t]))
  for (const row of db
    .prepare(
      `SELECT i.id,i.ref,i.turn_id,i.historical,o.value,o.role,o.trusted FROM assessment_input i JOIN codex_observation o ON o.input=i.id
    WHERE i.scope=? AND i.conversation=? AND o.workspace=? AND i.status!='superseded'
      AND i.turn_id IN (SELECT value FROM json_each(?))`,
    )
    .all(scope, thread, workspace, JSON.stringify(affected))) {
    const turn = byId.get(String(row.turn_id))
    const input = turn?.inputs.find((x) => x.id === row.ref)
    const gaps = turn?.gaps.slice() ?? ['missing-turn']
    if (row.role === 'user' && (!input || input.untrusted || !row.trusted)) gaps.push('unverified-input')
    const status =
      turn?.status === 'conflict' ? 'conflict' : gaps.some((g) => g !== 'missing-final') ? 'unknown' : turn?.status
    const value = JSON.stringify({
      status,
      gaps,
      origin: turn?.origin,
      started: turn?.startedAt,
      ended: turn?.endedAt,
      final: turn?.final && (row.role !== 'assistant' || row.ref === turn.finalRef) ? key(turn.final) : undefined,
      position: input ? turn?.inputs.indexOf(input) : undefined,
    })
    if (value === row.value) continue
    if (row.role === 'assistant' && turn && turn.finalRef === row.ref)
      db.prepare('INSERT OR IGNORE INTO codex_result_check VALUES(?,?)').run(thread, turn.id)
    db.prepare('UPDATE codex_observation SET value=? WHERE input=?').run(value, row.id!)
    if (!row.value || row.historical || (status === 'completed' && turn?.final)) continue
    for (const f of db
      .prepare(
        `SELECT id,value->>'$.target' mid FROM assessment_result WHERE input=? AND effective=1 AND value->>'$.target' IS NOT NULL`,
      )
      .all(row.id!))
      enqueueFact(
        db,
        String(f.mid),
        key('turn', scope, thread, String(f.id), value),
        { kind: 'turn', fragment: f.id, thread, turn: row.turn_id, status, gaps },
        now,
      )
  }
}
