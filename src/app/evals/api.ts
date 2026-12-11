/** What the management API offers for replay evaluation; the runtime supplies it when direct Codex execution is configured. */
import { buildCase, deleteCase, listCases, readCase, CaseSpec, type CaseReads, type EvalCase } from './cases.ts'
import { listRuns, readRun, runSummary, type EvalRunner } from './runs.ts'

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

export function evalApi(directory: string, runner: EvalRunner, reads: CaseReads): EvalApi {
  return {
    overview: () => ({ cases: listCases(directory).map(caseCard), runs: listRuns(directory).slice(0, 30).map(runCard),
      running: runner.running()?.id ?? null }),
    case: id => {
      const kase = readCase(directory, id)
      if (!kase) return undefined
      const latest = listRuns(directory).find(run => run.cases[id])
      return { case: kase, latest }
    },
    build: async spec => caseCard(await buildCase(directory, CaseSpec.parse(spec), reads)),
    remove: id => { if (!readCase(directory, id)) return false; deleteCase(directory, id); return true },
    start: cases => ({ id: runner.start(cases).id }),
    run: id => readRun(directory, id),
    stop: () => runner.stop(),
  }
}
