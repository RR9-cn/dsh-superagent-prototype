import {directExecution,ticketExecution} from '../../core/matter-decisions.ts'
import {currentWorker, workerHistory} from '../worker-inbox.ts'
/**
 * Work views: every Ticket and every matter not started as a Ticket in one list, grouped by whom it waits on, and one piece
 * of work's course: the DingTalk messages that belong to it with what DSH did with each, its follow-up judgments, its step,
 * its Codex reports and the turns of its Codex chats, in time order.
 */
import { imageMarker, safeBody, type ImageReading } from '../dingtalk-image.ts'
import { primaryTickets, following,nextForMatter,operatorWorking } from '../matter-return.ts'
import { matterProtocol } from '../matter-schema.ts'
import { canRetry, key, ticketStage, type Ticket, type WorkerReport } from '../../core/index.ts'
import type { ThreadTurn } from '../../executor/codex-thread-log.ts'
import { dingTalkMeta } from '../../sources/dingtalk.ts'
import { attribution, workChats } from '../attribution.ts'
import { operatorChat } from '../dingtalk-notify.ts'
import { MatterMemory, type Matter } from '../matter-memory.ts'
import type { Store } from '../store.ts'
import { workFollowup, type FollowDecision } from '../work-followup.ts'
import { WORK_GROUPS, type WorkGroup } from '../api.ts'
import { currentStep, stepQuote, workStep, type WorkStep } from '../work-steps.ts'
import { page, snapshot, type ActorView, type ViewHost } from './records.ts'
import { preview } from './text.ts'
import { ticketRow } from './tickets.ts'

type Group = Exclude<WorkGroup, 'active'>
const ENDED_SHOWN = 200
const TURNS_SHOWN = 30

function stepView(step: WorkStep | undefined) {
  return step ? { id: step.id, ...(step.preference?{preference:step.preference}:{}), ...(step.workId ? {target:step.workId} : {}), text: preview(step.step, 200), quote: stepQuote(step), dueAt: step.dueAt,
    ...(step.chat ? { chat: step.chat.title } : {}) } : undefined
}
/** A Ticket waits on a person, works, waits between turns or ended; a step counting down always needs the operator. */
function ticketAction(ticket: Ticket) {
  const stage = ticketStage(ticket)
  return 'action' in stage ? stage.action : undefined
}
function ticketGroup(store: Store, ticket: Ticket): Group {
  if (currentStep(store, ticket.id)) return 'you'
  if (following(store,ticket)) return 'waiting'
  const { stage } = ticketStage(ticket)
  return stage === 'person' ? 'you' : stage === 'working' ? 'working' : stage === 'idle' ? 'waiting' : 'done'
}
/** A matter the operator can move is watched, one waiting on someone or something waits, and one settled is done. */
function matterGroup(store: Store, matter: Matter): Group {
  if (currentStep(store, matter.id)) return 'you'
  if (matter.closed || matter.dismissed) return 'done'
  if(store.matterMode && store.db.prepare('SELECT 1 FROM matter_event WHERE matter=? AND handled IS NULL AND due<=?').get(matter.id,Date.now()))return 'waiting'
  return matter.action==='none'?'done':matter.action === 'act' ? 'watch' : 'waiting'
}

export function workList(host: ViewHost, group: WorkGroup, offset: number, limit: number, q='', todayOnly=false, denied=new Set<string>(), tracking?:string, feed=false) {
  const view = snapshot(host)
  const { store } = view
  const memory = new MatterMemory(store)
  const ended = store.tickets.list().filter(ticket => ticket.ended).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, ENDED_SHOWN)
  const notes = memory.list(true).filter(m=>!denied.has(m.id) && !(m.dismissed && !m.closed && !m.sources.length))
  const binding=store.db.prepare("SELECT json_extract(value, '$.threadId') AS thread FROM codex_ticket_binding WHERE ticket = ?")
  const open=store.tickets.open()
  const primary=new Map(primaryTickets(store,open).map(t=>[t.matterId,t]))
  const tickets = primaryTickets(store,[...open,...ended].filter(t=>!t.matterId)).map(ticket => ({ group: ticketGroup(store, ticket), at: ticket.updatedAt,
    row: { kind: 'ticket' as const, id: ticket.id, ticket: ticketRow(view, ticket),
      ...(step => step ? { step } : {})(stepView(currentStep(store, ticket.id))) } }))
  const latestClosed = new Map<string, Ticket>()
  for (const ticket of ended) if (ticket.matterId && !latestClosed.has(ticket.matterId)) latestClosed.set(ticket.matterId, ticket)
  const byId=new Map(notes.map(m=>[m.id,m]))
  const matters = notes.map(matter => {
    const main=primary.get(matter.id)
    const finished = main ? undefined : latestClosed.get(matter.id)
    const at=main && main.updatedAt>matter.at ? main.updatedAt : matter.at
    const people = [...new Set(matter.sources.flatMap(source => source.sender ? [source.sender] : []))]
    return { group: main ? ticketGroup(store,main) : matterGroup(store, matter), at,
      row: { kind: 'matter' as const, id: matter.id, title: matter.title, at, action: matter.action,
        ...(store.matterMode ? {progress:matter.progress,
          ...(finished ? { lastExecution: { outcome: finished.ended?.outcome, summary: finished.assignments.at(-1)?.report?.summary } } : {}),
          recordOnly:!main && !matter.closed && matter.tracking==='record',mine:operatorWorking(store,main),stopped:!matter.closed && !main && matter.tracking!=='record' && matterGroup(store,matter)==="done", source:matter.sources[0]?.source??main?.mandate.actor.source,
          primary:main ? {id:main.id,updatedAt:main.updatedAt,action:following(store,main)?undefined:ticketAction(main),summary:main.assignments.at(-1)?.report?.summary,
            threadId:binding.get(main.id)?.thread as string|undefined}:undefined,paused:!!matter.paused,ticketCount:store.tickets.list().filter(t=>t.matterId===matter.id).length}:{}),
        next: !main && matter.tracking==='record' ? '' : preview(nextForMatter(store,matter,main) || matter.progress, 160), messages: matter.sources.length, people: people.length,
        chats: (store.get(workChats(matter.id)) ?? []).map(chat => chat.title ?? '关联会话'),
        ...(step => step ? { step } : {})(stepView(currentStep(store, main?.id ?? matter.id))) } }
  })
  const all = [...tickets, ...matters].sort((a, b) => b.at.localeCompare(a.at))
  const counts = Object.fromEntries(WORK_GROUPS.map(name => [name, all.filter(item => name === 'active' ? item.group !== 'done'
    : item.group === name).length])) as Record<WorkGroup, number>
  const midnight=new Date().setHours(0,0,0,0)
  const completed=new Set(notes.filter(m=>m.closed).map(m=>m.id))
  const seen=new Set<string>()
  const activity:{id:string;title:string;at:string;source:string;text:string}[]=[]
  if(feed && store.matterMode){

    for(const row of store.db.prepare("SELECT matter,value FROM matter_change WHERE json_extract(value,'$.at')>=? ORDER BY rowid DESC").iterate(new Date(midnight).toISOString())){
      const owner=byId.get(String(row.matter))
      if(!owner)continue
      const m=JSON.parse(String(row.value)) as Matter
      const source=m.reason?.startsWith('Codex ·')?'Codex':m.sources.find(s=>s.at===m.at)?.source??'事项'
      const fingerprint=JSON.stringify([m.id,m.at,m.progress])
      if(seen.has(fingerprint))continue
      seen.add(fingerprint)
      activity.push({id:m.id,title:owner.title,at:m.at,source,text:preview(m.reason==='操作者补充'?m.entries?.at(-1)?.versions[0]?.text||m.progress:
        m.reason==='暂停自动跟进'||m.reason==='恢复自动跟进'?m.reason:m.progress,180)})
    }
    for(const ticket of [...open,...ended]){
      const owner=ticket.matterId && byId.get(ticket.matterId)
      if(!owner)continue
      for(const {report} of ticket.assignments)if(report && Date.parse(report.at)>=midnight)
        activity.push({id:owner.id,title:owner.title,at:report.at,source:'Codex',text:preview(report.summary,180)})
    }
    activity.sort((a,b)=>b.at.localeCompare(a.at))
  }
  const today=all.filter(item=>item.group==='done' && Date.parse(item.at)>=midnight && item.row.kind==='matter' && completed.has(item.row.id)).length
  const term=q.trim().toLowerCase()
  const shown=all.filter(({row,at,group:g})=>{
    if(todayOnly && (Date.parse(at)<midnight||!completed.has(row.id)))return false
    if(term){
      const fields=row.kind==='ticket'?[row.ticket.title]:[row.title,row.progress,row.next,row.source,...row.chats,
        ...byId.get(row.id)!.sources.flatMap(s=>[s.source==='DingTalk'?'钉钉':s.source,s.content,s.group,s.sender])]
      if(!fields.join(' ').toLowerCase().includes(term))return false
    }
    if(store.matterMode)switch(tracking){
      case 'mine':return row.kind==='matter'&&row.mine
      case 'all':return true
      case 'record':return row.kind==='matter' && row.recordOnly
      case '1':return g==='waiting'||g==='watch'
      case 'rest':return g!=='you'&&g!=='done'
      case 'completed':return g==='done'&&completed.has(row.id)
      case 'stopped':return g==='done'&&!completed.has(row.id)&&byId.get(row.id)?.tracking!=='record'
    }
    return group==='active'?g!=='done':g===group
  })
  // Within a group, what needs the operator comes first, then newest first.
  const result = page(shown.sort((a, b) => Number(b.group === 'you') - Number(a.group === 'you')), offset, limit)
  return { ...(store.matterMode ? {version:matterProtocol,today,activity,record:matters.filter(item=>item.row.recordOnly).length,mine:matters.filter(item=>item.row.mine).length,completed:all.filter(item=>item.group==="done"&&completed.has(item.row.id)).length} : {}), ...result, items: result.items.map(item => ({ ...item.row, group: item.group })), counts }
}
export type WorkListView = ReturnType<typeof workList>

/**
 * What DSH did with a message at intake: its Decision, and the work attribution placed it in. An ignore that kept the message
 * with a matter, or with the work attribution found, is `filed` rather than ignored.
 */
function intakeOf(store: Store, triggerId: string) {
  const decisionId = store.triggers.disposition(triggerId)?.decisionId
  const decision = decisionId ? store.decisions.get(decisionId) : undefined
  const placed = store.get(attribution(triggerId))
  const reason = typeof decision?.reason === 'string' ? decision.reason : undefined
  const kind = decision?.kind === 'ignore' && (placed || typeof decision.audit?.matter === 'string') ? 'filed' as const : decision?.kind
  return decision || placed ? { ...(kind ? { decision: kind, ...(reason ? { reason: preview(reason, 240) } : {}) } : {}),
    ...(placed ? { via: placed.via } : {}) } : undefined
}

type Provenance = { conversationName?: string; senderName?: string; direct?: boolean; imageStatus?: ImageReading['status'] | 'pending' }
type LinkedSource = Provenance & { source: string; imageReference?:string; group: string; reference: string; at: string; senderId?: string }
export type WorkEvent = { at: string } & (
  | Provenance & { kind: 'message'; id: string; actor: ActorView; operator: boolean; text: string; intake?: ReturnType<typeof intakeOf>
      origin?: { conversationId: string; messageId: string; senderId: string } }
  | { kind: 'turn'; chat: string; by: string; status: string; asked?: string; replied?: string }
  | { kind: 'followup'; decision: FollowDecision['kind']; reason?: string; step?: string; cited: number }
  | { kind: 'step'; text: string; state: WorkStep['state']; why?: string; settledAt?: string }
  | { kind: 'report'; state: WorkerReport['state']; summary: string })

/** The Codex chats a piece of work is pushed in: DSH's own chat for a Ticket and the operator's chats it picked up. */
export function chatsOf(store: Store, workId: string): { threadId: string; workspace: string; title: string; owner: 'dsh' | 'operator'; at?:string }[] {
  const children = store.matterMode && !store.tickets.get(workId) ? store.tickets.list().filter(t=>t.matterId===workId) : []
  const row = store.db.prepare("SELECT json_extract(value, '$.workspace') AS workspace, json_extract(value, '$.threadId') AS thread FROM codex_ticket_binding WHERE ticket = ?")
    .get(workId) as { workspace?: unknown; thread?: unknown } | undefined
  const bound = typeof row?.workspace === 'string' && typeof row.thread === 'string'
    ? [{ threadId: row.thread, workspace: row.workspace, title: store.tickets.get(workId)?.title ?? row.thread.slice(0, 8), owner: 'dsh' as const, at:store.tickets.get(workId)?.createdAt }] : []
  const picked = (store.get(workChats(workId)) ?? []).filter(chat => !bound.some(item => item.threadId === chat.threadId))
    .map(chat => ({ threadId: chat.threadId, workspace: chat.workspace, title: chat.title ?? '关联会话', owner: 'operator' as const, at:chat.at }))
  const linked=children.flatMap(child=>chatsOf(store,child.id))
  return [...new Map([...bound,...picked,...linked].map(chat=>[chat.threadId,chat])).values()]
}

function executionTimeline(store:Store,matter:Matter,children:Ticket[]){
  type Entry={id:string;at:string;thread:string;turn:string;kind:string;state:string;text:string;proof?:string;reason?:string}
  const rows:Entry[]=[]
  for(const x of directExecution(store.db,matter.id)){
    if(x.candidate)continue
    const source=matter.sources.find(s=>s.evidence===x.fragment)
    rows.push({id:x.fragment,thread:x.thread,turn:x.turn,at:source?.at??new Date(x.at).toISOString(),
      kind:x.role==='assistant'?'Codex 回复':x.trusted?'你在 Codex 推进':'Codex 输入待核对',
      state:x.status,text:preview(source?.content??'',300),proof:x.fragment,
      reason:x.gaps?.length?'记录不完整，请核对原会话':undefined})
  }
  for(const t of children){
    const {history,decisions}=ticketExecution(store.db,t.id,t.assignments.at(-1)?.id??'')
    const binding=store.db.prepare("SELECT value->>'$.threadId' thread FROM codex_ticket_binding WHERE ticket=?").get(t.id)
    for(const op of history){
      const assignment=t.assignments.find(a=>a.id===op.assignment)
      const report=assignment?.report
      const latest=history.findLast(r=>r.assignment===op.assignment && !r.parent && r.turn)===op
      rows.push({id:String(op.id),thread:String(op.thread??(assignment===t.assignments.at(-1)?binding?.thread:'')??''),turn:String(op.turn??''),
        at:String(op.at),kind:op.parent||op.kind==='supply'?'追加材料':op.turn && !['unknown','pending','queued','held'].includes(String(op.state))?'已委托 Codex':'派工请求',state:String(op.state),
        text:t.title,proof:String(op.result??op.id),reason:op.reason?.toString()})
      if(latest && report)rows.push({id:'report'+op.id,thread:rows.at(-1)!.thread,turn:String(op.turn),at:report.at,kind:'工单报告',
        state:report.state,text:preview(report.summary,400),proof:String(op.result??op.id)})
    }
    if(t.ended?.outcome==='stopped') rows.push({id:'stop'+t.id,at:t.ended.at,thread:String(binding?.thread??''),turn:'',
      kind:t.ended.by==='worker'?'事项助手停止工单':t.ended.by==='human'?'人工停止工单':'执行器停止工单',
      state:'stopped',text:t.title,reason:t.ended.reason})
    for(const d of decisions){
      const external=store.db.prepare("SELECT * FROM external_result WHERE ticket=? AND decision=?").get(t.id,d.decision!)
      const origin=history.findLast(r=>r.assignment===d.assignment && r.turn && !r.parent)
      rows.push({id:String(d.decision)+t.id,at:String(d.at),thread:String(external?.thread??origin?.thread??binding?.thread??''),
        turn:String(external?.turn??origin?.turn??''),kind:external?'本人接管后验收':'工单验收',state:String(d.outcome),
        text:String(d.reason),proof:String(external?.version??origin?.result??d.version)})
    }
  }
  return rows.sort((a,b)=>a.at.localeCompare(b.at))
}

/** One piece of work with its course, newest last; `turns` are the latest turns of each of its Codex chats. */
export function workDetail(host: ViewHost, id: string, turns: Record<string, readonly ThreadTurn[]> = {}) {
  const view = snapshot(host)
  const { store } = view
  const ticket = store.tickets.get(id)
  const matter = ticket ? undefined : new MatterMemory(store).list(true).find(item => item.id === id)
  if (!ticket && !matter) return undefined
  const { operator } = operatorChat(store)
  const messages = new Set<string>(ticket ? [ticket.origin.triggerId, ...ticket.origin.triggerIds,
    ...ticket.inputs.flatMap(input => input.kind === 'trigger' ? [input.triggerId] : [])]
    : matter!.sources.flatMap(source => source.triggerId ? [source.triggerId] : source.source === 'DingTalk' ? [key('dingtalk', source.group, source.reference)] : []))
  for (const name of store.keys(attribution)) {
    if (store.get(name)?.workId === id || store.get(name)?.ticketId === id) messages.add(name.slice(attribution.prefix.length))
  }
  if (matter && store.matterMode) {
    for (const row of store.db.prepare('SELECT DISTINCT source FROM matter_evidence WHERE matter=?').iterate(id)) {
      if (store.triggers.get(String(row.source))?.source==='dingtalk') messages.add(String(row.source))
    }
  }
  const record = store.get(workFollowup(id))
  const readings = new Map<string,ImageReading['status']>()
  for (const entry of record?.decisions ?? []) for (const item of entry.evidence) {
    if (item.image) readings.set(item.id,item.image.status)
    if (!store.matterMode || store.get(attribution(item.id))?.workId===id || entry.decision.evidence_ids?.includes(item.id)) messages.add(item.id)
  }
  const events: WorkEvent[] = []
  for (const triggerId of messages) {
    const trigger = store.triggers.get(triggerId)
    if (!trigger) continue
    const placement = store.get(attribution(triggerId))
    if (store.matterMode && placement && placement.workId!==id && placement.ticketId!==id &&
        placement.workId!==(ticket?.matterId ?? '') && store.tickets.get(placement.workId)?.matterId!==id) continue
    const intake = intakeOf(store, triggerId)
    const meta = dingTalkMeta(trigger.meta)
    const actor=view.actor(trigger.actor,trigger.human)
    events.push({ kind: 'message', at: trigger.at, id: trigger.id, actor,
      ...(meta ? { origin: { conversationId: meta.conversationId, messageId: meta.messageId, senderId: meta.senderId } } : {}),
      ...(meta && {direct:trigger.addressed==='direct',senderName:actor.name?.zh}),
      ...(imageMarker(trigger.text) && { imageStatus:readings.get(triggerId) ?? 'pending' }),
      operator: !!operator && trigger.actor.id === operator, text: preview(safeBody(trigger.text), 600), ...(intake ? { intake } : {}) })
  }
  for (const entry of record?.decisions ?? []) {
    events.push({ kind: 'followup', at: entry.at, decision: entry.decision.kind, cited: entry.decision.evidence_ids?.length ?? 0,
      ...(entry.decision.reason ? { reason: preview(entry.decision.reason, 300) } : {}),
      ...(entry.decision.step ? { step: preview(entry.decision.step, 300) } : {}) })
  }
  const step = store.get(workStep(id))
  if (step) events.push({ kind: 'step', at: step.proposedAt, text: preview(step.step, 300), state: step.state,
    ...(step.why ? { why: step.why } : {}), ...(step.settledAt ? { settledAt: step.settledAt } : {}) })
  for (const assignment of ticket?.assignments ?? []) {
    if (assignment.report) events.push({ kind: 'report', at: assignment.report.at, state: assignment.report.state, summary: preview(assignment.report.summary, 600) })
  }
  const chats = chatsOf(store, id)
  for (const chat of store.matterMode && matter ? [] : chats) {
    for (const turn of (turns[chat.threadId] ?? []).slice(-TURNS_SHOWN)) {
      events.push({ kind: 'turn', at: new Date(turn.startedAt).toISOString(), chat: chat.title, by: turn.by, status: turn.status,
        ...(turn.text ? { asked: preview(turn.text, 400) } : {}), ...(turn.final ? { replied: preview(turn.final, 600) } : {}) })
    }
  }
  const children=store.matterMode && matter ? store.tickets.list().filter(t=>t.matterId===matter.id) : []
  for(const child of children) {
    for(const event of workDetail(host,child.id)?.events ?? []) {
      if(event.kind==='message') {
        const prior=events.find(e=>e.kind==='message' && e.id===event.id)
        if(prior?.kind==='message') {
          if(event.imageStatus && event.imageStatus!=='pending') prior.imageStatus=event.imageStatus
          continue
        }
      }
      events.push(event)
    }
  }
  events.sort((a, b) => a.at.localeCompare(b.at))
  const owner = ticket?.matterId ?? matter?.id
  const aggregate = store.matterMode ? matter : undefined
  const linked = new Map<string,LinkedSource>()
  for (const {source,group,at,reference,sender} of aggregate?.sources ?? []) {
    const name=key(source,group)
    if (!linked.has(name)) linked.set(name,{source,group,at,reference,senderId:sender})
  }
  for (const event of events) {
    if (event.kind!=='message' || !event.origin) continue
    const {conversationId:group,messageId:reference,senderId}=event.origin
    const name=key('DingTalk',group)
    const source=linked.get(name) ?? {source:'DingTalk',group,reference,at:event.at,senderId}
    if (source.reference===reference) Object.assign(source,{senderId,direct:event.direct,senderName:event.senderName,imageStatus:event.imageStatus})
    if (event.imageStatus) {
      source.imageStatus=event.imageStatus
      source.imageReference=reference
    }
    linked.set(name,source)
  }
  if (aggregate) for (const chat of chats) {
    const name=key('Codex',chat.threadId)
    const at=turns[chat.threadId]?.[0]?.startedAt
    linked.set(name,{...(linked.get(name) ?? {source:'Codex',group:chat.threadId,reference:chat.threadId,
      at:chat.at ?? (at ? new Date(at).toISOString() : aggregate.at)}),conversationName:chat.title})
  }
  const main=primaryTickets(store,children.filter(t=>!t.ended))[0]
  return { ...(ticket?.matterId?{parent:ticket.matterId}:{}), ...(aggregate ? { aggregate: { version:matterProtocol, id:aggregate.id, title:aggregate.title, sources:[...linked.values()],
    execution:executionTimeline(store,aggregate,children),worker:currentWorker(store,aggregate.id),workers:workerHistory(store,aggregate.id).map(w=>{
      const source=aggregate.sources.find(s=>s.evidence===(w.fragment??w.id))
      return {...w,...(source?.content && w.state!=='已失效'?{excerpt:preview(safeBody(source.content),160)}:{})}
    }),primary:main?.id,mine:operatorWorking(store,main),
    revision:Number(store.db.prepare('SELECT max(revision) AS rev FROM matter_change WHERE matter=?').get(owner!)?.rev),
    progress:aggregate.progress, ...(!main && !aggregate.closed && aggregate.tracking==='record' ? { recordOnly: true } : {}), next:nextForMatter(store,aggregate,main),paused:!!aggregate.paused,closed:!!aggregate.closed,
    entries:(aggregate.entries??[]).map(e=>({id:e.id,type:e.type,...{latest:e.versions[0]}})),
    changes:store.db.prepare('SELECT revision,value FROM matter_change WHERE matter=? ORDER BY revision DESC LIMIT 60').all(owner!).reverse().map(row=>{
      const m=JSON.parse(String(row.value)) as Matter
      return {revision:Number(row.revision),at:m.at,progress:m.progress,next:m.next,
        ...(m.sources.find(s=>s.at===m.at)?.source==='DingTalk'?{source:'钉钉'}:{}),
        ...(m.reason==='操作者补充'?{supplement:m.entries?.at(-1)?.versions[0]?.text}:{}),
        reason:m.reason?.startsWith('Codex ·')?'Codex 会话有新进展':m.reason}
    }),
    tickets:store.tickets.list().filter(t=>t.matterId===owner).map(t=>({id:t.id,title:t.title,...t.mandate.authorization?{scope:{
      workspace:t.mandate.authorization.workspace,environment:t.mandate.authorization.environment,
      actions:t.mandate.authorization.actions,version:t.mandate.authorization.version,level:t.mandate.authorization.level,
      evidence:t.mandate.authorization.facts.map(f=>f.text.slice(0,140)),doneWhen:t.brief?.doneWhen,
      reason:store.db.prepare('SELECT reason FROM matter_dispatch WHERE ticket=? ORDER BY rowid DESC LIMIT 1').get(t.id)?.reason?.toString()
    }}:{},...(t.ended?{ended:t.ended}:{}),stage:ticketStage(t).stage,action:ticketAction(t),updatedAt:t.updatedAt,question:t.attention?.question,retry:canRetry(t),summary:t.assignments.at(-1)?.report?.summary})),
    evidence:store.db.prepare('SELECT source,version,reason,at FROM matter_evidence WHERE matter=? ORDER BY at DESC LIMIT 50').all(owner!),
    decisions:store.db.prepare(`SELECT id,kind,at,value->>'$.hold' hold,coalesce(nullif(value->>'$.hold',''),value->>'$.plan.reason') reason,
      value->>'$.plan.action.question' question FROM matter_decision WHERE matter=? ORDER BY rowid DESC LIMIT 50`).all(owner!),
    actions:store.db.prepare(`SELECT id,ticket,assignment,state,at,NULL AS turn,NULL AS reason FROM matter_action WHERE matter=?
      UNION ALL SELECT id,ticket,assignment,state,at,turn,reason FROM matter_dispatch WHERE matter=? ORDER BY at`).all(owner!,owner!),
    turns:store.db.prepare('SELECT ticket,turn,version,status,at FROM matter_turn WHERE matter=? ORDER BY at DESC LIMIT 50').all(owner!)
  } } : {}), id, kind: ticket ? 'ticket' as const : 'matter' as const, title: ticket?.title ?? matter!.title,
    group: ticket ? ticketGroup(store, ticket) : main ? ticketGroup(store,main) : matterGroup(store, matter!),
    ...(matter ? { matter: { at: matter.at, action: matter.action, progress: matter.progress, next: nextForMatter(store,matter,main),
      background: matter.background, reason: matter.reason ?? '' } } : {}),
    ...(step => step ? { step } : {})(stepView(currentStep(store, main?.id ?? id))),
    chats: chats.map(({ threadId, title, owner }) => ({ threadId, title, owner })), events }
}
export type WorkDetailView = NonNullable<ReturnType<typeof workDetail>>
