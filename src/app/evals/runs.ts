/** Replay runs: one at a time, each case replayed in turn and judged, the result saved as it goes. */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { listCases, type EvalCase } from './cases.ts'
import { judgeCase, type Judged } from './judge.ts'
import { report, scoreCase, type CaseScore } from './score.ts'
import type { ReplayEvent, ReplayOutcome, WorkSnapshot } from './replay.ts'

export interface CaseRun {
  status: 'waiting' | 'running' | 'done' | 'failed'
  startedAt?: string
  endedAt?: string
  calls: number
  error?: string
  /** The case's checks as judged when it ran; messages are scored again on every read. */
  judged: Judged[]
  /** Each message scored against the case's labels as they are when the run is read. */
  score?: CaseScore
  /** Further replays of the same case in the same run, to tell steady results from ones that vary. */
  attempts?: { diagnostics?:ReplayOutcome['diagnostics']; calls: number; events: ReplayEvent[]; works: WorkSnapshot[]; error?: string }[]
  events: ReplayEvent[]
  works: WorkSnapshot[]
  diagnostics?:ReplayOutcome['diagnostics']
  receipts?: ReplayOutcome['receipts']
}
export interface EvalRun {
  id: string
  at: string
  status: 'running' | 'done' | 'stopped'
  /** The code it replayed: the commit, marked when the working tree had changes. */
  code: string
  prompt: number | null
  model: string
  /** How many times each case was replayed; 1 when absent. */
  repeat?: number
  cases: Record<string, CaseRun>
}

/** The commit of the plugin's own checkout, with `+` when it has uncommitted changes. */
export function codeVersion(repository: string): string {
  try {
    const head = execFileSync('git', ['-C', repository, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
    const dirty = execFileSync('git', ['-C', repository, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).trim()
    return dirty ? `${head}+` : head
  } catch { return 'unknown' }
}

const path = (directory: string, id: string) => join(directory, 'runs', `${id}.json`)
const save = (directory: string, run: EvalRun) => writeFileSync(path(directory, run.id), `${JSON.stringify(run)}\n`, { mode: 0o600 })

export function listRuns(directory: string): EvalRun[] {
  return readdirSync(join(directory, 'runs')).filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(readFileSync(join(directory, 'runs', name), 'utf8')) as EvalRun).sort((a, b) => b.at.localeCompare(a.at))
}
export function readRun(directory: string, id: string): EvalRun | undefined {
  return existsSync(path(directory, id)) ? JSON.parse(readFileSync(path(directory, id), 'utf8')) as EvalRun : undefined
}

/**
 * A run's report over its scored cases, and whether it can ship: every case replayed, no severe error and no failing check.
 * Drafts and unlabeled messages are not scored, so they never decide a release.
 */
export function runSummary(run: EvalRun) {
  const scored = Object.entries(run.cases).flatMap(([id, entry]) => entry.score ? [{ id, score: entry.score }] : [])
  const totals = report(scored)
  return { ...totals, calls: Object.values(run.cases).reduce((n, item) => n + item.calls, 0),
    failedCases: Object.entries(run.cases).filter(([, item]) => item.status === 'failed').map(([id]) => id),
    releasable: run.status === 'done' && Object.values(run.cases).every(item => item.status === 'done') && !totals.severe.length && !totals.checks.fail }
}

/** Runs replays one at a time in the background; a run is saved after every case, so a restart loses at most the current case. */
export class EvalRunner {
  private current?: { run: EvalRun; abort: AbortController }
  constructor(private readonly host: {
    directory: string
    version(): { code: string; prompt: number | null; model: string }
    replay(kase: EvalCase, signal: AbortSignal): Promise<ReplayOutcome>
    lifetime: AbortSignal
  }) {}

  running(): EvalRun | undefined { return this.current?.run }

  start(caseIds?: readonly string[], repeat = 1): EvalRun {
    if (this.current) throw new Error('A replay is already running')
    const cases = listCases(this.host.directory).filter(item => !caseIds?.length || caseIds.includes(item.id))
    if (!cases.length) throw new Error('No case to replay')
    const run: EvalRun = { id: `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomUUID().slice(0, 6)}`,
      at: new Date().toISOString(), status: 'running', ...this.host.version(), ...(repeat > 1 ? { repeat } : {}),
      cases: Object.fromEntries(cases.map(item => [item.id, { status: 'waiting', calls: 0, judged: [], events: [], works: [] }])) }
    const abort = new AbortController()
    const signal = AbortSignal.any([abort.signal, this.host.lifetime])
    this.current = { run, abort }
    save(this.host.directory, run)
    void (async () => {
      try {
        for (const kase of cases) {
          if (signal.aborted) break
          const entry = run.cases[kase.id]!
          Object.assign(entry, { status: 'running', startedAt: new Date().toISOString() })
          save(this.host.directory, run)
          const outcome = await this.host.replay(kase, signal)
          Object.assign(entry, { status: outcome.error ? 'failed' : 'done', endedAt: new Date().toISOString(), calls: outcome.calls,
            events: outcome.events, works: outcome.works, diagnostics:outcome.diagnostics,receipts:outcome.receipts, judged: judgeCase({ ...kase, expect: kase.checks }, outcome), ...(outcome.error ? { error: outcome.error } : {}) })
          save(this.host.directory, run)
          for (let attempt = 1; attempt < repeat && !signal.aborted && !outcome.error; attempt++) {
            const again = await this.host.replay(kase, signal)
            entry.attempts = [...entry.attempts ?? [], { diagnostics:again.diagnostics,calls: again.calls, events: again.events, works: again.works, ...(again.error ? { error: again.error } : {}) }]
            entry.calls += again.calls
            if (again.error) Object.assign(entry, { status: 'failed', error: again.error })
            save(this.host.directory, run)
          }
        }
        run.status = signal.aborted ? 'stopped' : 'done'
      } catch {
        run.status = 'stopped'
      } finally {
        save(this.host.directory, run)
        this.current = undefined
      }
    })()
    return run
  }

  stop(): boolean {
    if (!this.current) return false
    this.current.abort.abort()
    return true
  }
}
