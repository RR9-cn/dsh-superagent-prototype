import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { key } from '../../core/index.ts'
import { day, minute, type CollectedRecord, type CollectionStore } from './store.ts'
import { acktestUrl, companyScm, jobScope, scmAlias, scmIdentity, validJob, verifiedJobs, type LocalJenkinsRepository } from './jenkins-scope.ts'
import { branch, deploymentEvidence, normalizedBranch, sha, type DeploymentEvidence } from './jenkins-evidence.ts'

export interface JenkinsInstance {
  id?: string
  name?: string
  environment?: string
  url?: string
  allowHttp?: boolean
  enabled?: boolean
  discovery?: string
}

export function testInstance(value: JenkinsInstance) {
  if (value.enabled !== true || value.id !== 'acktest' || value.environment !== 'test' ||
      value.discovery !== 'local-repositories' || !value.url) return
  if (value.url !== acktestUrl && value.url !== 'https://ci-acktest.fshows.com/jenkins/') return
  if (value.url === acktestUrl && value.allowHttp !== true) return
  return { id: value.id, environment: value.environment, url: new URL(value.url),
    name: value.name || 'acktest' }
}

/** Withholds collection records after a source access failure. */
export class CollectionPermissionError extends Error {}
/** Reports an opt-in connection whose read-only credentials are absent. */
export class JenkinsCredentialsMissing extends CollectionPermissionError {}
/** Carries an HTTP failure code without retaining the response body. */
export class JenkinsHttpError extends Error {
  constructor(readonly status: number) { super(`Jenkins read failed (HTTP ${status})`) }
}

const number = z.number().int().positive().max(2_147_483_647)
const build = z.object({
  number, timestamp: z.number().int().nonnegative().max(8.64e15), duration: z.number().int().nonnegative().max(8.64e15),
  building: z.boolean(), result: z.enum(['SUCCESS', 'UNSTABLE', 'FAILURE', 'NOT_BUILT', 'ABORTED']).nullish(),
  queueId: z.number().int().min(0).optional(), actions: z.array(z.unknown()).optional(),
})
const page = z.object({ nextBuildNumber: number, builds: z.array(build).max(20) })
const accountId = z.string().regex(/^[\w.@+-]{1,128}$/)
const gitAction = z.object({
  remoteUrls: z.array(z.string()),
  lastBuiltRevision: z.object({ SHA1: sha, branch: z.array(z.object({ name: branch })).optional() }).optional(),
})
const causeAction = z.object({ causes: z.array(z.object({
  userId: accountId.nullish().catch(undefined), upstreamProject: z.string().optional(), upstreamBuild: number.optional(),
})) })
const parameterAction = z.object({ parameters: z.array(z.object({ name: z.string(), value: z.unknown() })) })
const changeSet = z.object({ items: z.array(z.object({
  commitId: sha.optional().catch(undefined), affectedPaths: z.array(z.unknown()).optional(),
})).max(21).optional() })
const changeResponse = z.object({ changeSet: changeSet.optional(), changeSets: z.array(changeSet).max(6).optional() })
const evidenceLimit = 96 * 1024
const range = 20
const buildsTree = (values: boolean) => 'number,timestamp,result,building,duration,queueId,actions[' +
  'causes[userId,upstreamProject,upstreamBuild],lastBuiltRevision[SHA1,branch[name,SHA1]],remoteUrls' +
  (values ? ',parameters[name,value]' : '') + ']'
const jobPath = (job: string) => job.split('/').map(part => `job/${encodeURIComponent(part)}/`).join('')
const sameRecord = (known: CollectedRecord | undefined, record: CollectedRecord) =>
  isDeepStrictEqual(known && JSON.parse(JSON.stringify(known)), JSON.parse(JSON.stringify(record)))
const positiveOffset = (value: string | null) => /^\d+$/.test(value ?? '') && Number.isSafeInteger(Number(value)) ? Number(value) : undefined
type Build = z.infer<typeof build>
type Instance = NonNullable<ReturnType<typeof testInstance>>
type Request = (path: string, query?: Record<string, string>) => Promise<Response>

// A terminal task can make two console requests and one change request.
const backgroundLimits = { history: 2, terminal: 2, runningLog: 1 } as const
const backgroundWindow = 30_000
type BackgroundKind = keyof typeof backgroundLimits
interface EvidenceTask { number: number; attempts?: number }
interface Cursor {
  high: number
  seenHigh?: number
  checked: number
  pending: number[]
  evidence?: EvidenceTask[]
  bootstrap?: EvidenceTask[]
  lastEvidenceQueue?: 'evidence' | 'bootstrap'
  gapSince?: number
  backfill?: { index: number; tail: number }
}
interface ScopedJob { job: string; repositories: LocalJenkinsRepository[]; seeded: boolean }
interface VerifiedScope {
  head: z.infer<typeof page>
  config: NonNullable<ReturnType<typeof jobScope>>
  binding: string
  localScm: string
}
interface VerifiedJob { candidate: ScopedJob; name: string; scope: VerifiedScope }

export async function readLimited(response: Response, max: number, truncate = false) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Jenkins response had no body')
  const chunks: Buffer[] = []
  let size = 0
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      const remaining = max - size
      if (chunk.value.length > remaining) {
        if (!truncate) throw new Error('Jenkins response exceeded the collection limit')
        chunks.push(Buffer.from(chunk.value.subarray(0, remaining)))
        return { text: Buffer.concat(chunks).toString('utf8'), truncated: true }
      }
      size += chunk.value.length
      chunks.push(Buffer.from(chunk.value))
    }
    return { text: Buffer.concat(chunks).toString('utf8'), truncated: false }
  } finally { await reader.cancel() }
}

/** Collects only locally matched Jobs from the test instance. */
export class LocalJenkinsCollection {
  readonly account: string
  private visible = new Map<string, { scope: VerifiedScope; checked: number }>()
  private jobs: ScopedJob[] = []
  private scanned?: number
  private checkIndex = 0
  private attempted = new Map<string, number>()

  constructor(private journal: CollectionStore, readonly instance: Instance, private request: Request,
    private discover: () => Promise<LocalJenkinsRepository[]>) {
    this.account = key('jenkins-instance-v1', instance.id)
  }

  scopes(now: number) {
    return [...this.visible].filter(([, state]) => now - state.checked <= 5 * minute)
      .map(([job, state]) => state.scope.binding).sort()
  }

  private async candidates(now: number, force: boolean) {
    if (!force && this.scanned !== undefined && now - this.scanned < 2 * minute) return this.jobs
    const grouped = new Map<string, LocalJenkinsRepository[]>()
    let repositories: LocalJenkinsRepository[]
    try { repositories = await this.discover() } catch {
      this.visible.clear()
      throw new CollectionPermissionError('Jenkins local repository scope could not be verified')
    }
    for (const repo of repositories) {
      if (!companyScm(repo.scm)) continue
      const job = repo.scm.split('/').at(-1)!
      if (!validJob(job)) continue
      const items = grouped.get(job) ?? []
      items.push(repo)
      grouped.set(job, items)
    }
    this.jobs = [...grouped].map(([job, repositories]) => ({
      job, repositories, seeded: verifiedJobs.includes(job),
    })).sort((a, b) => Number(b.seeded) - Number(a.seeded) || a.job.localeCompare(b.job)).slice(0, 50)
    const eligible = new Map(this.jobs.map(job => [job.job, job.repositories]))
    for (const [job, state] of this.visible) {
      if (!eligible.get(job)?.some(repo => repo.scm === state.scope.localScm)) this.visible.delete(job)
    }
    this.scanned = now
    return this.jobs
  }

  private async json(path: string, tree: string) {
    return JSON.parse((await readLimited(await this.request(path, { tree }), 512 * 1024)).text) as unknown
  }

  private async builds(job: string, branchOnly: boolean, start = 0) {
    const result = page.parse(await this.json(jobPath(job) + 'api/json',
      `nextBuildNumber,builds[${buildsTree(branchOnly)}]{${start},${start + range}}`))
    if (result.builds.some((row, index) => row.number >= result.nextBuildNumber ||
      (index > 0 && row.number >= result.builds[index - 1]!.number))) throw new Error('Jenkins build projection is out of order')
    return result
  }

  private async verify(candidate: ScopedJob, now: number): Promise<VerifiedScope | undefined> {
    const { job, repositories, seeded } = candidate
    const path = jobPath(job)
    try {
      const config = jobScope((await readLimited(await this.request(path + 'config.xml'), 512 * 1024)).text)
      const matching = config && repositories.filter(repo => repo.scm === config.identity || scmAlias(repo.scm, config.identity))
      if (!config || !matching?.length || (seeded && !config.identity.endsWith('/storemate/' + job))) {
        this.visible.delete(job)
        return
      }
      const head = await this.builds(job, config.branchOnly)
      const binding = key(job, config.identity)
      const witnessKey = key('jenkins-local-witness', this.account, job, config.identity)
      const witnesses = this.journal.cursor<string[]>(witnessKey) ?? []
      let localScm = matching.find(repo => (seeded && repo.scm === config.identity) || witnesses.includes(repo.scm))?.scm
      if (!localScm) {
        for (const row of head.builds) {
          const revision = this.scmRevision(row, config.identity)?.lastBuiltRevision?.SHA1
          if (!revision) continue
          const present = await Promise.all(matching.map(repo => repo.hasCommit(revision)))
          localScm = matching[present.indexOf(true)]?.scm
          if (localScm) break
        }
        if (!localScm) { this.visible.delete(job); return }
        this.journal.save(witnessKey, [...witnesses, localScm])
      }
      // A path previously bound to different SCM requires review, even if the new SCM is local.
      const owner = this.journal.cursor<string>(key('jenkins-owner', this.account, job))
      if (owner && owner !== binding) { this.visible.delete(job); return }
      this.journal.save(key('jenkins-owner', this.account, job), binding)
      return { head, config, binding, localScm }
    } catch (error) {
      this.visible.delete(job)
      if (error instanceof JenkinsHttpError && error.status === 404) return
      throw error
    }
  }

  async check(now: number) {
    const jobs = await this.candidates(now, true)
    let checked = 0
    const start = jobs.length ? this.checkIndex % jobs.length : 0
    const batch = [...jobs.slice(start), ...jobs.slice(0, start)].slice(0, 5)
    for (const job of batch) checked += Number(!!await this.verify(job, now))
    this.checkIndex = start + batch.length
    return `${checked} Jenkins jobs verified · ${jobs.length} local candidates`
  }

  private backgroundJobKey(kind: BackgroundKind, job: string) {
    return key('jenkins-background-job', this.account, kind, job)
  }

  private backgroundOrder<T>(entries: T[], kind: BackgroundKind, job: (entry: T) => string) {
    return entries.map(entry => ({
      entry, served: this.journal.cursor<number>(this.backgroundJobKey(kind, job(entry))) ?? -Infinity,
    })).sort((a, b) => a.served - b.served).map(({ entry }) => entry)
  }

  private claimBackground(kind: BackgroundKind, job: string, now: number) {
    const name = key('jenkins-background-budget', this.account, kind)
    return this.journal.store.atomic(() => {
      const recent = (this.journal.cursor<number[]>(name) ?? []).filter(at => now - at < backgroundWindow)
      if (recent.length >= backgroundLimits[kind]) return false
      this.journal.save(name, [...recent, now])
      this.journal.save(this.backgroundJobKey(kind, job), now)
      return true
    })
  }

  async pull(now: number, manual: boolean) {
    const jobs = await this.candidates(now, manual)
    const scheduled = jobs.map(candidate => {
      const name = key('jenkins-local-job', this.account, candidate.job)
      return { candidate, name, cursor: this.journal.cursor<Cursor>(name), attempted: this.attempted.get(candidate.job) }
    }).sort((a, b) => (a.attempted ?? a.cursor?.checked ?? -1) - (b.attempted ?? b.cursor?.checked ?? -1))
    const due = scheduled.filter(({ candidate, cursor, attempted }) => manual || (attempted === undefined && !this.visible.has(candidate.job)) ||
      now - (attempted ?? cursor?.checked ?? -Infinity) >= (cursor?.pending.length ? 30_000 : 2 * minute)).slice(0, 5)
    let polled = 0, added = 0, revised = 0
    for (const { candidate, name, cursor } of due) {
      this.attempted.set(candidate.job, now)
      polled++
      try {
        const verified = await this.verify(candidate, now)
        if (!verified) continue
        const result = await this.pollJob(candidate.job, name, cursor, verified, now, false)
        const builds = verified.head.builds.map(({ actions, ...row }) => row)
        this.visible.set(candidate.job, { scope: { ...verified, head: { ...verified.head, builds } }, checked: now })
        added += result.added
        revised += result.revised
      } catch (error) {
        this.visible.delete(candidate.job)
        if (error instanceof CollectionPermissionError) this.visible.clear()
        if (error instanceof JenkinsHttpError && error.status === 404) continue
        throw error
      }
    }
    // A backlog uses the most recent scoped head. It does not make an idle Job poll more often.
    const checked = scheduled.flatMap(({ candidate, name }) => {
      const grant = this.visible.get(candidate.job)
      return grant && now - grant.checked <= 2 * minute ? [{ candidate, name, scope: grant.scope }] : []
    })
    let deferred = 0
    try {
      const result = await this.readBackground(checked, now)
      added += result.added
      revised += result.revised
      deferred = result.deferred
    } catch (error) {
      if (error instanceof CollectionPermissionError) this.visible.clear()
      throw error
    }
    const gaps = scheduled.flatMap(({ name, candidate }) => {
      const start = this.journal.cursor<Cursor>(name)?.gapSince
      return start === undefined ? [] : [{ job: candidate.job, start }]
    })
    const gapKey = key('jenkins-local-gap', this.account)
    const prior = this.journal.cursor<{ start: number; jobs: string[] } | null>(gapKey)
    this.journal.store.atomic(() => {
      if (gaps.length) {
        const start = Math.min(prior?.start ?? now, ...gaps.map(gap => gap.start))
        const jobs = [...new Set([...(prior?.jobs ?? []), ...gaps.map(gap => gap.job)])]
        this.journal.cover('jenkins', this.account, start, now, 'gap')
        this.journal.save(gapKey, { start, jobs })
      } else if (prior && prior.jobs.every(job => this.visible.has(job))) {
        this.journal.cover('jenkins', this.account, prior.start, now, 'recovered')
        this.journal.save(gapKey, null)
      }
    })
    return `${polled} jobs checked · ${added} new builds · ${revised} updated · ${gaps.length} history gaps${deferred ? ` · ${deferred} background reads deferred` : ''}`
  }

  private scmRevision(row: Build, scm: string) {
    const matching = (row.actions ?? []).flatMap(value => gitAction.safeParse(value).data ?? [])
      .filter(action => action.remoteUrls.length === 1 && scmIdentity(action.remoteUrls[0]!) === scm)
    const revisions = matching.filter(item => item.lastBuiltRevision?.SHA1)
    if (new Set(revisions.map(item => item.lastBuiltRevision?.SHA1?.toLowerCase())).size === 1) return revisions[0]
  }

  private async pollJob(job: string, name: string, cursor: Cursor | undefined,
    { head, config, binding }: VerifiedScope, now: number, readHistory: boolean) {
    const path = jobPath(job)
    if (cursor && head.nextBuildNumber <= (cursor.seenHigh ?? cursor.high)) throw new CollectionPermissionError('Jenkins build numbering requires review')
    const newest = head.builds[0]?.number ?? 0
    if (cursor && newest < (cursor.seenHigh ?? cursor.high))
      throw new CollectionPermissionError('Jenkins previously observed build history requires review')
    const rows = new Map(readHistory ? [] : head.builds.map(row => [row.number, row]))
    const known = cursor?.high ?? 0
    const oldest = head.builds.at(-1)?.number ?? 0
    const seenHigh = Math.max(cursor?.seenHigh ?? known, head.builds[0]?.number ?? 0)
    let backfill = cursor?.backfill
    let gapSince = cursor?.gapSince
    if (cursor && oldest > known + 1 && !backfill && head.builds.length === range) {
      backfill = { index: range - 5, tail: oldest }
      gapSince ??= Math.max(now - day, cursor.checked)
    }
    if (backfill && readHistory) {
      // Overlap pages, and rewind when new arrivals shifted the preceding page out of range.
      const { index, tail } = backfill
      const builds = (await this.builds(job, config.branchOnly, index)).builds
      const last = builds.at(-1)?.number
      const first = builds[0]?.number
      if (last !== undefined && last >= tail) backfill = { index: index + range - 5, tail }
      else if (index && (first === undefined || first < tail)) backfill = { index: Math.max(index - 5, 0), tail }
      else {
        for (const row of builds) if (row.number > known) rows.set(row.number, row)
        if (last === undefined || last <= known + 1 || builds.length < range) {
          gapSince = last !== undefined && last <= known + 1 ? undefined : gapSince
          backfill = undefined
        } else backfill = { index: index + range - 5, tail: last }
      }
    } else if (!backfill && cursor && oldest > known + 1) {
      gapSince ??= Math.max(now - day, cursor.checked)
    }
    const pending = new Set(cursor?.pending ?? [])
    for (const id of readHistory ? [] : [...pending].filter(id => !rows.has(id)).slice(0, 10)) {
      const row = build.parse(await this.json(path + id + '/api/json', buildsTree(config.branchOnly)))
      if (row.number !== id) throw new CollectionPermissionError('Jenkins returned a different build identity')
      rows.set(id, row)
      pending.delete(id)
    }

    const evidence = [...cursor?.evidence ?? []]
    const bootstrap = [...cursor?.bootstrap ?? []]
    const projected: { record: CollectedRecord; old?: CollectedRecord; row: Build }[] = []
    for (const row of [...rows.values()].sort((a,b) => b.number - a.number)) {
      const id = key(job, String(row.number))
      const old = this.journal.latest('jenkins', this.account, id, binding)
      const conflict = row.timestamp !== old?.at || (old?.detail?.queueId !== undefined &&
        row.queueId !== undefined && old.detail.queueId !== row.queueId)
      if (old && conflict) throw new CollectionPermissionError('Jenkins reused a build identity')
      if (row.building || !row.result) pending.add(row.number)
      else pending.delete(row.number)
      const git = this.scmRevision(row, config.identity)
      const actions = row.actions ?? []
      const parameters = config.branchOnly ? actions.flatMap(action => parameterAction.safeParse(action).data?.parameters ?? []) : []
      const requested = parameters.filter(item => item.name === 'BRANCH').map(item => branch.safeParse(item.value).data)
      const requestedBranch = requested.length === 1 ? requested[0] : undefined
      const checkedOut = git?.lastBuiltRevision?.branch?.map(entry => normalizedBranch(entry.name)).filter(Boolean).slice(0, 10)
      const causes = actions.flatMap(action => causeAction.safeParse(action).data?.causes ?? []).slice(0, 10)
      const triggerAccounts = [...new Set(causes.flatMap(cause => cause.userId ?? []))]
      if (!row.building && row.result && (!old || old.detail?.state === 'running' || old.detail?.state === 'unknown')) {
        (cursor ? evidence : bootstrap).push({ number: row.number })
      }
      const record = { id, at: row.timestamp, kind: 'build', group: job, build: row.number,
        detail: { instance: this.instance.id, sourceEnvironment: this.instance.environment, scm: config.identity,
          state: row.building ? 'running' : row.result ?? 'unknown', started: row.timestamp,
          ended: !row.building && row.result && row.timestamp + row.duration <= 8.64e15 ? row.timestamp + row.duration : undefined,
          queueId: row.queueId, triggerAccounts, requestedBranch, branch: normalizedBranch(requestedBranch),
          checkoutBranches: checkedOut, commit: git?.lastBuiltRevision?.SHA1?.toLowerCase(),
          changes: old?.detail?.changes, deployment: old?.detail?.deployment, logComplete: old?.detail?.logComplete ?? false,
          evidenceUnavailable: old?.detail?.evidenceUnavailable, test: 'unknown', url: new URL(`${path}${row.number}/`, this.instance.url).href } }
      projected.push({ record, old, row })
    }
    let added = 0, revised = 0
    const high = backfill ? known : Math.max(known, head.builds[0]?.number ?? 0)
    const next = { high, seenHigh, checked: readHistory ? cursor?.checked ?? now : now, pending: [...pending], backfill, gapSince, evidence, bootstrap, lastEvidenceQueue: cursor?.lastEvidenceQueue } satisfies Cursor
    this.journal.store.atomic(() => {
      for (const { record, old, row } of projected) {
        added += +this.journal.put('jenkins', this.account, record, binding, row.timestamp < now - 2 * minute, now)
        if (old && !sameRecord(old, record)) revised++
      }
      this.journal.save(name, next)
    })
    return { added, revised }
  }

  private async readBackground(checked: VerifiedJob[], now: number) {
    let added = 0, revised = 0, deferred = 0
    for (const job of this.backgroundOrder(checked, 'history', entry => entry.candidate.job)) {
      const cursor = this.journal.cursor<Cursor>(job.name)
      if (!cursor?.backfill) continue
      if (!this.claimBackground('history', job.candidate.job, now)) break
      try {
        const result = await this.pollJob(job.candidate.job, job.name, cursor, job.scope, now, true)
        added += result.added
        revised += result.revised
      } catch (error) {
        if (error instanceof CollectionPermissionError) throw error
        if (error instanceof JenkinsHttpError && error.status === 404) this.visible.delete(job.candidate.job)
        deferred++
      }
    }
    const visible = checked.filter(job => this.visible.has(job.candidate.job))
    const latest = (job: VerifiedJob, number: number) =>
      this.journal.latest('jenkins', this.account, key(job.candidate.job, String(number)), job.scope.binding)

    for (const job of this.backgroundOrder(visible, 'runningLog', entry => entry.candidate.job)) {
      const cursor = this.journal.cursor<Cursor>(job.name)
      const record = cursor?.pending.map(number => latest(job, number)).find(item => item?.detail?.state === 'running')
      if (!record) continue
      if (this.claimBackground('runningLog', job.candidate.job, now)) {
        const output = await this.enrich(jobPath(job.candidate.job), record, now, 0)
        if (!sameRecord(record, output.record)) {
          this.journal.put('jenkins', this.account, output.record, job.scope.binding, false, now)
          revised++
        }
      }
      break
    }

    // Give each waiting Job one turn before spending any spare slot on a second task.
    const jobs = this.backgroundOrder(visible, 'terminal', entry => entry.candidate.job)
    const attempted = new Map<string, Set<number>>()
    for (const job of [...jobs, ...jobs]) {
      const cursor = this.journal.cursor<Cursor>(job.name)
      if (!cursor) continue
      const served = attempted.get(job.name) ?? new Set<number>()
      const order = cursor.lastEvidenceQueue === 'evidence' ? ['bootstrap', 'evidence'] as const : ['evidence', 'bootstrap'] as const
      const queueName = order.find(name => cursor[name]?.some(task => !served.has(task.number)))
      if (!queueName) continue
      const queue = cursor[queueName]!
      const index = queue.findIndex(task => !served.has(task.number))
      const task = queue[index]!
      if (!this.claimBackground('terminal', job.candidate.job, now)) break
      served.add(task.number)
      attempted.set(job.name, served)
      const record = latest(job, task.number)
      const output = record && await this.enrich(jobPath(job.candidate.job), record, now, task.attempts ?? 0)
      queue.splice(index, 1)
      if (output?.retry) queue.push({ number: task.number, attempts: (task.attempts ?? 0) + 1 })
      cursor.lastEvidenceQueue = queueName
      this.journal.store.atomic(() => {
        if (output && !sameRecord(record, output.record)) {
          this.journal.put('jenkins', this.account, output.record, job.scope.binding, false, now)
          revised++
        }
        this.journal.save(job.name, cursor)
      })
    }
    return { added, revised, deferred }
  }

  private async enrich(path: string, record: CollectedRecord, now: number, attempts: number) {
    const detail = { ...record.detail }
    const building = detail.state === 'running'
    const absent = (error: unknown) => error instanceof JenkinsHttpError && [404, 410].includes(error.status)
    let retry = false
    if (detail.logComplete !== true) {
      try {
        const log = await this.log(path, { number: record.build!, building, failed: detail.state === 'FAILURE' }, detail.deployment as DeploymentEvidence | undefined, now)
        detail.deployment = log.deployment
        detail.logComplete = log.complete
        if (!building && !log.complete) retry = true
        if (!building && log.complete && !log.deployment) detail.evidenceUnavailable = true
      } catch (error) {
        if (error instanceof CollectionPermissionError) throw error
        if (!building && absent(error)) { detail.logComplete = true; detail.evidenceUnavailable = true }
        else retry = !building
      }
    }
    if (!building && detail.changes === undefined) {
      try { detail.changes = await this.changes(path, record.build!) }
      catch (error) {
        if (error instanceof CollectionPermissionError) throw error
        if (absent(error)) detail.evidenceUnavailable = true
        else retry = true
      }
    }
    if (retry && attempts >= 2) {
      retry = false
      detail.evidenceUnavailable = true
    }
    return { record: { ...record, detail }, retry }
  }

  private async changes(path: string, id: number) {
    const detail = changeResponse.parse(await this.json(`${path}${id}/api/json`,
      'changeSet[items[commitId,affectedPaths{0,201}]{0,21}],changeSets[items[commitId,affectedPaths{0,201}]{0,21}]{0,6}'))
    const items = [detail.changeSet, ...(detail.changeSets ?? [])].flatMap(set => set?.items ?? [])
    return { commits: [...new Set(items.slice(0, 20).flatMap(item => item.commitId ?? []))],
      paths: items.slice(0, 20).reduce((sum, item) => sum + Math.min(item.affectedPaths?.length ?? 0, 200), 0),
      ...((items.length > 20 || items.some(item => (item.affectedPaths?.length ?? 0) > 200)) && { truncated: true }) }
  }

  private async log(path: string, row: { number: number; building: boolean; failed: boolean }, old: DeploymentEvidence | undefined, now: number) {
    const endpoint = `${path}${row.number}/logText/progressiveText`
    let start = Math.max(0, (old?.offset ?? 0) - 8192)
    let response = await this.request(endpoint, { start: String(start) })
    let offset = positiveOffset(response.headers.get('X-Text-Size'))
    let truncated = old?.truncated ?? false
    if (offset !== undefined && offset - start > evidenceLimit) {
      await response.body?.cancel()
      start = offset - evidenceLimit
      response = await this.request(endpoint, { start: String(start) })
      offset = positiveOffset(response.headers.get('X-Text-Size'))
      truncated = true
    }
    if (offset === undefined || offset < start || offset < (old?.offset ?? 0)) {
      await response.body?.cancel()
      return { deployment: old, complete: !row.building }
    }
    const bytes = await readLimited(response, evidenceLimit * 2, true)
    const complete = !row.building && response.headers.get('X-More-Data')?.toLowerCase() !== 'true'
    if (bytes.truncated) return { deployment: old, complete }
    if (offset === old?.offset && (!complete || old.failureStage || !row.failed)) return { deployment: old, complete }
    const newline = bytes.text.indexOf('\n')
    const lines = start > 0 ? (newline < 0 ? '' : bytes.text.slice(newline + 1)) : bytes.text
    const aligned = complete ? lines : lines.slice(0, lines.lastIndexOf('\n') + 1)
    const latest = deploymentEvidence(aligned, row.failed, now, offset, truncated)
    const conflict = old?.conflict || latest.conflict ||
      (!!old?.environment && !!latest.environment && old.environment !== latest.environment) ||
      (!!old?.deployment && !!latest.deployment && old.deployment.name !== latest.deployment.name)
    const deployment: DeploymentEvidence = { ...old, ...latest,
      state: old?.state === 'submitted' ? 'submitted' : latest.state,
      pods: latest.pods.length ? latest.pods : old?.pods ?? [],
      ...(conflict && { conflict: true, environment: undefined, environmentEvidence: undefined, namespace: undefined }),
    }
    return { deployment, complete }
  }
}
