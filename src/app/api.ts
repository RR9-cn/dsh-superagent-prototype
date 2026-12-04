/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView } from './http.ts'
import type { HistoryView } from './settings-history.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'
import type { DingTalkListenerStatus } from '../sources/dingtalk-listener.ts'
import type { HiFoxAgent } from '../executor/hifox-port.ts'
import type { Dreaming, DreamingReview } from './dreaming/dreaming.ts'
import type { listOpenVikingArchives } from './dreaming/openviking.ts'
import type { MemoryPatch, MemoryPort } from './dreaming/memory.ts'

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

export interface Api {
  'GET mate/snapshot': { response: ReturnType<typeof import('./mate.ts').mateSnapshot> }
  'POST mate/tickets/:id/accept-review': { body: { updatedAtMs: number }; response: { completed: true } }
  'GET dreaming': { response: ReturnType<Dreaming['view']> & { canStart: boolean; openViking?: true } }
  'POST dreaming/maintenance/start': { response: ReturnType<Dreaming['startMaintenanceNow']> }
  'POST dreaming/batches/:id/event/retry': { response: Awaited<ReturnType<Dreaming['retryEventMigration']>> }
  'GET dreaming/archives': { response: Awaited<ReturnType<typeof listOpenVikingArchives>> }
  'POST dreaming/duplicates/scan': { response: ReturnType<Dreaming['scanDuplicates']> }
  'POST dreaming/duplicates/:id/remove': { response: Awaited<ReturnType<Dreaming['removeDuplicate']>> }
  'POST dreaming/batches': { response: ReturnType<Dreaming['start']> | ReturnType<Dreaming['startAll']> }
  'PUT dreaming/batches/:id/review': { body: { review: DreamingReview }; response: ReturnType<Dreaming['review']> }
  'POST dreaming/batches/:id/publish': { response: ReturnType<Dreaming['publish']> }
  'POST dreaming/batches/:id/memory/find': { body: { query: string }; response: Awaited<ReturnType<MemoryPort['find']>> }
  'POST dreaming/batches/:id/memory/read': { body: { uri: string }; response: Awaited<ReturnType<MemoryPort['preview']>> }
  'PUT dreaming/batches/:id/memory': { body: MemoryPatch; response: Awaited<ReturnType<Dreaming['stageMemory']>> }
  'POST dreaming/batches/:id/memory/write': { response: Awaited<ReturnType<Dreaming['updateMemory']>> }
  'POST dreaming/batches/:id/memory/correct': { response: Awaited<ReturnType<Dreaming['correctMemory']>> }
  'POST memory/codex/backfill': { body: { day: string }; response: { scanned: number; queued: number } }
  'GET state': { response: StateView }
  'GET hifox/listener': { response: DingTalkListenerStatus }
  'GET hifox/agents': { response: { agents: HiFoxAgent[] } }
  'POST hifox/listener/start': { response: DingTalkListenerStatus }
  'POST hifox/listener/stop': { response: DingTalkListenerStatus }
  'GET overview': { response: OverviewView }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'POST sources/:id/labels': { response: { added: string[] } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/confirm-completion': { body: { triggerId: string }; response: { completed: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'GET policy/history': { response: HistoryView }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends keyof Api> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
