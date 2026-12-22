import {workerStatus} from './worker-inbox.ts'
import { enqueueFact } from '../core/matter-decisions.ts'
import { key, ticketStage, type Ticket } from '../core/index.ts'
import type { ThreadTurn } from '../executor/codex-thread-log.ts'

import { redactSecrets } from '../infra/text.ts'
import { family } from '../kv.ts'
import type { Matter } from './matter-memory.ts'


import type { Store } from './store.ts'

const item = family<Matter>('matter:')
const activity = family<{question:string;until:number}>('matter-active:')
export function recordActivity(store:Store,ticket:Ticket,until:number) {
  if (!ticket.attention || needsApproval(ticket)) return
  store.set(activity(ticket.id),{question:ticket.attention.id,until})
}
const alternative = family<{question:string; at:string; reason:string;next?:string}>('alternative:')
export function needsApproval(ticket:Ticket) {
  return ticket.attention?.requiresApproval===true
}
export const turnVersion = (turn:ThreadTurn) => turn.revision ?? key(turn.id,turn.status,turn.final ?? '',JSON.stringify(turn.items))
export function following(store: Pick<Store,'get'>, ticket: Ticket) {
  const held = store.get(alternative(ticket.id))
  if (needsApproval(ticket)) return false
  const active=store.get(activity(ticket.id))
  return !ticket.delivery && (!!held && held.question===ticket.attention?.id ||
    !!active && active.question===ticket.attention?.id && active.until>Date.now())
}

export function operatorWorking(store: Pick<Store,'get'>,ticket?:Ticket) {
  if(!ticket?.attention || needsApproval(ticket) || ticket.delivery)return false
  const active=store.get(activity(ticket.id))
  return !!active && active.question===ticket.attention.id && active.until>Date.now()
}

// An operator may have answered in Codex before a stored matter summary was refreshed.
export function nextForMatter(store: Pick<Store,'get'> & Partial<Pick<Store,'db'|'matterMode'>>, matter:Matter, ticket?:Ticket) {
  if(!ticket?.attention){
    const row=ticket && store.matterMode && store.db?.prepare(
      "SELECT state,reason FROM matter_dispatch WHERE ticket=? AND (state!='delivered' OR parent_dispatch IN (SELECT id FROM matter_dispatch WHERE state='running')) ORDER BY state='unknown' DESC, (state='pending' AND reason IS NOT NULL) DESC, rowid DESC LIMIT 1").get(ticket.id)
    if(row && row.state==='queued')return '补充材料已排队，我会核对原执行和投递回执。'
    if(row && (row.state==='delivered'||row.state==='running')&&row.reason)return String(row.reason)
    if(row && row.state==='unknown')return '投递结果未知，我会核对原回执。'
    if(row && (row.state==='held'||row.state==='pending') && row.reason)return String(row.reason)
    if(store.db&&store.matterMode&&!matter.closed&&!matter.paused){
      const status=workerStatus({db:store.db},matter.id)
      if(status)return status
    }
    return matter.blocker || matter.next
  }
  if(!following(store,ticket))return ticket.attention.question
  if(operatorWorking(store,ticket))return '你正在 Codex 里推进，我会留意结果。'
  return store.get(alternative(ticket.id))?.next || '我会留意会话里的新进展，暂时不用补答。'
}

// A bound chat supplies candidates, not attribution. Do not mutate the matter
// or interpret its pending question until a review has selected specific turns.
export function operatorCandidates(turns: ThreadTurn[], turnId: string, sentAt: number) {
  const dispatch = turns.find(turn => turn.id === turnId)
  const boundary = Math.max(sentAt,dispatch?.endedAt ?? dispatch?.startedAt ?? 0)
  return turns.filter(turn => turn.by === 'operator' && turn.startedAt > boundary && turn.status !== 'aborted')
}

export function returnEvidence(store: Store, ticket: Ticket, at: string, progress: string, next: string,
  reason: string, wait?: boolean) {
  if (!ticket.matterId) return
  const name = item(ticket.matterId)
  const matter = store.get(name)
  if (!matter || matter.closed || at < matter.at) return
  if (ticket.attention && wait !== undefined) {
    if (wait) store.set(alternative(ticket.id), { question:ticket.attention.id, at, reason,next:next||progress })
    else store.delete(alternative(ticket.id))
  }
  // A reviewed result may update factual progress. Only the matter Worker changes commitments and the plan.
  store.set(name,{...matter,at,progress:progress || matter.progress,reason})
  enqueueFact(store.db,matter.id,key(ticket.id,at,reason,progress),{
    kind:'follow_up',matter:matter.id,ticket:ticket.id,assignment:ticket.assignments.at(-1)?.id,progress,reason,suggestedNext:next,at,question:ticket.attention,version:key(ticket.id,at,reason,progress)
  },Date.parse(at))
}

export function observeTurn(store: Store, ticket: Ticket, thread: string, turn: ThreadTurn, reviewed = false) {
  if (!reviewed || !ticket.matterId || turn.by !== 'operator') return
  const at = turn.endedAt ?? turn.startedAt
  const version = turnVersion(turn)
  store.atomic(() => {
    const current = store.tickets.get(ticket.id)
    if (!current?.matterId || current.ended) return
    const inserted = store.db.prepare('INSERT OR IGNORE INTO matter_turn VALUES(?,?,?,?,?,?)')
      .run(current.matterId,current.id,turn.id,version,at,turn.status)
    if (!inserted.changes || turn.status !== 'completed') return
    const progress = redactSecrets(turn.final ?? '').slice(0,500)
    if (reviewed && progress) returnEvidence(store,current,new Date(at).toISOString(),progress,'',`Codex · ${thread} · ${turn.id}`)
  })
}

export function primaryTickets(store: Pick<Store,'get'>, tickets: Ticket[]) {
  const rank = (ticket:Ticket) => {
    const stage = ticketStage(ticket).stage
    const step=store.get(family<{state:string}>('work-step:')(ticket.id))
    return step?.state==='announced' ? -1 : stage === 'person' && !following(store,ticket) ? 0 : stage === 'working' ? 1 : stage === 'ended' ? 3 : 2
  }
  const selected = new Map<string,Ticket>()
  for (const ticket of tickets) {
    const id = ticket.matterId ?? ticket.id
    const prior = selected.get(id)
    if (!prior || rank(ticket)<rank(prior) || (rank(ticket)===rank(prior) && ticket.updatedAt>prior.updatedAt)) selected.set(id,ticket)
  }
  return [...selected.values()]
}
