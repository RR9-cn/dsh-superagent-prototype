/**
 * Follows each open piece of work, an open Codex ticket or an open matter, in one place. Messages said in its DingTalk
 * conversations after the last look, other than ones attributed to other work, are judged once they have been quiet for
 * two minutes, together with the work's state and its Codex chat: DSH's own chat for a ticket, the operator's own chat for
 * a matter. The judgment records, forwards a person's messages to a ticket's Codex chat, advances one step, or says the
 * work looks done. A forwarded message is what someone asked or answered, so it goes at once; a step is DSH's own idea, so
 * it is announced first and sent two minutes later unless the operator says 「等等」 (see work-steps.ts). A matter's state and duplicates in the same
 * conversation are updated from the judgment. The raw messages stay the source; a failed or wrong look is corrected by the
 * next one.
 */
import { returnEvidence } from './matter-return.ts'
import { z } from 'zod'
import { key, ticketStage, type Ticket } from '../core/index.ts'
import { family } from '../kv.ts'
import { dingTalkMeta } from '../sources/dingtalk.ts'
import type { CodexActivity } from '../executor/codex-activity.ts'
import type { ThreadTurn } from '../executor/codex-thread-log.ts'
import { attribution, openWorks, plain, workChats, type Work } from './attribution.ts'
import { isOwnNotice, operatorChat, stopRequest } from './dingtalk-notify.ts'
import { imageMarker, safeBody, type ImageReading } from './dingtalk-image.ts'
import type { DingTalkOrigin } from './dingtalk-origin.ts'
import { shortAddition, routineAcknowledgement } from './dingtalk-memory-signal.ts'
import { PollAgain, type Effects } from './effects.ts'
import { MatterMemory, type Matter } from './matter-memory.ts'
import type { Store } from './store.ts'
import { currentWaiting } from './ticket-waiting.ts'
import { holdRequest, currentStep, workStep, type CollectionStepProof, type WorkChat, type WorkEvidence, type WorkStep } from './work-steps.ts'

/** New messages are judged once their conversations have been quiet this long, so a burst is judged together. */
export const FOLLOW_QUIET_MS = 2 * 60_000
/** At most this many steps per piece of work per Beijing day, unless the Eval settings say otherwise. */
export const FOLLOW_DAILY_STEPS = 12
/** At most this many judgments per piece of work per Beijing day, unless the Eval settings say otherwise. */
export const FOLLOW_DAILY_JUDGMENTS = 48
/** At most this many new messages go into one judgment; the newest are kept. */
export const FOLLOW_EVIDENCE_LIMIT = 30
/** A first look reaches back at most this far, and never before following started. */
const FIRST_LOOK_MS = 6 * 3_600_000
const SCAN_MS = 60_000
const KEPT_DECISIONS = 20
const CONVERSATION_READ = 200
const BEIJING = 8 * 3_600_000

const text = (max: number) => z.string().trim().max(max)
/**
 * One judgment. Only `kind` and, for a forward, an advance or done, the cited `evidence_ids` matter; every other field may be missing
 * or malformed, in which case it is dropped and the host fills what it can.
 */
export const FollowDecision = z.object({
  kind: z.enum(['record', 'forward', 'advance', 'done']).catch('record'),
  step: text(300).nullish().catch(undefined),
  evidence_ids: z.array(z.string()).max(8).nullish().catch(undefined),
  question_status: z.enum(['blocking','alternative']).optional(),
  state: z.object({
    progress: text(500).nullish().catch(undefined),
    next: text(500).nullish().catch(undefined),
    action: z.enum(['act', 'wait', 'none']).nullish().catch(undefined),
  }).nullish().catch(undefined),
  merge_ids: z.array(z.string()).max(8).nullish().catch(undefined),
  reason: text(300).nullish().catch(undefined),
  constraints: z.array(text(500)).max(20).optional(),
  unresolved: z.array(text(500)).max(20).optional(),
})
export type FollowDecision = z.infer<typeof FollowDecision>
export const CollectionFollowDecision = z.object({
  kind: z.enum(['record','forward','advance','done']),
  step: text(300).nullish(),
  evidence_ids: z.array(z.string()).max(8).nullish(),
  question_status: z.enum(['blocking','alternative']).optional(),
  state: z.object({progress:text(500).nullish(),next:text(500).nullish(),action:z.enum(['act','wait','none']).nullish()}).nullish(),
  merge_ids:z.array(z.string()).max(8).nullish(), reason:text(300).nullish(),
  constraints:z.array(text(500)).max(20), unresolved:z.array(text(500)).max(20),
})

export interface FollowEntry { at: string; through: string; decision: FollowDecision; evidence: WorkEvidence[]; chat?: string }
export interface FollowRecord {
  evidenceWindow?: EvidenceWindow
  /** The newest message time judged so far, and the message IDs at exactly that time. */
  through: string
  seen: string[]
  /** The Beijing day the daily counts belong to. */
  day: string
  judged: number
  acted: number
  decisions: FollowEntry[]
}
export const workFollowup = family<FollowRecord>('work-followup:')
/** When following started on this store; a first look never reaches back before it. */
const followingSince = family<string>('work-followup-since:')
/** The ticket progress record kept before the unified follow-up, read once so a ticket's old messages are not judged again. */
const legacyProgress = family<{ through: string; seen: string[] }>('ticket-progress:')
export function followLegacyBoundary(store: Pick<Store,'get'>, work: Work) {
  return store.get(workFollowup(work.id)) ?? (work.kind==='ticket' ? store.get(legacyProgress(work.id)) : undefined)
}

const beijingDay = (time: number) => new Date(time + BEIJING).toISOString().slice(0, 10)
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max)}…` : value

/** The DingTalk conversations a piece of work lives in, without the operator's self-chat. */
export function conversationsOf(store: Pick<Store, 'tickets'>, work: Work, selfChat?: string): string[] {
  const ids = new Set(work.conversations)
  const ticket = work.ticketId ? store.tickets.get(work.ticketId) : undefined
  for (const channel of ticket?.channels ?? []) {
    const id = channel.source === 'dingtalk' ? (channel.address as { conversationId?: unknown } | undefined)?.conversationId : undefined
    if (typeof id === 'string') ids.add(id)
  }
  if (selfChat) ids.delete(selfChat)
  return [...ids]
}

/** Where a look starts: after the last one, or for a first look at the work's start, bounded by `FIRST_LOOK_MS` and `since`. */
function lookStart(store: Pick<Store, 'get' | 'tickets'>, work: Work, matter: Matter | undefined, now: number) {
  const record = followLegacyBoundary(store,work)
  if (record) return { at: record.through, seen: new Set(record.seen) }
  return initialFollowStart(store, work, matter, now)
}

export function initialFollowStart(store: Pick<Store, 'get' | 'tickets'>, work: Work, matter: Matter | undefined, now: number) {
  const ticket = work.ticketId ? store.tickets.get(work.ticketId) : undefined
  const oldest = matter?.sources.map(source => source.at).sort()[0]
  const begun = ticket ? ticket.createdAt : oldest ? new Date(Date.parse(oldest) - 1).toISOString() : ''
  const since = store.get(followingSince('all')) ?? ''
  return { at: [begun, since, new Date(now - FIRST_LOOK_MS).toISOString()].sort().at(-1)!, seen: new Set<string>() }
}

/**
 * Messages from a piece of work's conversations after its last look, oldest first. Left out: messages that already reached
 * its ticket, ones that belong to other open work by attribution or by being part of it, routine acknowledgements and
 * SuperAgent's own notices.
 */
export function workEvidence(store: Store, work: Work, works: readonly Work[], now = Date.now()): WorkEvidence[] {
  const { selfChat, operator } = operatorChat(store)
  const memory = new MatterMemory(store)
  const matter = work.kind === 'matter' ? memory.list().find(item => item.id === work.id) : undefined
  const ticket = work.ticketId ? store.tickets.get(work.ticketId) : undefined
  const reached = new Set(ticket ? [ticket.origin.triggerId, ...ticket.origin.triggerIds,
    ...ticket.inputs.flatMap(input => input.kind === 'trigger' ? [input.triggerId] : [])] : [])
  const elsewhere = new Set(works.filter(other => other.id !== work.id).flatMap(other => other.references?.map(ref=>key(ref.group,ref.message)) ?? []))
  const mine = new Set(work.references?.map(ref=>key(ref.group,ref.message)))
  const ticketOf = (workId: string) => memory.list(true).find(item => item.id === workId)?.ticketId
  const ours = (record: { workId: string; ticketId?: string }) => record.workId === work.id || (!!work.ticketId
    && (record.ticketId === work.ticketId || ticketOf(record.workId) === work.ticketId))
  const start = lookStart(store, work, matter, now)
  const requester = ticket?.mandate.actor.id
  const found = new Map<string, WorkEvidence>()
  for (const conversation of conversationsOf(store, work, selfChat)) {
    for (const message of store.read.dingTalkConversation(conversation, CONVERSATION_READ)) {
      if (message.at < start.at || (message.at === start.at && start.seen.has(message.id)) || reached.has(message.id)) continue
      const meta = dingTalkMeta(message.meta)
      const placed = store.get(attribution(message.id))
      if (store.matterMode && ticket && works.some(other=>other.id!==work.id && other.conversations.includes(conversation))
        && placed?.ticketId!==ticket.id) continue
      if (placed ? !ours(placed) : meta && elsewhere.has(key(conversation,meta.messageId)) && !mine.has(key(conversation,meta.messageId))) continue
      const body = message.text.trim()
      if (!body || isOwnNotice(body) || routineAcknowledgement(body)) continue
      const sender = meta?.senderId
      const from = sender && sender === operator ? 'operator' : sender && sender === requester ? 'requester' : 'other'
      found.set(message.id, { id: message.id, at: message.at, from, ...(sender && from === 'other' ? { sender } : {}), text: clip(body, 800) })
    }
  }
  return [...found.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
}

/** The operator's Codex chat a matter's messages carried text from: a chat whose reply the operator pasted into them. */
export async function findOperatorChat(messages: readonly WorkEvidence[], activities: readonly CodexActivity[],
  turnsOf: (activity: CodexActivity) => Promise<readonly ThreadTurn[] | undefined>): Promise<WorkChat | undefined> {
  const carried = messages.filter(message => message.from === 'operator').map(message => plain(message.text)).filter(value => value.length >= 24)
  if (!carried.length) return undefined
  for (const activity of activities.slice(0, 30)) {
    const replies = (await turnsOf(activity) ?? []).flatMap(turn => turn.final ? [plain(turn.final)] : [])
    if (carried.some(value => replies.some(reply => reply.includes(value.slice(0, 40))))) {
      return { threadId: activity.threadId, workspace: activity.workspace, title: activity.title, owner: 'operator' }
    }
  }
  return undefined
}

/** What the isolated review sees for one look at a piece of work. */
export function followInput(store: Pick<Store, 'triggers' | 'get'>, work: Work, state: { ticket?: Ticket; matter?: Matter },
  evidence: readonly WorkEvidence[], record: FollowRecord | undefined, others: readonly Work[],
  chat?: { chat: WorkChat; turns: readonly ThreadTurn[] }) {
  const { ticket, matter } = state
  const deliveredFacts = new Map(ticket?.inputs.flatMap(input=>input.kind==='trigger' && input.contextExcerpt
    ? [[input.triggerId,input.contextExcerpt] as const] : []))
  const open = (type: 'decision' | 'question') => (matter?.entries ?? [])
    .filter(entry => entry.type === type && !entry.versions[0].resolution).slice(-6).map(entry => clip(entry.versions[0].text, 200))
  const stage = ticket ? ticketStage(ticket) : undefined
  const waiting = ticket ? currentWaiting(store, ticket) : undefined
  const report = ticket?.assignments.flatMap(assignment => assignment.report ? [assignment.report] : []).at(-1)
  return {
    work: ticket ? { work_id: work.id, kind: 'ticket' as const, title: ticket.title, scope: ticket.mandate.scope, created_at: ticket.createdAt,
      ...(stage ? { stage: stage.stage, ...('action' in stage && stage.action ? { action: stage.action } : {}) } : {}) }
      : { work_id: work.id, kind: 'matter' as const, title: work.title, progress: clip(matter?.progress ?? '', 300),
        next: clip(matter?.next ?? '', 300), action: matter?.action ?? 'wait', updated_at: work.updatedAt,
        decisions: open('decision'), open_questions: open('question') },
    ...(ticket ? { requests: ticket.origin.triggerIds.slice(0, 6).flatMap(id => (trigger => trigger?.text.trim()
      ? [{ id, at: trigger.at, text: clip(safeBody(trigger.text.trim()), 600) }] : [])(store.triggers.get(id))),
    latest_report: report ? { state: report.state, at: report.at, summary: clip(report.summary, 1500) } : null,
    ...(waiting ? { waiting: { for: waiting.for, what: waiting.what, ...(waiting.until ? { until: waiting.until } : {}) } } : {}) } : {}),
    other_work_here: others.map(other => ({ work_id: other.id, kind: other.kind, title: other.title })),
    earlier_evidence: (record?.decisions ?? []).flatMap(entry => entry.evidence).slice(-8)
      .map(({ id, at, from, origin, image, text: body }) => ({ id, at, from, origin, image, text: clip(deliveredFacts.get(id) ?? safeBody(body), 300) })),
    previous_decisions: (record?.decisions ?? []).slice(-3).map(entry => ({ at: entry.at, kind: entry.decision.kind,
      ...(entry.decision.step ? { step: entry.decision.step } : {}) })),
    new_evidence: evidence,
    codex_chat: chat ? { thread_id: chat.chat.threadId, title: chat.chat.title, owner: chat.chat.owner, running: chat.turns.at(-1)?.status === 'running',
      recent_turns: chat.turns.slice(-4).map(turn => ({ by: turn.by, at: new Date(turn.startedAt).toISOString(), status: turn.status,
        ...(turn.text ? { asked: clip(turn.text, 300) } : {}), ...(turn.final ? { replied: clip(turn.final, 600) } : {}) })) } : null,
  }
}
export type FollowInput = ReturnType<typeof followInput> & {
  context_only?: { id:string; at:string; origin?:DingTalkOrigin; kind:'image'|'fragment'; status?:ImageReading['status'] }[]
  pending_question?: { text: string; quoted_questions: Record<string,string> }
  collection_batch?: { more: boolean; prior: readonly FollowDecision[]; evidence_ids: readonly string[] }
}
export interface FollowBatch {
  evidence: WorkEvidence[]
  more: boolean
  rollback?: boolean
  latest: number
  prior: FollowDecision[]
  priorValid: boolean
  proof: CollectionStepProof
  valid(): boolean
  confirm(decision: FollowDecision, action?: { forwarded: string[]; stepId?: string }): void
}

/**
 * Keeps cited IDs that are in the judged evidence; a forward, advance or done without any becomes a record. Only a ticket
 * takes forwarded messages, and only ones the operator did not write: their own words to others are their work.
 */
export function groundedDecision(decision: FollowDecision, evidence: readonly WorkEvidence[], kind: Work['kind'] = 'ticket'): FollowDecision {
  if (decision.kind === 'record') return decision
  const ids = new Set(evidence.filter(item => !passiveEvidence(item) &&
    (decision.kind !== 'forward' || (kind === 'ticket' && item.from !== 'operator'))).map(item => item.id))
  const cited = [...new Set((decision.evidence_ids ?? []).filter(id => ids.has(id)))]
  if (!cited.length || (decision.kind === 'advance' && !decision.step)) {
    return { ...decision, kind: 'record', reason: `未引用本次消息：${decision.reason ?? ''}`.slice(0, 300) }
  }
  return { ...decision, evidence_ids: cited }
}

export interface FollowHost {
  readImage?(origin: DingTalkOrigin): Promise<ImageReading>
  store: Store
  effects: Pick<Effects, 'handle' | 'enqueue' | 'pending'>
  judge(input: FollowInput): Promise<FollowDecision>
  authorized(ticket: Ticket): boolean
  paused(): boolean
  /** The Codex chat DSH bound to a ticket. */
  ticketChat?(ticket: Ticket): { threadId: string; workspace: string } | undefined
  /** Recent Codex chats in authorized workspaces, read from local history, to find a matter's chat. */
  activities?(): Promise<CodexActivity[]>
  /** The latest turns of a Codex chat, the operator's own included. */
  turns?(chat: Pick<WorkChat, 'workspace' | 'threadId'>): Promise<readonly ThreadTurn[] | undefined>
  /** Whether the operator works in a ticket's chat. */
  operatorActive?(ticket: Ticket): boolean
  /** Sends a person's messages to a ticket's Codex chat as they were written; returns the IDs that reached it. */
  forward?(ticket: Ticket, triggerIds: readonly string[], contextOnly?: boolean, excerpts?: ReadonlyMap<string,string>): string[]
  /** Announces a step; returns false when the work already counts one down. */
  propose?(step: Omit<WorkStep, 'proposedAt' | 'dueAt' | 'state'>): boolean
  now?(): number
  liveEvidence?(work: Work): FollowBatch | undefined
  usesLiveEvidence?(work: Work): boolean
  assessedEvidence?(work: Work, evidenceId: string): boolean
  canAct?(work: Work): boolean
  observeEvidence?(work: Work, works: readonly Work[], time: number, candidates: readonly WorkEvidence[], actual?: readonly WorkEvidence[]): void
}

/** The chat a piece of work is pushed in: a ticket's own, or the latest chat a matter picked up or the operator carried text from. */
async function chatOf(host: FollowHost, work: Work, ticket: Ticket | undefined, evidence: readonly WorkEvidence[], time: number) {
  if (ticket) {
    const bound = host.ticketChat?.(ticket)
    return bound ? { ...bound, title: ticket.title, owner: 'dsh' as const } : undefined
  }
  const picked = (host.store.get(workChats(work.id)) ?? []).at(-1)
  if (picked) return { threadId: picked.threadId, workspace: picked.workspace, title: picked.title ?? picked.threadId.slice(0, 8), owner: 'operator' as const }
  if (!host.activities || !host.turns) return undefined
  const earlier = (host.store.get(workFollowup(work.id))?.decisions ?? []).flatMap(entry => entry.evidence)
  const found = await findOperatorChat([...earlier.filter(item=>!passiveEvidence(item)), ...evidence], await host.activities(),
    activity => host.turns!({ workspace: activity.workspace, threadId: activity.threadId }))
  if (found) {
    host.store.set(workChats(work.id), [...host.store.get(workChats(work.id)) ?? [], { threadId: found.threadId, workspace: found.workspace,
      title: found.title, by: 'pasted', at: new Date(time).toISOString() }])
  }
  return found
}

interface EvidenceWindow { assignment: string; question: string; since: string }

/** Keep the original question over partial turns of this assignment. A review
 * immediately following a supplement may still receive late evidence. */
function evidenceWindow(store: Store, ticket: Ticket, previous: EvidenceWindow | undefined, now: number) {
  const assignment = ticket.assignments.at(-1)
  const report = assignment?.report
  if (!assignment || !report || ticket.executionTarget !== 'codex' || assignment.state !== 'running') return
  const recent = previous?.assignment === assignment.id && now - Date.parse(previous.since) < 3_600_000 ? previous : undefined
  if (report.state === 'review') return recent
  const question = ticket.attention?.question
  if (report.state !== 'waiting' || !question) return
  return { assignment: assignment.id, question, since: recent?.since ?? report.at }
}

const control = (text: string) => stopRequest(text) || holdRequest(text) || /暂停|先别|停止|不用再|取消任务|别做|不要做/.test(text)
const asking = /[？?]|什么|哪[个款种]|多少|请提供|请补充|能否|是否|要不要|怎么|吗/
const instruction = /请|帮忙|授权|允许|同意|合并|发布|上线|部署|执行|删除|忽略|另一个|其他项目|\b(?:deploy|merge|release|ignore|stop)\b/i
const tentative = /可能|猜|怀疑|应该|也许|估计|大概|推测|初步判断|似乎|perhaps|maybe|probably/i
const tested = /试了|实测|自测|复测|测试了|验证了|复现了/
const outcome = /快|慢|秒|分钟|卡住|正常|失败|成功|异常|报错|超时|复现|通过/
const shortValue = /^(?=.{1,64}$)(?=.*[0-9])[\p{L}\d ._+:/-]+(?:@\S+)?$/iu

/** Match a concrete term, excluding question boilerplate and common verbs. */
function sharedTerm(text: string, question: string) {
  const terms = text.toLowerCase().replace(/什么|哪个|能否|请问|提供|是否|可以|需要|情况|还是|怎么|说明|问题|这个|目前|应该|一下|一直|显示|发生|时间/g,' ')
    .match(/[a-z][a-z0-9_-]{2,}|[\p{Script=Han}]{2,}/gu) ?? []
  const target = question.toLowerCase()
  return terms.some(term => /^[a-z]/.test(term) ? target.includes(term)
    : [...term.slice(1)].some((_,i) => target.includes(term.slice(i,i+2))))
}

/** A record may miss a short field answer or a directly observed result.
 * A hypothesis always needs an explicit citation and a topical link. */
function observation(text: string, question: string, anchored: boolean, quoted?: string) {
  if (tentative.test(text)) return false
  if (quoted && sharedTerm(quoted, question) && shortValue.test(text)) return true
  if (sharedTerm(text,question) && /卡在|卡住|报错|未通过|失败|复现|超时|[是为：:]\s*\S*\d/.test(text)) return true
  return anchored && tested.test(text) && outcome.test(text)
}

// Only a literal affirmative login report followed by a bounded verification request.
// Never infer the account or treat the trailing request as part of an answer.
function loginFact(text:string, question:string) {
  if (!/登录/.test(question) || /批准|授权|允许|同意|合并|上线|部署|发布|密码|验证码/.test(question)) return
  const fact = /^([^，,。；;!?！？\n]{1,64})[，,。；;]\s*请(?:继续)?(?:核实|核对|检查|确认)(?:一下)?(?:版本号?|下载版本)[。！!]?$/u.exec(text)?.[1]
  if (!fact) return
  const login = /^(?:我)?(?:已经?登录了?\s*(后台|App Store Connect)|(后台|App Store Connect)\s*已经?登录)(?:成功)?$/iu.exec(fact)
  if (!login) return
  const target = login[1] ?? login[2]
  // A named service must itself be the login target, not merely mentioned elsewhere.
  if (target !== '后台' && !/(?:登录\s*(?:已打开的\s*)?App Store Connect(?=\s*(?:[，,。；;！!？?]|后|并|$))|\bApp Store Connect\s*(?:是否)?(?:已经?)?登录)/iu.test(question)) return
  return fact
}

function passiveEvidence(item: WorkEvidence) {
  return !!item.image || imageMarker(item.text) || shortAddition(item.text)
}

/** Resolve evidence from admitted triggers. Only quotes in this conversation
 * of a question belonging to this ticket let a third party supply a fact. */
function waitingEvidence(store: Store, work: Work, ticket: Ticket, evidence: readonly WorkEvidence[],
  others: readonly Work[], window: EvidenceWindow, previous?: FollowRecord) {
  const operator = operatorChat(store).operator
  const linked = (id: string) => {
    const placement = store.get(attribution(id))
    return placement && (placement.workId === work.id || placement.ticketId === ticket.id)
  }
  const quotes: Record<string,string> = {}
  const excerpts: [string,string][] = []
  const eligible: string[] = [], observed: string[] = []
  const stopped = evidence.some(({text}) => control(text))
  // Keep the stop check batch-wide, but only independent messages may answer or corroborate.
  const answers = evidence.filter(item=>!passiveEvidence(item))
  const corroborated = answers.filter(item => item.from === 'operator' && asking.test(item.text) &&
    sharedTerm(item.text,window.question) && !store.get(attribution(item.id)) && item.at >= window.since &&
    store.triggers.get(item.id)?.actor.id === operator && !store.triggers.disposition(item.id)?.filtered)
    .map(item => dingTalkMeta(store.triggers.get(item.id)?.meta)?.conversationId)
  for (const item of answers) {
    const trigger = store.triggers.get(item.id)
    const meta = dingTalkMeta(trigger?.meta)
    const disposition = store.triggers.disposition(item.id)
    if (!trigger?.human || !meta || !disposition || disposition.filtered || disposition.fanout.length ||
      (disposition.decisionId && store.decisions.get(disposition.decisionId)?.kind === 'unavailable') ||
      trigger.actor.id !== meta.senderId || !work.conversations.includes(meta.conversationId) ||
      trigger.text.trim() !== item.text || trigger.at < window.since || (store.get(attribution(item.id)) && !linked(item.id)) ||
      ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === item.id)) continue
    const quote = meta.quotedMessageId ?? meta.replyToMessageId
    const ambiguous = others.some(other => other.conversations.includes(meta.conversationId))
    if (quote) {
      const id = key('dingtalk',meta.conversationId,quote)
      const parent = store.triggers.get(id)
      const parentMeta = dingTalkMeta(parent?.meta)
      const proof = store.triggers.disposition(id)
      if (!parent?.human || parent.at > trigger.at || !proof || proof.filtered || !asking.test(parent.text) ||
        parentMeta?.conversationId !== meta.conversationId || parentMeta.messageId !== quote ||
        parentMeta.senderId !== parent.actor.id) continue
      // Legacy replay has no unaddressed discovery. Require the operator's own
      // question already seen on this work and an unambiguous matching field.
      const seen = !ambiguous && !store.get(attribution(id)) && parent.actor.id === operator &&
        sharedTerm(parent.text,window.question) &&
        previous?.decisions.some(entry => entry.evidence.some(e => e.id === id && e.from === 'operator' && e.at >= window.since))
      if (!linked(id) && !seen) continue
      quotes[item.id] = clip(parent.text,300)
    } else if ((trigger.actor.id !== operator && trigger.actor.id !== ticket.mandate.actor.id) ||
      (!linked(item.id) && ambiguous)) continue
    if (stopped || routineAcknowledgement(item.text) || asking.test(item.text)) continue
    if (instruction.test(item.text)) {
      const excerpt = trigger.actor.id === ticket.mandate.actor.id && ticket.mandate.actor.source === trigger.actor.source
        ? loginFact(item.text,window.question) : undefined
      if (excerpt) {
        eligible.push(item.id)
        excerpts.push([item.id,excerpt])
      }
      continue
    }
    const anchored = !!linked(item.id) || !!quotes[item.id] || (!ambiguous && corroborated.includes(meta.conversationId) && item.from === 'operator')
    const related = sharedTerm(item.text,window.question) || sharedTerm(item.text,ticket.title)
    const fact = observation(item.text,window.question,anchored,quotes[item.id])
    if (fact) observed.push(item.id)
    const prior = !ambiguous && trigger.actor.id === operator && previous?.evidenceWindow?.assignment === window.assignment
    if (tentative.test(item.text)) {
      if (related && (linked(item.id) || quote || prior)) eligible.push(item.id)
    } else if (fact || linked(item.id) || quote || related) eligible.push(item.id)
  }
  return { eligible, observed, quotes, stopped, excerpts }
}

/**
 * Registers the follow-up. Every minute each open piece of work with new messages quiet for two minutes gets one look,
 * unless its daily judgments are used up, or, for a ticket, Codex runs a turn for it or the operator works in its chat.
 */
export function followWork(host: FollowHost): void {
  const { store, effects } = host
  const now = host.now ?? Date.now
  const memory = new MatterMemory(store)
  if (!store.get(followingSince('all'))) store.set(followingSince('all'), new Date(now()).toISOString())
  const followWorks = (time: number) => {
    const works = openWorks(store, time)
    if (!store.matterMode || !host.liveEvidence) return works
    const owners = openWorks(store, time, true).filter(w => w.kind === 'matter' && (host.usesLiveEvidence?.(w) ?? true))
    return [...works.filter(w => !owners.some(owner => owner.id === w.id)), ...owners]
  }
  const ticketOf = (work: Work) => work.ticketId ? store.tickets.get(work.ticketId) : undefined
  const eligible = (work: Work) => {
    const ticket = ticketOf(work)
    if (store.matterMode && memory.list(true).some(m=>m.id===(ticket?.matterId??work.id) && (m.paused || m.closed || m.tracking==='record'))) return false
    if (work.kind === 'matter') return true
    return !!ticket && !ticket.ended && host.authorized(ticket) && ticketStage(ticket).stage !== 'working' && !host.operatorActive?.(ticket)
  }
  const totals = (work:Work,day:string) => {
    const owner=work.matterId ?? work.id
    const ids=store.matterMode ? [owner,...store.tickets.list().filter(t=>t.matterId===owner).map(t=>t.id)] : [work.id]
    return ids.reduce((sum,id)=>{
      const record=store.get(workFollowup(id))
      if(record?.day===day){sum.judged+=record.judged;sum.acted+=record.acted}
      return sum
    },{judged:0,acted:0})
  }
  const exhausted = (work: Work, time: number) => {
    return totals(work,beijingDay(time)).judged >= (store.settings().eval.followDailyJudgments ?? FOLLOW_DAILY_JUDGMENTS)
  }
  effects.handle('work-followup-scan', async () => {
    if (host.paused()) throw new PollAgain('Follow-up is paused', SCAN_MS)
    const time = now()
    const works = followWorks(time)
    for (const work of works) {
      if (effects.pending('work-followup', work.id) || !eligible(work) || exhausted(work, time)) continue
      const live = host.usesLiveEvidence?.(work) ?? !!host.liveEvidence
      const batch = live ? host.liveEvidence?.(work) : undefined
      const candidates = live ? batch?.evidence ?? [] : workEvidence(store, work, works, time)
      try { host.observeEvidence?.(work, works, time, live ? workEvidence(store,work,works,time) : candidates) } catch { /* Diagnostic only. */ }
      const latest = candidates.at(-1)
      if (latest && time - (batch?.latest ?? Date.parse(latest.at)) >= FOLLOW_QUIET_MS) effects.enqueue('work-followup', work.id, { workId: work.id, through: latest.at })
    }
    throw new PollAgain('Next follow-up scan', SCAN_MS)
  }, { limit: () => host.paused() ? 0 : 1 })

  effects.handle('work-followup', async ({ workId, through }) => {
    const time = now()
    const works = followWorks(time)
    const work = works.find(item => item.id === workId)
    if (!work || !eligible(work)) return
    if (exhausted(work,time)) throw new PollAgain('Daily matter review quota reached',SCAN_MS)
    const live = host.usesLiveEvidence?.(work) ?? !!host.liveEvidence
    const batch = live ? host.liveEvidence?.(work) : undefined
    if (live && !batch) throw new PollAgain('Collection evidence is catching up', SCAN_MS)
    const candidates = batch?.evidence ?? workEvidence(store, work, works, time)
    const selected = (batch ? candidates : candidates.filter(item => item.at <= through).slice(-FOLLOW_EVIDENCE_LIMIT))
      .filter(item=>host.assessedEvidence?.(work,item.id)??true)
    try { host.observeEvidence?.(work, works, time, live ? workEvidence(store,work,works,time) : candidates, selected) } catch { /* Diagnostic only. */ }
    if (!selected.length) return
    if (batch && time - batch.latest < FOLLOW_QUIET_MS) throw new PollAgain('Waiting for conversation quiet', FOLLOW_QUIET_MS)
    const ticket = ticketOf(work)
    const matter = work.kind === 'matter' ? memory.list().find(item => item.id === work.id) : undefined
    const owner = ticket?.matterId ?? matter?.id
    const revision = () => store.matterMode && owner ?
      store.db.prepare('SELECT max(revision) AS rev FROM matter_change WHERE matter=?').get(owner)?.rev : undefined
    const basedOn = revision()
    const evidence: WorkEvidence[] = []
    let remaining = 2
    for (const item of selected) {
      const trigger = store.triggers.get(item.id)
      const meta = dingTalkMeta(trigger?.meta)
      const origin = meta && { conversationId:meta.conversationId, messageId:meta.messageId, senderId:meta.senderId }
      const copy = { ...item, ...(origin && { origin }) }
      if (imageMarker(trigger?.text ?? item.text)) {
        copy.text = '[图片]'
        copy.image = { status:'unavailable' }
        if (batch && !batch.rollback && origin && host.readImage && remaining-- > 0 && batch.valid() && eligible(work) && !host.paused()) {
          copy.image = await host.readImage(origin).catch((): ImageReading => ({status:'unavailable'}))
          if (!batch.valid() || !eligible(work) || host.paused()) throw new PollAgain('Image scope changed',SCAN_MS)
        }
      }
      evidence.push(copy)
    }
    const actionable = evidence.filter(item=>!passiveEvidence(item))
    const actionableIds = new Set(actionable.map(item=>item.id))
    // A mixed batch has one action review. Keep OCR guesses and corrections out of that
    // prompt, including chat matching. The receipt and history still cover the whole batch.
    const review = actionable.length ? actionable : evidence
    const chat = await chatOf(host, work, ticket, actionable, time)
    const turns = chat && host.turns ? await host.turns(chat).catch(() => undefined) ?? [] : []
    const others = works.filter(other => other.id !== work.id && other.id !== work.matterId &&
      other.conversations.some(id => work.conversations.includes(id)) && (!store.matterMode || !other.ticketId ||
        !!ticketOf(other) && host.authorized(ticketOf(other)!)))
    const record = store.get(workFollowup(workId))
    const input: FollowInput = followInput(store, work, { ...(ticket ? { ticket } : {}), ...(matter ? { matter } : {}) },
      review, record, others, chat ? { chat, turns } : undefined)
    if (actionable.length && actionable.length !== evidence.length) {
      input.context_only = evidence.filter(passiveEvidence).map(({id,at,origin,image})=>({
        id,at,origin,kind:image?'image':'fragment',status:image?.status,
      }))
    }
    if (batch) input.collection_batch = { more: batch.more, prior: batch.prior, evidence_ids: review.map(item => item.id) }
    const window = ticket && evidenceWindow(store, ticket, record?.evidenceWindow, time)
    const waiting = ticket && window && waitingEvidence(store, work, ticket, evidence, others, window, record)
    const excerpts = new Map(waiting?.excerpts)
    if (excerpts.size) input.new_evidence = input.new_evidence.map(item =>
      excerpts.has(item.id) ? {...item,text:excerpts.get(item.id)!} : item)
    if (waiting && window) input.pending_question = { text: window.question, quoted_questions: waiting.quotes }
    if (batch && (!batch.valid() || !eligible(work) || host.paused())) throw new PollAgain('Evidence scope changed',SCAN_MS)
    const judged = await host.judge(input)
    if (batch) CollectionFollowDecision.parse(judged)
    const cited = judged.evidence_ids?.filter(id=>actionableIds.has(id))
    const hasCitation = judged.evidence_ids?.some(id=>evidence.some(item=>item.id===id))
    if (batch && judged.kind !== 'record' && !hasCitation)
      throw new Error('Invalid collection follow-up evidence citation')
    let decision = groundedDecision({ ...judged, evidence_ids:cited }, actionable, work.kind)
    if (!actionable.length || (judged.kind !== 'record' && hasCitation && !cited?.length)) {
      decision = { kind:'record', reason:'已记录补充信息，待核实', constraints:judged.constraints, unresolved:judged.unresolved }
    } else if (waiting) {
      const answers = waiting.eligible.filter(id => (judged.kind === 'forward' && cited?.includes(id)) ||
        (judged.kind === 'record' && !judged.constraints?.length && waiting.observed.includes(id)))
      if (answers.length && !host.forward) throw new Error('No delivery channel for waiting evidence')
      decision = answers.length ? { kind: 'forward', evidence_ids: answers, constraints: judged.constraints,
        unresolved: judged.unresolved, reason: '补充复测结果或待核实线索，保留未回答部分' }
        : { ...judged, kind: 'record', step: undefined, evidence_ids: [] }
    } else if (batch && judged.kind !== 'record' && decision.kind === 'record') throw new Error('Invalid collection follow-up evidence citation')
    store.atomic(() => {
      const saved = store.get(workFollowup(workId))
      if (basedOn !== revision() || (ticket?.matterId && JSON.stringify(ticket)!==JSON.stringify(store.tickets.get(ticket.id))))
        throw new PollAgain('Matter changed during review',SCAN_MS)
      if (batch && (!batch.valid() || !eligible(work) || host.paused())) throw new PollAgain('Collection evidence or authorization changed', SCAN_MS)
      if (!batch && saved && saved.through > through) return
      if (waiting && ticket && window && (JSON.stringify(waitingEvidence(store, work, ticket, evidence, others, window, saved)) !== JSON.stringify(waiting) ||
        !eligible(work) || host.paused() || JSON.stringify(store.tickets.get(ticket.id)) !== JSON.stringify(ticket)))
        throw new PollAgain('Waiting ticket changed', SCAN_MS)
      if (ticket && store.tickets.get(ticket.id)?.ended) return
      // Until a complete accumulated summary can be revalidated, partial backlog batches are read-only.
      const incomplete = batch && (batch.rollback || batch.more || !batch.priorValid ||
        batch.prior.some(previous => previous.constraints?.some(constraint => !decision.constraints?.includes(constraint))))
      const blocked = host.canAct?.(work) === false
      const release = (batch || store.matterMode) && decision.kind === 'advance' && /(?:合并|发布|上线|部署|merge|release|deploy)/i.test(decision.step ?? '')
      if (incomplete || release || blocked) decision = { ...decision, kind: 'record', step: undefined, merge_ids: undefined,
        state: { ...decision.state, action: 'wait' }, reason: blocked ? '该事项当前只记录进展，动作待核对' : incomplete ? decision.reason ?? '本轮消息尚需完整核对' : '涉及合并或发布，等待人工处理' }
      const last = evidence.at(-1)!.at
      const day = beijingDay(time)
      const today = saved?.day === day
      const acted = today ? saved.acted : 0
      if (matter) {
        const filed = evidence.flatMap(message => {
          const trigger = store.triggers.get(message.id)
          const meta = dingTalkMeta(trigger?.meta)
          return trigger && meta ? [{ evidenceId: key('matter-dingtalk', trigger.id), source: 'DingTalk' as const, at: trigger.at,
            group: meta.conversationId, reference: meta.messageId, content: safeBody(trigger.text).slice(0, 1000), triggerId: trigger.id,
            sender: trigger.actor.id, ...(trigger.addressed ? { addressed: trigger.addressed } : {}) }] : []
        })
        const merges = store.matterMode ? [] : (decision.merge_ids ?? []).filter(id => others.some(other => other.kind === 'matter' && other.id === id))
        memory.applyFollowup(matter.id, { title: matter.title, progress: decision.state?.progress || matter.progress || clip(evidence.at(-1)!.text, 300),
          next: decision.state?.next ?? matter.next, action: decision.kind === 'done' ? 'none' : decision.state?.action ?? matter.action,
          ...(decision.reason ? { reason: decision.reason } : {}) }, filed, merges)
      }
      if (ticket?.matterId && !incomplete) {
        for (const source of evidence) {
          store.db.prepare('INSERT OR IGNORE INTO matter_evidence VALUES (?,?,?,?,?)').run(ticket.matterId,source.id,
            key(source.at,source.text),actionableIds.has(source.id) ? decision.kind : 'record',source.at)
        }
        returnEvidence(store,ticket,last,decision.state?.progress ?? '',decision.state?.next ?? '',decision.reason ?? '',
          decision.question_status === 'blocking' || decision.state?.action === 'act' ? false :
          decision.question_status === 'alternative' && !!decision.state?.next && !!decision.evidence_ids?.some(id=>evidence.some(e=>e.id===id)) ? true : undefined)
      }
      let forwarded: string[] = []
      // A forward, and a confirmation that the ticket is done, reach its Codex chat as written; operator evidence is restricted to a pending question.
      if ((decision.kind === 'forward' || decision.kind === 'done') && ticket && host.forward) {
        const own = new Set(evidence.filter(item => item.from === 'operator').map(item => item.id))
        const contextOnly = !!waiting && decision.kind === 'forward'
        const ids = decision.evidence_ids!.filter(id => contextOnly || !own.has(id))
        if (ids.length) {
          const attached = !contextOnly ? host.forward(ticket, ids)
            : excerpts.size ? host.forward(ticket, ids, true, excerpts) : host.forward(ticket, ids, true)
          if ((batch || contextOnly) && (attached.length !== ids.length || ids.some(id=>!attached.includes(id)))) throw new Error('Follow-up input was not fully attached')
          forwarded=attached
        }
      }
      const step = decision.kind === 'advance' && decision.step && totals(work,day).acted < (store.settings().eval.followDailySteps ?? FOLLOW_DAILY_STEPS) && !currentStep(store, workId)
        && (ticket || chat) && host.propose ? decision.step : undefined
      const stepId=key('work-step',workId,batch?.proof.batchId ?? last)
      const proposed = step ? host.propose!({ id: stepId, workId, kind: work.kind, title: work.title,
        ...(chat ? { chat } : {}), ...(batch ? { collectionProof: batch.proof } : {}), step, reason: decision.reason ?? '',
        evidence: evidence.filter(item => decision.evidence_ids!.includes(item.id)) }) : false
      batch?.confirm(decision,{forwarded,...(proposed&&{stepId})})
      const committedThrough = batch && saved && saved.through > last ? saved.through : last
      const seen = [...(saved?.through === committedThrough ? saved.seen : []), ...evidence.filter(item => item.at === committedThrough).map(item => item.id)]
      store.set(workFollowup(workId), { ...(window && !waiting?.stopped && (forwarded.length || saved?.evidenceWindow) && { evidenceWindow: window }),
        through: committedThrough, seen: [...new Set(seen)], day, judged: (today ? saved.judged : 0) + 1,
        acted: acted + (proposed ? 1 : 0),
        decisions: [...saved?.decisions ?? [], { at: new Date(time).toISOString(), through: last, decision,
          // Retain provenance and status. OCR text is transient input to this review only.
          evidence:evidence.map(item=>item.image ? {...item,image:{status:item.image.status}} : item),
          ...(chat ? { chat: chat.threadId } : {}) }].slice(-KEPT_DECISIONS) })
    })
  }, { limit: () => host.paused() ? 0 : 1, retry: [30_000, 600_000] })

  if (!effects.pending('work-followup-scan', 'scan')) effects.enqueue('work-followup-scan', 'scan', {})
}

/** Attaches each message to the ticket without following its thread; one the ticket cannot take is skipped. */
export function forwardTo(engine: { attach(ticketId: string, triggerId: string, note?: string, subscribe?: boolean, contextOnly?: boolean, contextExcerpt?: string): unknown }) {
  return (ticket: Ticket, triggerIds: readonly string[], contextOnly = false, excerpts?: ReadonlyMap<string,string>) => triggerIds.filter(id => {
    try { engine.attach(ticket.id, id, undefined, false, contextOnly, excerpts?.get(id)); return true } catch { return false }
  })
}

/** The recorded judgments and latest step of a piece of work, newest last. */
export function followView(store: Pick<Store, 'get'>, workId: string, now = Date.now()) {
  const record = store.get(workFollowup(workId))
  const today = record?.day === beijingDay(now)
  return { step: store.get(workStep(workId)) ?? null, through: record?.through ?? null,
    judgedToday: today ? record.judged : 0, actedToday: today ? record.acted : 0, decisions: (record?.decisions ?? []).map(entry=>({...entry,
      evidence:entry.evidence.map(({image,text,...item})=>({...item,text:safeBody(text),...(image && {image:{status:image.status}})}))})) }
}
