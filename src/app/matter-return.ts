import { key, ticketStage, type Ticket } from '../core/index.ts'
import type { ThreadTurn } from '../executor/codex-thread-log.ts'
import { checkRequestedTest, acceptanceEvidence } from '../executor/codex-acceptance.ts'
import { redactSecrets } from '../infra/text.ts'
import { family } from '../kv.ts'
import type { Matter } from './matter-memory.ts'
import type { AcceptanceDecision } from '../executor/codex-acceptance.ts'
import type { FollowRecord } from './work-followup.ts'
import type { Store } from './store.ts'

const item = family<Matter>('matter:')
const activity = family<{question:string;until:number}>('matter-active:')
export function recordActivity(store:Store,ticket:Ticket,until:number) {
  if (!ticket.attention || needsApproval(ticket)) return
  store.set(activity(ticket.id),{question:ticket.attention.id,until})
}
const alternative = family<{question:string; at:string; reason:string}>('alternative:')
export function needsApproval(ticket:Ticket) {
  return /授权|批准|审批|确认执行|允许|发布|合并|上线|权限|approve|permission/i.test(ticket.attention?.question ?? '')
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
export function nextForMatter(store: Pick<Store,'get'>, matter:Matter, ticket?:Ticket) {
  if(!ticket?.attention)return matter.next
  if(!following(store,ticket))return ticket.attention.question
  if(operatorWorking(store,ticket))return '你正在 Codex 里推进，我会留意结果。'
  if(matter.next===ticket.attention.question || matter.reason?.startsWith('Codex ·') && /请提供|请补充|需要你/.test(matter.next))
    return '我会留意会话里的新进展，暂时不用补答。'
  return matter.next
}

// A shared thread is a candidate, never proof. Match a concrete task phrase,
// a stable identifier or the exact test command requested for this ticket.
const switched = /(?:另一个|另外|别的|其他)(?:.{0,4})(?:项目|需求|事项|任务|问题)|无关|先不做|不用处理|换个话题|先放一放/

export function related(turn: ThreadTurn, ticket: Pick<Ticket,'id'|'title'|'attention'>, request: string) {
  if (turn.by !== 'operator' || !turn.text) return false
  const target = [ticket.title, request, ticket.attention?.question].join(' ').toLowerCase()
  const text = turn.text.toLowerCase()
  if (switched.test(text)) return false
  if (text.split(/[^a-z0-9_-]+/).includes(ticket.id.toLowerCase())) return true
  const command = request.match(/\x60([^\x60]+)\x60/)?.[1]
  if (command && (text.includes(command.toLowerCase()) || turn.items.some(raw =>
    typeof raw === 'object' && raw && 'command' in raw && raw.command === command))) return true
  const ids = text.match(/\b(?:[a-z]+-\d{3,}|\d{6,}|[a-f0-9]{12,})\b/g) ?? []
  if (ids.some(id => target.includes(id))) return true
  const substantive = (s:string) => s.replace(/请提供|继续检查|继续处理|帮我看看|可以先|一下|请帮忙|是否需要|这个问题|怎么处理|需要确认|请确认/g,' ')
  const goal = substantive(target)
  return Array.from(substantive(text).matchAll(/(?=([\p{Script=Han}]{4}))/gu), m => m[1]!)
    .some(term => goal.includes(term))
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
    if (wait) store.set(alternative(ticket.id), { question:ticket.attention.id, at, reason })
    else store.delete(alternative(ticket.id))
  }
  store.set(name,{...matter,at,progress:progress || matter.progress,next:next || (wait && !needsApproval(ticket) ? progress || '我会继续留意新进展，暂时不用补答。' :
    wait===false && ticket.attention ? ticket.attention.question : matter.next),reason,action:'wait'})
}

export function observeTurn(store: Store, ticket: Ticket, thread: string, turn: ThreadTurn, reviewed = false) {
  if (!ticket.matterId || turn.by !== 'operator') return
  const at = turn.endedAt ?? turn.startedAt
  const version = turnVersion(turn)
  store.atomic(() => {
    const current = store.tickets.get(ticket.id)
    if (!current?.matterId || current.ended) return
    const inserted = store.db.prepare('INSERT OR IGNORE INTO matter_turn VALUES(?,?,?,?,?,?)')
      .run(current.matterId,current.id,turn.id,version,at,turn.status)
    if (!inserted.changes || turn.status !== 'completed') return
    const progress = redactSecrets(turn.final ?? '').slice(0,500)
    if (reviewed) {
      if (progress) returnEvidence(store,current,new Date(at).toISOString(),progress,'',`Codex · ${thread} · ${turn.id}`)
      return
    }
    const text = [turn.text,progress].join(' ')
    const blocked = /唯一阻塞|只能等|无法取得|拿不到|必须提供/.test(text)
    const waiting = /(?:等|待).{0,18}(?:补充|提供|回复|确认|原片)|可以先|暂不需要/.test(text)
    returnEvidence(store,current,new Date(at).toISOString(),progress,'',`Codex · ${thread} · ${turn.id}`,
      blocked ? false : waiting ? true : undefined)
  })
}

const followRecord = family<FollowRecord>('work-followup:')

// Capture the exact goal and supplementary messages before the asynchronous review.
export function reviewContext(store: Store, ticket: Ticket) {
  if (!store.matterMode || !ticket.matterId) return
  const matter = store.get(item(ticket.matterId))
  if (!matter || matter.closed || matter.paused) return
  const follow = store.get(followRecord(ticket.id))
  const supplements = follow?.decisions.flatMap(d => d.evidence.map(e => redactSecrets(e.text).slice(0,500))).slice(-12)
  return {
    version: key(JSON.stringify(ticket),JSON.stringify(matter),JSON.stringify(follow)),
    goal: redactSecrets(matter.title), background: redactSecrets(matter.background), progress:redactSecrets(matter.progress),
    question: ticket.attention && redactSecrets(ticket.attention.question), supplements,
    notes: matter.entries?.map(e => redactSecrets(e.versions[0].text)).slice(0,12),
  }
}

export function reconcileOperator(store: Store, ticket: Ticket, thread: string, turn: string, decision: AcceptanceDecision) {
  const assessment = decision.reassessment
  if (!assessment || !ticket.matterId || !store.matterMode || needsApproval(ticket)) return
  const name = item(ticket.matterId)
  const matter = store.get(name)
  if (!matter || matter.closed || matter.paused) return
  const at = new Date().toISOString()
  if (assessment.kind === 'question_obsolete' && !ticket.ended && ticket.attention && decision.outcome !== 'pass') {
    returnEvidence(store,ticket,at,decision.reason.slice(0,500),assessment.next || '我会留意后续进展，暂时不用补答。',
      'Codex · ' + thread + ' · ' + turn,true)
    return
  }
  // A ticket pass only covers a whole matter when it is the sole, same-scope ticket.
  if (assessment.kind !== 'goal_met' || decision.outcome !== 'pass' || ticket.ended?.outcome !== 'completed'
      || matter.ticketId || matter.title !== ticket.title || ticket.mandate.scope !== matter.title
      || matter.entries?.some(e => e.type === 'question' && !e.versions[0].resolution)
      || store.db.prepare('SELECT 1 FROM ticket WHERE matter=? AND id<>?').get(matter.id,ticket.id)) return
  const closed = {source:'Codex' as const,group:thread,reference:turn,at}
  store.set(name,{...matter,at,closed,progress:decision.reason.slice(0,500),next:'',action:'none',reason:'已核对工单验收证据和事项目标',
    sources:[{...closed,content:''},...matter.sources].slice(0,16)})
}

export function returnIndependent(store:Store, snapshot:Matter, thread:string, turn:ThreadTurn) {
  if (turn.status !== 'completed' || !related(turn,snapshot,snapshot.next)) return false
  const at = new Date(turn.endedAt ?? turn.startedAt).toISOString()
  const name = item(snapshot.id)
  return store.atomic(()=>{
    const current = store.get(name)
    if (!current || current.closed || current.ticketId || current.at > at || current.title !== snapshot.title) return false
    const source = key('codex',thread,turn.id)
    const version = key(turn.final ?? '',JSON.stringify(turn.items))
    if (!store.db.prepare('INSERT OR IGNORE INTO matter_evidence VALUES (?,?,?,?,?)')
      .run(snapshot.id,source,version,'关联的人工轮次',at).changes) return false
    const result = checkRequestedTest({requests:[{id:current.id,text:current.title}],
      result:turn.final ?? '',evidence:acceptanceEvidence(turn.items)})
    const ref = {source:'Codex' as const,group:thread,reference:turn.id,at}
    const progress = result?.reason || redactSecrets(turn.final ?? '').slice(0,500) || current.progress
    const complete = result?.outcome === 'pass' && !current.entries?.some(e=>e.type==='question'&&!e.versions[0].resolution)
    store.set(name,{...current,at,progress,sources:[{...ref,content:''},...current.sources].slice(0,16),
      ...(complete ? {closed:ref,action:'none' as const,next:''} : {})})
    return true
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
