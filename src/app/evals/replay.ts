/**
 * Replays one evaluation case through the live judging code in a sandbox. A fresh SQLite store holds only the operator's
 * identity; a virtual clock follows the case's signals; DingTalk messages enter through the DingTalk source, the intake
 * route, the follow-up of each open piece of work and its announced steps exactly as they run live, with the real model. Nothing leaves the sandbox: sending to Codex, creating a chat and messaging DingTalk are only recorded, and
 * the case's recorded Codex turns stand in for Codex.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Engine, key, type Assignment, type Candidate, type SourceScope, type Ticket, type WorkerReport } from '../../core/index.ts'
import { HealthBoard } from '../../infra/health.ts'
import { settingsPolicy, type Settings } from '../../policy.ts'
import { dingTalkMeta, dingTalkRequesterConfirmation, receiveDingTalk, type DingTalkIntake } from '../../sources/dingtalk.ts'
import type { SourceRegistry } from '../../sources/registry.ts'
import type { ThreadTurn } from '../../executor/codex-thread-log.ts'
import type { CodexActivity } from '../../executor/codex-activity.ts'
import { isOwnNotice, sentNotice } from '../dingtalk-notify.ts'
import { Effects } from '../effects.ts'
import { IntakeReviewSchema, type IntakeReview } from '../intake-review.ts'
import { routeIntake } from '../intake-route.ts'
import { attribution, workChats, type RecentChat } from '../attribution.ts'
import { candidateCard, candidateTrigger } from '../links.ts'
import { following, operatorCandidates, related, observeTurn, needsApproval, reconcileOperator, returnEvidence, turnVersion } from '../matter-return.ts'
import type { Collection } from '../collection/index.ts'
import { CollectionStore, type CollectedRecord } from '../collection/store.ts'
import { connectionId, normalize, type NormalizedMessage } from '../collection/normalize.ts'
import { MessageAssessmentConsumer } from '../message-assessment.ts'
import { MessageAssessmentResult, type MessageAssessment } from '../message-assessment-contract.ts'
import { MatterMemory } from '../matter-memory.ts'
import { Store } from '../store.ts'
import { followWork, forwardTo, FollowDecision, type FollowInput } from '../work-followup.ts'
import { workStep, workSteps } from '../work-steps.ts'
import type { MainToolsHost } from '../tools/main.ts'
import type { CodexSignal, DingTalkSignal, EvalCase } from './cases.ts'

const STEP_MS = 15_000
/** After the last signal, quiet windows and countdowns still run out. */
const TAIL_MS = 20 * 60_000
const OPERATOR_ACTIVE_MS = 10 * 60_000
const CONTEXT_LIMIT = 12

export type ReplayEvent = { at: string } & (
  | { type: 'intake'; messageId: string; route: string; judged: string; ticketId?: string; matterId?: string; reason?: string; refused?: string; attributedTo?: string; via?: string; delivered?: boolean }
  | { type: 'ticket'; ticketId: string; title: string; messageId?: string; existingChat?: string }
  | { type: 'codex_start'; ticketId: string; chat: string | null; newChat: boolean }
  | { type: 'codex_send'; target: string; text: string; ticketId?: string; conversationId?: string }
  | { type: 'followup'; workId: string; kind: 'ticket' | 'matter'; decision: FollowDecision; evidence: string[]; chat?: string }
  | { type: 'step'; workId: string; kind: 'ticket' | 'matter'; id: string; text: string; evidence: string[]; chat?: string }
  | { type: 'step_end'; id: string; state: string; why?: string }
  | { type: 'forward'; workId: string; ids: string[] }
  | { type: 'notice'; text: string }
  | { type: 'error'; message: string })

export interface WorkSnapshot { kind: 'ticket' | 'matter'; id: string; title: string; messages: string[]; chats: string[]; ended?: string }
export interface ReplayOutcome {
  timeline?: {at:string;matterId:string;ticketId:string;question?:string;following:boolean;progress:string}[]
  events: ReplayEvent[]; works: WorkSnapshot[]; calls: number; error?: string
  recordedDecisions?: EvalCase['recordedDecisions'] }

export interface ReplayHost {
  sandboxRoot: string
  sources: SourceRegistry & SourceScope
  settings: Settings
  assessment?(input: object): Promise<MessageAssessment>
  intake(input: object): Promise<IntakeReview>
  follow(input: FollowInput): Promise<FollowDecision>
  projects(): Promise<{ path: string; label: string }[]>
  localWorkspace?: string | undefined
  signal: AbortSignal
}

const iso = (time: number) => new Date(time).toISOString()

export async function replayCase(host: ReplayHost, kase: EvalCase): Promise<ReplayOutcome> {
  const directory = mkdtempSync(join(host.sandboxRoot, 'sandbox-'))
  const unified=!!host.assessment && (!kase.recordedDecisions || kase.recordedDecisions.some(r=>r.kind==='assessment'))
  const store = new Store(join(directory, 'state.sqlite'),undefined,unified||kase.signals.some(s=>s.kind==='codex' && s.role==='dsh'))
  const timeline:NonNullable<ReplayOutcome['timeline']>=[]
  const events: ReplayEvent[] = []
  let calls = 0
  const captured: NonNullable<EvalCase['recordedDecisions']> = []
  let receiptIndex=0
  const judge=async(kind:'assessment'|'intake'|'follow',input:object)=>{
    const fingerprint=key(JSON.stringify(input))
    const replay=kase.recordedDecisions?.[receiptIndex++]
    if (kase.recordedDecisions && (!replay || replay.kind!==kind || replay.fingerprint!==fingerprint))
      throw new Error('Recorded decision does not match the replay input')
    if (!replay) calls++
    const raw=replay?.decision ?? (kind==='assessment'?await host.assessment!(input):kind==='intake'?await host.intake(input):await host.follow(input as FollowInput))
    const decision=kind==='assessment'?MessageAssessmentResult.parse(raw):kind==='intake'?IntakeReviewSchema.parse(raw):FollowDecision.parse(raw)
    captured.push({kind,fingerprint,decision})
    return decision
  }
  const dingtalk = kase.signals.filter((item): item is DingTalkSignal => item.kind === 'dingtalk')
  const codex = kase.signals.filter((item): item is CodexSignal => item.kind === 'codex')
  let clock = Date.parse(kase.signals[0]?.at ?? new Date().toISOString()) - 60_000
  const log = (event: ReplayEvent extends infer E ? E extends ReplayEvent ? Omit<E, 'at'> : never : never) =>
    events.push({ at: iso(clock), ...event } as ReplayEvent)
  try {
    store.saveSettings({ ...host.settings, paused: false })
    const { selfChat, id: operator } = kase.operator
    if (selfChat && operator) {
      store.set(sentNotice('replay-self'), { ticketId: '', conversationId: selfChat })
      store.triggers.save({ id: 'replay-self-writer', source: 'dingtalk', actor: { source: 'dingtalk', id: operator }, human: true, threads: [],
        at: '2000-01-01T00:00:00.000Z', text: '(replay)', meta: { conversationId: selfChat, messageId: 'replay', senderId: operator, threadRootId: 'replay' } })
    }
    const effects = new Effects(store, new HealthBoard(), () => clock)
    const later: (() => void)[] = []
    /** Codex chats recorded in the case for DSH's tickets, handed out to tickets in creation order. */
    const dshChats = [...new Set(codex.filter(turn => turn.role === 'dsh').map(turn => turn.threadId))]
    const boundChat = new Map<string, string>()
    const reported = new Set<string>()
    const reviewed=new Set<string>()
    const turnsOf = (threadId: string): ThreadTurn[] => codex.filter(turn => turn.threadId === threadId && Date.parse(turn.at) <= clock).map(turn => {
      const ended = turn.endedAt !== undefined && Date.parse(turn.endedAt) <= clock
      return { id: turn.turnId, revision:turn.revision, by: turn.by as ThreadTurn['by'], startedAt: Date.parse(turn.at), status: ended ? turn.status as ThreadTurn['status'] : 'running',
        ...(ended ? { endedAt: Date.parse(turn.endedAt!) } : {}), ...(turn.text ? { text: turn.text } : {}),
        ...(ended && turn.final ? { final: turn.final } : {}), items: [] }
    })
    /** The case's Codex chats as attribution sees them at the current time: the ones with a turn so far, newest first. */
    const recentChats = (): RecentChat[] => [...new Set(codex.filter(turn => Date.parse(turn.at) <= clock).map(turn => turn.threadId))]
      .map(threadId => ({ threadId, workspace: codex.find(turn => turn.threadId === threadId)!.workspace, title: threadId.slice(0, 8), turns: turnsOf(threadId) }))
      .sort((a, b) => (b.turns.at(-1)?.startedAt ?? 0) - (a.turns.at(-1)?.startedAt ?? 0))
    const operatorActiveIn = (threadId: string | undefined) => {
      if (!threadId) return false
      const mine = turnsOf(threadId).filter(turn => turn.by === 'operator')
      return mine.some(turn => turn.status === 'running' || clock - (turn.endedAt ?? turn.startedAt) < OPERATOR_ACTIVE_MS)
    }

    let engine!: Engine
    const delivering = new Set<string>()
    const executor = {
      start(ticket: Ticket, assignment: Assignment) {
        const existing = ticket.codexTarget?.threadId
        const chat = existing ?? dshChats.find(id => ![...boundChat.values()].includes(id))
        if (chat) boundChat.set(ticket.id, chat)
        log({ type: 'codex_start', ticketId: ticket.id, chat: existing ?? null, newChat: !existing })
        later.push(() => { engine.assignmentStarted(ticket.id, assignment.id) })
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
      assessor: { request: (candidate: Candidate) => effects.enqueue('assessment', candidate.evalId, { triggerId: candidate.triggers[0]!.id }) },
      intakeMatter: trigger => {
        if(!unified) return undefined
        const assigned=store.get(attribution(trigger.id))
        return assigned?.kind==='matter'?assigned.workId:assigned?.ticketId?store.tickets.get(assigned.ticketId)?.matterId:undefined
      },
      assessOnIntake: trigger => trigger.source !== 'dingtalk' || !!trigger.addressed,
      requesterConfirmation: (ticket, trigger) => ticket.executionTarget === 'codex' && dingTalkRequesterConfirmation(trigger),
      prepareTicket: (ticket, outcome) => ({ ...ticket, ...(store.matterMode ? {matterId:store.prepareMatter(ticket)} : {}), executionTarget: 'codex', ...(outcome.codexTarget ? { codexTarget: outcome.codexTarget } : {}) }),
      now: () => iso(clock),
      emit: event => {
        if (event.type !== 'ticket.created') return
        const ticket = store.tickets.get(event.data.ticketId)
        const origin = ticket && dingTalkMeta(store.triggers.get(ticket.origin.triggerId)?.meta)
        if (ticket?.matterId) new MatterMemory(store).syncTicket(ticket)
        if (ticket) log({ type: 'ticket', ticketId: ticket.id, title: ticket.title, ...(origin ? { messageId: origin.messageId } : {}),
          ...(ticket.codexTarget?.threadId ? { existingChat: ticket.codexTarget.threadId } : {}) })
      } })
    const matters = new MatterMemory(store)
    const toolHost = { engine, store, matters, quietly: <T>(run: () => T) => run(), requestPass() {}, async sendReplies() {},
      codexProjects: async () => host.projects(), codexThread: async () => false } as unknown as MainToolsHost
    const links = { store, sources: host.sources }

    effects.handle('assessment', async ({ triggerId }, evalId) => {
      const candidate = engine.candidate(triggerId)
      if (candidate?.evalId !== evalId) return
      const trigger = candidateTrigger(candidate)
      const meta = dingTalkMeta(trigger.meta)
      if (candidate.strength !== 'explicit' || !meta) {
        engine.decide(trigger.id, { kind: 'ignore', evalId, reason: 'Inferred candidates go to the main Session, which a replay does not run' })
        return
      }
      const nearby = store.read.dingTalkConversation(meta.conversationId, CONTEXT_LIMIT + 1, trigger.at)
        .filter(message => message.id !== trigger.id && message.text.trim())
      const quoted = meta.quotedMessageId ? store.triggers.get(key('dingtalk', meta.conversationId, meta.quotedMessageId)) : undefined
      const context = { ...(quoted ? { quoted_message: { message_id: meta.quotedMessageId, sender: quoted.actor.id, at: quoted.at, text: quoted.text.slice(0, 4000) } } : {}),
        preceding_messages: nearby.slice(0, CONTEXT_LIMIT).reverse().map(message => ({ message_id: dingTalkMeta(message.meta)?.messageId,
          sender: dingTalkMeta(message.meta)?.senderId, at: message.at, text: message.text.slice(0, 1000) })), preceding_messages_unavailable: false }
      const card = await candidateCard(links, candidate, context)
      const routed = await routeIntake({ engine, store, toolHost, signal: host.signal, now: () => clock,
        live: () => engine.candidate(triggerId)?.evalId === evalId, fixedAttribution:unified,
        review: async input => judge('intake',input) as Promise<IntakeReview>, projects: () => host.projects(), localWorkspace: host.localWorkspace,
        chats: async () => recentChats() }, candidate, card)
      if (routed) log({ type: 'intake', ...routed })
    }, { limit: () => 1 })

    const turnsFor = async (chat: { threadId: string }) => turnsOf(chat.threadId)
    const propose = workSteps({ store, effects, now: () => clock, authorized: () => true, paused: () => false, turns: turnsFor,
      engine: { note: (ticketId, text) => engine.note(ticketId, text) },

      announce: step => log({ type: 'step', workId: step.workId, kind: step.kind, id: step.id, text: step.step,
        evidence: step.evidence.map(item => item.id), ...(step.chat ? { chat: step.chat.threadId } : {}) }) })
    const activities = (): CodexActivity[] => [...new Set(codex.filter(turn => turn.role === 'operator' && Date.parse(turn.at) <= clock).map(turn => turn.threadId))]
      .map(threadId => { const turn = codex.find(item => item.threadId === threadId)!
        return { threadId, workspace: turn.workspace, title: threadId.slice(0, 8), state: 'finished' as const, at: turn.at } })
    followWork({ store, effects, now: () => clock, authorized: () => true, paused: () => false, propose, turns: turnsFor,
      forward: (ticket, ids, contextOnly, excerpts) => { const sent = forwardTo(engine)(ticket, ids, contextOnly, excerpts); if (sent.length) log({ type: 'forward', workId: ticket.id, ids: sent }); return sent },
      ticketChat: ticket => (threadId => threadId ? { threadId, workspace: codex.find(turn => turn.threadId === threadId)?.workspace ?? '' } : undefined)(boundChat.get(ticket.id)),
      operatorActive: ticket => operatorActiveIn(boundChat.get(ticket.id)),
      activities: async () => activities(),
      judge: async input => { const decision = await judge('follow',input) as FollowDecision
        log({ type: 'followup', workId: input.work.work_id, kind: input.work.kind, decision, evidence: input.new_evidence.map(item => item.id),
          ...(input.codex_chat ? { chat: input.codex_chat.thread_id } : {}) }); return decision } })

    effects.start()
    const intake: DingTalkIntake = { scope: {}, getTrigger: id => store.triggers.get(id),
      getReference: id => store.triggers.disposition(id)?.filtered ? undefined : store.triggers.get(id),
      receive: trigger => engine.receive(trigger), confirmMention: id => engine.confirmMention(id) }
    const journal=unified?new CollectionStore(store):undefined
    const native=new Map<number,NormalizedMessage>()
    let sequence=0
    const sourceAccess=(source:'codex'|'dingtalk')=>({source,connection:connectionId(source,'replay'),generation:'replay',
      principal:source==='codex'?'replay':'',waterline:sequence})
    const archive=(source:'codex'|'dingtalk',record:CollectedRecord,workspace?:string)=>{
      journal!.put(source,'replay',record,workspace??'',false,clock)
      sequence=journal!.waterline()
      const item=normalize({...record,source,seq:sequence,added:clock},'replay')
      if(item?.kind==='message') native.set(sequence,{...item,workspace})
    }
    const assessment=unified?new MessageAssessmentConsumer(store,{
      assessmentAccess:async(source:'dingtalk'|'codex')=>sourceAccess(source),
      dingTalkAccess:()=>sourceAccess('dingtalk'),canReadDingTalkConversation:()=>true,
      normalizedChanges:async(source:'dingtalk'|'codex',_access:unknown,after:number,through:number)=>({next:through,
        items:[...native.values()].filter(m=>m.ref.source===source&&m.seq>after&&m.seq<=through)}),
      normalizedAtMany:async(source:'dingtalk'|'codex',_access:unknown,seqs:number[])=>new Map([...native].filter(([seq,m])=>seqs.includes(seq)&&m.ref.source===source)),
      normalizedAt:async(_source:unknown,_access:unknown,seq:number)=>native.get(seq),
      normalizedContext:async(source:'dingtalk'|'codex',_access:unknown,conversation:string,before:number)=>[...native.values()].filter(m=>m.ref.source===source&&m.conversationId===conversation&&m.seq<before).slice(-30),
      readDingTalkLatest:(_access:unknown,group:string,id:string)=>journal!.latest('dingtalk','replay',key(group,id)),
    } as unknown as Collection,()=>false,input=>judge('assessment',input) as Promise<MessageAssessment>,()=>clock,message=>receiveDingTalk(intake,message)):undefined
    await assessment?.tick()
    const recordedFinals=new Set<string>()
    const announced = new Map<string, string>()
    const settle = async () => {
      if(assessment) {
        for(const turn of codex.filter(t=>t.endedAt&&Date.parse(t.endedAt)<=clock&&t.final)) {
          const id=key(turn.threadId,turn.turnId,'final')
          if(recordedFinals.has(id)) continue
          recordedFinals.add(id)
          archive('codex',{id,kind:'assistant-message',group:turn.threadId,at:Date.parse(turn.endedAt!),text:turn.final,detail:{turn:turn.turnId}},turn.workspace)
        }
        await assessment.tick()
      }
      for (let round = 0; round < 20; round++) {
        engine.evaluateDue()
        while (later.length) later.shift()!()
        await effects.idle()
        if (!later.length) break
      }
      // DSH's own Codex chats report a finished turn once its recorded end has passed.
      for (const [ticketId, threadId] of boundChat) {
        for (const turn of codex.filter(item => item.threadId === threadId && item.by === 'dsh' && item.endedAt && Date.parse(item.endedAt) <= clock)) {
          if (reported.has(turn.turnId) || store.tickets.get(ticketId)?.ended) continue
          reported.add(turn.turnId)
          const question = turn.final?.split('\n').find(line => line.startsWith('DSH_QUESTION '))
          const report: WorkerReport = question ? { state: 'waiting', question: JSON.parse(question.slice(13)).question ?? '', summary: (turn.final ?? '').slice(0, 1500) }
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
        const request=store.triggers.get(ticket.origin.triggerId)?.text??''
        if (kase.codexReviews) {
          for (const receipt of kase.codexReviews.filter(r=>r.threadId===thread && r.at<=clock && !reviewed.has(r.id))) {
            const batch=receipt.batch.map(item=>turns.find(turn=>turn.id===item.id && turnVersion(turn)===item.revision && turn.status==='completed'))
            if (batch.some(turn=>!turn) || receipt.selected.some(id=>!batch.some(turn=>turn?.id===id))) continue
            if (needsApproval(ticket)) continue
            reviewed.add(receipt.id)
            const selected=batch.flatMap(turn=>turn && receipt.selected.includes(turn.id)?[turn]:[])
            store.atomic(()=>{
              for (const turn of selected) observeTurn(store,ticket,thread,turn,true)
              const last=selected.at(-1)
              if (!last) return
              if (receipt.decision.outcome==='pass') {
                const reported=engine.report(ticket.id,{state:'ready',summary:receipt.decision.reason})
                returnEvidence(store,ticket,reported.updatedAt,receipt.decision.reason,'等待事项目标确认','录制验收 '+last.id)
                reconcileOperator(store,reported,thread,last.id,receipt.decision)
              } else reconcileOperator(store,ticket,thread,last.id,receipt.decision)
            })
          }
        } else {
          // Historical fixtures without a recorded review preserve their explicit relation checks.
          for (const turn of operatorCandidates(turns,dispatch.id,Date.parse(ticket.createdAt)).filter(t=>related(t,ticket,request)))
            observeTurn(store,ticket,thread,turn)
        }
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
    const direct = new Set(dingtalk.filter(item => item.addressed === 'direct').map(item => item.conversationId))
    for (const item of kase.signals) {
      await advance(Date.parse(item.at))
      if (item.kind==='codex') {
        if(assessment&&item.text) archive('codex',{id:key(item.threadId,item.turnId,'user',item.text),kind:'user-message',group:item.threadId,
          at:Date.parse(item.at),text:item.text,detail:{turn:item.turnId,sentBy:item.by==='operator'?'operator':'superagent'}},item.workspace)
        continue
      }
      if (isOwnNotice(item.text)) continue
      const text = item.text.trim().slice(0, 4000) || `[${item.messageType || '消息'}]`
      const message={ conversationId:item.conversationId,messageId:item.messageId,senderId:item.senderId,human:true as const,
        at:item.at,text,addressed:item.addressed??(direct.has(item.conversationId)?'direct' as const:undefined),replyToMessageId:item.quotedMessageId }
      if(assessment){
        archive('dingtalk',{id:key(item.conversationId,item.messageId),kind:'message',group:item.conversationId,at:Date.parse(item.at),text,
          direction:item.operator?'out':'in', detail:{message:item.messageId,sender:item.senderId,direct:message.addressed==='direct',
            mention:message.addressed==='mention',quote:item.quotedMessageId}})
        assessment.admit(message)
      } else {
        const result=receiveDingTalk(intake,message)
        if(typeof result!=='string') log({type:'error',message:`message ${item.messageId} not accepted: ${result.manual}`})
      }
      await settle()
    }
    await advance(clock + TAIL_MS)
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
      ...store.tickets.list().map(ticket => ({ kind: 'ticket' as const, id: ticket.id, title: ticket.title,
        messages: [ticket.origin.triggerId, ...ticket.origin.triggerIds, ...ticket.inputs.flatMap(input => input.kind === 'trigger' ? [input.triggerId] : [])]
          .flatMap(id => (meta => meta ? [meta.messageId] : [])(dingTalkMeta(store.triggers.get(id)?.meta))).concat(attributed(ticket.id)),
        chats: [...new Set([...(boundChat.get(ticket.id) ? [boundChat.get(ticket.id)!] : []), ...picked(ticket.id)])],
        ...(ticket.ended ? { ended: ticket.ended.outcome } : {}) })),
      ...matters.list(true).filter(matter=>!store.matterMode || !matter.ticketId).map(matter => ({ kind: 'matter' as const, id: matter.id, title: matter.title,
        messages: [...new Set([...matter.sources.filter(source => source.source === 'DingTalk').map(source => source.reference), ...attributed(matter.id), ...filed(matter.id)])],
        chats: picked(matter.id),
        ...(matter.ticketId ? { ended: `ticket:${matter.ticketId}` } : matter.closed ? { ended: 'closed' } : {}) })),
    ]
    await effects.drain()
    if (kase.recordedDecisions && receiptIndex!==kase.recordedDecisions.length) throw new Error('Unused recorded decisions')
    return { events, works, calls, recordedDecisions:captured, timeline }
  } catch (error) {
    return { events, works: [], calls, error: error instanceof Error ? error.message : String(error) }
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
}
