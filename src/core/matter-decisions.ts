import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Ticket } from './model.ts'

export function enqueueFact(db: DatabaseSync, matter: string, id: string, ref: object, due: number) {
  db.prepare('INSERT INTO matter_event(id,matter,value,due) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING')
    .run(id,matter,JSON.stringify(ref),due)
}

export function queueDispatch(db: DatabaseSync, ticket: Ticket, decision: string, kind: string, operation:string=randomUUID(), deferredInput?:{id:string;at:string}) {
  const assignment = ticket.assignments.at(-1)
  if (!assignment || assignment.state==='ended' || !ticket.matterId || !assignment.target || !ticket.mandate.grant)
    throw new Error('缺少有效派工或授权')
  db.prepare(`INSERT INTO matter_dispatch(id,matter,ticket,assignment,state,at,decision,kind,batch,target)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(operation,ticket.matterId,ticket.id,assignment.id,deferredInput ? 'queued' : 'pending',deferredInput?.at ?? ticket.updatedAt,
      decision,kind,JSON.stringify(deferredInput ? [deferredInput.id] : ticket.undelivered),JSON.stringify(assignment.target))
  return operation
}


// Unsent plans (including legacy unparented held supplements) are evidence, not execution results.
export function latestExecution(db: DatabaseSync, ticket: string, assignment: string) {
  return db.prepare(`SELECT id,state,turn FROM matter_dispatch WHERE ticket=? AND assignment=?
    AND parent_dispatch IS NULL AND turn IS NOT NULL ORDER BY rowid DESC LIMIT 1`).get(ticket,assignment)
}

/** A receipt may only advance the operation that was actually sent. */
export function recordReceipt(db:DatabaseSync,id:string,ticket:string,assignment:string,turn:string,status:string){
  const state=status==='inProgress'?'running':status
  if(!turn || !['running','completed','failed','aborted','interrupted','cancelled'].includes(state))return false
  return !!db.prepare(`UPDATE matter_dispatch SET state=?,turn=? WHERE id=? AND ticket=? AND assignment=?
    AND parent_dispatch IS NULL AND state IN ('unknown','running') AND (turn IS NULL OR turn=?)`).run(state,turn,id,ticket,assignment,turn).changes
}
