/**
 * Routes one admitted DingTalk request: attribution first, then the isolated intake judgment, then the host carries out its
 * route. The live runtime and replay evaluation both run this, so a replay judges exactly what runs live.
 *
 * Attribution places the message in an open piece of work from deterministic links before the model sees it, and the card
 * says so. Afterwards the host keeps the message with that work unless the judgment started separate work: a chatter message
 * still becomes the matter's evidence, and a message the judgment could not route is not lost. The host also repairs what a
 * model gets wrong in form rather than substance: an over-long note or reason is cut, and the operator's own message to a
 * colleague that was judged a request is kept as a matter, since it can never start a ticket.
 */
import { key, type Candidate, type Engine } from '../core/index.ts'
import { dingTalkMeta } from '../sources/dingtalk.ts'
import { attribute, attribution, attributionCard, recordAttribution, type RecentChat } from './attribution.ts'
import { operatorChat } from './dingtalk-notify.ts'
import { intakeWorkspaces, type IntakeReview } from './intake-review.ts'
import { candidateTrigger } from './links.ts'
import { MatterMemory } from './matter-memory.ts'
import type { Store } from './store.ts'
import { applyIntakeRoute, type MainToolsHost } from './tools/main.ts'

const NOTE_LIMIT = 30
const REASON_LIMIT = 480

export interface IntakeRouteHost {
  engine: Pick<Engine, 'candidate' | 'candidateDelivered' | 'decide'>
  store: Store
  toolHost: MainToolsHost
  review(input: object): Promise<IntakeReview>
  projects(): Promise<{ path: string; label: string }[]>
  chats(): Promise<RecentChat[]>
  signal: AbortSignal
  /** False once the evaluation ended, DSH paused or is closing; the route is then dropped. */
  live(): boolean
  now(): number
}
export interface IntakeRouted { messageId: string; route: string; ticketId?: string; matterId?: string; reason?: string; refused?: string
  attributedTo?: string; via?: string }

/** Cuts a routing note to its word limit and a reason to its length limit, instead of refusing the route for it. */
function trimmed(route: IntakeReview): IntakeReview {
  if (route.kind === 'find_workspace') return route
  const note = route.note?.trim()
  const words = note ? note.match(/[\u4e00-\u9fff]|[^\s\u4e00-\u9fff]+/g) ?? [] : []
  return { ...route, ...(note && words.length > NOTE_LIMIT ? { note: words.slice(0, NOTE_LIMIT).join('').slice(0, 200) } : {}),
    ...(route.reason && route.reason.length > REASON_LIMIT ? { reason: route.reason.slice(0, REASON_LIMIT) } : {}) }
}

export async function routeIntake(host: IntakeRouteHost, candidate: Candidate, card: Record<string, unknown>): Promise<IntakeRouted | undefined> {
  const trigger = candidateTrigger(candidate)
  const { evalId } = candidate
  const meta = dingTalkMeta(trigger.meta)
  if (!meta || !host.live()) return undefined
  const chats = await host.chats().catch(() => [])
  const placed = attribute(host.store, trigger, chats, host.now())
  host.engine.candidateDelivered(evalId)
  const { next_action: _mainSessionInstructions, ...evidence } = card
  const input = { candidate: { ...evidence, attribution: attributionCard(placed, chats) }, workspaces: null }
  // Recorded before the route so the host lets the route attach the message to its ticket in any thread.
  if (placed.work) recordAttribution(host.store, trigger, placed, new Date(host.now()).toISOString())
  let route = await host.review(input)
  if (!host.live()) return undefined
  let workspaces: Awaited<ReturnType<typeof intakeWorkspaces>> = []
  if (route.kind === 'find_workspace') {
    workspaces = await intakeWorkspaces(await host.projects(), route.search_terms, host.signal)
    if (!host.live()) return undefined
    route = await host.review({ ...input, workspaces })
  }
  if (!host.live()) return undefined
  if (route.kind === 'find_workspace') route = { kind: 'manual', reason: '未能从已授权且登记的项目中核实本次请求的工作区。' }
  const decided = trimmed(route) as Exclude<IntakeReview, { kind: 'find_workspace' }>
  route = decided
  const { selfChat, operator } = operatorChat(host.store)
  if (decided.kind === 'accept' && trigger.actor.id === operator && meta.conversationId !== selfChat) {
    // The operator's own message to someone else is their work, never a request to DSH.
    route = { kind: 'matter', ...(placed.work?.kind === 'matter' ? { matter_id: placed.work.id } : { title: decided.title ?? trigger.text.slice(0, 60) }),
      memory_progress: trigger.text.replace(/\s+/g, ' ').slice(0, 350), reason: '操作者发给同事的消息，记为操作者自己在推的事' }
  }
  const continued = route.kind === 'accept' && decided.codex_thread_id ? chats.find(chat => chat.threadId === decided.codex_thread_id) : undefined
  // A new ticket needs a workspace the host offered: one the search found, or the one of the Codex chat it continues.
  if (route.kind === 'accept' && !workspaces.some(project => project.path === decided.codex_workspace)
    && !(continued && continued.workspace === decided.codex_workspace)) {
    route = { kind: 'manual', reason: '未能从已授权且登记的项目中核实本次请求的工作区。' }
  }
  // With several open tickets in the conversation, the judgment chooses; its choice places the message in that one.
  if (route.kind === 'attach' && route.ticket_id && !placed.work) {
    const chosen = placed.candidates.find(work => work.ticketId === route.ticket_id && work.conversations.includes(meta.conversationId))
    if (chosen) recordAttribution(host.store, trigger, { work: chosen, via: 'judgment', detail: '同一会话里有多件事，由判断选定', candidates: [] },
      new Date(host.now()).toISOString())
  }
  const tools = Object.create(host.toolHost) as MainToolsHost & { continuableChat?: (threadId: string) => RecentChat | undefined }
  tools.continuableChat = threadId => chats.find(chat => chat.threadId === threadId)
  const result = await applyIntakeRoute(tools, trigger.id, evalId, route as Exclude<IntakeReview, { kind: 'find_workspace' }>)
  const refused = 'refused' in result ? String(result.refused) : undefined
  if (refused && host.live()) host.engine.decide(trigger.id, { kind: 'unavailable', evalId, reason: refused.slice(0, 400), audit: { manual: true } })
  const decisionId = host.store.triggers.disposition(trigger.id)?.decisionId
  const decision = decisionId ? host.store.decisions.get(decisionId) : undefined
  const matterId = typeof decision?.audit?.matter === 'string' ? decision.audit.matter : undefined
  // Separate work it started, or a different matter, takes the message; otherwise it stays with the work attribution found.
  const elsewhere = (route.kind === 'accept' && !!decision?.ticketId) || (matterId && matterId !== placed.work?.id)
  if (elsewhere) host.store.delete(attribution(trigger.id))
  else if (placed.work?.kind === 'matter' && !matterId) {
    const memory = new MatterMemory(host.store)
    const matter = memory.list().find(item => item.id === placed.work!.id)
    if (matter) memory.applyFollowup(matter.id, { title: matter.title, progress: matter.progress, next: matter.next, action: matter.action },
      [{ evidenceId: key('matter-dingtalk', trigger.id), source: 'DingTalk', at: trigger.at, group: meta.conversationId, reference: meta.messageId,
        content: trigger.text.slice(0, 1000), triggerId: trigger.id, sender: trigger.actor.id, ...(trigger.addressed ? { addressed: trigger.addressed } : {}) }])
  }
  return { messageId: meta.messageId, route: route.kind, ...(decision?.ticketId ? { ticketId: decision.ticketId } : {}),
    ...(matterId ? { matterId } : {}), ...('reason' in route && route.reason ? { reason: String(route.reason).slice(0, 300) } : {}),
    ...(refused ? { refused } : {}), ...(placed.work && !elsewhere ? { attributedTo: placed.work.id, via: placed.via } : {}) }
}
