import type { DelegationQuery } from './collection/codex-delegation-read.ts'
import type { ChangeQuery, MessageQuery } from './collection/read.ts'
import type { Collection } from './collection/index.ts'
import type { CollectionFilter, CollectionSource } from './collection/store.ts'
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
import type { CodexConnectionView, RelayRegistration } from './codex-connection.ts'

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
/** Mutually exclusive groups covering every piece of work, by whom it waits on; `active` is all but `done`. */
export const WORK_GROUPS = ['active', 'you', 'working', 'waiting', 'watch', 'done'] as const
export type WorkGroup = typeof WORK_GROUPS[number]
/** What DSH did with a message, mutually exclusive; `all` lists every one but the filtered. */
export const MESSAGE_RESULTS = ['all', 'new', 'filed', 'ignored', 'failed', 'judging', 'filtered'] as const
export type MessageResult = typeof MESSAGE_RESULTS[number]
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

export interface Api {
  'POST mate/quiet': {body:{quiet:boolean};response:{changed:true}}
  'POST mate/initiative': {body:{level:'remind'|'ask'|'announce'|'scope'};response:{changed:true}}
  'POST mate/steps/approve': {body:{workId:string;stepId:string};response:{changed:true}}
  'GET mate/snapshot': { response: ReturnType<typeof import('./mate.ts').mateSnapshot> }
  'POST mate/tickets/:id/accept-review': { body: { updatedAtMs: number; reason?: string }; response: { completed: true } }
  'POST mate/tickets/:id/answer': { body: { updatedAtMs: number; text: string }; response: { answered: true } }
  'GET evals': { response: ReturnType<import('./evals/api.ts').EvalApi['overview']> }
  'GET evals/cases/:id': { response: NonNullable<ReturnType<import('./evals/api.ts').EvalApi['case']>> }
  'POST evals/cases': { body: unknown; response: Awaited<ReturnType<import('./evals/api.ts').EvalApi['build']>> }
  'POST evals/cases/:id/delete': { response: { deleted: true } }
  'POST evals/cases/:id/draft': { response: { added: number } }
  'POST evals/cases/:id/labels': { body: { when: string; label: Omit<import('./evals/cases.ts').Label, 'when'> | null }; response: { saved: boolean } }
  'POST evals/cases/:id/confirm': { response: { confirmed: number } }
  'POST evals/runs': { body: { cases?: string[]; repeat?: number }; response: { id: string } }
  'GET evals/runs/:id': { response: NonNullable<ReturnType<import('./evals/api.ts').EvalApi['run']>> }
  'POST evals/runs/stop': { response: { stopped: boolean } }
  'GET collection': { query?: { source?: CollectionSource; offset?: number; consumptionOffset?: number }; response: ReturnType<Collection['view']> }
  'GET collection/records': { query?: Partial<CollectionFilter>; response: ReturnType<Collection['records']> }
  'GET collection/delegations': { query: Omit<DelegationQuery, 'limit'> & { limit?: number }; response: Awaited<ReturnType<Collection['delegations']>> }
  'GET collection/messages': { query?: Partial<MessageQuery>; response: ReturnType<Collection['messages']> }
  'GET collection/changes': { query: Omit<ChangeQuery, 'limit'> & { limit?: number }; response: ReturnType<Collection['changes']> }
  'POST collection/check': { body: { source?: CollectionSource }; response: ReturnType<Collection['view']> }
  'POST collection/readback': { body: { source?: CollectionSource }; response: ReturnType<Collection['view']> }
  'GET assessment/subscription': {response: string[]}
  'POST assessment/subscription': {body: {action: 'add' | 'remove'; name: string}; response: string[]}
  'GET assessment/matters': {response: Awaited<ReturnType<import('./message-assessment.ts').MessageAssessmentConsumer['matters']>>}
  'GET assessment': { query?: {source?: 'dingtalk'|'codex'; status?: string; before?: number; from?:number;q?:string;target?:string}; response: Awaited<ReturnType<import('./message-assessment.ts').MessageAssessmentConsumer['view']>> | null }
  'POST assessment/correct': {body: {inputId:string;resultId:string;target?:string;undo?:boolean;reason:string}; response: {corrected:boolean}}
  'POST assessment/retry': {body: {id:string;fragment?:string}; response: {retried:boolean}}
  'GET messages': { query?: Paged & { result?: MessageResult }; response: import('./views/messages.ts').MessageListView }
  'POST matters/:id/retry-worker': {body:{event:string};response:{retried:boolean}}
  'POST matters/:id/change': {body:{revision:number;action:'pause'|'resume'|'supplement'|'complete';text:string;type:'fact'|'hypothesis'|'decision'|'question'};response:{changed:boolean}}
  'GET works': { query?: Paged & { group?: WorkGroup; q?:string; today?:string; tracking?:string; feed?:string }; response: import('./views/works.ts').WorkListView }
  'GET works/:id': { response: import('./views/works.ts').WorkDetailView }
  'GET works/:id/followup': { response: ReturnType<typeof import('./work-followup.ts').followView> }
  'POST mate/steps/hold': { body: { workId: string; stepId: string }; response: { held: true } }
  'POST mate/tickets/:id/visible-step': { body: { stepId:string }; response: { visible:boolean } }
  'POST mate/tickets/:id/hold-step': { body: { stepId: string }; response: { held: true } }
  'POST mate/tickets/:id/wait-longer': { body: { updatedAtMs: number }; response: { until: string } }
  'POST mate/matters/dismiss': { body: { items: { id: string; at: string }[] }; response: { dismissed: string[] } }
  'POST memory/codex/backfill': { body: { day: string; threadId?: string }; response: { scanned: number; queued: number } }
  'GET state': { response: StateView }
  'GET dingtalk/listener': { response: DingTalkListenerStatus }
  'POST dingtalk/listener/start': { response: DingTalkListenerStatus }
  'POST dingtalk/listener/stop': { response: DingTalkListenerStatus }
  'GET codex/connection': { response: CodexConnectionView }
  'POST codex/relay/install': { response: { changed: boolean; registration: RelayRegistration } }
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
