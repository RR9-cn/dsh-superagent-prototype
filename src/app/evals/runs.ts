/** Replay runs: one at a time, each case replayed in turn and judged, the result saved as it goes. */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { listCases, type EvalCase } from './cases.ts'
import { judgeCase, summarize, type Judged } from './judge.ts'
import type { ReplayEvent, ReplayOutcome, WorkSnapshot } from './replay.ts'

export interface CaseRun {
  status: 'waiting' | 'running' | 'done' | 'failed'
  startedAt?: string
  endedAt?: string
  calls: number
  error?: string
  judged: Judged[]
  events: ReplayEvent[]
  works: WorkSnapshot[]
}
export interface EvalRun {
  id: string
  at: string
  status: 'running' | 'done' | 'stopped'
  /** The code it replayed: the commit, marked when the working tree had changes. */
  code: string
  prompt: number | null
  model: string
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

/** A run's totals; expectations still awaiting confirmation do not decide whether it can be released. */
export function runSummary(run: EvalRun) {
  const judged = Object.values(run.cases).flatMap(item => item.judged)
  const totals = summarize(judged)
  return { ...totals, calls: Object.values(run.cases).reduce((n, item) => n + item.calls, 0),
    failedCases: Object.entries(run.cases).filter(([, item]) => item.status === 'failed').map(([id]) => id),
    releasable: run.status === 'done' && totals.fail === 0 && Object.values(run.cases).every(item => item.status === 'done') }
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

  start(caseIds?: readonly string[]): EvalRun {
    if (this.current) throw new Error('A replay is already running')
    const cases = listCases(this.host.directory).filter(item => !caseIds?.length || caseIds.includes(item.id))
    if (!cases.length) throw new Error('No case to replay')
    const run: EvalRun = { id: `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomUUID().slice(0, 6)}`,
      at: new Date().toISOString(), status: 'running', ...this.host.version(),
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
            events: outcome.events, works: outcome.works, judged: judgeCase(kase, outcome), ...(outcome.error ? { error: outcome.error } : {}) })
          save(this.host.directory, run)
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
