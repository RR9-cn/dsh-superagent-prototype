import { KV } from '../kv.ts'
import {scopeCurrent,holdDispatch} from './delivery-commands.ts'
import { enqueueFact } from '../core/matter-decisions.ts'
import { codexIdPattern } from './collection/codex-delegation.ts'
import { CollectionCursorExpired } from './collection/read.ts'
import type { Collection } from './collection/index.ts'
import { COLLECTION_SOURCES } from './collection/store.ts'
import { codexTicket } from '../executor/codex-executor.ts'
/** Loopback-only management HTTP routes with same-origin enforcement for the web panel. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { MESSAGE_RESULTS, THREAD_FILTERS, TICKET_FILTERS, WORK_GROUPS, type Api, type ApiResponse, type RouteParams } from './api.ts'
import type { ModelCatalog } from './catalog.ts'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion } from '../policy.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { UserError, key, type EngineForPeople, type Ticket, type Trigger } from '../core/index.ts'
import type { Deployment, Machine } from '../deployment.ts'
import type { Health } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import type { DingTalkListenerStatus } from '../sources/dingtalk-listener.ts'
import type { CodexConnection } from './codex-connection.ts'
import { policyHistory } from './settings-history.ts'
import { overview } from './views/overview.ts'
import { quietMode, mateSnapshot } from './mate.ts'
import { waitLonger } from './ticket-waiting.ts'
import { operatorChat } from './dingtalk-notify.ts'
import { MatterMemory } from './matter-memory.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'
import type { DingTalkOrigin, DingTalkOriginLabels } from './dingtalk-origin.ts'
import { Label } from './evals/cases.ts'
import { followView } from './work-followup.ts'
import { chatsOf, workDetail, workList } from './views/works.ts'
import { messageList } from './views/messages.ts'
import type { ThreadTurn } from '../executor/codex-thread-log.ts'
import { STEP_STALE_MS, holdStep, currentStep, workStep, initiative, announcedSteps } from './work-steps.ts'
import type { EvalApi } from './evals/api.ts'

export interface HttpHost {
  readonly store: Store
  readonly lifetime?: AbortSignal
  messageSenders?: ReturnType<typeof import('./dingtalk-origin.ts').messageSenders>
  dingTalkOriginLabels?(origin: DingTalkOrigin): Promise<DingTalkOriginLabels>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople
  readonly executor: { activeCount(): number }
  readonly health: Record<string, Health>
  readonly machine: Machine
  readonly masterId: string
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  backfillCodexMatters?(day: string, threadId?: string): Promise<{ scanned: number; queued: number }>
  /** Replay evaluation: the evaluation set, building a case, runs and their results. */
  evals?: EvalApi
  collection?: Collection
  /** The latest turns of a Codex chat from local history, when direct Codex execution is configured. */
  codexTurns?(workspace: string, threadId: string): Promise<readonly ThreadTurn[] | undefined>
  readonly codexConnection?: Pick<CodexConnection, 'summary' | 'view' | 'install'>
  listenerStatus?(): DingTalkListenerStatus
  listenerStart?(): DingTalkListenerStatus
  listenerStop?(): DingTalkListenerStatus
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  checkSetup(): void
  approved?(ticket:string):void
  requestPass(): void
  models(): Promise<ModelCatalog>
}
/**
 * Represents a client-facing 400 or 404 error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed or target records are missing, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 403 | 404, message: string) { super(message) } }
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, port: number): boolean {
  const host = req.headers.host
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
  return req.headers['x-orchestrator-request'] === '1' && (req.headers.origin === undefined || req.headers.origin === `http://${host}`)
}
/** Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language. */
function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof CollectionCursorExpired) return [409, { error: error.message, code: 'collection_reset_required' }]
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, { error: error.message }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

function machineView({ stateDir, repositoryPath, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }: Machine) {
  return { stateDir, repositoryPath: repositoryPath ?? '', promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get() }
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  return {
    machine: machineView(runtime.machine), problem: runtime.setupProblem ?? null,
    accounts: resolved ? { repositoryPath: resolved.repositoryPath ?? null } : null,
  }
}
/** Build the `/orchestrator/api/state` response consumed by the management panel and `scripts/dsh-superagent status` (`docs/006-deployment.md`). */
export function stateView(runtime: HttpHost) {
  const settings = runtime.store.settings()
  return { ...(runtime.collection?.assessment?{unifiedAssessment:true as const}:{}), setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: 1 },
    dingTalk: { listener: runtime.listenerStatus?.() ?? { state: 'unavailable' as const } },
    ...(runtime.machine.codexExecutor ? { codexExecution: true as const } : {}),
    ...(runtime.codexConnection ? { codex: runtime.codexConnection.summary() } : {}),
    masterId: runtime.masterId, paused: settings.paused, health: runtime.health }
}
const views = (runtime: HttpHost): ViewHost => ({ store: runtime.store, sources: runtime.sources, links: runtime.links() })
const setupState = (runtime: HttpHost): SetupState => ({ deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem })
export type StateView = ReturnType<typeof stateView>
/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
async function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id), ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  const codex = codexTicket(runtime.store, ticket)
  const originMessages: (typeof detail.originMessages[number] & DingTalkOriginLabels)[] = await Promise.all(detail.originMessages.map(async message => {
    if (message.source !== 'dingtalk' || !('conversationId' in message) || !message.conversationId
      || !('messageId' in message) || !message.messageId || !('senderId' in message) || !message.senderId) return message
    const labels = await runtime.dingTalkOriginLabels?.({ conversationId: message.conversationId,
      messageId: message.messageId, senderId: message.senderId }).catch(() => ({}))
    return { ...message, ...labels }
  }))
  return { ...detail, originMessages, ...(codex ? { codex } : {}),
    environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [] }
}
export type TicketPageView = Awaited<ReturnType<typeof ticketPage>>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown = revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) }))
  return { masterId: runtime.masterId, current: shown, defaults: defaultPrompts(), sections: TEAM_SECTIONS, skillName: SKILL_NAME.source,
    builtin: [] as string[], skillPrefix: SKILL_PREFIX, parts, defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(), ...runtime.prompts.history(offset) }
}
export type PromptsView = ReturnType<typeof promptsView>

interface Input<K extends keyof Api> {
  params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>
}
type Routes = { [K in keyof Api]: (input: Input<K>) => ApiResponse<K> | Promise<ApiResponse<K>> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) => z.coerce.number().int().positive().catch(fallback).transform(value => Math.min(max, value))
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000) })
const MessagesQuery = z.object({ result: z.enum(MESSAGE_RESULTS).catch('all'), offset, limit: limit(50, 500) })
const WorksQuery = z.object({ tracking:z.enum(['1','all','rest','stopped','completed','mine','record']).optional(),feed:z.literal("1").optional(), q:z.string().max(200).optional(), today:z.literal("1").optional(), group: z.enum(WORK_GROUPS).catch('active'), offset, limit: limit(30, 1000) })
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const count = z.coerce.number().int().nonnegative()
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor']), SourceBlock])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })

export function inaccessibleWorks(runtime: HttpHost, external = false) {
  const { store, collection, machine } = runtime
  const denied = new Set<string>()
  if (!store.matterMode) return denied
  const reader = collection && machine.collectionEnabled !== false ? collection : undefined
  for(const id of reader?.assessment?.inaccessible?.()??[])denied.add(id)
  if (external || reader) {
    for (const matter of new MatterMemory(store).list(true)) {
      if (matter.sources.some(s => s.source === 'DingTalk' && !reader?.canReadDingTalkConversation(s.group))) denied.add(matter.id)
    }
  }
  return denied
}

function routes(runtime: HttpHost): Routes {
  const { store } = runtime
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const collection = () => {
    if (!runtime.collection) throw new RouteError(404, 'Collection is unavailable')
    return runtime.collection
  }
  const collectionSource = z.enum(COLLECTION_SOURCES)
  const refId = z.string().regex(/^[0-9a-f]{32}$/)
  const cursor = z.string().min(1).max(1024)
  const messageScope = {
    source: collectionSource.optional(), connection: refId.optional(), conversationId: z.string().min(1).max(512).optional(),
    limit: limit(20, 100),
  }
  const collectionAction = async (input: { body: (maxBytes?: number) => Promise<unknown> }, mode: 'check' | 'pull') => {
    const { source } = z.object({ source: collectionSource.optional() }).strict().parse(await input.body(4096))
    const service = collection()
    await service.run(mode, source)
    return service.view(source)
  }
  const inaccessible = () => inaccessibleWorks(runtime)
  const evals = () => { if (!runtime.evals) throw new RouteError(400, 'Replay evaluation needs direct Codex execution'); return runtime.evals }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  return {
    'POST memory/codex/backfill': async ({ body }) => {
      const { day, threadId } = z.object({ day: z.iso.date(), threadId: z.string().trim().min(1).max(160).optional() }).strict().parse(await body())
      if (!runtime.backfillCodexMatters) throw new RouteError(400, 'Matter memory is unavailable')
      return runtime.backfillCodexMatters(day, threadId)
    },
    'GET state': () => stateView(runtime),
    'GET mate/snapshot': () => mateSnapshot(store,Date.now(),inaccessible()),
    'POST mate/quiet': async ({body})=>{
      const {quiet}=z.object({quiet:z.boolean()}).strict().parse(await body(512))
      if(!store.matterMode)throw new RouteError(400,'事项模式未开启')
      store.set(quietMode,quiet)
      return {changed:true}
    },
    'POST mate/initiative': async ({body})=>{
      const {level}=z.object({level:z.enum(['remind','ask','announce','scope'])}).strict().parse(await body(512))
      if(!store.matterMode) throw new RouteError(400,'事项模式未开启')
      return store.atomic(()=>{
        if((store.get(initiative)??'scope')!==level){
          for(const row of store.db.prepare("SELECT id FROM matter_dispatch WHERE state IN ('pending','queued')").all())
            holdDispatch(store,String(row.id),'主动程度已修改，需重新提议')
          for(const step of announcedSteps(store)) holdStep(store,step.workId,step.id,'主动程度已更改')
          if(level==='scope')store.delete(initiative)
          else store.set(initiative,level)
        }
        return {changed:true}
      })
    },
    'POST mate/steps/approve': async ({body})=>{
      const {workId,stepId}=z.object({workId:z.string(),stepId:z.string()}).strict().parse(await body(2048))
      return store.atomic(()=>{
        const step=currentStep(store,workId)
        const active=store.tickets.get(workId)
        if(active?.mandate.authorization&&(!scopeCurrent(store,active)||!store.db.prepare("SELECT 1 FROM matter_dispatch WHERE id=? AND ticket=? AND state='pending'").get(stepId,workId)))throw new RouteError(400,'授权已变化')
        const owner=active?.matterId
        if(!store.matterMode || !owner || inaccessible().has(owner) || !step || step.id!==stepId ||
          !(Date.now()-Date.parse(step.proposedAt)<STEP_STALE_MS)||step.preference!=='ask'||(step.level??store.get(initiative))!=='ask')throw new RouteError(400,'这一步已变化')
        const now=new Date().toISOString()
        store.set(workStep(workId),{...step,preference:undefined,confirmedAt:now,visibleAt:now,dueAt:now})
        store.afterCommit(()=>runtime.approved?.(workId))
        return {changed:true}
      })
    },
    'POST mate/tickets/:id/accept-review': async ({ params, body }) => {
      const { updatedAtMs, reason } = z.object({ updatedAtMs: z.number().int().nonnegative(),
        reason: z.string().trim().min(1).max(350).optional() }).strict().parse(await body(1024))
      runtime.engine.acceptReview(params.id, updatedAtMs, reason)
      runtime.requestPass()
      return { completed: true }
    },
    'POST mate/tickets/:id/answer': async ({ params, body }) => {
      const { updatedAtMs, text } = z.object({ updatedAtMs: z.number().int().nonnegative(),
        text: z.string().trim().min(1).max(4000) }).strict().parse(await body(32_768))
      const ticket = store.tickets.get(params.id)
      if (!ticket) throw new RouteError(404, 'Ticket not found')
      // Mate's user is the operator, known by their DingTalk identity once a notice reached their self-chat.
      const { operator } = operatorChat(store)
      const trigger: Trigger = {
        id: key('mate-answer', ticket.id, String(updatedAtMs)), source: 'mate',
        actor: operator ? { source: 'dingtalk', id: operator } : { source: 'mate', id: 'operator' },
        human: true, addressed: 'direct', threads: [{ source: 'mate', id: ticket.id }], at: new Date().toISOString(), text,
        meta: { ticketId: ticket.id, ...ticket.attention ? { question: ticket.attention.question } : {} },
      }
      runtime.engine.answerQuestion(ticket.id, updatedAtMs, trigger)
      runtime.requestPass()
      return { answered: true }
    },
    'POST mate/matters/dismiss': async ({ body }) => {
      const { items } = z.object({ items: z.array(z.object({ id: z.string().min(1).max(200), at: z.iso.datetime() }).strict())
        .min(1).max(200) }).strict().parse(await body(64_000))
      const memory = new MatterMemory(runtime.store)
      return runtime.store.atomic(() => ({ dismissed: items.filter(item => memory.dismiss(item.id, item.at)).map(item => item.id) }))
    },
    'GET evals': () => evals().overview(),
    'GET evals/cases/:id': ({ params }) => evals().case(params.id) ?? (() => { throw new RouteError(404, 'Case not found') })(),
    'POST evals/cases': async ({ body }) => evals().build(await body(64_000)),
    'POST evals/cases/:id/labels': async ({ params, body }) => {
      const { when, label } = z.object({ when: z.string().regex(/^\d{2}:\d{2}:\d{2}$/), label: Label.omit({ when: true }).nullable() }).strict()
        .parse(await body(8192))
      return evals().label(params.id, when, label) ?? (() => { throw new RouteError(404, 'No such message in this case') })()
    },
    'POST evals/cases/:id/confirm': ({ params }) => evals().confirm(params.id) ?? (() => { throw new RouteError(404, 'Case not found') })(),
    'POST evals/cases/:id/draft': ({ params }) => evals().draft(params.id) ?? (() => { throw new RouteError(404, 'No finished replay of this case to draft from') })(),
    'POST evals/cases/:id/delete': ({ params }) => { if (!evals().remove(params.id)) throw new RouteError(404, 'Case not found'); return { deleted: true as const } },
    'POST evals/runs': async ({ body }) => {
      const { cases, repeat } = z.object({ cases: z.array(z.string().max(80)).max(50).optional(), repeat: z.number().int().min(1).max(3).optional() })
        .strict().parse(await body(4096) ?? {})
      try { return evals().start(cases, repeat) } catch (error) { throw new RouteError(400, error instanceof Error ? error.message : String(error)) }
    },
    'GET evals/runs/:id': ({ params }) => evals().run(params.id) ?? (() => { throw new RouteError(404, 'Run not found') })(),
    'POST evals/runs/stop': () => ({ stopped: evals().stop() }),
    'GET collection': ({ query }) => {
      const filter = z.object({ source: collectionSource.optional(), offset }).parse(query)
      return collection().view(filter.source, filter.offset)
    },
    'GET collection/records': ({ query }) => collection().records(z.object({
      source: collectionSource.optional(), offset, limit: limit(20,100),
      normalized: z.enum(['true', 'false']).transform(value => value === 'true').optional(), group: z.string().max(512).optional(),
      work: z.string().max(512).optional(), build: count.optional(), from: count.optional(), to: count.optional(), after: count.optional(),
      instance: z.string().max(64).optional(), sourceEnvironment: z.string().max(64).optional(),
    }).parse(query)),
    'GET collection/delegations': ({ query }) => collection().delegations(z.object({
      threadId: z.string().regex(codexIdPattern).optional(), turnId: z.string().regex(codexIdPattern).optional(),
      workId: z.string().min(1).max(512).optional(), direction: z.enum(['incoming', 'outgoing', 'both']).optional(),
      cursor: cursor.optional(), limit: limit(20, 100),
    }).strict().refine(filter => !!filter.threadId !== !!filter.workId && (!filter.turnId || !!filter.threadId), {
      message: 'Provide threadId or workId, and use turnId only with threadId',
    }).parse(query)),
    'GET collection/messages': ({ query }) => collection().messages(z.object({ ...messageScope,
      cursor: cursor.optional(), from: count.optional(), to: count.optional(), replyTo: refId.optional(),
    }).strict().refine(filter => filter.replyTo === undefined || filter.connection !== undefined, {
      path: ['replyTo'], message: 'A reply reference requires its connection',
    }).parse(query)),
    'GET collection/changes': ({ query }) => collection().changes(z.object({ ...messageScope, after: cursor }).strict().parse(query)),
    'POST collection/check': input => collectionAction(input, 'check'),
    'POST collection/readback': input => collectionAction(input, 'pull'),
    'GET assessment/subscription': () => store.get(KV.subscription.ignoredDingTalkGroups) ?? [],
    'POST assessment/subscription': async ({body}) => {
      const { action, name } = z.object({
        action: z.enum(['add', 'remove']), name: z.string().trim().min(1),
      }).strict().parse(await body(8192))
      return store.atomic(() => {
        const names = new Set(store.get(KV.subscription.ignoredDingTalkGroups))
        if (action === 'add') names.add(name)
        else names.delete(name)
        store.set(KV.subscription.ignoredDingTalkGroups, [...names])
        return [...names]
      })
    },
    'GET assessment/matters': () => collection().assessment?.matters() ?? [],
    'GET assessment': ({query}) => {
      const scope=z.object({source:z.enum(['dingtalk','codex']).optional(),status:z.string().optional(),before:z.coerce.number().int().positive().optional(),from:z.coerce.number().int().nonnegative().optional(),q:z.string().max(200).optional(),target:z.string().optional()}).strict().parse(query)
      return collection().assessment?.view(scope.source,scope.status,scope.before,scope.from,scope.q,scope.target) ?? null
    },
    'POST assessment/correct': async ({body}) => {
      const value=z.object({inputId:z.string(),resultId:z.string(),target:z.string().optional(),undo:z.boolean().optional(),reason:z.string().trim().min(1).max(350)}).strict().parse(await body())
      return {corrected:await collection().assessment?.correct(value.inputId,value.resultId,value.target,value.reason,value.undo)??false}
    },
    'POST assessment/retry': async ({body}) => {
      const {id,fragment}=z.object({id:z.string().min(1),fragment:z.string().min(1).optional()}).strict().parse(await body())
      return {retried:await collection().assessment?.retry(id,fragment) ?? false}
    },
    'GET messages': async ({ query }) => {
      const { result, offset, limit } = MessagesQuery.parse(query)
      const list = messageList(views(runtime), result, offset, limit)
      const senders = runtime.messageSenders?.(list.items.flatMap(item => item.origin && !item.operator ? [item.origin] : []))
      if (!senders) return list
      return { ...list, namesPending: senders.pending, items: list.items.map(item => {
        const senderName = item.origin && senders.names.get(item.origin.senderId)
        return senderName ? { ...item, senderName } : item
      }) }
    },
    'POST matters/:id/retry-worker':async({params,body})=>{
      const {event}=z.object({event:z.string().min(1)}).strict().parse(await body())
      if(inaccessible().has(params.id))throw new RouteError(403,'来源读取权限已变化')
      const retried=!!store.db.prepare(`DELETE FROM worker_retry WHERE event=? AND EXISTS
        (SELECT 1 FROM matter_event e JOIN matter_worker w ON e.matter=w.matter WHERE e.id=? AND e.matter=? AND e.handled IS NULL)`).run(event,event,params.id).changes
      if(retried)collection().assessment?.hint()
      return {retried}
    },
    'POST matters/:id/change': async ({params,body})=>{
      const input=z.object({revision:z.number().int().positive(),action:z.enum(['pause','resume','supplement','complete']),
        text:z.string().trim().max(500),type:z.enum(['fact','hypothesis','decision','question'])}).strict().parse(await body(4096))
      if(inaccessible().has(params.id)) throw new RouteError(403,"来源读取权限已变化")
      return store.atomic(()=>{
        if (!store.matterMode || !new MatterMemory(store).change(params.id,input.revision,input.action,input.text,input.type))
          throw new RouteError(400,'事项已变化、缺少依据或仍有开放工单，请刷新')
        enqueueFact(store.db,params.id,key(params.id,String(input.revision),input.action),{internal:input.text,operatorAction:input.action},Date.now())
        if (input.action==='pause') for (const child of store.tickets.open().filter(t=>t.matterId===params.id)) {
          const step=currentStep(store,child.id)
          if (step) holdStep(store,child.id,step.id,'暂停事项跟进')
        }
        return {changed:true}
      })
    },
    'GET works': ({ query }) => {
      const { group, offset, limit, q, today, tracking,feed } = WorksQuery.parse(query)
      return workList(views(runtime), group, offset, limit, q, !!today, inaccessible(),tracking,!!feed)
    },
    'GET works/:id': async ({ params }) => {
      const requireAccess = () => {
        if (!store.matterMode) return
        const owner=store.tickets.get(params.id)?.matterId ?? params.id
        // Work history follows source visibility, independent of whether a ticket can run again.
        if (inaccessible().has(owner)) throw new RouteError(403,'来源读取权限已变化')
      }
      requireAccess()
      const chats = chatsOf(store, params.id)
      const turns = Object.fromEntries(await Promise.all(chats.map(async chat =>
        [chat.threadId, await runtime.codexTurns?.(chat.workspace, chat.threadId).catch(() => undefined) ?? []] as const)))
      requireAccess()
      const detail = workDetail(views(runtime), params.id, turns)
      if (!detail) throw new RouteError(404, 'Work not found')
      const origins = new Map<string,DingTalkOrigin>()
      const labelKey = (group:string,sender:string)=>JSON.stringify([group,sender])
      for (const event of detail.events) if (event.kind==='message' && event.origin)
        origins.set(labelKey(event.origin.conversationId,event.origin.senderId),event.origin)
      const labels = new Map(await Promise.all([...origins].slice(0,12).map(async ([id,origin])=>
        [id,await runtime.dingTalkOriginLabels?.(origin).catch(()=>undefined)] as const)))
      requireAccess()
      for (const event of detail.events) if (event.kind==='message' && event.origin)
        Object.assign(event,labels.get(labelKey(event.origin.conversationId,event.origin.senderId)))
      for (const source of detail.aggregate?.sources ?? []) if (source.source==='DingTalk' && source.senderId)
        Object.assign(source,labels.get(labelKey(source.group,source.senderId)))
      return detail
    },
    'GET works/:id/followup': ({ params }) => followView(store, params.id),
    'POST mate/steps/hold': async ({ body }) => {
      const { workId, stepId } = z.object({ workId: z.string().min(1).max(200), stepId: z.string().min(1).max(200) })
        .strict().parse(await body(1024))
      if (!holdStep(store, workId, stepId, 'Mate')) throw new RouteError(400, 'This step is no longer counting down')
      return { held: true as const }
    },
    'POST mate/tickets/:id/visible-step': async ({ params, body }) => {
      const { stepId } = z.object({ stepId:z.string().min(1).max(200) }).strict().parse(await body(1024))
      return store.atomic(() => {
        const id = ticket(params.id)
        const active=store.tickets.get(id)
        if(active?.mandate.authorization&&(!scopeCurrent(store,active)||!store.db.prepare("SELECT 1 FROM matter_dispatch WHERE id=? AND ticket=? AND state='pending'").get(stepId,id)))return {visible:false}
        const step = currentStep(store,id)
        if (!step || step.id !== stepId || step.kind !== 'ticket'||step.preference||!(Date.now()-Date.parse(step.proposedAt)<STEP_STALE_MS)||(step.level??store.get(initiative)??'announce')!=='announce') return {visible:false}
        if (!step.visibleAt) {
          const now = Date.now()
          const window = Date.parse(step.dueAt) - Date.parse(step.proposedAt)
          store.set(workStep(id),{...step,visibleAt:new Date(now).toISOString(),dueAt:new Date(now+window).toISOString()})
        }
        return {visible:true}
      })
    },
    'POST mate/tickets/:id/hold-step': async ({ params, body }) => {
      const { stepId } = z.object({ stepId: z.string().min(1).max(200) }).strict().parse(await body(1024))
      if (!holdStep(store, ticket(params.id), stepId, 'Mate')) throw new RouteError(400, 'This step is no longer counting down')
      return { held: true as const }
    },
    'POST mate/tickets/:id/wait-longer': async ({ params, body }) => {
      const { updatedAtMs } = z.object({ updatedAtMs: z.number().int().nonnegative() }).strict().parse(await body(1024))
      return runtime.store.atomic(() => {
        const ticket = runtime.store.tickets.get(params.id)
        if (!ticket) throw new RouteError(404, 'Ticket not found')
        const waiting = Date.parse(ticket.updatedAt) === updatedAtMs ? waitLonger(runtime.store, ticket) : undefined
        if (!waiting?.until) throw new RouteError(400, 'The ticket is no longer waiting in this state')
        return { until: waiting.until }
      })
    },
    'GET overview': () => overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), runtime.setupProblem),
    'GET search': ({ query }) => search(views(runtime), query.q ?? ''),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () => settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.machine.stateDir),
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      const removed = runtime.engine.unsubscribe(params.key)
      return { removed, thread: params.key, context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`) }
    },
    'POST triggers/:id/requeue': ({ params }) => {
      if(store.matterMode) {
        const row=store.db.prepare("SELECT matter FROM matter_event WHERE value->>'$.triggerId'=? ORDER BY rowid DESC LIMIT 1").get(params.id)
        if(!row || inaccessible().has(String(row.matter))) return {queued:false}
        enqueueFact(store.db,String(row.matter),key('recheck',params.id,String(Date.now())),{internal:'仅复核，不重发',reviewOnly:true},Date.now())
        runtime.requestPass()
        return {queued:true}
      }
      return {queued:false}
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => { const decision=store.decisions.get(params.id)
      if(!decision || decision.kind!=='unavailable') throw new RouteError(404,'Decision not found')
      store.decisions.save({...decision,dismissed:true})
      return { dismissed: true } },
    'GET tickets': ({ query }) => {
      const { state, offset, limit } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit)
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'POST tickets/:id/retry': ({ params }) => { const id = ticket(params.id); runtime.engine.retryTicket(id); return { retried: true } },
    'POST tickets/:id/confirm-completion': async ({ params, body }) => {
      const { triggerId } = z.object({ triggerId: z.string().min(1).max(160) }).strict().parse(await body())
      runtime.engine.confirmRequesterCompletion(ticket(params.id), triggerId)
      runtime.requestPass()
      return { completed: true }
    },
    'POST tickets/:id/stop': ({ params }) => { const id = ticket(params.id); runtime.engine.stopTicket(id); return { stopped: true } },
    'POST executor/pause': async ({ body }) => runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel'),
    'PUT settings/:block': async ({ params, body }) => {
      const block = SettingsBlockSchema.parse(params.block)
      const known = !block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      return runtime.settings.save(block, request.value, request.revision, 'panel')
    },
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'POST policy-sync/:id': async ({ params }) => ({ policy: await runtime.settings.sync(params.id) }),
    'POST setup/check': () => { runtime.checkSetup(); return { restarting: true } },
    'GET dingtalk/listener': () => runtime.listenerStatus?.() ?? { state: 'unavailable' },
    'POST dingtalk/listener/start': () => runtime.listenerStart?.() ?? { state: 'unavailable' },
    'POST dingtalk/listener/stop': () => runtime.listenerStop?.() ?? { state: 'unavailable' },
    'GET codex/connection': () => {
      if (!runtime.codexConnection) throw new RouteError(404, 'The Codex connection is unavailable')
      return runtime.codexConnection.view()
    },
    'POST codex/relay/install': () => {
      if (!runtime.codexConnection) throw new RouteError(404, 'The Codex connection is unavailable')
      return runtime.codexConnection.install()
    },
    'GET models': () => runtime.models(),
    'GET prompts': ({ query }) => { const { revision, offset } = PromptsQuery.parse(query); return promptsView(runtime, revision, offset) },
    'PUT prompts': async input => {
      const request = z.object({ config: z.unknown(), baseRevision: z.number().int().nonnegative() }).parse(await promptBody(input))
      return savePrompts(runtime, request.config, request.baseRevision, 'panel')
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { run: run as (input: Input<keyof Api>) => unknown, params }
  }
  return undefined
}
/** DSH 0.3 requires a Peer by default. Only the local companion's authenticated calls use its own credential. */
export function mateAuth(token: string, request: import('@deepseek-ai/dsh-host-webserver').WebAuthRequest) {
  const { headers, method, url, transport } = request
  const supplied = headers instanceof Headers ? headers.get('x-mate-token') : headers['x-mate-token']
  if (supplied === undefined || supplied === null) return 'required'
  if (!token || supplied !== token || transport !== 'http') return 'deny'
  const path = url.pathname
  const allowed = method === 'GET'
    ? /^\/orchestrator\/api\/(?:mate\/snapshot|(?:works|tickets)\/[^/]+)$/.test(path)
    : method === 'POST' && /^\/orchestrator\/api\/(?:mate\/(?:quiet|initiative|steps\/(?:approve|hold)|matters\/dismiss|tickets\/[^/]+\/(?:accept-review|answer|wait-longer|visible-step|hold-step))|tickets\/[^/]+\/stop|matters\/[^/]+\/change)$/.test(path)
  return allowed ? 'anonymous' : 'deny'
}
export function registerHttp(ctx: Context, runtime: HttpHost, mateToken: string): () => void {
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('Orchestrator management requires a loopback Web server')
  const table = routes(runtime)
  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', auth: request => mateAuth(mateToken, request), handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
      if (ctx.webServer.port === undefined || !sameOrigin(req, ctx.webServer.port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      try {
        await runtime.ready
        const route = match(table, req.method ?? 'GET', url.pathname.slice('/orchestrator/api/'.length).split('/'))
        if (!route) throw new RouteError(404, 'Unknown operation')
        const query = Object.fromEntries(url.searchParams)
        json(res, 200, await route.run({ params: route.params as never, query, body: maxBytes => readBody(req, maxBytes) }))
      } catch (error) { json(res, ...failure(error)) }
    } })]
  return () => { for (const dispose of disposers) dispose() }
}
