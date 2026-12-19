import { createHash } from 'node:crypto'
import { z } from 'zod'
import { key } from '../../core/index.ts'
import { day, minute, type CollectionStore } from './store.ts'
import { CollectionPermissionError, JenkinsCredentialsMissing, JenkinsHttpError, LocalJenkinsCollection, testInstance, type JenkinsInstance } from './jenkins-local.ts'
import { acktestUrl, discoverRepositories, type LocalJenkinsRepository } from './jenkins-scope.ts'
export { CollectionPermissionError, JenkinsCredentialsMissing } from './jenkins-local.ts'

export interface JenkinsConfig { enabled?: boolean; url?: string; jobs?: string[]; instances?: JenkinsInstance[] }
const pathPart = /^[\w.%@+ -]{1,160}$/
const buildNumber = z.number().int().positive().max(2_147_483_647)
const list = z.object({ builds: z.array(z.object({ number: buildNumber })),
  nextBuildNumber: buildNumber.optional() })
const build = z.object({ number: buildNumber, timestamp: z.number().int().nonnegative().max(8.64e15),
  duration: z.number().nonnegative(), building: z.boolean(),
  result: z.enum(['SUCCESS', 'UNSTABLE', 'FAILURE', 'NOT_BUILT', 'ABORTED']).nullish(),
  actions: z.array(z.unknown()).optional() })
const action = z.object({
  causes: z.array(z.object({ _class: z.string().optional(), upstreamProject: z.string().optional(), upstreamBuild: buildNumber.optional() })).optional(),
  lastBuiltRevision: z.object({ SHA1: z.string().regex(/^[a-f\d]{40}$/i).optional(),
    branch: z.array(z.object({ name: z.string().max(255) })).optional() }).optional(),
})
interface JobCursor {
  high: number
  pending: number[]
  checked: number
  missing?: number[]
  gapSince?: number
}
function configOf(config?: JenkinsConfig) {
  if (config?.instances !== undefined || config?.enabled !== true || !config.url || !config.jobs?.length) return
  let url: URL
  try { url = new URL(config.url) } catch { return }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return
  url.pathname = url.pathname.replace(/\/*$/, '/')
  const jobs = [...new Set(config.jobs)].sort()
  if (jobs.length > 50 || jobs.some(job => {
    const parts = job.split('/')
    return parts.length > 10 || parts.some(part => !pathPart.test(part) || ['.', '..'].includes(part))
  })) return
  return { url, jobs, account: createHash('sha256').update(JSON.stringify([url.href, jobs])).digest('hex') }
}

/** Selects the Jenkins instance adapter and owns its bounded read-only transport. */
export class JenkinsCollection {
  readonly account: string
  private readonly config: ReturnType<typeof configOf>
  private readonly local?: LocalJenkinsCollection
  constructor(private journal: CollectionStore, config: JenkinsConfig | undefined, private signal: AbortSignal,
    credentials?: () => { user?: string; token?: string },
    private transport: typeof fetch = fetch, roots: string[] = [],
    discover: () => Promise<LocalJenkinsRepository[]> = () => discoverRepositories(roots, signal)) {
    this.config = configOf(config)
    const instance = config?.instances?.length === 1 && testInstance(config.instances[0]!)
    if (instance) {
      const readCredentials = credentials ?? (() => ({
        user: process.env.DSH_COLLECTION_JENKINS_ACKTEST_USER, token: process.env.DSH_COLLECTION_JENKINS_ACKTEST_TOKEN,
      }))
      this.local = new LocalJenkinsCollection(journal, instance, (path, query) => this.get(instance.url, path, query, readCredentials), discover)
    }
    this.credentials = credentials ?? (() => ({ user: process.env.DSH_COLLECTION_JENKINS_USER, token: process.env.DSH_COLLECTION_JENKINS_TOKEN }))
    this.account = this.local?.account ?? this.config?.account ?? 'disabled'
  }
  private readonly credentials: () => { user?: string; token?: string }
  enabled() { return !!(this.local || this.config) }
  scopes(now: number) { return this.local?.scopes(now) }
  instance() {
    const value = this.local?.instance
    return value && { id: value.id, name: value.name, environment: value.environment }
  }
  private async get(base: URL, path: string, query: Record<string,string> | undefined,
    credentials: () => { user?: string; token?: string }) {
    this.signal.throwIfAborted()
    const { user, token } = credentials()
    if (!user || !token) throw new JenkinsCredentialsMissing('Jenkins read-only credentials are unavailable')
    const url = new URL(path, base)
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) throw new Error('Jenkins URL is outside the configured controller')
    if (query) url.search = new URLSearchParams(query).toString()
    const response = await this.transport(url, {
      method: 'GET', redirect: 'error', headers: { Authorization: 'Basic ' + Buffer.from(`${user}:${token}`).toString('base64') },
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(10_000)]),
    })
    if (!response.ok) {
      await response.body?.cancel()
      if ([401, 403].includes(response.status)) throw new CollectionPermissionError(`Jenkins scope unavailable (HTTP ${response.status})`)
      throw new JenkinsHttpError(response.status)
    }
    if (response.redirected) {
      await response.body?.cancel()
      throw new Error('Jenkins redirect rejected')
    }
    return response
  }
  private async api(path: string) {
    if (!this.config) throw new Error('Jenkins collection is disabled')
    let response
    try { response = await this.get(this.config.url, path + 'api/json', undefined, this.credentials) }
    catch (error) {
      if (error instanceof JenkinsHttpError && error.status === 404)
        throw new CollectionPermissionError('Jenkins scope unavailable (HTTP 404)')
      throw error
    }
    const reader = response.body?.getReader()
    if (!reader) throw new Error('Jenkins response had no body')
    const chunks: Uint8Array[] = []
    let length = 0
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        length += chunk.value.length
        if (length > 4 * 1024 * 1024) throw new Error('Jenkins response exceeded the collection limit')
        chunks.push(chunk.value)
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    } finally { await reader.cancel() }
  }
  private jobPath(job: string) { return job.split('/').map(part => `job/${encodeURIComponent(part)}/`).join('') }
  linkedBuilds(text: string, now = Date.now()) {
    const pinned = this.local?.instance.url ?? this.config?.url
    if (!pinned) return []
    const scopes = this.local?.scopes(now)
    const origins = this.local ? [new URL(acktestUrl).origin, 'https://ci-acktest.fshows.com'] : [pinned.origin]
    const found: { job: string; build: number; url?: string; instance?: string; sourceEnvironment?: string }[] = []
    for (const raw of (text.match(/https?:\/\/[^\s<>()[\]，。]+/g) ?? []).slice(0,50)) {
      let url: URL
      try { url = new URL(raw) } catch { continue }
      if (!origins.includes(url.origin) || url.username || url.password || !url.pathname.startsWith(pinned.pathname)) continue
      const suffix = url.pathname.slice(pinned.pathname.length)
      const match = /^((?:job\/[^/]+\/)+)([1-9]\d*)\/?$/.exec(suffix)
      if (!match) continue
      const number = Number(match[2])
      if (!buildNumber.safeParse(number).success) continue
      let job
      try { job = match[1]!.slice(0, -1).split('/').filter((_, index) => index % 2).map(decodeURIComponent).join('/') }
      catch { continue }
      if (this.jobPath(job) !== match[1] || (this.config && !this.config.jobs.includes(job))) continue
      const record = this.journal.latest('jenkins', this.account, key(job, String(number)))
      if (!record || (scopes && !scopes.includes(key(job, String(record.detail?.scm))))) continue
      if (!found.some(item => item.job === job && item.build === number))
        found.push({ job, build: number, ...(typeof record.detail?.url === 'string' && { url: record.detail.url }),
          ...(this.local && { instance: this.local.instance.id, sourceEnvironment: this.local.instance.environment }) })
    }
    return found
  }
  async check(_verifyJobs = false, now = Date.now()) {
    if (this.local) return this.local.check(now)
    if (!this.config) return 'Jenkins collection is disabled'
    for (const job of this.config.jobs) list.parse(await this.api(this.jobPath(job)))
    return `${this.config.jobs.length} configured Jenkins jobs visible`
  }
  async pull(now: number, manual: boolean) {
    if (this.local) return this.local.pull(now, manual)
    const config = this.config
    if (!config) return 'Jenkins collection is disabled'
    let added = 0, revised = 0, polled = 0
    // Spread jobs across ticks. An unfinished build can be revisited as soon as the next tick.
    const jobs = config.jobs.map(job => ({ job, name: key('jenkins-job', this.account, job) }))
      .map(entry => ({ ...entry, cursor: this.journal.cursor<JobCursor>(entry.name) }))
      .sort((a,b) => (a.cursor?.checked ?? 0) - (b.cursor?.checked ?? 0))
    for (const { job, name, cursor } of jobs) {
      this.signal.throwIfAborted()
      if (polled >= 5) break
      if (!manual && cursor && now - cursor.checked < (cursor.pending.length ? 30_000 : 2 * minute)) continue
      const result = await this.pollJob(job, name, cursor, now)
      polled++; added += result.added; revised += result.revised
    }
    const gaps = jobs.flatMap(job => this.journal.cursor<JobCursor>(job.name)?.gapSince ?? [])
    const gapKey = key('jenkins-gap', this.account)
    const priorGap = this.journal.cursor<number | null>(gapKey)
    this.journal.store.atomic(() => {
      if (gaps.length) {
        const start = Math.min(priorGap ?? now, ...gaps)
        this.journal.cover('jenkins', this.account, start, now, 'gap')
        this.journal.save(gapKey, start)
      } else if (priorGap != null) {
        this.journal.cover('jenkins', this.account, priorGap, now, 'recovered')
        this.journal.save(gapKey, null)
      }
    })
    if (gaps.length) throw new Error(`Jenkins has ${gaps.length} configured job(s) with unverified build history`)
    return `${polled} jobs checked · ${added} new builds · ${revised} updated`
  }
  private async pollJob(job: string, name: string, cursor: JobCursor | undefined, now: number) {
    const path = this.jobPath(job)
    const { builds, nextBuildNumber } = list.parse(await this.api(path))
    const numbers = [...new Set(builds.map(item => item.number))].sort((a,b) => a-b)
    const last = numbers.at(-1) ?? 0
    const reset = !!(cursor && nextBuildNumber && nextBuildNumber <= cursor.high)
    if (reset) throw new Error('A Jenkins job appears to have reset its build numbers')
    const through = cursor?.high ?? Math.max(0, last - 20)
    const end = Math.min(last, through + 20)
    const visible = new Set(numbers)
    const oldPending = cursor?.pending ?? []
    const oldMissing = cursor?.missing ?? []
    const targets = new Set([...oldPending.slice(0,20), ...oldMissing.slice(0,10)])
    for (let n = through + 1; n <= end; n++) if (cursor || visible.has(n)) targets.add(n)
    const pending = new Set(oldPending.slice(20))
    const missing = new Set(oldMissing.slice(10))
    let added = 0, revised = 0
    const rows: z.infer<typeof build>[] = []
    for (const number of targets) {
      let value
      try { value = build.parse(await this.api(`${path}${number}/`)) }
      catch (error) {
        if (!(error instanceof CollectionPermissionError) || !error.message.endsWith('(HTTP 404)')) throw error
        missing.add(number); pending.delete(number); continue
      }
      if (value.number !== number) throw new Error('Jenkins returned an unexpected build number')
      missing.delete(number)
      if (value.building || !value.result) pending.add(number)
      else pending.delete(number)
      rows.push(value)
    }
    const gaps = missing.size + Number(last < through || end < last)
    this.signal.throwIfAborted()
    this.journal.store.atomic(() => {
      for (const value of rows) {
        const actions = (value.actions ?? []).flatMap(item => action.safeParse(item).data ?? [])
        const revision = actions.find(item => item.lastBuiltRevision?.SHA1)?.lastBuiltRevision
        const causes = actions.flatMap(item => (item.causes ?? []).slice(0,10).map(cause => ({
          type: cause._class?.split(/[.$]/).at(-1)?.match(/^\w{1,64}$/)?.[0],
          upstreamJob: cause.upstreamProject && this.config?.jobs.includes(cause.upstreamProject) ? cause.upstreamProject : undefined,
          upstreamBuild: cause.upstreamBuild,
        }))).slice(0,20)
        const id = key(job, String(value.number))
        const old = this.journal.latest('jenkins', this.account, id)
        if (old && old.at !== value.timestamp) throw new Error('A Jenkins build number was reused for another build')
        const record = { id, at: value.timestamp, kind: 'build', group: job, build: value.number,
          detail: { state: value.building ? 'running' : value.result ?? 'unknown', started: value.timestamp,
            ended: !value.building && value.result ? value.timestamp + value.duration : undefined, causes,
            branch: revision?.branch?.map(entry => entry.name).slice(0,10), commit: revision?.SHA1,
            url: new URL(`${path}${value.number}/`, this.config!.url).href } }
        added += +this.journal.put('jenkins', this.account, record, '', value.timestamp < now - 2 * minute, now)
        if (old && JSON.stringify(old) !== JSON.stringify(record)) revised++
      }
      const gapSince = gaps ? cursor?.gapSince ?? Math.max(now - day, cursor?.checked ?? now - 30_000) : undefined
      this.journal.save(name, { high: Math.max(through, end), pending: [...pending], missing: [...missing], checked: now, gapSince } satisfies JobCursor)
    })
    return { added, revised }
  }
}
