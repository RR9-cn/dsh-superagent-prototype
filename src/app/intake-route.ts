/**
 * Routes one admitted DingTalk request: attribution first, then the isolated intake judgment, then the host carries out its
 * route. The live runtime and replay evaluation both run this, so a replay judges exactly what runs live.
 *
 * Attribution places the message in an open piece of work from deterministic links before the model sees it, and the card
 * says so. The judgment only says whether the message is new work (a ticket to start or a matter to track); otherwise it is
 * about existing work, which the judgment may name when the links found none. The host then keeps the message with that
 * work: a message about an open ticket is evidence the follow-up judges with the rest of the conversation, and forwards to
 * the ticket's Codex chat when it should get there (see work-followup.ts); one about a completed ticket resumes it. The host also
 * repairs what a model gets wrong in form rather than substance: an over-long note or reason is cut, and the operator's own
 * message to a colleague that was judged a request is kept with their work, since it can never start a ticket.
 */
import { key, type Candidate, type Engine } from '../core/index.ts'
import { dingTalkMeta } from '../sources/dingtalk.ts'
import { attribute, attribution, attributionCard, openWorks, recordAttribution, type RecentChat, type Work } from './attribution.ts'
import { imageMarker, safeBody } from './dingtalk-image.ts'
import { shortAddition } from './dingtalk-memory-signal.ts'
import { operatorChat } from './dingtalk-notify.ts'
import { intakeWorkspaces, type IntakeReview } from './intake-review.ts'
import { candidateTrigger, completedDingTalkWork, openDingTalkWork } from './links.ts'
import { MatterMemory } from './matter-memory.ts'
import type { Store } from './store.ts'
import { applyIntakeRoute, type MainToolsHost, type RouteItemSchema } from './tools/main.ts'
import type { z } from 'zod'

const NOTE_LIMIT = 30
const REASON_LIMIT = 480

export interface IntakeRouteHost {
  engine: Pick<Engine, 'candidate' | 'candidateDelivered' | 'decide'>
  store: Store
  toolHost: MainToolsHost
  review(input: object): Promise<IntakeReview>
  projects(): Promise<{ path: string; label: string }[]>
  chats(): Promise<RecentChat[]>
  /** The authorized workspace where work on the operator's own machine outside any repository runs, such as DSH's configuration. */
  localWorkspace?: string | undefined
  signal: AbortSignal
  /** False once the evaluation ended, DSH paused or is closing; the route is then dropped. */
  live(): boolean
  strictAttribution?: boolean
  fixedAttribution?: boolean
  now(): number
}
export interface IntakeRouted { messageId: string; route: string; judged: string; ticketId?: string; matterId?: string; reason?: string
  refused?: string; attributedTo?: string; via?: string; delivered?: boolean }
type Item = Omit<z.infer<typeof RouteItemSchema>, 'trigger_id'>

/** The most a descriptive field may hold when the host applies the route; a longer one is cut rather than refused. */
const FIELD_LIMITS = { title: 200, memory_progress: 350, memory_next: 180, matter_decision: 300, matter_question: 300 } as const
/** Cuts a routing note to its word limit, a reason and each descriptive field to its length, instead of refusing the route for it. */
function trimmed(route: IntakeReview): IntakeReview {
  if (route.kind === 'find_workspace') return route
  const note = route.kind === 'accept' ? route.note?.trim() : undefined
  const words = note ? note.match(/[\u4e00-\u9fff]|[^\s\u4e00-\u9fff]+/g) ?? [] : []
  const fields = Object.fromEntries(Object.entries(FIELD_LIMITS).flatMap(([name, max]) => {
    const value = (route as Record<string, unknown>)[name]
    return typeof value === 'string' && value.length > max ? [[name, value.slice(0, max)]] : []
  }))
  return { ...route, ...fields, ...(note && words.length > NOTE_LIMIT ? { note: words.slice(0, NOTE_LIMIT).join('').slice(0, 200) } : {}),
    ...(route.reason && route.reason.length > REASON_LIMIT ? { reason: route.reason.slice(0, REASON_LIMIT) } : {}) } as IntakeReview
}

export async function routeIntake(host: IntakeRouteHost, candidate: Candidate, card: Record<string, unknown>): Promise<IntakeRouted | undefined> {
  const trigger = candidateTrigger(candidate)
  const { evalId } = candidate
  const meta = dingTalkMeta(trigger.meta)
  if (!meta || !host.live()) return undefined
  const chats = await host.chats().catch(() => [])
  const assigned=host.fixedAttribution ? host.store.get(attribution(trigger.id)) : undefined
  const assignedWork=assigned && openWorks(host.store,host.now(),true).find(w=>w.id===assigned.workId)
  const found = host.fixedAttribution ? {work:assignedWork,via:assignedWork?assigned?.via:undefined,candidates:assignedWork?[assignedWork]:[]} :
    attribute(host.store, trigger, chats, host.now())
  const placed = host.strictAttribution && found.via==='conversation' && found.work
    ? { candidates: [found.work,...found.candidates] } : found
  host.engine.candidateDelivered(evalId)
  const { next_action: _mainSessionInstructions, ...evidence } = card
  const passive = imageMarker(trigger.text) || shortAddition(trigger.text)
  const sameRequester = passive ? placed.candidates.filter(work=>{
    const ticket = work.ticketId && host.store.tickets.get(work.ticketId)
    return ticket && ticket.mandate.actor.source==='dingtalk' && ticket.mandate.actor.id===meta.senderId
  }).map(work=>work.id) : []
  const candidateData = { ...evidence, attribution: attributionCard(placed, chats),
    ...(passive && { same_requester_work_ids:sameRequester }) }
  const input = { candidate: JSON.parse(JSON.stringify(candidateData, (_key,value)=>
    typeof value === 'string' ? safeBody(value) : value)), workspaces: null }
  // Recorded before the route so the host lets the route attach the message to its ticket in any thread.
  if (placed.work) recordAttribution(host.store, trigger, placed, new Date(host.now()).toISOString())
  let route = await host.review(input)
  if (!host.live()) return undefined
  let workspaces: Awaited<ReturnType<typeof intakeWorkspaces>> = []
  if (route.kind === 'find_workspace') {
    workspaces = (await intakeWorkspaces(await host.projects(), route.search_terms, host.signal))
      .map(project => project.path === host.localWorkspace ? { ...project, local_operations: true as const } : project)
    if (!host.live()) return undefined
    route = await host.review({ ...input, workspaces })
  }
  if (!host.live()) return undefined
  if (route.kind === 'find_workspace') route = { kind: 'manual', reason: '未能从已授权且登记的项目中核实本次请求的工作区。' }
  const decided = trimmed(route) as Exclude<IntakeReview, { kind: 'find_workspace' }>
  const { selfChat, operator } = operatorChat(host.store)
  const now = new Date(host.now()).toISOString()
  const text = safeBody(trigger.text).replace(/\s+/g, ' ').trim()
  let judged: Exclude<IntakeReview, { kind: 'find_workspace' }> = decided
  if (passive && judged.kind !== 'existing' && judged.kind !== 'manual') judged = {kind:'ignore',reason:'补充证据不构成独立请求'}
  // The operator's own message to someone else is their work, never a request to DSH.
  if (judged.kind === 'accept' && trigger.actor.id === operator && meta.conversationId !== selfChat) {
    judged = placed.work ? { kind: 'existing', reason: '操作者发给同事的消息，归到这件事' }
      : { kind: 'matter', title: decided.kind === 'accept' ? decided.title : text.slice(0, 60), memory_progress: text.slice(0, 350),
        reason: '操作者发给同事的消息，记为操作者自己在推的事' }
  }
  // Chatter that attribution placed still belongs to that work.
  if (judged.kind === 'ignore' && placed.work) judged = { kind: 'existing', ...(judged.reason ? { reason: judged.reason } : {}) }
  if (host.fixedAttribution && !assignedWork) judged = {kind:'manual',reason:'统一评估尚未给出可用事项归属'}
  else if (host.fixedAttribution && judged.kind==='existing') judged={...judged,work_id:assignedWork?.id}
  else if (host.fixedAttribution && judged.kind==='matter') judged={kind:'existing',work_id:assignedWork?.id,reason:judged.reason}
  else if (host.fixedAttribution && judged.kind==='accept') judged={...judged,matter_id:assignedWork?.matterId??assignedWork?.id}
  else if (host.fixedAttribution && judged.kind==='stop' &&
    host.store.tickets.get(judged.ticket_id)?.matterId!==(assignedWork?.matterId??assignedWork?.id))
    judged={kind:'manual',reason:'停止命令与已评估事项不一致'}
  let item: Item
  let delivered = false
  switch (judged.kind) {
    case 'accept': {
      const continued = judged.codex_thread_id ? chats.find(chat => chat.threadId === judged.codex_thread_id) : undefined
      // A new ticket needs a workspace the host offered: one the search found, or the one of the Codex chat it continues.
      if (!workspaces.some(project => project.path === judged.codex_workspace) && !(continued && continued.workspace === judged.codex_workspace)) {
        item = { kind: 'manual', reason: '未能从已授权且登记的项目中核实本次请求的工作区。' }
        break
      }
      // Starting separate work is the judgment's answer; the tickets it was shown count as reviewed.
      const prior = [...openDingTalkWork(host.store, trigger), ...completedDingTalkWork(host.store, trigger)].map(ticket => ticket.ticket_id)
      item = { ...judged, reviewed_ticket_ids: prior, ...(prior.length && !judged.reason ? { reason: '入口判断为新的一件事' } : {}) }
      break
    }
    case 'matter': item = { ...judged, memory_progress: judged.memory_progress || text.slice(0, 350) }; break
    case 'stop': case 'manual': item = judged; break
    case 'ignore': item = { kind: 'ignore', reason: judged.reason || '不是新的事，也不属于开着的事' }; break
    case 'existing': {
      const chosen = judged.work_id ? judged.work_id : placed.work?.id
      const work: Work | undefined = [placed.work, ...placed.candidates].find(item => !!item && !!chosen && (item.id === chosen || item.ticketId === chosen))
      if (work && work !== placed.work) {
        recordAttribution(host.store, trigger, { work, via: 'judgment', detail: '由入口判断选定', candidates: [] }, now)
      }
      const completed = !work && chosen ? completedDingTalkWork(host.store, trigger).find(ticket => ticket.ticket_id === chosen) : undefined
      if (!passive && completed && !(trigger.actor.id === operator && meta.conversationId !== selfChat)) {
        // Asking again about a completed ticket resumes it under its Mandate.
        delivered = true
        item = { kind: 'attach', ticket_id: completed.ticket_id, note: '同一会话里对已完成工单的后续消息' }
      } else if (work?.kind === 'ticket' && work.ticketId) {
        // The follow-up judges it with the rest of the conversation, and forwards it to Codex when it should get there.
        item = { kind: 'ignore', reason: `作为工单 ${work.ticketId} 的证据，交给跟进判断` }
      } else if (work?.kind === 'matter') {
        const matter = new MatterMemory(host.store).list().find(entry => entry.id === work.id)
        item = { kind: 'matter', matter_id: work.id, memory_progress: (matter?.progress || text).slice(0, 350), ...(matter?.next ? { memory_next: matter.next.slice(0, 180) } : {}) }
      } else {
        item = { kind: 'ignore', reason: judged.reason || '判为已有的事，但没有找到这件事' }
      }
      break
    }
  }
  route = item as IntakeReview
  const tools = Object.create(host.toolHost) as MainToolsHost & { continuableChat?: (threadId: string) => RecentChat | undefined }
  tools.continuableChat = threadId => chats.find(chat => chat.threadId === threadId)
  const result = await applyIntakeRoute(tools, trigger.id, evalId, item)
  const refused = 'refused' in result ? String(result.refused) : undefined
  if (refused && host.live()) host.engine.decide(trigger.id, { kind: 'unavailable', evalId, reason: refused.slice(0, 400), audit: { manual: true } })
  const decisionId = host.store.triggers.disposition(trigger.id)?.decisionId
  const decision = decisionId ? host.store.decisions.get(decisionId) : undefined
  const matterId = typeof decision?.audit?.matter === 'string' ? decision.audit.matter : undefined
  // Separate work it started, or a different matter, takes the message; otherwise it stays with the work attribution found.
  const elsewhere = (item.kind === 'accept' && !!decision?.ticketId) || (matterId && matterId !== placed.work?.id)
  if (elsewhere && !host.fixedAttribution) host.store.delete(attribution(trigger.id))
  else if (placed.work?.kind === 'matter' && !matterId) {
    const memory = new MatterMemory(host.store)
    const matter = memory.list().find(item => item.id === placed.work!.id)
    if (matter) memory.applyFollowup(matter.id, { title: matter.title, progress: matter.progress, next: matter.next, action: matter.action },
      [{ evidenceId: key('matter-dingtalk', trigger.id), source: 'DingTalk', at: trigger.at, group: meta.conversationId, reference: meta.messageId,
        content: safeBody(trigger.text).slice(0, 1000), triggerId: trigger.id, sender: trigger.actor.id, ...(trigger.addressed ? { addressed: trigger.addressed } : {}) }])
  }
  return { messageId: meta.messageId, route: item.kind, judged: decided.kind, ...(delivered && !refused ? { delivered: true } : {}),
    ...(decision?.ticketId ? { ticketId: decision.ticketId } : {}),
    ...(matterId ? { matterId } : {}), ...(item.reason ? { reason: String(item.reason).slice(0, 300) } : {}),
    ...(refused ? { refused } : {}), ...(placed.work && !elsewhere ? { attributedTo: placed.work.id, via: placed.via } : {}) }
}
