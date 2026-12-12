/**
 * What the management API offers for replay evaluation; the runtime supplies it when direct Codex execution is configured.
 * A saved run is judged again against the case's current expectations whenever it is read, so a corrected expectation shows
 * at once and every run compares under the same set; what the replay did is kept as recorded.
 */
import { buildCase, deleteCase, listCases, readCase, CaseSpec, type CaseReads, type EvalCase } from './cases.ts'
import { judgeCase } from './judge.ts'
import { listRuns, readRun, runSummary, type EvalRun, type EvalRunner } from './runs.ts'

export interface EvalApi {
  overview(): { cases: ReturnType<typeof caseCard>[]; runs: ReturnType<typeof runCard>[]; running: string | null }
  case(id: string): { case: EvalCase; latest: ReturnType<typeof readRun> extends infer R ? R : never } | undefined
  build(spec: unknown): Promise<ReturnType<typeof caseCard>>
  remove(id: string): boolean
  start(cases?: string[]): { id: string }
  run(id: string): ReturnType<typeof readRun>
  stop(): boolean
}

function caseCard(kase: EvalCase) {
  const messages = kase.signals.filter(item => item.kind === 'dingtalk')
  return { id: kase.id, title: kase.title, from: kase.from, to: kase.to, conversations: kase.conversations.length, chats: kase.codex.length,
    messages: messages.length, missed: messages.filter(item => item.kind === 'dingtalk' && !item.seenLive).length,
    turns: kase.signals.length - messages.length, expectations: kase.expect.length,
    pending: kase.expect.filter(item => item.then === 'confirm' || !!item.confirm).length, builtAt: kase.builtAt }
}
function runCard(run: NonNullable<ReturnType<typeof readRun>>) {
  return { id: run.id, at: run.at, status: run.status, code: run.code, prompt: run.prompt, model: run.model, ...runSummary(run),
    cases: Object.fromEntries(Object.entries(run.cases).map(([id, entry]) => [id, { status: entry.status, calls: entry.calls,
      pass: entry.judged.filter(item => item.verdict === 'pass').length, fail: entry.judged.filter(item => item.verdict === 'fail').length,
      pending: entry.judged.filter(item => item.verdict === 'pending').length, ...(entry.error ? { error: entry.error } : {}) }])) }
}

/** The run with each finished case judged against `cases`, the current evaluation set. */
function rejudged(run: EvalRun, cases: ReadonlyMap<string, EvalCase>): EvalRun {
  return { ...run, cases: Object.fromEntries(Object.entries(run.cases).map(([id, entry]) => {
    const kase = cases.get(id)
    return [id, kase && entry.status === 'done' ? { ...entry, judged: judgeCase(kase, entry) } : entry]
  })) }
}

export function evalApi(directory: string, runner: EvalRunner, reads: CaseReads): EvalApi {
  const current = () => new Map(listCases(directory).map(kase => [kase.id, kase]))
  return {
    overview: () => {
      const cases = current()
      return { cases: [...cases.values()].map(caseCard), runs: listRuns(directory).slice(0, 30).map(run => runCard(rejudged(run, cases))),
        running: runner.running()?.id ?? null }
    },
    case: id => {
      const kase = readCase(directory, id)
      if (!kase) return undefined
      const latest = listRuns(directory).find(run => run.cases[id])
      return { case: kase, latest: latest && rejudged(latest, new Map([[id, kase]])) }
    },
    build: async spec => caseCard(await buildCase(directory, CaseSpec.parse(spec), reads)),
    remove: id => { if (!readCase(directory, id)) return false; deleteCase(directory, id); return true },
    start: cases => ({ id: runner.start(cases).id }),
    run: id => (run => run && rejudged(run, current()))(readRun(directory, id)),
    stop: () => runner.stop(),
  }
}
