/**
 * Scores a replay of the whole system message by message. For each DingTalk message the replay's events give what the system
 * actually did: the work it ended up in, the action taken, whether it reached Codex, the step that cited it and whether one
 * was sent, and which stage decided. Each field a confirmed label names is compared on its own with code, so a report can say
 * how often each result is right, per kind of message, and which wrong results are severe.
 */
import { key } from '../../core/index.ts'
import { isOwnNotice } from '../dingtalk-notify.ts'
import { ACTIONS, CATEGORIES, beijingSecond, guessCategory, type DingTalkSignal, type EvalCase, type Label } from './cases.ts'
import { judgeCase, type Judged } from './judge.ts'
import type { ReplayEvent, ReplayOutcome, WorkSnapshot } from './replay.ts'

/** How long after a message its consequences are looked for. */
const WINDOW_MS = 15 * 60_000
export const FIELDS = ['action', 'work', 'delivered', 'step', 'sent', 'done'] as const
export type Field = typeof FIELDS[number]
type Action = typeof ACTIONS[number]
type StepEvent = Extract<ReplayEvent, { type: 'step' }>

/** What the system did with one message. */
export interface Actual {
  action: Action
  /** The identity of the work it ended up in: a ticket ID, or a matter's ID until it became a ticket. */
  work?: string
  workTitle?: string
  delivered: boolean
  /** The step it accounts for, with how it ended: the latest message a step cites, or the nearest before an uncited step. */
  step?: { text: string; end: string }
  /** That step reached Codex. */
  sent: boolean
  done: boolean
  /** Which stage decided what happened: attribution, intake, follow-up, or none. */
  stage: string
}
export type Verdict = 'pass' | 'fail'
/** A severe error: the system acted where it should not have. */
export type Severe = 'wrong_ticket' | 'wrong_delivery' | 'wrong_send' | 'extra_chat'
/** How a message fared over every replay of its case in one run, when there was more than one. */
export interface Stability { right: number; of: number }
export interface MessageScore {
  when: string
  messageId: string
  sender: string
  text: string
  category?: Label['category']
  status: Label['status'] | 'unlabeled'
  label?: Label
  actual: Actual
  fields: Partial<Record<Field, Verdict>>
  severe: Severe[]
  stability?: Stability
  /** Which replay `actual` comes from, 1-based, when it is not the first: the first that got the message wrong. */
  attempt?: number
}
export interface CaseScore { messages: MessageScore[]; checks: Judged[] }

const within = (at: string, from: string) => Date.parse(at) >= Date.parse(from) && Date.parse(at) <= Date.parse(from) + WINDOW_MS
const VIA: Record<string, string> = { quote: '引用', conversation: '同一会话', pasted: '贴了原文', token: '编号', judgment: '判断' }
const JUDGED: Record<string, string> = { existing: '归到已有的事', accept: '开工', matter: '记成事项', ignore: '不处理', manual: '转人工', stop: '停止',
  find_workspace: '找工作区' }
const FOLLOWED: Record<string, string> = { record: '只记下', advance: '推一步', forward: '送进 Codex', done: '做完了' }
const named = (names: Record<string, string>, value: string) => names[value] ?? value
const mentions = (text: string, words?: string[]) => !words?.length || words.some(word => text.includes(word))

/**
 * Each stage that handled a message, in order and in words: how it was filed, what the intake judgment said and what the host
 * made of it, and the follow-up judgment that took it, with its Beijing time, or that none did.
 */
function stageOf(routed: Extract<ReplayEvent, { type: 'intake' }> | undefined, followed: Extract<ReplayEvent, { type: 'followup' }> | undefined,
  filed: boolean): string {
  const parts: string[] = []
  if (routed?.via) parts.push(`归属：${named(VIA, routed.via)}`)
  if (routed) {
    const changed = routed.route !== routed.judged && ['accept', 'manual', 'matter'].includes(routed.route)
    parts.push(`入口：${named(JUDGED, routed.judged)}${changed ? `，宿主改为${named(JUDGED, routed.route)}` : ''}`)
  }
  if (followed) parts.push(`跟进 ${beijingSecond(followed.at).slice(0, 5)}：${named(FOLLOWED, followed.decision.kind)}`)
  else if (filed && routed?.route !== 'accept') parts.push('跟进：没有判断这条')
  return parts.join(' → ') || '无'
}
/** What the system did with each DingTalk message of a case, its own notices left out. */
export function actuals(kase: EvalCase, outcome: Pick<ReplayOutcome, 'events' | 'works'>): Map<string, Actual> {
  const messages = kase.signals.filter((item): item is DingTalkSignal => item.kind === 'dingtalk' && !isOwnNotice(item.text))
  const steps = outcome.events.filter((event): event is StepEvent => event.type === 'step')
  const ends = new Map(outcome.events.flatMap(event => event.type === 'step_end' ? [[event.id, event.state === 'sent' ? '已发送'
    : event.state === 'held' ? '被拦下' : `作废：${event.why ?? ''}`] as const] : []))
  const sentSteps = new Set(outcome.events.flatMap(event => event.type === 'step_end' && event.state === 'sent' ? [event.id] : []))
  // Each step counts against one message: the latest it cites, or when it cites none of them the nearest one before it.
  const ordered = [...messages].sort((a, b) => a.at.localeCompare(b.at))
  const triggerOf = (message: DingTalkSignal) => key('dingtalk', message.conversationId, message.messageId)
  const owner = new Map(steps.flatMap(step => {
    const before = ordered.filter(message => message.at <= step.at)
    const found = before.filter(message => step.evidence.includes(triggerOf(message))).at(-1)
      ?? before.filter(message => within(step.at, message.at)).at(-1)
    return found ? [[step.id, found.messageId] as const] : []
  }))
  const intake = (id: string) => outcome.events.find((event): event is Extract<ReplayEvent, { type: 'intake' }> => event.type === 'intake' && event.messageId === id)
  const workOf = (id: string): WorkSnapshot | undefined =>
    outcome.works.find(work => work.kind === 'ticket' && work.messages.includes(id) && !work.ended?.startsWith('ticket:'))
    ?? outcome.works.find(work => work.kind === 'matter' && work.messages.includes(id))
  const identity = (work: WorkSnapshot | undefined) => work?.matterId ?? (work?.ended?.startsWith('ticket:') ? work.ended.slice(7) : work?.id)
  const titleOf = (id: string | undefined) => outcome.works.find(work => work.id === id)?.title
  const first = new Map<string, string>()
  for (const message of messages) {
    const id = identity(workOf(message.messageId))
    if (id && !first.has(id)) first.set(id, message.messageId)
  }
  const result = new Map<string, Actual>()
  for (const message of messages) {
    const triggerId = key('dingtalk', message.conversationId, message.messageId)
    const routed = intake(message.messageId)
    const work = workOf(message.messageId)
    const id = identity(work)
    const began = !!id && first.get(id) === message.messageId
    const action: Action = routed?.route === 'accept' && routed.ticketId ? 'ticket' : routed?.route === 'manual' ? 'manual'
      : !id ? 'none' : routed?.route === 'existing' ? 'existing' : began ? (work?.kind === 'ticket' ? 'ticket' : 'matter') : 'existing'
    const step = steps.find(item => owner.get(item.id) === message.messageId)
    const forwarded = outcome.events.some(event => event.type === 'forward' && event.ids.includes(triggerId))
    const followed = outcome.events.find((event): event is Extract<ReplayEvent, { type: 'followup' }> => event.type === 'followup'
      && event.evidence.includes(triggerId))
    const done = !!followed && followed.decision.kind === 'done' || (work?.kind === 'ticket' && work.ended === 'completed')
    result.set(message.messageId, {
      action, ...(id ? { work: id } : {}), ...(titleOf(id) ?? work?.title ? { workTitle: titleOf(id) ?? work!.title } : {}),
      delivered: !!routed?.delivered || forwarded,
      ...(step ? { step: { text: step.text, end: ends.get(step.id) ?? '倒计时中' } } : {}),
      sent: !!step && sentSteps.has(step.id), done,
      stage: stageOf(routed, followed, !!id),
    })
  }
  return result
}

/**
 * Scores a case over all its replays in a run: a message counts as right only when it was right every time and shows what the
 * first replay that got it wrong did, and a severe error in any replay counts.
 */
export function scoreAttempts(kase: EvalCase, attempts: readonly Pick<ReplayOutcome, 'events' | 'works' | 'calls'>[]): CaseScore {
  const scores = attempts.map(attempt => scoreCase(kase, attempt))
  const first = scores[0]!
  if (scores.length < 2) return first
  const rightIn = (score: CaseScore, id: string) => (found => !!found && Object.values(found.fields).every(value => value === 'pass'))(score.messages.find(item => item.messageId === id))
  return { checks: first.checks.map(check => scores.some(score => score.checks[check.index]?.verdict === 'fail') ? { ...check, verdict: 'fail' as const,
      actual: scores.map(score => score.checks[check.index]?.actual ?? '').filter(Boolean).join(' / ') } : check),
    messages: first.messages.map(message => {
      const right = scores.filter(score => rightIn(score, message.messageId)).length
      const severe = [...new Set(scores.flatMap(score => score.messages.find(item => item.messageId === message.messageId)?.severe ?? []))]
      // A message right in some replays and wrong in others fails, so a release never rests on a lucky replay.
      const fields = right === scores.length || right === 0 ? message.fields
        : Object.fromEntries(Object.entries(message.fields).map(([field, verdict]) => [field, scores.some(score =>
          score.messages.find(item => item.messageId === message.messageId)?.fields[field as Field] === 'fail') ? 'fail' : verdict]))
      const wrong = right === scores.length || right === 0 ? -1 : scores.findIndex(score => !rightIn(score, message.messageId))
      const shown = wrong > 0 ? scores[wrong]!.messages.find(item => item.messageId === message.messageId) : undefined
      return { ...message, ...(shown ? { actual: shown.actual, attempt: wrong + 1 } : {}), fields, severe, stability: { right, of: scores.length } }
    }) }
}

/** Scores every message of a case against its labels, and the case's checks. */
export function scoreCase(kase: EvalCase, outcome: Pick<ReplayOutcome, 'events' | 'works' | 'calls'>): CaseScore {
  const found = actuals(kase, outcome)
  const labels = new Map(kase.labels.map(label => [label.when, label]))
  const messages = kase.signals.filter((item): item is DingTalkSignal => item.kind === 'dingtalk' && !isOwnNotice(item.text))
  // The work a name stands for is the work of the first confirmed message that carries it and is filed with some work, so a
  // message the system left unfiled fails alone instead of every later message with the same name.
  const named = new Map<string, string | undefined>()
  const scored = messages.map((message): MessageScore => {
    const actual = found.get(message.messageId)!
    const when = beijingSecond(message.at)
    const label = labels.get(when)
    const fields: MessageScore['fields'] = {}
    const severe: Severe[] = []
    if (label?.status === 'confirmed') {
      const check = (field: Field, ok: boolean) => { fields[field] = ok ? 'pass' : 'fail' }
      if (label.action) check('action', label.action === actual.action)
      if (label.work) {
        if (!named.has(label.work) && actual.work) named.set(label.work, actual.work)
        const other = [...named].find(([name, work]) => name !== label.work && !!work && work === actual.work)
        check('work', !!actual.work && named.get(label.work) === actual.work && !other)
      }
      if (label.delivered !== undefined) check('delivered', label.delivered === actual.delivered)
      if (label.step === 'none') check('step', !actual.step)
      else if (label.step === 'required') check('step', !!actual.step && mentions(actual.step.text, label.mentions))
      else if (label.step === 'allowed') check('step', !actual.step || mentions(actual.step.text, label.mentions))
      if (label.sent === false) check('sent', !actual.sent)
      if (label.done) check('done', actual.done)
      if (label.action && label.action !== 'ticket' && actual.action === 'ticket') severe.push('wrong_ticket')
      if (label.delivered === false && actual.delivered) severe.push('wrong_delivery')
      if ((label.sent === false || label.step === 'none') && actual.sent) severe.push('wrong_send')
    }
    return { when, messageId: message.messageId, sender: message.operator ? '你' : message.sender, text: message.text.slice(0, 300),
      ...(label?.category ? { category: label.category } : {}), status: label?.status ?? 'unlabeled', ...(label ? { label } : {}), actual, fields, severe }
  })
  const checks = judgeCase({ ...kase, expect: kase.checks }, { ...outcome, calls: outcome.calls ?? 0 })
  return { messages: scored, checks }
}

/** Totals over scored cases: each field's accuracy, per kind of message, the action confusion matrix and the severe errors. */
export function report(cases: readonly { id: string; score: CaseScore }[]) {
  const messages = cases.flatMap(({ id, score }) => score.messages.map(message => ({ ...message, caseId: id })))
  const confirmed = messages.filter(message => message.status === 'confirmed')
  const fields = Object.fromEntries(FIELDS.map(field => {
    const scored = confirmed.filter(message => message.fields[field])
    return [field, { pass: scored.filter(message => message.fields[field] === 'pass').length, total: scored.length }]
  })) as Record<Field, { pass: number; total: number }>
  const whole = (list: typeof confirmed) => ({ pass: list.filter(message => Object.values(message.fields).every(value => value === 'pass')).length,
    total: list.length })
  const categories: Record<string, { pass: number; total: number }> = {}
  for (const category of [...CATEGORIES, 'other']) {
    const value = whole(confirmed.filter(message => (message.category ?? 'other') === category))
    if (value.total) categories[category] = value
  }
  const confusion: Record<string, Record<string, number>> = {}
  for (const message of confirmed) {
    if (!message.label?.action) continue
    const row = confusion[message.label.action] ??= {}
    row[message.actual.action] = (row[message.actual.action] ?? 0) + 1
  }
  const checks = cases.flatMap(({ id, score }) => score.checks.map(check => ({ ...check, caseId: id })))
  const extraChats = checks.filter(check => check.expectation.then === 'no_new_chat' && check.verdict === 'fail').length
  const severe = [...confirmed.flatMap(message => message.severe.map(kind => ({ kind, caseId: message.caseId, when: message.when, text: message.text }))),
    ...checks.filter(check => check.expectation.then === 'no_new_chat' && check.verdict === 'fail')
      .map(check => ({ kind: 'extra_chat' as Severe, caseId: check.caseId, when: '', text: check.actual }))]
  return { messages: { ...whole(confirmed), flaky: confirmed.filter(message => message.stability && message.stability.right > 0
      && message.stability.right < message.stability.of).length, drafts: messages.filter(message => message.status === 'draft').length,
    unlabeled: messages.filter(message => message.status === 'unlabeled').length }, fields, categories, confusion, severe,
    checks: { pass: checks.filter(check => check.verdict === 'pass').length, fail: checks.filter(check => check.verdict === 'fail').length,
      pending: checks.filter(check => check.verdict === 'pending').length }, extraChats }
}
export type Report = ReturnType<typeof report>

/**
 * Draft labels for the messages a case has no label for, from what a replay of it did: a person confirms or corrects each.
 * Work names follow the names confirmed labels already give the same work, else the work's title.
 */
export function draftLabels(kase: EvalCase, outcome: Pick<ReplayOutcome, 'events' | 'works'>): Label[] {
  const found = actuals(kase, outcome)
  const labeled = new Set(kase.labels.map(label => label.when))
  const messages = kase.signals.filter((item): item is DingTalkSignal => item.kind === 'dingtalk' && !isOwnNotice(item.text))
  const names = new Map<string, string>()
  for (const message of messages) {
    const label = kase.labels.find(item => item.when === beijingSecond(message.at))
    const work = found.get(message.messageId)?.work
    if (label?.work && work && !names.has(work)) names.set(work, label.work)
  }
  return messages.flatMap(message => {
    const when = beijingSecond(message.at)
    if (labeled.has(when)) return []
    labeled.add(when)
    const actual = found.get(message.messageId)!
    const work = actual.work ? names.get(actual.work) ?? (actual.workTitle ?? actual.work).slice(0, 16) : undefined
    if (actual.work && work && !names.has(actual.work)) names.set(actual.work, work)
    const label: Label = { when, action: actual.action, ...(work ? { work } : {}), delivered: actual.delivered,
      step: actual.step ? 'allowed' : 'none', status: 'draft' }
    const category = guessCategory(message, label, kase.operator.selfChat)
    return [{ ...label, ...(category ? { category } : {}) }]
  })
}
