/**
 * Replays one evaluation case through the live judging code in a sandbox. A fresh SQLite store holds only the operator's
 * identity; a virtual clock follows the case's signals; DingTalk messages enter through the DingTalk source, the intake
 * route, the ticket progress judgment, announced steps and the conversation follow-up exactly as they run live, with the
 * real model. Nothing leaves the sandbox: sending to Codex, creating a chat and messaging DingTalk are only recorded, and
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
import { chatStep, conversationFollowup, followConversations, type ChatStep, type FollowupDecision, type FollowupInput } from '../conversation-followup.ts'
import { isOwnNotice, sentNotice } from '../dingtalk-notify.ts'
import { Effects } from '../effects.ts'
import type { IntakeReview } from '../intake-review.ts'
import { routeIntake } from '../intake-route.ts'
import { attribution, workChats, type RecentChat } from '../attribution.ts'
import { candidateCard, candidateTrigger } from '../links.ts'
import { MatterMemory } from '../matter-memory.ts'
import { Store } from '../store.ts'
import { watchTicketProgress, type ProgressDecision, type ProgressInput } from '../ticket-progress.ts'
import { ticketStep, ticketSteps } from '../ticket-steps.ts'
import type { MainToolsHost } from '../tools/main.ts'
import type { CodexSignal, DingTalkSignal, EvalCase } from './cases.ts'

const STEP_MS = 15_000
/** After the last signal, quiet windows and countdowns still run out. */
const TAIL_MS = 20 * 60_000
const OPERATOR_ACTIVE_MS = 10 * 60_000
const CONTEXT_LIMIT = 12

export type ReplayEvent = { at: string } & (
  | { type: 'intake'; messageId: string; route: string; ticketId?: string; matterId?: string; reason?: string; refused?: string; attributedTo?: string; via?: string }
  | { type: 'ticket'; ticketId: string; title: string; messageId?: string; existingChat?: string }
  | { type: 'codex_start'; ticketId: string; chat: string | null; newChat: boolean }
  | { type: 'codex_send'; target: string; text: string; ticketId?: string; conversationId?: string }
  | { type: 'progress'; ticketId: string; decision: ProgressDecision; evidence: string[] }
  | { type: 'followup'; conversationId: string; decision: FollowupDecision; evidence: string[]; chat?: string }
  | { type: 'step'; target: 'ticket' | 'chat'; id: string; text: string; evidence: string[]; chat?: string; ticketId?: string; conversationId: string }
  | { type: 'step_end'; target: 'ticket' | 'chat'; id: string; state: string; why?: string }
  | { type: 'notice'; text: string }
  | { type: 'error'; message: string })

export interface WorkSnapshot { kind: 'ticket' | 'matter'; id: string; title: string; messages: string[]; chats: string[]; ended?: string }
export interface ReplayOutcome { events: ReplayEvent[]; works: WorkSnapshot[]; calls: number; error?: string }

export interface ReplayHost {
  sandboxRoot: string
  sources: SourceRegistry & SourceScope
  settings: Settings
  intake(input: object): Promise<IntakeReview>
  progress(input: ProgressInput): Promise<ProgressDecision>
  followup(input: FollowupInput): Promise<FollowupDecision>
  projects(): Promise<{ path: string; label: string }[]>
  signal: AbortSignal
}

const iso = (time: number) => new Date(time).toISOString()

export async function replayCase(host: ReplayHost, kase: EvalCase): Promise<ReplayOutcome> {
  const directory = mkdtempSync(join(host.sandboxRoot, 'sandbox-'))
  const store = new Store(join(directory, 'state.sqlite'))
  const events: ReplayEvent[] = []
  let calls = 0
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
    const turnsOf = (threadId: string): ThreadTurn[] => codex.filter(turn => turn.threadId === threadId && Date.parse(turn.at) <= clock).map(turn => {
      const ended = turn.endedAt !== undefined && Date.parse(turn.endedAt) <= clock
      return { id: turn.turnId, by: turn.by as ThreadTurn['by'], startedAt: Date.parse(turn.at), status: ended ? turn.status as ThreadTurn['status'] : 'running',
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
    const executor = {
      start(ticket: Ticket, assignment: Assignment) {
        const existing = ticket.codexTarget?.threadId
        const chat = existing ?? dshChats.find(id => ![...boundChat.values()].includes(id))
        if (chat) boundChat.set(ticket.id, chat)
        log({ type: 'codex_start', ticketId: ticket.id, chat: existing ?? null, newChat: !existing })
        later.push(() => { engine.assignmentStarted(ticket.id, assignment.id) })
      },
      deliver(ticket: Ticket, assignment: Assignment) {
        const texts = ticket.inputs.filter(input => ticket.undelivered.includes(input.id))
          .map(input => input.kind === 'note' || input.kind === 'text' ? input.text : input.kind === 'trigger' ? store.triggers.get(input.triggerId)?.text ?? '' : input.kind)
        if (!texts.length) return
        log({ type: 'codex_send', target: boundChat.get(ticket.id) ?? `ticket:${ticket.id}`, ticketId: ticket.id, text: texts.join('\n---\n').slice(0, 2000) })
        const ids = [...ticket.undelivered]
        later.push(() => { engine.inputsDelivered(ticket.id, assignment.id, ids) })
      },
      stop() {},
    }
    const outbox = { send: (message: { text: string }) => { log({ type: 'notice', text: message.text.slice(0, 400) }) }, status: () => undefined, withdraw() {} }
    engine = new Engine({ repo: store, policy: () => settingsPolicy(store.settings(), host.sources), scope: host.sources, executor, outbox,
      assessor: { request: (candidate: Candidate) => effects.enqueue('assessment', candidate.evalId, { triggerId: candidate.triggers[0]!.id }) },
      assessOnIntake: trigger => trigger.source !== 'dingtalk' || !!trigger.addressed,
      requesterConfirmation: (ticket, trigger) => ticket.executionTarget === 'codex' && dingTalkRequesterConfirmation(trigger),
      prepareTicket: (ticket, outcome) => ({ ...ticket, executionTarget: 'codex', ...(outcome.codexTarget ? { codexTarget: outcome.codexTarget } : {}) }),
      now: () => iso(clock),
      emit: event => {
        if (event.type !== 'ticket.created') return
        const ticket = store.tickets.get(event.data.ticketId)
        const origin = ticket && dingTalkMeta(store.triggers.get(ticket.origin.triggerId)?.meta)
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
        live: () => engine.candidate(triggerId)?.evalId === evalId,
        review: async input => { calls++; return host.intake(input) }, projects: () => host.projects(),
        chats: async () => recentChats() }, candidate, card)
      if (routed) log({ type: 'intake', ...routed })
    }, { limit: () => 1 })

    const propose = ticketSteps({ store, effects, now: () => clock, authorized: () => true, paused: () => false,
      operatorActive: ticket => operatorActiveIn(boundChat.get(ticket.id)),
      engine: { note: (ticketId, text) => engine.note(ticketId, text) },
      announce: (ticket, step) => log({ type: 'step', target: 'ticket', id: step.id, text: step.step, evidence: step.evidence.map(item => item.id),
        ticketId: ticket.id, conversationId: dingTalkMeta(store.triggers.get(ticket.origin.triggerId)?.meta)?.conversationId ?? '',
        ...(boundChat.get(ticket.id) ? { chat: boundChat.get(ticket.id)! } : {}) }) })
    watchTicketProgress({ store, effects, now: () => clock, authorized: () => true, paused: () => false, propose,
      turns: async ticket => (chat => chat ? turnsOf(chat) : [])(boundChat.get(ticket.id)),
      operatorActive: ticket => operatorActiveIn(boundChat.get(ticket.id)),
      judge: async input => { calls++; const decision = await host.progress(input)
        log({ type: 'progress', ticketId: input.ticket.id, decision, evidence: input.new_evidence.map(item => item.id) }); return decision } })
    const activities = (): CodexActivity[] => [...new Set(codex.filter(turn => turn.role === 'operator' && Date.parse(turn.at) <= clock).map(turn => turn.threadId))]
      .map(threadId => { const turn = codex.find(item => item.threadId === threadId)!
        return { threadId, workspace: turn.workspace, title: threadId.slice(0, 8), state: 'finished' as const, at: turn.at } })
    followConversations({ store, effects, now: () => clock, paused: () => false,
      activities: async () => activities(), turns: async chat => turnsOf(chat.threadId),
      send: async (chat, prompt) => { log({ type: 'codex_send', target: chat.threadId, text: prompt.slice(0, 2000) }); return 'sent' },
      say: (_id, text) => log({ type: 'notice', text: text.slice(0, 400) }),
      judge: async input => { calls++; const decision = await host.followup(input)
        log({ type: 'followup', conversationId: input.conversation, decision, evidence: input.new_messages.map(item => item.id),
          ...(input.operator_codex_chat ? { chat: input.operator_codex_chat.title } : {}) }); return decision } })

    effects.start()
    const intake: DingTalkIntake = { scope: {}, getTrigger: id => store.triggers.get(id),
      getReference: id => store.triggers.disposition(id)?.filtered ? undefined : store.triggers.get(id),
      receive: trigger => engine.receive(trigger), confirmMention: id => engine.confirmMention(id) }
    const announced = new Map<string, string>()
    const settle = async () => {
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
      // Steps end by being sent, held or dropped; record how, once.
      for (const name of [...store.keys(ticketStep), ...store.keys(chatStep)]) {
        const step = store.get(name) as { id: string; state: string; why?: string } | undefined
        if (step && step.state !== 'announced' && announced.get(step.id) !== step.state) {
          announced.set(step.id, step.state)
          log({ type: 'step_end', target: name.startsWith('chat-step:') ? 'chat' : 'ticket', id: step.id, state: step.state, ...(step.why ? { why: step.why } : {}) })
        }
        if (step?.state === 'announced' && !announced.has(step.id) && name.startsWith('chat-step:')) {
          const chat = step as unknown as ChatStep
          log({ type: 'step', target: 'chat', id: step.id, text: chat.step, evidence: chat.evidence.map(item => item.id), chat: chat.chat.threadId,
            conversationId: chat.conversationId })
        }
        if (step?.state === 'announced') announced.set(step.id, 'announced')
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
      if (item.kind !== 'dingtalk' || isOwnNotice(item.text)) continue
      const text = item.text.trim().slice(0, 4000) || `[${item.messageType || '消息'}]`
      const result = receiveDingTalk(intake, { conversationId: item.conversationId, messageId: item.messageId, senderId: item.senderId, human: true,
        at: item.at, text, ...(item.addressed ? { addressed: item.addressed } : direct.has(item.conversationId) ? { addressed: 'direct' } : {}), ...(item.quotedMessageId ? { replyToMessageId: item.quotedMessageId } : {}) })
      if (typeof result !== 'string') log({ type: 'error', message: `message ${item.messageId} not accepted: ${result.manual}` })
      await settle()
    }
    await advance(clock + TAIL_MS)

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
      ...matters.list(true).map(matter => ({ kind: 'matter' as const, id: matter.id, title: matter.title,
        messages: [...new Set([...matter.sources.filter(source => source.source === 'DingTalk').map(source => source.reference), ...attributed(matter.id), ...filed(matter.id)])],
        chats: [...new Set([...matter.sources.flatMap(source => (record => record?.chat ? [record.chat.threadId] : [])(store.get(conversationFollowup(source.group)))),
          ...picked(matter.id)])],
        ...(matter.ticketId ? { ended: `ticket:${matter.ticketId}` } : matter.closed ? { ended: 'closed' } : {}) })),
    ]
    await effects.drain()
    return { events, works, calls }
  } catch (error) {
    return { events, works: [], calls, error: error instanceof Error ? error.message : String(error) }
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
}
