import { hiFoxTicket } from '../executor/hifox.ts'
import { codexTicket } from '../executor/codex-executor.ts'
/** Loopback-only management HTTP routes with same-origin enforcement for the web panel. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { THREAD_FILTERS, TICKET_FILTERS, type Api, type ApiResponse, type RouteParams } from './api.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion } from '../policy.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { UserError, type EngineForPeople, type Ticket } from '../core/index.ts'
import type { Deployment, Machine } from '../deployment.ts'
import type { HiFoxExecutor } from '../executor/hifox.ts'
import type { Health } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import type { DingTalkListenerStatus } from '../sources/dingtalk-listener.ts'
import type { HiFoxAgent } from '../executor/hifox-port.ts'
import { policyHistory } from './settings-history.ts'
import { overview } from './views/overview.ts'
import { mateSnapshot } from './mate.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'
import { DreamingBatchMissing, DreamingConflict, type Dreaming } from './dreaming/dreaming.ts'
import { listOpenVikingArchives } from './dreaming/openviking.ts'
import { collectOpenVikingAudit, collectOpenVikingMemories } from './dreaming/audit.ts'
import { MemoryWriteError, memoryPatch, memoryUri, openVikingMemory } from './dreaming/memory.ts'
import type { DingTalkOrigin, DingTalkOriginLabels } from './dingtalk-origin.ts'

export interface HttpHost {
  readonly store: Store
  readonly dreaming: Dreaming
  readonly lifetime?: AbortSignal
  dingTalkOriginLabels?(origin: DingTalkOrigin): Promise<DingTalkOriginLabels>
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople
  readonly executor: Pick<HiFoxExecutor, 'activeCount'>
  readonly health: Record<string, Health>
  readonly machine: Machine
  readonly masterId: string
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  hiFoxStatus?(): ({ state: 'unconfigured' } | {
    state: 'configured' | 'paused'; ingress: 'socket' | 'direct' | 'offline'; space: string
  }) & { listener: DingTalkListenerStatus }
  hiFoxAgentRoster?(): Promise<{ agents: HiFoxAgent[] }>
  backfillCodexMatters?(day: string): Promise<{ scanned: number; queued: number }>
  listenerStatus?(): DingTalkListenerStatus
  listenerStart?(): DingTalkListenerStatus
  listenerStop?(): DingTalkListenerStatus
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  checkSetup(): void
  requestPass(): void
  models(): Promise<ModelCatalog>
}
/**
 * Represents a client-facing 400 or 404 error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed or target records are missing, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 404, message: string) { super(message) } }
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
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof DreamingBatchMissing) return [404, { error: error.message }]
  if (error instanceof MemoryWriteError) return [error.status === 'blocked' ? 403 : 409, { error: error.message, status: error.status }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict || error instanceof DreamingConflict) return [409, { error: error.message }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

function machineView({ stateDir, repositoryPath, hiFoxSettings, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }: Machine) {
  return { stateDir, repositoryPath: repositoryPath ?? '', promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get(), hiFoxSettings }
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
  return { setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: 1 },
    hifox: runtime.hiFoxStatus?.() ?? { state: 'unconfigured' as const, listener: { state: 'unavailable' as const } },
    ...(runtime.machine.codexExecutor ? { codexExecution: true as const } : {}),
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
  return { ...detail, originMessages, ...(codex ? { codex } : {}), hifox: hiFoxTicket(runtime.store, ticket) ?? null,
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
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const count = z.coerce.number().int().nonnegative()
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor']), SourceBlock])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })

function routes(runtime: HttpHost): Routes {
  const { store } = runtime
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  let preparingDreaming: Promise<ApiResponse<'POST dreaming/batches'>> | undefined
  let scanningDuplicates: Promise<ApiResponse<'POST dreaming/duplicates/scan'>> | undefined
  const memory = (signal = runtime.lifetime ?? new AbortController().signal) => {
    const source = runtime.machine?.dreamingOpenViking
    if (!source) throw new DreamingConflict('The OpenViking memory connection is not configured')
    return openVikingMemory(source.cli, signal)
  }
  return {
    'GET dreaming': () => {
      const view = runtime.dreaming.view()
      const source = runtime.machine?.dreamingOpenViking
      return { ...view, canStart: runtime.configured() && (view.pack !== null || !!source),
        ...(source ? { openViking: true as const } : {}) }
    },
    'GET dreaming/archives': async () => {
      const source = runtime.machine?.dreamingOpenViking
      if (!source) throw new DreamingConflict('The OpenViking evidence source is not configured')
      try { return await listOpenVikingArchives(source.cli, AbortSignal.timeout(45_000)) }
      catch { throw new DreamingConflict('Unable to list the OpenViking archives') }
    },
    'POST dreaming/duplicates/scan': () => {
      if (!runtime.configured()) throw new DreamingConflict('Complete the local DSH setup before scanning memories')
      const source = runtime.machine?.dreamingOpenViking
      if (!source) throw new DreamingConflict('The OpenViking memory connection is not configured')
      const signal = AbortSignal.any([AbortSignal.timeout(180_000), ...(runtime.lifetime ? [runtime.lifetime] : [])])
      return scanningDuplicates ??= collectOpenVikingMemories(source.cli, memory(signal).snapshot, signal)
        .then(result => { signal.throwIfAborted(); return runtime.dreaming.scanDuplicates(result) })
        .finally(() => { scanningDuplicates = undefined })
    },
    'POST dreaming/maintenance/start': () => runtime.dreaming.startMaintenanceNow(),
    'POST dreaming/batches/:id/event/retry': ({ params }) => runtime.dreaming.retryEventMigration(params.id, memory(),
      () => !runtime.configured() || store.settings().paused),
    'POST dreaming/duplicates/:id/remove': ({ params }) => runtime.dreaming.removeDuplicate(params.id, memory()),
    'POST dreaming/batches': () => {
      if (!runtime.configured()) throw new DreamingConflict('Complete the local DSH setup before starting a Dreaming batch')
      const source = runtime.machine?.dreamingOpenViking
      if (!source) return runtime.dreaming.start()
      const signal = AbortSignal.any([AbortSignal.timeout(180_000), ...(runtime.lifetime ? [runtime.lifetime] : [])])
      return preparingDreaming ??= collectOpenVikingAudit(source.cli, memory(signal).snapshot, signal, undefined, store).then(result => {
        signal.throwIfAborted()
        return runtime.dreaming.startAll(result)
      }, () => { throw new DreamingConflict('Unable to prepare OpenViking memories and archive evidence for Dreaming') })
        .finally(() => { preparingDreaming = undefined })
    },
    'PUT dreaming/batches/:id/review': async ({ params, body }) => runtime.dreaming.review(params.id,
      z.object({ review: z.enum(['approved', 'rejected', 'pending']) }).strict().parse(await body(1024)).review),
    'POST dreaming/batches/:id/publish': ({ params }) => runtime.dreaming.publish(params.id),
    'POST dreaming/batches/:id/memory/find': async ({ params, body }) => {
      const context = runtime.dreaming.memoryContext(params.id)
      const { query } = z.object({ query: z.string().trim().min(1).max(500) }).strict().parse(await body(4096))
      return memory().find(query, context.project)
    },
    'POST dreaming/batches/:id/memory/read': async ({ params, body }) => {
      const { uri } = z.object({ uri: memoryUri }).strict().parse(await body(4096))
      runtime.dreaming.memoryContext(params.id, uri)
      return memory().preview(uri)
    },
    'PUT dreaming/batches/:id/memory': async ({ params, body }) => runtime.dreaming.stageMemory(params.id,
      memoryPatch.parse(await body(110_000)), memory()),
    'POST dreaming/batches/:id/memory/write': ({ params }) => runtime.dreaming.updateMemory(params.id, memory()),
    'POST dreaming/batches/:id/memory/correct': ({ params }) => runtime.dreaming.correctMemory(params.id, memory()),
    'POST memory/codex/backfill': async ({ body }) => {
      const { day } = z.object({ day: z.iso.date() }).strict().parse(await body())
      if (!runtime.backfillCodexMatters) throw new RouteError(400, 'Matter memory is unavailable')
      return runtime.backfillCodexMatters(day)
    },
    'GET state': () => stateView(runtime),
    'GET mate/snapshot': () => mateSnapshot(runtime.store),
    'POST mate/tickets/:id/accept-review': async ({ params, body }) => {
      const { updatedAtMs } = z.object({ updatedAtMs: z.number().int().nonnegative() }).strict().parse(await body(1024))
      runtime.engine.acceptReview(params.id, updatedAtMs)
      runtime.requestPass()
      return { completed: true }
    },
    'GET overview': () => overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), runtime.setupProblem),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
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
      const queued = runtime.engine.reevaluate(params.id)
      runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => { runtime.engine.dismiss(params.id); return { dismissed: true } },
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
    'GET hifox/listener': () => runtime.listenerStatus?.() ?? { state: 'unavailable' },
    'GET hifox/agents': () => runtime.hiFoxAgentRoster?.() ?? { agents: [] },
    'POST hifox/listener/start': () => runtime.listenerStart?.() ?? { state: 'unavailable' },
    'POST hifox/listener/stop': () => runtime.listenerStop?.() ?? { state: 'unavailable' },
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
export function registerHttp(ctx: Context, runtime: HttpHost): () => void {
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('Orchestrator management requires a loopback Web server')
  const table = routes(runtime)
  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
      if (!sameOrigin(req, ctx.webServer.port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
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
