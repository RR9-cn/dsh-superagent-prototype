/** Typed panel routes, route parser, and sessionStorage location history. */
import { MESSAGE_RESULTS, THREAD_FILTERS, WORK_GROUPS, type MessageResult, type ThreadFilter, type WorkGroup } from '../app/api.ts'
import type { SetupPlace } from '../setup.ts'
import { DECISION_FILTERS, type DecisionFilter } from './api.ts'
import type { T } from './text.ts'

export const TABS = ['overview', 'execution', 'messages', 'collection', 'replay', 'settings'] as const
export type Tab = typeof TABS[number]
export const SETTINGS_GROUPS = ['general', 'source', 'eval', 'execution', 'connections', 'prompts', 'deployment'] as const
export type SettingsGroup = typeof SETTINGS_GROUPS[number]
export type Route = { page: 'overview' | 'source' | 'collection'; id?: undefined; query?: undefined }
  | { page: 'messages'; id?: undefined; query?: { result?: MessageResult } }
  | { page: 'trigger'; id?: undefined; query?: { filter?: ThreadFilter } }
  | { page: 'trigger'; id: string; query?: { trigger?: string } }
  | { page: 'eval'; id?: undefined; query?: { filter?: DecisionFilter; window?: '24h' } }
  | { page: 'execution'; id?: undefined; query?: { filter?: WorkGroup; tracking?:string;today?: string; q?: string } }
  | { page: 'execution'; id: string; query?: undefined }
  | { page: 'replay'; id?: string | undefined; query?: { run?: string } }
  | { page: 'settings'; id?: undefined; query: { group: SettingsGroup; source?: string; version?: string } }
export const HOME: Route = { page: 'overview' }
/** The tab a page sits under: the Source state, Threads and Decisions are pages under Messages. */
export const tabOf = (page: Route['page']): Tab => page === 'source' || page === 'trigger' || page === 'eval' ? 'messages' : page
export const settingsRoute = (group: SettingsGroup, query: { source?: string; version?: string } = {}): Route =>
  ({ page: 'settings', query: { group, ...query } })
export const setupPage = (place: SetupPlace): Route =>
  place === 'deployment' ? settingsRoute('deployment') : settingsRoute('source', { source: place })
export const routeLabel = (t: T, route: Route): string => route.page === 'replay'
  ? t(route.id ? 'replay.caseTitle' : route.query?.run ? 'replay.runTitle' : 'tab.replay')
  : route.id ? t(route.page === 'trigger' ? 'term.thread' : 'tab.execution') : t(`tab.${route.page}`)

const pick = <V extends string>(values: readonly V[], value: unknown): V | undefined => values.find(item => item === value)
function compact<Q extends object>(query: Q): Q | undefined {
  const set = Object.entries(query).filter(([, value]) => value !== undefined)
  return set.length ? Object.fromEntries(set) as Q : undefined
}
/** Validate and normalize a stored route, dropping unrecognized query filters or removed tabs (such as the legacy `policy` tab). */
export function parseRoute(value: unknown): Route | undefined {
  const { page, id, query } = (value ?? {}) as { page?: unknown; id?: unknown; query?: Record<string, unknown> }
  const text = (name: string) => typeof query?.[name] === 'string' ? query[name] as string : undefined
  const record = typeof id === 'string' && id ? id : undefined
  switch (page) {
    case 'overview': case 'source': case 'collection': return { page }
    case 'messages': return { page, query: compact({ result: pick(MESSAGE_RESULTS, query?.result) }) }
    case 'trigger': return record ? { page, id: record, query: compact({ trigger: text('trigger') }) }
      : { page, query: compact({ filter: pick(THREAD_FILTERS, query?.filter) }) }
    case 'eval': return { page, query: compact({ filter: pick(DECISION_FILTERS, query?.filter),
      window: query?.window === '24h' ? '24h' as const : undefined }) }
    case 'execution': return record ? { page, id: record } : { page, query: compact({ filter: pick(WORK_GROUPS, query?.filter), tracking:text('tracking'),today:text('today'), q:text('q') }) }
    case 'replay': return record ? { page, id: record } : { page, query: compact({ run: text('run') }) }
    case 'settings': return { page, query: { group: pick(SETTINGS_GROUPS, query?.group) ?? (text('source') ? 'source' : text('version') ? 'eval' : 'general'),
      ...compact({ source: text('source'), version: text('version') }) } }
    default: return undefined
  }
}

const ROUTE_KEY = 'dsh-superagent/route'
export interface Location { route: Route; stack: Route[]; group?: SettingsGroup | undefined }
export const lastSettingsGroup = ({ route, group }: Location): SettingsGroup => route.page === 'settings' ? route.query.group
  : group ?? 'general'
export function initialLocation(): Location {
  try {
    const stored = JSON.parse(sessionStorage.getItem(ROUTE_KEY) ?? 'null') as { route?: unknown; stack?: unknown; group?: unknown } | null
    const route = parseRoute(stored?.route)
    const stack = Array.isArray(stored?.stack) ? stored.stack as unknown[] : []
    if (route) return { route, stack: stack.flatMap(item => parseRoute(item) ?? []), group: pick(SETTINGS_GROUPS, stored?.group) }
  } catch (error) {
    // Route memory is a convenience; an unreadable value falls back to HOME.
    void error
  }
  return { route: HOME, stack: [] }
}
export function remember(location: Location): void {
  try { sessionStorage.setItem(ROUTE_KEY, JSON.stringify(location)) } catch (failure) { void failure /* Route memory is a convenience. */ }
}
