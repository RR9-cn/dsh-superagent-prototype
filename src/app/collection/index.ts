import { key } from '../../core/index.ts'
import { createHash } from 'node:crypto'
import type { DingTalkListenerStatus } from '../../sources/dingtalk-listener.ts'
import type { CodexCollection, CodexScan } from './codex.ts'
import type { DingTalkCollection } from './dingtalk.ts'
import { CollectionPermissionError, JenkinsCredentialsMissing, type JenkinsCollection } from './jenkins.ts'
import { day, minute, type CollectionFilter, type CollectionSource, type CollectionStatus, type CollectionStore, COLLECTION_SOURCES } from './store.ts'
import type { SuperAgentCollection } from './superagent.ts'
import { CollectionRead, type ChangeQuery, type MessageQuery } from './read.ts'
import type { DelegationQuery } from './codex-delegation-read.ts'
import { connectionId, type NormalizedMessage } from './normalize.ts'

const intervals = { dingtalk: 5 * minute, codex: 15_000, superagent: 5 * minute, jenkins: 30_000 }
type Mode = 'check' | 'pull'
interface Health { state: CollectionStatus; at?: number; detail?: string }
interface Activity { codex?: CodexScan; check?: Health; pull?: Health; blocked?: boolean; failures?: number; next?: number }

/** Runs independent read-only collectors and serves snapshots for the local panel. */
export class Collection {
  private codexProgress?: CodexScan
  private codexFallback?: Activity
  private reader?: CollectionRead
  private backfill?: Promise<void>
  private timer?: ReturnType<typeof setTimeout>
  private observed = new Map<CollectionSource, number>()
  private running = new Map<CollectionSource, { mode: Mode; job: Promise<void> }>()
  constructor(private journal: CollectionStore, private adapters: {
    dingtalk?: DingTalkCollection; codex: CodexCollection; superagent?: SuperAgentCollection; jenkins: JenkinsCollection
  }, private signal: AbortSignal, private listener: () => DingTalkListenerStatus, private now = Date.now, private enabled = true) {}
  private activity(source: CollectionSource, account: string) {
    if (source === 'codex' && this.codexFallback) return this.codexFallback
    return this.journal.cursor<Activity>(JSON.stringify(['activity', source, account])) ?? {}
  }
  private accounts(exposeRecords: boolean): Partial<Record<CollectionSource, string>> {
    if (!this.enabled) return {}
    return Object.fromEntries(COLLECTION_SOURCES.flatMap(source => {
      const adapter = this.adapters[source]
      if (!adapter?.enabled() || (exposeRecords && this.activity(source, adapter.account).blocked)) return []
      return [[source, adapter.account]]
    }))
  }
  private reading() { return this.reader ??= new CollectionRead(this.journal, this.now) }
  dingTalkAccess() {
    const accounts = this.accounts(true)
    const generation = this.reading().observeAccounts(accounts, this.adapters.codex.roots())
    return accounts.dingtalk === undefined ? undefined : { connection: connectionId('dingtalk', accounts.dingtalk), generation,
      waterline: this.journal.waterline() }
  }
  canReadDingTalkConversation(group: string) {
    return this.accounts(true).dingtalk !== undefined && this.adapters.dingtalk?.permitsConversation(group) === true
  }
  subscribeDingTalk(listener: (group: string) => void) {
    return this.journal.subscribe(hint => {
      if (hint.source === 'dingtalk' && hint.account === this.accounts(true).dingtalk && this.adapters.dingtalk?.permitsConversation(hint.group)) listener(hint.group)
    })
  }
  readDingTalkEvidencePage(access: { connection: string; generation: string }, group: string, after: number, through: number, limit = 100, latestOnly = false) {
    const current = this.dingTalkAccess()
    if (!this.adapters.dingtalk?.permitsConversation(group) || !current || current.connection !== access.connection || current.generation !== access.generation ||
        after > through || through > current.waterline) throw new Error('Collection scope unavailable')
    return this.journal.dingTalkPage(this.accounts(true), group, after, through, Math.max(1, Math.min(100, limit)), latestOnly)
  }
  readDingTalkChangesPage(access: { connection: string; generation: string }, after: number, through: number, limit = 100) {
    const current = this.dingTalkAccess()
    if (!current || current.connection !== access.connection || current.generation !== access.generation ||
        after < 0 || after > through || through > current.waterline) throw new Error('Collection scope unavailable')
    const page = this.journal.dingTalkPage(this.accounts(true), undefined, after, through, Math.max(1, Math.min(100, limit)))
    return { ...page, items: page.items.filter(item => item.record?.group && this.canReadDingTalkConversation(item.record.group)) }
  }
  readDingTalkLatest(access: { connection: string; generation: string }, group: string, message: string) {
    const current = this.dingTalkAccess()
    if (!current || current.connection !== access.connection || current.generation !== access.generation ||
      !this.canReadDingTalkConversation(group)) return undefined
    return this.journal.latest('dingtalk', this.accounts(true).dingtalk!, key(group, message))
  }
  dingTalkVersionStats(access: { connection:string; generation:string }, from:number) {
    const current=this.dingTalkAccess()
    if (!current || current.connection!==access.connection || current.generation!==access.generation) return {messages:0,versions:0}
    return this.journal.dingTalkVersionStats(this.accounts(true),from).reduce<{messages:number;versions:number}>((total,row)=>{
      if (typeof row.group_id==='string' && this.canReadDingTalkConversation(row.group_id)) {
        total.messages+=Number(row.messages);total.versions+=Number(row.versions)
      }
      return total
    },{messages:0,versions:0})
  }
  dingTalkBacklog(access: { connection: string; generation: string }, group: string, after: number) {
    const current = this.dingTalkAccess()
    if (!this.adapters.dingtalk?.permitsConversation(group) || !current || current.connection !== access.connection ||
      current.generation !== access.generation) throw new Error('Collection scope unavailable')
    return this.journal.dingTalkBacklog(this.accounts(true), group, after)
  }
  discoveryDiagnostics?: () => ReturnType<import('../discovery-consumer.ts').DiscoveryConsumer['view']>
  followDiagnostics?: (offset: number) => import('../follow-consumer.ts').ConsumerView
  private linkMessage(message: NormalizedMessage, jenkins: boolean) {
    if (!jenkins || message.ref.source !== 'dingtalk') return message
    const text = message.parts.flatMap(part => part.type === 'text' ? [part.text] : part.type === 'card' && part.preview ? [part.preview] : []).join('\n')
    const builds = this.adapters.jenkins.linkedBuilds(text, this.now())
    return builds.length ? { ...message, builds } : message
  }
  messages(query: MessageQuery) {
    const accounts = this.accounts(true)
    const result = this.reading().messages(accounts, this.adapters.codex.roots(), query)
    return { ...result, items: result.items.map(item => this.linkMessage(item, accounts.jenkins !== undefined)) }
  }
  changes(query: ChangeQuery) {
    const accounts = this.accounts(true)
    const result = this.reading().changes(accounts, this.adapters.codex.roots(), query)
    return { ...result, items: result.items.map(change => ({ ...change, item: this.linkMessage(change.item, accounts.jenkins !== undefined) })) }
  }
  async delegations(query: DelegationQuery) {
    const context = this.accounts(true).codex === undefined ? undefined : await this.adapters.codex.delegationPartition()
    return this.reading().delegations(this.accounts(true), this.adapters.codex.roots(), context, query)
  }
  records(filter: CollectionFilter) {
    const accounts = this.accounts(true)
    const scopes = this.adapters.jenkins.scopes(this.now())
    const records = this.journal.records(accounts, this.adapters.codex.roots(), filter, scopes)
    const scoped = filter.source === 'jenkins' || filter.instance !== undefined || filter.sourceEnvironment !== undefined
    const scopeRevision = scoped ? createHash('sha256').update(JSON.stringify([accounts.jenkins, scopes])).digest('hex') : undefined
    const result = { ...records, ...(scopeRevision && { scopeRevision }) }
    if (accounts.jenkins === undefined) return result
    return { ...result, items: records.items.map(record => {
      if (record.source !== 'dingtalk' || !record.text) return record
      const builds = this.adapters.jenkins.linkedBuilds(record.text, this.now())
      return builds.length ? { ...record, detail: { ...record.detail, builds },
        ...(record.normalized?.kind === 'message' && { normalized: { ...record.normalized, builds } }) } : record
    }) }
  }
  view(source?: CollectionSource, offset = 0, consumptionOffset = 0) {
    const now = this.now(), roots = this.adapters.codex.roots()
    const enabled = this.accounts(false)
    const allowed = this.accounts(true)
    const sources = COLLECTION_SOURCES.map(name => {
      const account = enabled[name]
      const activity = account === undefined ? {} : this.activity(name, account)
      const history = activity.pull
      const check = activity.check
      const latest = (check?.at ?? 0) >= (history?.at ?? 0) ? check ?? history : history
      const listener = name === 'dingtalk' && account !== undefined ? this.listener().state : undefined
      let state: CollectionStatus = account === undefined ? 'disabled' : latest?.state ?? 'pending'
      if (state !== 'disabled' && account !== undefined && (history?.state === 'attention' || activity.blocked
        || (listener !== undefined && listener !== 'listening' && listener !== 'starting') ||
        (latest?.at !== undefined && now - latest.at > Math.max(3 * intervals[name], 2 * minute)))) state = 'attention'
      const coverage = this.journal.coverage(name, account ?? '', now)
      const counts = allowed[name] !== undefined ? this.journal.counts(name, allowed[name], roots, now - day, name === 'jenkins' ? this.adapters.jenkins.scopes(now) : undefined) : { count: 0, recovered: 0, volume: undefined }
      const stats = name === 'codex' && account !== undefined ? this.codexProgress ?? activity.codex : undefined
      const latestInsert = stats && allowed.codex !== undefined ? this.journal.latestCodexInsert(allowed.codex, roots) : undefined
      return { ...(name === 'jenkins' && account !== undefined && { jenkins: this.adapters.jenkins.instance() }),
        ...(name === 'codex' && allowed.codex !== undefined && this.adapters.codex.delegationsEnabled() && { delegations: true }),
        ...(stats && { codex: { ...stats, ...(latestInsert !== undefined && { latest: latestInsert }) } }), source: name, state, listener, check, history, next: activity.next, busy: this.running.get(name)?.mode,
        ...coverage, ...counts, last: latest?.at, blocked: !!activity.blocked }
    })
    return { now, sources, ...(this.discoveryDiagnostics ? { discovery: this.discoveryDiagnostics() } : {}), ...(this.followDiagnostics ? { consumption: this.followDiagnostics(consumptionOffset) } : {}), logs: this.journal.logs(enabled, source, offset, 5) }
  }
  async run(mode: Mode, source?: CollectionSource, manual = true) {
    await Promise.all((source ? [source] : COLLECTION_SOURCES).map(name => this.one(name, mode, manual)))
  }
  private async one(source: CollectionSource, mode: Mode, manual: boolean): Promise<void> {
    const adapter = this.adapters[source]
    if (!this.enabled || !adapter?.enabled() || this.signal.aborted) return
    const running = this.running.get(source)
    if (running) {
      await running.job
      if (running.mode !== mode && manual) return this.one(source, mode, manual)
      return
    }
    const job = this.collect(source, adapter.account, mode, manual).catch(error => {
      if (source !== 'codex') throw error
      this.databaseFailure(mode)
    })
    this.running.set(source, { mode, job })
    try { await job } finally {
      this.running.delete(source)
      if (source === 'codex') this.codexProgress = undefined
    }
  }
  private databaseFailure(mode: Mode) {
    if (this.signal.aborted) return
    console.error('Codex collection database unavailable')
    const at = this.now()
    let previous = this.codexFallback
    if (!previous) {
      try { previous = this.activity('codex', this.adapters.codex.account) } catch { previous = {} }
    }
    if (mode === 'pull') this.observed.delete('codex')
    const failures = (previous.failures ?? 0) + 1
    this.codexFallback = { ...previous, [mode]: { at, state: 'attention', detail: 'Collection database unavailable' },
      ...(mode === 'pull' && { failures, next: at + intervals.codex * 2 ** Math.min(5, failures - 1) }) }
  }
  private async collect(source: CollectionSource, account: string, mode: Mode, manual: boolean) {
    const at = this.now(), previous = this.activity(source, account)
    let codex = previous.codex
    let result: Health
    let blocked = previous.blocked ?? false
    let interesting = false
    try {
      const observedAt = this.observed.get(source)
      let detail
      if (source === 'dingtalk') detail = await (mode === 'pull' ? this.adapters.dingtalk!.pull(at) : this.adapters.dingtalk!.check())
      else if (source === 'codex') {
        if (mode === 'check') {
          await this.adapters.codex.check(at)
          detail = 'Codex index is readable'
        } else {
          const scan = await this.adapters.codex.pull(at, current => {
            this.codexProgress = { ...codex, ...current, complete: codex?.complete,
              gaps: codex?.gaps ?? 0, reasons: codex?.reasons ?? [] }
          })
          const complete = !scan.issues && !scan.remaining
          codex = { ...scan, complete: complete ? this.now() : codex?.complete }
          interesting = !!scan.added || scan.files !== previous.codex?.files || scan.workspaces !== previous.codex?.workspaces ||
            scan.gaps !== previous.codex?.gaps
          if (scan.issues) this.journal.cover(source, account, at - intervals.codex, at, 'gap')
          detail = `${scan.added} new Codex records · ${scan.inaccessible} inaccessible · ${scan.issues - scan.inaccessible} invalid · ${scan.remaining} pending`
        }
      } else if (source === 'jenkins') {
        if (mode === 'pull' && previous.blocked) await this.adapters.jenkins.check(true, at)
        detail = await (mode === 'pull' ? this.adapters.jenkins.pull(at, manual) : this.adapters.jenkins.check(false, at))
      } else {
        detail = this.adapters.superagent!.check()
        if (mode === 'pull' && observedAt !== undefined && at - observedAt < 2 * intervals.superagent)
          this.journal.cover(source, account, observedAt, at, 'checked')
      }
      this.signal.throwIfAborted()
      // Connection checks do not lift access holds for historical content.
      if (mode === 'pull') {
        if (source === 'codex' && !codex?.issues && !codex?.remaining && observedAt !== undefined && at - observedAt < 2 * intervals.codex)
          this.journal.cover(source, account, observedAt, at, 'checked')
        blocked = false
        if (source === 'codex' && (codex?.issues || codex?.remaining)) this.observed.delete(source)
        else this.observed.set(source, at)
      }
      result = { at: this.now(), state: 'ready', detail }
      interesting ||= source === 'dingtalk' || (source === 'jenkins' && !detail.startsWith('0 jobs'))
    } catch (error) {
      if (this.signal.aborted || !this.adapters[source]?.enabled()) return
      if (mode === 'pull') this.observed.delete(source)
      if (error instanceof CollectionPermissionError) blocked = true
      const detail = source === 'codex' ? 'Codex index, workspace roots or collection database unavailable'
        : error instanceof Error && error.name === 'Error' ? error.message.split('\n')[0]?.slice(0,300)
        : error instanceof CollectionPermissionError ? error.message : 'Source response could not be read or validated'
      result = { at: this.now(), state: error instanceof JenkinsCredentialsMissing ? 'disabled' : 'attention', detail }
    }
    if (this.signal.aborted || !this.adapters[source]?.enabled()) return
    this.journal.store.atomic(() => {
      if (blocked !== !!previous.blocked) this.reading().invalidatePermissions()
      const failures = mode === 'check' ? previous.failures ?? 0 : result.state === 'ready' ? 0 : (previous.failures ?? 0) + 1
      const next = mode === 'check' ? previous.next : at + Math.min(15 * minute, intervals[source] * Math.max(1, 2 ** Math.min(failures - 1, 5)))
      this.journal.save(JSON.stringify(['activity', source, account]), { ...previous, codex, [mode]: result, blocked, failures, next })
      if (manual || interesting || previous[mode]?.state !== result.state ||
        (result.state === 'attention' && previous[mode]?.detail !== result.detail))
        this.journal.log(source, account, result.state === 'ready' ? mode : 'gap', result.detail ?? '', result.at)
    })
    if (source === 'codex') this.codexFallback = undefined
  }
  start() {
    if (!this.enabled || this.timer) return
    let startup = true
    const tick = () => {
      if (this.signal.aborted) return
      for (const source of COLLECTION_SOURCES) {
        const adapter = this.adapters[source]
        if (!adapter?.enabled() || this.running.has(source)) continue
        try {
          if ((startup && source === 'codex') || (this.activity(source, adapter.account).next ?? 0) <= this.now())
            void this.one(source, 'pull', false).catch(() => {})
        } catch (error) {
          if (source !== 'codex') throw error
          this.databaseFailure('pull')
        }
      }
      if (!this.backfill && !this.running.has('codex') && this.adapters.codex.delegationsEnabled()) {
        try {
          const activity = this.activity('codex', this.adapters.codex.account)
          if (!activity.blocked && activity.pull?.state === 'ready' && (activity.next ?? 0) > this.now() + 1000) {
            this.backfill = this.adapters.codex.backfill(this.now()).catch(() => {
              if (!this.signal.aborted) this.databaseFailure('pull')
            }).finally(() => { this.backfill = undefined })
          }
        } catch { this.databaseFailure('pull') }
      }
      startup = false
      this.timer = setTimeout(tick, 1000)
      this.timer.unref()
    }
    this.timer = setTimeout(tick, 1000)
    this.timer.unref()
  }
  async stop() {
    clearTimeout(this.timer)
    await Promise.allSettled([...this.running.values()].map(item => item.job).concat(this.backfill ?? []))
  }
}
