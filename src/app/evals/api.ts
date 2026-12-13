/**
 * What the management API offers for replay evaluation; the runtime supplies it when direct Codex execution is configured.
 * A saved run is judged again against the case's current expectations whenever it is read, so a corrected expectation shows
 * at once and every run compares under the same set; what the replay did is kept as recorded.
 */
import { beijingSecond, buildCase, deleteCase, listCases, readCase, saveSpec, CaseSpec, Label, type CaseReads, type EvalCase } from './cases.ts'
import { draftLabels, report, scoreAttempts } from './score.ts'
import { isOwnNotice } from '../dingtalk-notify.ts'
import { listRuns, readRun, runSummary, type EvalRun, type EvalRunner } from './runs.ts'

export interface EvalApi {
  overview(): { cases: ReturnType<typeof caseCard>[]; runs: ReturnType<typeof runCard>[]; running: string | null }
  case(id: string): { case: EvalCase; latest: ReturnType<typeof readRun> extends infer R ? R : never } | undefined
  build(spec: unknown): Promise<ReturnType<typeof caseCard>>
  remove(id: string): boolean
  start(cases?: string[], repeat?: number): { id: string }
  run(id: string): ReturnType<typeof readRun>
  /** Saves one message's label, or removes it when `label` is null; undefined when the case or message does not exist. */
  label(id: string, when: string, label: Omit<Label, 'when'> | null): { saved: boolean } | undefined
  /** Confirms every draft label of a case; returns how many it confirmed. */
  confirm(id: string): { confirmed: number } | undefined
  /** Fills in draft labels for a case's unlabeled messages from its latest replay; returns how many it added. */
  draft(id: string): { added: number } | undefined
  stop(): boolean
}

function caseCard(kase: EvalCase) {
  const messages = kase.signals.filter((item): item is Extract<typeof item, { kind: 'dingtalk' }> => item.kind === 'dingtalk' && !isOwnNotice(item.text))
  return { id: kase.id, title: kase.title, from: kase.from, to: kase.to, conversations: kase.conversations.length, chats: kase.codex.length,
    messages: messages.length, missed: messages.filter(item => !item.seenLive).length, turns: kase.signals.length - kase.signals.filter(item => item.kind === 'dingtalk').length,
    confirmed: kase.labels.filter(label => label.status === 'confirmed').length, drafts: kase.labels.filter(label => label.status === 'draft').length,
    unlabeled: Math.max(0, messages.length - kase.labels.length), checks: kase.checks.length, builtAt: kase.builtAt }
}

function runCard(run: EvalRun) {
  const { severe, ...summary } = runSummary(run)
  return { id: run.id, at: run.at, status: run.status, code: run.code, prompt: run.prompt, model: run.model, ...summary, severe: severe.length,
    cases: Object.fromEntries(Object.entries(run.cases).map(([id, entry]) => {
      const messages = entry.score ? report([{ id, score: entry.score }]) : undefined
      return [id, { status: entry.status, calls: entry.calls, ...(messages ? { pass: messages.messages.pass, total: messages.messages.total,
        drafts: messages.messages.drafts, severe: messages.severe.length, checksFailed: messages.checks.fail } : {}),
        ...(entry.error ? { error: entry.error } : {}) }]
    })) }
}

/** The run with each finished case scored against `cases`, the current evaluation set. */
function rejudged(run: EvalRun, cases: ReadonlyMap<string, EvalCase>): EvalRun {
  return { ...run, cases: Object.fromEntries(Object.entries(run.cases).map(([id, entry]) => {
    const kase = cases.get(id)
    if (!kase || entry.status !== 'done') return [id, entry]
    const score = scoreAttempts(kase, [entry, ...entry.attempts ?? []])
    return [id, { ...entry, judged: score.checks, score }]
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
    start: (cases, repeat) => ({ id: runner.start(cases, repeat).id }),
    run: id => (run => run && rejudged(run, current()))(readRun(directory, id)),
    stop: () => runner.stop(),
    label: (id, when, label) => {
      const kase = readCase(directory, id)
      if (!kase || !kase.signals.some(signal => signal.kind === 'dingtalk' && beijingSecond(signal.at) === when)) return undefined
      const { operator: _operator, builtAt: _builtAt, signals: _signals, ...spec } = kase
      const others = kase.labels.filter(item => item.when !== when)
      saveSpec(directory, { ...spec, expect: [], labels: [...others, ...label ? [Label.parse({ ...label, when })] : []].sort((a, b) => a.when.localeCompare(b.when)) })
      return { saved: true }
    },
    confirm: id => {
      const kase = readCase(directory, id)
      if (!kase) return undefined
      const { operator: _operator, builtAt: _builtAt, signals: _signals, ...spec } = kase
      const confirmed = kase.labels.filter(label => label.status === 'draft').length
      saveSpec(directory, { ...spec, expect: [], labels: kase.labels.map(label => ({ ...label, status: 'confirmed' as const })) })
      return { confirmed }
    },
    draft: id => {
      const kase = readCase(directory, id)
      const latest = kase && listRuns(directory).find(run => run.cases[id]?.status === 'done')
      if (!kase || !latest) return undefined
      const drafts = draftLabels(kase, latest.cases[id]!)
      const { operator: _operator, builtAt: _builtAt, signals: _signals, ...spec } = kase
      saveSpec(directory, { ...spec, expect: [], labels: [...kase.labels, ...drafts].sort((a, b) => a.when.localeCompare(b.when)) })
      return { added: drafts.length }
    },
  }
}
