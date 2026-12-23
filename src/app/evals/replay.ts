import {messageId} from '../delivery.ts'
import { foldCodexTurns,type CodexChange } from '../collection/codex-turns.ts'
import { executionCurrent, recordResult } from '../../core/matter-decisions.ts'
import {holdDispatch,evidenceCurrent} from '../delivery-commands.ts'
import {MainInbox} from '../main-inbox.ts'
import type { Matter } from '../matter-memory.ts'
/**
 * Replays one evaluation case through the live judging code in a sandbox. A fresh SQLite store holds only the operator's
 * identity. A virtual clock feeds attribution and matter planning from signals and recorded decisions. Nothing leaves the sandbox: sending to Codex, creating a chat and messaging DingTalk are only recorded, and
 * the case's recorded Codex turns stand in for Codex.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Engine, key, type Assignment, type SourceScope, type Ticket, type WorkerReport } from '../../core/index.ts'
import { HealthBoard } from '../../infra/health.ts'
import { settingsPolicy, type Settings } from '../../policy.ts'
import { dingTalkMeta } from '../../sources/dingtalk.ts'
import type { SourceRegistry } from '../../sources/registry.ts'
import type { ThreadTurn } from '../../executor/codex-thread-log.ts'
import { isOwnNotice } from '../dingtalk-notify.ts'
import { Effects } from '../effects.ts'
import { DeliveryCommands, dispatchScope, standaloneWorkspace, approveCommand, activateSupplement } from '../delivery-commands.ts'

import { selectedMatterChat } from '../work-keys.ts'
import {parseQuestion,parseWaiting} from '../ticket-waiting.ts'
import { attribution, workChats } from '../attribution.ts'
import { following, turnVersion } from '../matter-return.ts'
import type { Collection } from '../collection/index.ts'
import { CollectionStore, type CollectedRecord } from '../collection/store.ts'
import { connectionId, normalize, type NormalizedMessage } from '../collection/normalize.ts'
import { MessageAssessmentConsumer } from '../message-assessment.ts'

import { MatterMemory } from '../matter-memory.ts'
import { Store } from '../store.ts'
import type { FollowDecision } from '../work-followup.ts'
import { workStep,vetoReason } from '../work-steps.ts'
import type { CodexSignal, DingTalkSignal, EvalCase } from './cases.ts'

const STEP_MS = 15_000
/** After the last signal, quiet windows and countdowns still run out. */
const TAIL_MS = 20 * 60_000
const OPERATOR_ACTIVE_MS = 10 * 60_000

export type ReplayEvent = { at: string } & (
  | { type: 'intake'; messageId: string; route: string; judged: string; ticketId?: string; matterId?: string; reason?: string; refused?: string; attributedTo?: string; via?: string; delivered?: boolean }
  | { type: 'ticket'; ticketId: string; title: string; messageId?: string; existingChat?: string }
  | { type:'linked'; chat:string; matterId:string }
  | { type: 'codex_start'; ticketId: string; chat: string | null; newChat: boolean }
  | { type: 'codex_send'; target: string; text: string; ticketId?: string; conversationId?: string }
  | { type: 'followup'; workId: string; kind: 'ticket' | 'matter'; decision: FollowDecision; evidence: string[]; chat?: string }
  | { type: 'step'; workId: string; kind: 'ticket' | 'matter'; id: string; text: string; evidence: string[]; chat?: string }
  | { type: 'step_end'; id: string; state: string; why?: string }
  | { type: 'forward'; workId: string; ids: string[] }
  | { type: 'notice'; text: string }
  | { type: 'error'; message: string })

export interface WorkSnapshot { matterId?:string; kind: 'ticket' | 'matter'; id: string; title: string; messages: string[]; chats: string[]; ended?: string; endedBy?: NonNullable<Ticket['ended']>['by']; action?: Matter['action']; next?: string; planState?: Matter['planState'] }
export interface ReplayOutcome {
  timeline?: {at:string;matterId:string;ticketId:string;question?:string;following:boolean;progress:string}[]
  events: ReplayEvent[]; works: WorkSnapshot[]; calls: number; error?: string
  diagnostics?:{requests:MainInbox['diagnostics']['requests'];wakeAttempts:number;failures:string[];noProgress:number;pending:unknown[];finals:string[];missingFinals:string[];tools:Record<string,number>;returnedChars:number;
    outcomes:unknown[];deliveries:unknown[];workerAttempts?:number;workers?:unknown[];matters:number;tickets:number}
  receipts?:unknown[] }

export interface ReplayHost {
  sandboxRoot: string
  sources: SourceRegistry & SourceScope
  settings: Settings
  main?(store:Store,directory:string,effects:Effects):Promise<{inbox:MainInbox;settle?():Promise<void>;dispose():void}>
  transport?(notice:string,tools:ReturnType<MainInbox['tools']>,signal:AbortSignal):Promise<void>
  projects(): Promise<{ path: string; label: string }[]>
  localWorkspace?: string | undefined
  signal: AbortSignal
}

const iso = (time: number) => new Date(time).toISOString()

export async function replayCase(host: ReplayHost, kase: EvalCase): Promise<ReplayOutcome> {
  const directory = mkdtempSync(join(host.sandboxRoot, 'sandbox-'))
  const store = new Store(join(directory, 'state.sqlite'),undefined,true)
  const timeline:NonNullable<ReplayOutcome['timeline']>=[]
  const events: ReplayEvent[] = []
  let isolated:Awaited<ReturnType<NonNullable<ReplayHost['main']>>>|undefined
  let transportError:string|undefined
  let calls = 0
  const dingtalk = kase.signals.filter((item): item is DingTalkSignal => item.kind === 'dingtalk')
  const codex = kase.signals.filter((item): item is CodexSignal => item.kind === 'codex')
  let clock = Date.parse(kase.signals[0]?.at ?? new Date().toISOString()) - 60_000
  const log = (event: ReplayEvent extends infer E ? E extends ReplayEvent ? Omit<E, 'at'> : never : never) =>
    events.push({ at: iso(clock), ...event } as ReplayEvent)
  try {
    store.saveSettings({ ...host.settings, paused: false })
    const effects = new Effects(store, new HealthBoard(), () => clock)
    isolated=await host.main?.(store,directory,effects)
    const later: (() => void)[] = []
    /** Codex chats recorded in the case for DSH's tickets, handed out to tickets in creation order. */
    const dshChats = [...new Set(codex.filter(turn => turn.role === 'dsh').map(turn => turn.threadId))]
    const boundChat = new Map<string, string>()
    const reported = new Set<string>()

    const turnsOf = (threadId: string): ThreadTurn[] => codex.filter(turn => turn.threadId === threadId && Date.parse(turn.at) <= clock).map(turn => {
      const ended = turn.endedAt !== undefined && Date.parse(turn.endedAt) <= clock
      return { id: turn.turnId, revision:turn.revision, by: turn.by as ThreadTurn['by'], startedAt: Date.parse(turn.at), status: ended ? turn.status as ThreadTurn['status'] : 'running',
        ...(ended ? { endedAt: Date.parse(turn.endedAt!) } : {}), ...(turn.text ? { text: turn.text } : {}),
        ...(ended && turn.final ? { final: turn.final } : {}), items: [] }
    })
    const operatorActiveIn = (threadId: string | undefined) => {
      if (!threadId) return false
      const mine = turnsOf(threadId).filter(turn => turn.by === 'operator')
      return mine.some(turn => turn.status === 'running' || clock - (turn.endedAt ?? turn.startedAt) < OPERATOR_ACTIVE_MS)
    }

    let engine!: Engine
    const starting = new Set<string>()
    const delivering = new Set<string>()
    const executor = {
      start(ticket: Ticket, assignment: Assignment) {
        // A pending assignment can be woken twice by creation and its matter brief.
        // The live executor coalesces both in the same queued effect.
        if (starting.has(assignment.id)) return
        starting.add(assignment.id)
        const existing = ticket.codexTarget?.threadId
        const chat = existing ?? dshChats.find(id => ![...boundChat.values()].includes(id))
        if (chat) boundChat.set(ticket.id, chat)
        log({ type: 'codex_start', ticketId: ticket.id, chat: existing ?? null, newChat: !existing })
        later.push(() => { starting.delete(assignment.id); engine.assignmentStarted(ticket.id, assignment.id) })
      },
      deliver(ticket: Ticket, assignment: Assignment) {
        // Match the executor's coalescing. Read committed inputs once after
        // the whole attach transaction, including any rollback, has finished.
        if (delivering.has(ticket.id)) return
        delivering.add(ticket.id)
        later.push(() => {
          delivering.delete(ticket.id)
          const current = store.tickets.get(ticket.id)
          if (!current || current.ended || !current.undelivered.length) return
          const texts = current.inputs.filter(input => current.undelivered.includes(input.id))
            .map(input => input.kind === 'note' || input.kind === 'text' ? input.text : input.kind === 'trigger' ? input.contextExcerpt ?? store.triggers.get(input.triggerId)?.text ?? '' : input.kind)
          log({ type: 'codex_send', target: boundChat.get(ticket.id) ?? `ticket:${ticket.id}`, ticketId: ticket.id, text: texts.join('\n---\n').slice(0, 2000) })
          engine.inputsDelivered(ticket.id, assignment.id, current.undelivered)
        })
      },
      stop() {},
    }
    const outbox = { send: (message: { text: string }) => { log({ type: 'notice', text: message.text.slice(0, 400) }) }, status: () => undefined, withdraw() {} }
    engine = new Engine({ repo: store, policy: () => settingsPolicy(store.settings(), host.sources), scope: host.sources, executor, outbox,
      command:(t,k,answerTo)=>approveCommand(store,settingsPolicy(store.settings(),host.sources),t,k,answerTo),
      now: () => iso(clock),
    })
    const matters = new MatterMemory(store)
    effects.start()
    const journal=new CollectionStore(store)
    const native=new Map<number,NormalizedMessage>()
    const observations:CodexChange[]=[]
    let sequence=0
    const sourceAccess=(source:'codex'|'dingtalk')=>({source,connection:connectionId(source,'replay'),generation:'replay',
      principal:source==='codex'?'replay':'',waterline:sequence})
    const archive=(source:'codex'|'dingtalk',record:CollectedRecord,workspace?:string)=>{
      journal!.put(source,'replay',record,workspace??'',false,clock)
      sequence=journal!.waterline()
      if(source==='codex' && workspace)observations.push({seq:sequence,record,scope:workspace,added:clock,recovered:false})
      const item=normalize({...record,source,seq:sequence,added:clock},'replay')
      if(item?.kind==='message') native.set(sequence,{...item,workspace})
    }
    const assessment=new MessageAssessmentConsumer(store,{
      assessmentAccess:async(source:'dingtalk'|'codex')=>sourceAccess(source),
      dingTalkAccess:()=>sourceAccess('dingtalk'),canReadDingTalkConversation:()=>true,
      normalizedChanges:async(source:'dingtalk'|'codex',_access:unknown,after:number,through:number)=>({next:through,
        changed:observations.filter(r=>r.seq>after&&r.seq<=through).map(r=>({workspace:r.scope,thread:r.record.group,turns:[r.record.detail?.turn]})),
        items:[...native.values()].filter(m=>m.ref.source===source&&m.seq>after&&m.seq<=through)}),
      readCodexTurns:async(_:unknown,workspace:string,thread:string,through:number)=>foldCodexTurns(observations.filter(r=>r.seq<=through&&r.scope===workspace&&r.record.group===thread)),
      accountFacts:(m:NormalizedMessage)=>m.ref.source==='dingtalk' ? {...m,accountName:kase.operator.name} : m,
      normalizedAtMany:async(source:'dingtalk'|'codex',_access:unknown,seqs:number[])=>new Map([...native].filter(([seq,m])=>seqs.includes(seq)&&m.ref.source===source)),
      normalizedAt:async(_source:unknown,_access:unknown,seq:number)=>native.get(seq),
      normalizedContext:async(source:'dingtalk'|'codex',_access:unknown,conversation:string,before:number)=>[...native.values()].filter(m=>m.ref.source===source&&m.conversationId===conversation&&m.seq<before).slice(-30),
      readDingTalkLatest:(_access:unknown,group:string,id:string)=>journal!.latest('dingtalk','replay',key(group,id)),
    } as unknown as Collection,()=>false,()=>clock)
    // Stable synthetic identities keep later ticket references and receipt fingerprints reproducible.
    let serial=0
    const planner=new DeliveryCommands(store,{now:()=>clock,paused:()=>false,nextId:()=>key(kase.id,String(++serial)),
      policy:()=>settingsPolicy(store.settings(),host.sources),
      target:async(m,t,ref,ownTicket)=>{
        const link=selectedMatterChat(store,m.id,ref,ownTicket)
        const projects=await host.projects()
        if(!link) {

          const workspace=standaloneWorkspace(projects,ref)
          return workspace ? {workspace}:undefined
        }
        if(ref!==link.threadId || !projects.some(p=>p.path===link.workspace)) return
        const latest=turnsOf(link.threadId).at(-1)
        return assessment!.resumeTarget(link, latest, m.id, t.at)
      },
      schedule:t=>{
        const origin=dingTalkMeta(store.triggers.get(t.origin.triggerId)?.meta)
        if(t.assignments.length===1 && !t.inputs.length) log({type:'ticket',ticketId:t.id,title:t.title,messageId:origin?.messageId,existingChat:t.codexTarget?.threadId})
      }
    })
    const inbox:MainInbox=isolated?.inbox??new MainInbox(store,'replay',async notice=>{
      if(!host.transport)throw Error('Missing Main transport')
      calls++
      try{await host.transport(notice,inbox.tools('replay'),host.signal)}
      catch(error){transportError=String(error).slice(0,160);throw error}
    },host.signal,()=>settingsPolicy(store.settings(),host.sources).version,()=>host.signal.aborted,async()=>(await host.projects()).map(p=>({label:p.label,targetRef:p.path})))
    if(!isolated&&host.transport)inbox.workers.send=async(b,notice,guard,accepted)=>{
      guard()
      calls++
      accepted()
      inbox.workers.model(b.session,new Map([[messageId(key(b.request)),notice]]))
      await host.transport!(notice,inbox.tools(b.session),host.signal)
      inbox.workers.end(b.session,'completed')
      inbox.workers.idle(b.session)
    }
    inbox.bind(assessment,planner,{now:()=>clock,turns:async(_,thread)=>turnsOf(thread),
      inspect:async(ref,mid)=>{
        const link=mid?(store.get(workChats(mid))??[]).find(l=>l.threadId===ref):undefined
        const workspace=link?.workspace??standaloneWorkspace(await host.projects(),ref)
        if(!workspace)return
        const latest=link?turnsOf(ref).at(-1):undefined
        return {workspace,targetRef:ref,dispatch:dispatchScope(store,workspace,mid).result,canResume:!link||latest?.status==='completed',latest:latest&&{id:latest.id,by:latest.by,status:latest.status,version:turnVersion(latest)}}
      },
      stop:(t,reason)=>engine.stopTicket(t.id,reason,'worker'),notify:(_id,text)=>log({type:'notice',text})})
    assessment.publish=()=>inbox.publish(true)
    await assessment!.tick()
    const recordedFinals=new Set<string>()
    const finals:string[]=[]
    const announced = new Map<string, string>()
    const settle = async () => {
      if(assessment) {
        for(const turn of codex.filter(t=>t.endedAt&&Date.parse(t.endedAt)<=clock)) {

          const id=key(turn.threadId,turn.turnId,'final')
          if(recordedFinals.has(id)) continue
          recordedFinals.add(id)
          archive('codex',{id:key(id,'end'),kind:turn.status==='completed'?'turn-completed':'turn-interrupted',group:turn.threadId,
            at:Date.parse(turn.endedAt!),text:turn.final,detail:{turn:turn.turnId}},turn.workspace)
          if(!turn.final)continue
          archive('codex',{id,kind:'assistant-message',group:turn.threadId,at:Date.parse(turn.endedAt!),text:turn.final,detail:{turn:turn.turnId}},turn.workspace)
          if(native.get(sequence)?.role==='assistant'&&native.get(sequence)?.turnId===turn.turnId)finals.push(turn.turnId)
        }
        await assessment.tick()
        await inbox.drainWorkers()
        await isolated?.settle?.()
        for(const m of matters.list()) for(const link of store.get(workChats(m.id))??[])
          if(!events.some(e=>e.type==='linked' && e.chat===link.threadId && e.matterId===m.id))
            log({type:'linked',chat:link.threadId,matterId:m.id})
        for(const row of store.db.prepare("SELECT DISTINCT ticket FROM matter_dispatch WHERE state='queued'").all())
          store.atomic(()=>activateSupplement(store,String(row.ticket),clock))
        for(const row of store.db.prepare("SELECT * FROM matter_dispatch WHERE parent_dispatch IS NULL AND state='pending'").all()){
          if(!inbox.current())continue
          if(!executionCurrent(store.db,String(row.id))){
            holdDispatch(store,String(row.id),'相关执行已变化，请核对接管和结果')
            continue
          }
          const t=store.tickets.get(String(row.ticket))!
          const target=t.codexTarget!
          const latest=target.threadId ? turnsOf(target.threadId).at(-1):undefined
          if((row.kind==='open'||row.kind==='revise') && target.threadId && (!latest || latest.by==='other' || !store.triggers.get(t.origin.triggerId) || !selectedMatterChat(store,t.matterId!,target.threadId,t.id) || latest.id!==target.operatorTurn?.id || turnVersion(latest)!==target.operatorTurn.version ||
            latest.status!=='completed'||operatorActiveIn(target.threadId))||t.ended||!await evidenceCurrent(store,t,assessment)||!planner.host.policy().revalidate(t.mandate)) continue
          const step=store.get(workStep(t.id))
          if(t.mandate.authorization?.level!=='direct'){
          if(!step || step.id!==row.id) continue
          if(!announced.has(step.id)){
            announced.set(step.id,'announced')
            log({type:'step',kind:'ticket',workId:t.id,id:step.id,text:step.step,evidence:[t.origin.triggerId],chat:target.threadId})
          }
          if(!step.visibleAt && !step.preference && step.state==='announced'){
            const duration=Date.parse(step.dueAt)-Date.parse(step.proposedAt)
            store.set(workStep(t.id),{...step,visibleAt:iso(clock),dueAt:iso(clock+duration)})
          }
          if(vetoReason(store,t.id,step.id,clock)) continue
          store.set(workStep(t.id),{...step,state:'sent',settledAt:iso(clock)})
          }
          store.db.prepare("UPDATE matter_dispatch SET state='delivered' WHERE id=?").run(row.id!)
          if(row.kind==='supply') {
            const ids=(step?.evidence??[]).flatMap(e=>{
              const ref=store.db.prepare('SELECT value FROM matter_event WHERE id=?').get(e.id)
              const item=ref && JSON.parse(String(ref.value))
              const message=item && dingtalk.find(m=>key(m.conversationId,m.messageId)===item.ref)
              return message ? [key('dingtalk',message.conversationId,message.messageId)]:[]
            })
            log({type:'forward',workId:t.matterId!,ids})
            executor.deliver(t,t.assignments.at(-1)!)
          }
          else executor.start(t,t.assignments.at(-1)!)
        }
      }
      for (let round = 0; round < 20; round++) {
        while (later.length) later.shift()!()
        await effects.idle()
        if (!later.length) break
      }
      // DSH's own Codex chats report a finished turn once its recorded end has passed.
      for (const [ticketId, threadId] of boundChat) {
        for (const turn of codex.filter(item => item.threadId === threadId && item.by === 'dsh' && item.endedAt && Date.parse(item.endedAt) <= clock)) {
          const ticket=store.tickets.get(ticketId)
          const identity=key(threadId,turn.turnId)
          if (reported.has(identity) || !ticket?.matterId || ticket.ended || ticket.codexTarget?.workspace!==turn.workspace) continue
          const operation=store.db.prepare("SELECT id,assignment FROM matter_dispatch WHERE ticket=? AND parent_dispatch IS NULL AND state='delivered' ORDER BY rowid LIMIT 1").get(ticketId)
          if(!operation)continue
          const access=sourceAccess('codex')
          const subscription={scope:key('codex',access.connection,access.principal,access.generation),thread:threadId,after:access.waterline,at:clock}
          const completed=turn.status==='completed'
          store.db.prepare("UPDATE matter_dispatch SET state=?,turn=?,receipt=? WHERE id=?")
            .run(completed?'completed':'failed',turn.turnId,JSON.stringify({subscription}),operation.id!)
          store.db.prepare('INSERT OR REPLACE INTO codex_ticket_binding VALUES(?,?)').run(ticketId,JSON.stringify({workspace:turn.workspace,threadId,turnId:turn.turnId}))
          reported.add(identity)
          if (!completed) {
            engine.report(ticketId,{state:'failed',summary:turn.status,question:null})
            continue
          }
          if(turn.final?.trim()) recordResult(store.db,String(operation.id),ticket.matterId,ticketId,String(operation.assignment),threadId,turn.turnId,turn.final)
          const wait=parseWaiting(turn.final,clock)
          const asked=parseQuestion(turn.final)
          const report:WorkerReport=asked.question?{state:'waiting',question:asked.question,requiresApproval:asked.requiresApproval!==false,summary:asked.text}
            : wait.waiting?{state:'waiting',question:null,summary:wait.text}
            : { state: 'review', question: null, summary: (turn.final ?? 'Codex 本轮结束。').slice(0, 1500) }
          try { engine.report(ticketId, report) } catch (error) { log({ type: 'error', message: String(error).slice(0, 300) }) }
        }
      }
      for (const [ticketId,thread] of boundChat) {
        const ticket=store.tickets.get(ticketId)
        if (!ticket?.matterId || ticket.ended) continue
        const turns=turnsOf(thread)
        const dispatch=turns.findLast(t=>t.by==='dsh' && t.status==='completed')
        if (!dispatch) continue
        const progress=matters.list(true).find(m=>m.id===ticket.matterId)?.progress??''
        const snapshot={matterId:ticket.matterId,ticketId,question:ticket.attention?.question,following:following(store,ticket),progress}
        const previous=timeline.findLast(t=>t.ticketId===ticketId)
        if (!previous || previous.progress!==progress || previous.question!==snapshot.question || previous.following!==snapshot.following)
          timeline.push({at:iso(clock),...snapshot})
      }
      // Steps end by being sent, held or dropped; record how, once.
      for (const name of store.keys(workStep)) {
        const step = store.get(name)
        if (step && step.state !== 'announced' && announced.get(step.id) !== step.state) {
          announced.set(step.id, step.state)
          log({ type: 'step_end', id: step.id, state: step.state, ...(step.why ? { why: step.why } : {}) })
        }
      }
    }
    const advance = async (to: number) => {
      while (clock < to) {
        host.signal.throwIfAborted()
        clock = Math.min(to, clock + STEP_MS)
        await settle()
      }
    }

    for (const item of kase.signals) {
      await advance(Date.parse(item.at))
      if (item.kind==='codex') {
        archive('codex',{id:key(item.threadId,item.turnId,'start'),kind:'turn-started',group:item.threadId,at:Date.parse(item.at),
          detail:{turn:item.turnId,origin:item.by==='operator'?'operator':item.by==='dsh'?'superagent':'unknown'}},item.workspace)
        if(assessment&&item.text) archive('codex',{id:key(item.threadId,item.turnId,'user',item.text),kind:'user-message',group:item.threadId,
          at:Date.parse(item.at),text:item.text,detail:{turn:item.turnId,sentBy:item.by==='operator'?'operator':'superagent'}},item.workspace)
        continue
      }
      if (isOwnNotice(item.text)) continue
      const text = item.text.trim().slice(0, 4000) || `[${item.messageType || '消息'}]`
      const message={ conversationId:item.conversationId,messageId:item.messageId,senderId:item.senderId,human:true as const,
        at:item.at,text,addressed:item.addressed,replyToMessageId:item.quotedMessageId }
      if(assessment){
        archive('dingtalk',{id:key(item.conversationId,item.messageId),kind:'message',group:item.conversationId,at:Date.parse(item.at),text,
          direction:item.self===null?undefined:item.operator?'out':kase.operator.id||item.self===false?'in':undefined, detail:{message:item.messageId,sender:item.senderId,direct:message.addressed==='direct',
            mention:message.addressed==='mention',quote:item.quotedMessageId}})
        if(item.seenLive)assessment.admit(message)
        else if(native.has(sequence))native.get(sequence)!.historical=true
      }
      await settle()
    }
    const lastEnd=codex.reduce((end,t)=>t.endedAt&&Number.isFinite(Date.parse(t.endedAt))?Math.max(end,Date.parse(t.endedAt)):end,clock)
    await advance(lastEnd+TAIL_MS)
    await assessment.tick()
    await inbox.drainWorkers()
    await isolated?.settle?.()
    if(assessment) {
      const results=await assessment.view()
      for(const item of results.items.filter(m=>m.source==='dingtalk')) for(const result of item.results.filter(r=>r.effective)) {
        const f=result.fragment, messageId=item.message.nativeId
        if(messageId&&!events.some(e=>e.type==='intake'&&e.messageId===messageId)) log({type:'intake',messageId,route:f.outcome==='new'?'matter':f.outcome==='existing'?'existing':f.outcome==='defer'?'manual':'ignore',
          judged:f.outcome,matterId:f.target,reason:f.reason})
      }
    }

    const attributed = (workId: string) => store.keys(attribution).flatMap(name => {
      const record = store.get(name)
      const meta = record?.workId === workId ? dingTalkMeta(store.triggers.get(name.slice(attribution.prefix.length))?.meta) : undefined
      return meta ? [meta.messageId] : []
    })
    const picked = (workId: string) => (store.get(workChats(workId)) ?? []).map(chat => chat.threadId)
    // A matter keeps only its latest sources; the messages it ever took are the ones its memory filed with it.
    const filed = (matterId: string) => dingtalk.flatMap(item => matters.handledBy(key('matter-dingtalk', key('dingtalk', item.conversationId, item.messageId))) === matterId ? [item.messageId] : [])
    const works: WorkSnapshot[] = [
      ...store.tickets.list().map(ticket => ({ kind: 'ticket' as const, matterId:ticket.matterId, id: ticket.id, title: ticket.title,
        messages: [ticket.origin.triggerId, ...ticket.origin.triggerIds, ...ticket.inputs.flatMap(input => input.kind === 'trigger' ? [input.triggerId] : [])]
          .flatMap(id => (meta => meta ? [meta.messageId] : [])(dingTalkMeta(store.triggers.get(id)?.meta))).concat(attributed(ticket.id)),
        chats: [...new Set([...(boundChat.get(ticket.id) ? [boundChat.get(ticket.id)!] : []), ...picked(ticket.id)])],
        ...(ticket.ended ? { ended: ticket.ended.outcome, endedBy:ticket.ended.by } : {}) })),
      ...matters.list(true).map(matter => ({ kind: 'matter' as const, id: matter.id, title: matter.title,
        messages: [...new Set([...matter.sources.filter(source => source.source === 'DingTalk').map(source => source.reference), ...attributed(matter.id), ...filed(matter.id)])],
        chats: picked(matter.id),
        action: matter.action, next: matter.next, planState: matter.planState,
        ...(matter.closed ? { ended: 'closed' } : {}) })),
    ]
    await effects.drain()
    const pending=store.db.prepare("SELECT seq,id,source,matter FROM change_event WHERE status='pending' ORDER BY seq").all()
    const missingFinals=codex.filter(t=>t.final&&!finals.includes(t.turnId)).map(t=>t.turnId)
    const outcomes=store.db.prepare(`SELECT e.seq,e.source,e.status,a.value->>'$.outcome' outcome,a.value->>'$.target' matter,
      a.value->>'$.start' start,a.value->>'$.end' end,a.value->>'$.waitingFor' missing FROM change_event e
      LEFT JOIN assessment_result a ON a.input=e.id AND a.effective=1 ORDER BY e.seq,start`).all()
    const deliveries=store.db.prepare('SELECT request,attempt,queued,accepted,persisted,started,progress,ended,outcome,error FROM main_delivery ORDER BY rowid').all()
    const workers=store.db.prepare('SELECT matter,generation,started,accepted,entered,visible,decided,ended,error,decision,length(cast(notice AS blob)) bytes FROM worker_delivery ORDER BY rowid').all()
    pending.push(...store.db.prepare('SELECT id,matter FROM matter_event WHERE handled IS NULL AND due<=?').all(clock))
    const diagnostics={...inbox.diagnostics,workerAttempts:workers.length,workers,pending,finals,missingFinals,outcomes,deliveries,matters:matters.list(true).length,tickets:store.tickets.list().length}
    const errors=[...transportError?[transportError]:diagnostics.failures,...pending.length?['pending changes: '+pending.length]:[],...missingFinals.length?['missing Codex finals: '+missingFinals.join(',')]:[]]
    calls=diagnostics.wakeAttempts+diagnostics.workerAttempts
    return { events, works, calls, timeline,diagnostics,...errors.length?{error:errors.join(' | ')}:{},receipts:store.db.prepare('SELECT result FROM command_receipt ORDER BY rowid').all().map(r=>JSON.parse(String(r.result))) }
  } catch (error) {
    return { events, works: [], calls, error: error instanceof Error ? error.message : String(error) }
  } finally {
    isolated?.dispose()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
}
