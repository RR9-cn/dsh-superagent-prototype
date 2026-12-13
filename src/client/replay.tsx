/**
 * Replay evaluation: the evaluation set with each case's latest score, starting a replay, a run's report (severe errors,
 * each result's accuracy per kind of message, the action confusion matrix, and what changed since the run before), and one
 * case's timeline with each message's label next to what the system did with it.
 */
import { useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { usePoll } from './api.ts'
import { Button, Icon, Input, SegmentedControl, Tag, type TagTone } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { ClampText, Hint, LabelValue, LoadState, PageHead, Section, When } from './widgets.tsx'

type Overview = ApiResponse<'GET evals'>
type RunCard = Overview['runs'][number]
type Run = ApiResponse<'GET evals/runs/:id'>
type CasePage = ApiResponse<'GET evals/cases/:id'>
type Kase = CasePage['case']
type Label = Kase['labels'][number]
type Check = Kase['checks'][number]
type Score = NonNullable<Run['cases'][string]['score']>
type Scored = Score['messages'][number]
type Judged = Score['checks'][number]
type Signal = Kase['signals'][number]

const BEIJING = 8 * 3_600_000
const second = (at: string) => new Date(Date.parse(at) + BEIJING).toISOString().slice(11, 19)
const day = (at: string) => new Date(Date.parse(at) + BEIJING).toISOString().slice(5, 10)
const FIELDS = ['action', 'work', 'delivered', 'step', 'sent', 'done'] as const
const ACTIONS = ['ticket', 'matter', 'existing', 'none', 'manual'] as const
const CATEGORIES = ['request', 'followup', 'operator_out', 'self', 'bot', 'chatter', 'unclear'] as const
const percent = ({ pass, total }: { pass: number; total: number }) => total ? `${Math.round(pass * 100 / total)}%` : '—'
/** A message wholly right: every field its label names passed. */
const right = (message: Scored) => Object.values(message.fields).every(value => value === 'pass')

function Ratio({ value, tone }: { value: { pass: number; total: number }; tone?: TagTone }) {
  return <Tag tone={tone ?? (value.pass === value.total ? 'success' : 'warning')}>{value.pass}/{value.total}</Tag>
}

/** Whether the run can ship, its message score and what blocks it. */
function Verdict({ run }: { run: RunCard }) {
  const { t } = usePanel()
  const blocked = run.severe + run.checks.fail
  const text = run.status === 'running' ? t('replay.runStatus.running') : run.status === 'stopped' ? t('replay.runStatus.stopped')
    : run.releasable ? t('replay.releasable') : t('replay.blocked', { severe: run.severe, checks: run.checks.fail })
  return <p className={run.status === 'done' && !run.releasable && blocked ? 'dt-banner dt-danger' : 'dt-banner'}>
    <span className="dt-banner-label">{text}</span>{' '}
    {run.status === 'done' && <>{t('replay.messagesRight')} <Ratio value={run.messages} />{' '}</>}
    {run.messages.flaky > 0 && <Tag tone="warning">{t('replay.flaky', { count: run.messages.flaky })}</Tag>}{' '}
    {run.messages.drafts > 0 && <Tag tone="warning">{t('replay.drafts', { count: run.messages.drafts })}</Tag>}{' '}
    <span className="dt-hint-inline">{t('replay.runMeta', { code: run.code, model: run.model, calls: run.calls })} · <When at={run.at} /></span>
  </p>
}

/** The evaluation set, its latest replay and the history of replays. */
function ReplayHome() {
  const { t, call, navigate } = usePanel()
  const [running, setRunning] = useState(false)
  const [repeat, setRepeat] = useState<'1' | '2' | '3'>('2')
  const { data, error, reload } = usePoll(() => call('GET evals'), [running], running ? 3000 : 10_000)
  if (data && !!data.running !== running) setRunning(!!data.running)
  const start = useAction(() => call('POST evals/runs', { body: { repeat: Number(repeat) } }), { reload })
  const stop = useAction(() => call('POST evals/runs/stop'), { reload })
  const latest = data?.runs[0]
  return <>
    <div className="dt-status-head">
      <h2 className="dt-status-title">{t('replay.title')}</h2>
      <span className="dt-actions">
        {data?.running ? <Button variant="outline" size="sm" icon={<Icon name="stop" size={14} />} disabled={stop.busy}
          onClick={() => { void stop.run() }}>{t('replay.stop')}</Button>
          : <><SegmentedControl className="dt-replay-repeat" label={t('replay.repeat')} value={repeat} onChange={setRepeat}
            options={(['1', '2', '3'] as const).map(value => ({ value, label: t('replay.repeatTimes', { count: value }) }))} />
            <Button variant="primary" size="sm" icon={<Icon name="play" size={14} />} disabled={start.busy || !data?.cases.length}
              onClick={() => { void start.run() }}>{t('replay.runAll')}</Button></>}
      </span>
    </div>
    <Hint>{t('replay.intro')}</Hint>
    <LoadState error={error} loading={!data} />
    {latest && <><Verdict run={latest} />
      <button type="button" className="dt-textlink" onClick={() => navigate({ page: 'replay', query: { run: latest.id } })}>{t('replay.openRun')}</button></>}
    {data && <Section title={t('replay.cases')} count={data.cases.length}>
      {data.cases.length ? <ul className="dt-list">{data.cases.map(kase => {
        const result = latest?.cases[kase.id]
        return <li key={kase.id} className="dt-row dt-link">
          <div className="dt-row-main">
            <div className="dt-row-title"><button type="button" className="dt-open" onClick={() => navigate({ page: 'replay', id: kase.id })}>{kase.title}</button></div>
            <div className="dt-row-meta">
              <span className="dt-mono">{kase.from} – {kase.to.slice(-8)}</span>
              <span>{t('replay.caseLabels', { messages: kase.messages, confirmed: kase.confirmed })}</span>
              {kase.drafts + kase.unlabeled > 0 && <Tag tone="warning">{t('replay.toLabel', { count: kase.drafts + kase.unlabeled })}</Tag>}
              {!!result?.total && <Ratio value={{ pass: result.pass!, total: result.total }} />}
              {!!result?.severe && <Tag tone="danger">{t('replay.severeCount', { count: result.severe })}</Tag>}
              {!!result?.checksFailed && <Tag tone="danger">{t('replay.checksFailed', { count: result.checksFailed })}</Tag>}
              {result && result.status !== 'done' && <Tag tone={result.status === 'failed' ? 'danger' : 'quiet'}>{t(`replay.caseStatus.${result.status}`)}</Tag>}
            </div>
          </div>
        </li>
      })}</ul> : <Hint>{t('replay.noCases')}</Hint>}
    </Section>}
    {data && data.runs.length > 0 && <Section title={t('replay.history')} count={data.runs.length}>
      <ul className="dt-list">{data.runs.map(run => <li key={run.id} className="dt-row dt-link">
        <div className="dt-row-main">
          <div className="dt-row-title"><button type="button" className="dt-open" onClick={() => navigate({ page: 'replay', query: { run: run.id } })}><When at={run.at} /></button></div>
          <div className="dt-row-meta">
            {run.status === 'done' ? <>{t('replay.messagesRight')} <Ratio value={run.messages} />
              {run.severe > 0 && <Tag tone="danger">{t('replay.severeCount', { count: run.severe })}</Tag>}</>
              : <Tag tone="quiet">{t(`replay.runStatus.${run.status}`)}</Tag>}
            <LabelValue label={t('replay.code')} value={<span className="dt-mono">{run.code}</span>} />
            <span>{run.model}</span><span>{t('replay.calls', { count: run.calls })}</span>
          </div>
        </div>
      </li>)}</ul>
    </Section>}
  </>
}

/** What a label expects, field by field, in words. */
function expected(t: ReturnType<typeof usePanel>['t'], label: Label) {
  return [
    label.action && t(`replay.action.${label.action}`),
    label.work && t('replay.workName', { work: label.work }),
    label.delivered !== undefined && t(label.delivered ? 'replay.then.delivered' : 'replay.then.not_delivered'),
    label.step && t(`replay.stepRule.${label.step}`, { mentions: (label.mentions ?? []).join('、') }),
    label.sent === false && t('replay.then.not_sent'),
    label.done && t('replay.then.done'),
  ].filter(Boolean).join(' · ')
}
function actualText(t: ReturnType<typeof usePanel>['t'], actual: Scored['actual']) {
  return [t(`replay.action.${actual.action}`), actual.workTitle && t('replay.workName', { work: actual.workTitle }),
    actual.delivered && t('replay.then.delivered'), actual.step && t('replay.stepActual', { step: actual.step.text, end: actual.step.end }),
    actual.sent && t('replay.sentActual')].filter(Boolean).join(' · ')
}

/** One message's label against what the system did, with each field's verdict and the stage that decided. */
function MessageResult({ message }: { message: Scored }) {
  const { t } = usePanel()
  const failed = FIELDS.filter(field => message.fields[field] === 'fail')
  return <div className="dt-replay-expect" data-verdict={failed.length ? 'fail' : message.status === 'confirmed' ? 'pass' : undefined}>
    <div className="dt-replay-expect-head">
      {message.status === 'confirmed' ? <Tag tone={failed.length ? 'danger' : 'success'}>{t(failed.length ? 'replay.verdict.fail' : 'replay.verdict.pass')}</Tag>
        : <Tag tone="warning">{t(message.status === 'draft' ? 'replay.draft' : 'replay.unlabeled')}</Tag>}
      {message.category && <Tag tone="outline">{t(`replay.category.${message.category}`)}</Tag>}
      {message.label && <span>{t('replay.expected', { text: expected(t, message.label) || t('empty') })}</span>}
      {message.severe.map(kind => <Tag key={kind} tone="danger">{t(`replay.severe.${kind}`)}</Tag>)}
      {message.stability && <Tag tone={message.stability.right === message.stability.of ? 'quiet' : 'warning'}>{t('replay.stability', { right: message.stability.right, of: message.stability.of })}</Tag>}
    </div>
    <div className="dt-replay-actual">{message.attempt ? t('replay.actualAttempt', { attempt: message.attempt, actual: actualText(t, message.actual) })
      : t('replay.actual', { actual: actualText(t, message.actual) })}{failed.length > 0 && <> · {t('replay.failedFields',
      { fields: failed.map(field => t(`replay.field.${field}`)).join('、') })} · {t('replay.stage', { stage: message.actual.stage })}</>}</div>
    {message.label?.why && <div className="dt-replay-why">{message.label.why}</div>}
  </div>
}

function CheckLine({ check }: { check: Judged }) {
  const { t } = usePanel()
  const item = check.expectation
  return <li className="dt-replay-expect" data-verdict={check.verdict}>
    <div className="dt-replay-expect-head"><Tag tone={check.verdict === 'pass' ? 'success' : check.verdict === 'fail' ? 'danger' : 'warning'}>
      {t(`replay.verdict.${check.verdict}`)}</Tag>
      <span>{t(`replay.then.${item.then}`)}{item.then === 'work_count' ? ` ${item.equals ?? ''}` : ''}{item.by ? ` · ${t('replay.by', { time: item.by })}` : ''}</span></div>
    {check.verdict !== 'pass' && <div className="dt-replay-actual">{t('replay.actual', { actual: check.actual })}</div>}
    {item.why && <div className="dt-replay-why">{item.why}</div>}
  </li>
}

/** One run's report: severe errors, accuracy per result and kind of message, the action confusion matrix, then changes and failures. */
function RunResult({ id }: { id: string }) {
  const { t, call, navigate } = usePanel()
  const [running, setRunning] = useState(true)
  const { data: overview } = usePoll(() => call('GET evals'), [], 60_000)
  const { data: run, error } = usePoll(() => call('GET evals/runs/:id', { id }), [id, running], running ? 3000 : 600_000)
  if (run && (run.status === 'running') !== running) setRunning(run.status === 'running')
  const card = overview?.runs.find(item => item.id === id)
  const index = overview?.runs.findIndex(item => item.id === id) ?? -1
  const [chosen, choose] = useState<string>()
  const baselines = (overview?.runs ?? []).filter(item => item.id !== id && item.status === 'done')
  const priorId = chosen ?? (index >= 0 ? overview!.runs.slice(index + 1).find(item => item.status === 'done')?.id : undefined)
  const { data: prior } = usePoll(async () => priorId ? call('GET evals/runs/:id', { id: priorId }) : null, [priorId], 600_000)
  const titles = new Map(overview?.cases.map(kase => [kase.id, kase.title]))
  if (!run || !card) return <><PageHead title={t('replay.runTitle')} /><LoadState error={error} loading /></>
  const before = (caseId: string, message: Scored) => prior?.cases[caseId]?.score?.messages.find(item => item.messageId === message.messageId)
  const confirmed = Object.entries(run.cases).flatMap(([caseId, entry]) => (entry.score?.messages ?? []).filter(item => item.status === 'confirmed')
    .map(message => ({ caseId, message, previous: before(caseId, message) })))
  const worse = confirmed.filter(item => item.previous?.status === 'confirmed' && right(item.previous) && !right(item.message))
  const better = confirmed.filter(item => item.previous?.status === 'confirmed' && !right(item.previous) && right(item.message))
  const line = ({ caseId, message }: { caseId: string; message: Scored }) => <li key={`${caseId}:${message.messageId}`} className="dt-replay-message">
    <div className="dt-event-foot"><span className="dt-mono">{message.when}</span><strong className="dt-event-actor">{message.sender}</strong>
      <span className="dt-hint-inline">{titles.get(caseId) ?? caseId}</span></div>
    <div className="dt-event-text dt-message-text">{message.text}</div>
    <MessageResult message={message} />
  </li>
  return <>
    <PageHead title={t('replay.runTitle')} />
    <Verdict run={card} />
    {card.severe > 0 && <Section title={t('replay.severeTitle')} count={card.severe}>
      <ul className="dt-plain-list">{confirmed.filter(item => item.message.severe.length).map(line)}</ul>
    </Section>}
    <Section title={t('replay.fieldsTitle')} hint={t('replay.fieldsHint')}>
      <table className="dt-table dt-replay-table"><tbody>
        {FIELDS.filter(field => card.fields[field].total).map(field => <tr key={field}><td>{t(`replay.field.${field}`)}</td>
          <td><Ratio value={card.fields[field]} /></td><td>{percent(card.fields[field])}</td></tr>)}
      </tbody></table>
    </Section>
    <Section title={t('replay.categoriesTitle')} hint={t('replay.categoriesHint')}>
      <table className="dt-table dt-replay-table"><tbody>
        {Object.entries(card.categories).map(([category, value]) => <tr key={category}><td>{t(`replay.category.${category as 'request'}`)}</td>
          <td><Ratio value={value} /></td><td>{percent(value)}</td></tr>)}
      </tbody></table>
    </Section>
    <Section title={t('replay.confusionTitle')} hint={t('replay.confusionHint')}>
      <table className="dt-table dt-replay-table"><thead><tr><th>{t('replay.expectedActual')}</th>{ACTIONS.map(action => <th key={action}>{t(`replay.action.${action}`)}</th>)}</tr></thead>
        <tbody>{ACTIONS.filter(action => card.confusion[action]).map(action => <tr key={action}><td>{t(`replay.action.${action}`)}</td>
          {ACTIONS.map(other => <td key={other} data-diagonal={other === action || undefined}>{card.confusion[action]?.[other] ?? ''}</td>)}</tr>)}</tbody></table>
    </Section>
    {baselines.length > 0 && <div className="dt-row-meta"><span>{t('replay.baseline')}</span>
      <select className="dt-select dt-inline-select" aria-label={t('replay.baseline')} value={priorId ?? ''} onChange={event => choose(event.target.value)}>
        {baselines.map(item => <option key={item.id} value={item.id}>{new Date(item.at).toLocaleString()} · {item.code} · {item.messages.pass}/{item.messages.total}</option>)}
      </select></div>}
    {prior && <Section title={t('replay.changes')} hint={t('replay.changesHint')}>
      {worse.length || better.length ? <ul className="dt-plain-list">{worse.map(line)}{better.map(line)}</ul> : <Hint>{t('replay.noChanges')}</Hint>}
    </Section>}
    {Object.entries(run.cases).map(([caseId, entry]) => {
      const wrong = (entry.score?.messages ?? []).filter(message => message.status === 'confirmed' && !right(message))
      const checks = (entry.score?.checks ?? entry.judged).filter(check => check.verdict !== 'pass')
      return <Section key={caseId} title={titles.get(caseId) ?? caseId}
        action={<Button variant="ghost" size="sm" onClick={() => navigate({ page: 'replay', id: caseId })}>{t('replay.openCase')}</Button>}>
        {entry.error && <p className="dt-error">{entry.error}</p>}
        {wrong.length || checks.length ? <ul className="dt-plain-list">{checks.map(check => <CheckLine key={check.index} check={check} />)}
          {wrong.map(message => line({ caseId, message }))}</ul> : entry.status === 'done' && <Hint>{t('replay.allPassed')}</Hint>}
      </Section>
    })}
  </>
}

const pick = <V extends string>(values: readonly V[], value: string): V | undefined => values.find(item => item === value)
/** Edits one message's label: each result it names is scored; a result left as 「不评」 is not. */
function LabelEditor({ caseId, when, label, actual, names, onDone }: { caseId: string; when: string; label?: Label; actual?: Scored['actual']
  names: string[]; onDone: () => Promise<unknown> }) {
  const { t, call } = usePanel()
  const base: Partial<Label> = label ?? (actual ? { action: actual.action, delivered: actual.delivered, step: actual.step ? 'allowed' : 'none' } : {})
  const [value, setValue] = useState<Partial<Label>>(base)
  const [mentions, setMentions] = useState((base.mentions ?? []).join('、'))
  const edit = (next: Partial<Label>) => setValue({ ...value, ...next })
  const save = useAction((status: 'confirmed' | 'draft' | null) => call('POST evals/cases/:id/labels', { id: caseId, body: { when, label: status === null ? null : {
    ...Object.fromEntries(Object.entries(value).filter(([name, item]) => item !== undefined && item !== '' && name !== 'when' && name !== 'status')),
    ...(mentions.trim() && value.step && value.step !== 'none' ? { mentions: mentions.split(/[、,，\s]+/).filter(Boolean) } : { mentions: undefined }), status } } })
    .then(onDone))
  const select = (name: string, current: string, options: readonly string[], prefix: string, onChange: (next: string) => void) =>
    <label className="dt-replay-field"><span>{t(name as 'replay.field.action')}</span>
      <select className="dt-select" value={current} onChange={event => onChange(event.target.value)}>
        <option value="">{t('replay.unscored')}</option>
        {options.map(option => <option key={option} value={option}>{t(`${prefix}.${option}` as 'replay.action.ticket')}</option>)}
      </select></label>
  return <form className="dt-replay-editor" onSubmit={event => { event.preventDefault(); void save.run('confirmed') }}>
    <div className="dt-replay-fields">
      {select('replay.categoryLabel', value.category ?? '', CATEGORIES, 'replay.category', next => edit({ category: pick(CATEGORIES, next) }))}
      {select('replay.field.action', value.action ?? '', ACTIONS, 'replay.action', next => edit({ action: pick(ACTIONS, next) }))}
      <label className="dt-replay-field"><span>{t('replay.field.work')}</span>
        <Input list={`dt-works-${caseId}`} value={value.work ?? ''} placeholder={t('replay.workPlaceholder')} onChange={event => edit({ work: event.target.value || undefined })} />
        <datalist id={`dt-works-${caseId}`}>{names.map(name => <option key={name} value={name} />)}</datalist></label>
      {select('replay.field.delivered', value.delivered === undefined ? '' : value.delivered ? 'yes' : 'no', ['yes', 'no'], 'replay.deliveredOption',
        next => edit({ delivered: next === '' ? undefined : next === 'yes' }))}
      {select('replay.field.step', value.step ?? '', ['none', 'allowed', 'required'], 'replay.stepOption', next => edit({ step: pick(['none', 'allowed', 'required'] as const, next) }))}
      {value.step && value.step !== 'none' && <label className="dt-replay-field"><span>{t('replay.mentions')}</span>
        <Input value={mentions} placeholder={t('replay.mentionsPlaceholder')} onChange={event => setMentions(event.target.value)} /></label>}
      <label className="dt-replay-check"><input type="checkbox" checked={value.sent === false} onChange={event => edit({ sent: event.target.checked ? false : undefined })} />{t('replay.then.not_sent')}</label>
      <label className="dt-replay-check"><input type="checkbox" checked={!!value.done} onChange={event => edit({ done: event.target.checked || undefined })} />{t('replay.then.done')}</label>
    </div>
    <textarea className="dt-textarea" rows={2} value={value.why ?? ''} placeholder={t('replay.whyPlaceholder')} onChange={event => edit({ why: event.target.value || undefined })} />
    <div className="dt-actions">
      <Button type="submit" variant="primary" size="sm" disabled={save.busy}>{t('replay.saveConfirmed')}</Button>
      <Button variant="outline" size="sm" disabled={save.busy} onClick={() => { void save.run('draft') }}>{t('replay.saveDraft')}</Button>
      {label && <Button variant="ghost" size="sm" disabled={save.busy} onClick={() => { void save.run(null) }}>{t('replay.removeLabel')}</Button>}
      <Button variant="ghost" size="sm" onClick={() => { void onDone() }}>{t('cancel')}</Button>
    </div>
  </form>
}

function SignalItem({ signal, scored, caseId, label, names, onChanged }: { signal: Signal; scored?: Scored; caseId: string; label?: Label; names: string[]
  onChanged: () => Promise<unknown> }) {
  const [editing, setEditing] = useState(false)
  const { t } = usePanel()
  if (signal.kind === 'codex') {
    return <li className="dt-event dt-event-quiet dt-replay-turn">
      <div className="dt-event-foot"><span className="dt-mono">{day(signal.at)} {second(signal.at)}</span>
        <Tag tone="quiet">{t('replay.codexTurn', { chat: signal.threadId.slice(0, 8) })}</Tag>
        <strong className="dt-event-actor">{t(signal.by === 'operator' ? 'replay.byOperator' : 'replay.byDsh')}</strong></div>
      {signal.text && <ClampText text={signal.text} />}
      {signal.final && <div className="dt-replay-reply"><ClampText text={signal.final} /></div>}
    </li>
  }
  return <li className="dt-event">
    <div className="dt-event-foot"><span className="dt-mono">{day(signal.at)} {second(signal.at)}</span>
      <strong className="dt-event-actor">{signal.operator ? t('replay.you') : signal.sender}</strong>
      {!signal.seenLive && <Tag tone="warning" title={t('replay.missedHint')}>{t('replay.missed')}</Tag>}</div>
    <ClampText text={signal.text || `[${signal.messageType}]`} />
    {editing ? <LabelEditor caseId={caseId} when={second(signal.at)} {...label ? { label } : {}} {...scored ? { actual: scored.actual } : {}} names={names}
      onDone={async () => { await onChanged(); setEditing(false) }} />
      : <div className="dt-plain-list dt-replay-card">
        {scored ? <MessageResult message={scored} /> : label && <div className="dt-replay-expect"><div className="dt-replay-expect-head">
          <Tag tone={label.status === 'confirmed' ? 'outline' : 'warning'}>{t(label.status === 'confirmed' ? 'replay.confirmed' : 'replay.draft')}</Tag>
          <span>{t('replay.expected', { text: expected(t, label) || t('empty') })}</span></div></div>}
        <button type="button" className="dt-textlink" onClick={() => setEditing(true)}>{t(label ? 'replay.editLabel' : 'replay.addLabel')}</button>
      </div>}
  </li>
}

/** One case: its window, its checks, and the timeline with each message's label against what the system did. */
function CaseView({ id }: { id: string }) {
  const { t, call, navigate } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET evals/cases/:id', { id }), [id], 60_000)
  const start = useAction(async () => {
    const run = await call('POST evals/runs', { body: { cases: [id] } })
    navigate({ page: 'replay', query: { run: run.id } })
  })
  const draft = useAction(() => call('POST evals/cases/:id/draft', { id }), { reload })
  const confirm = useAction(() => call('POST evals/cases/:id/confirm', { id }), { reload })
  if (!data) return <><PageHead title={t('replay.caseTitle')} /><LoadState error={error} loading /></>
  const kase = data.case
  const score = data.latest?.cases[id]?.score
  const byMessage = new Map(score?.messages.map(message => [message.messageId, message]))
  const labels = new Map(kase.labels.map(label => [label.when, label]))
  const unlabeled = kase.signals.filter(signal => signal.kind === 'dingtalk' && !signal.text.startsWith('【SuperAgent】') && !labels.has(second(signal.at))).length
  const checks: Judged[] = score?.checks ?? kase.checks.map((expectation: Check, index: number) => ({ index, expectation, verdict: 'pending' as const, actual: '' }))
  const signals = [...kase.signals].sort((a, b) => a.at.localeCompare(b.at))
  const drafts = kase.labels.filter(label => label.status === 'draft').length
  const names = [...new Set(kase.labels.flatMap(label => label.work ? [label.work] : []))]
  return <>
    <PageHead title={kase.title}>
      {unlabeled > 0 && data.latest && <Button variant="outline" size="sm" disabled={draft.busy} onClick={() => { void draft.run() }}>{t('replay.draftAll', { count: unlabeled })}</Button>}
      {drafts > 0 && <Button variant="outline" size="sm" disabled={confirm.busy} onClick={() => { void confirm.run() }}>{t('replay.confirmAll', { count: drafts })}</Button>}
      <Button variant="outline" size="sm" icon={<Icon name="play" size={14} />} disabled={start.busy} onClick={() => { void start.run() }}>{t('replay.runCase')}</Button>
    </PageHead>
    <p className="dt-hint"><span className="dt-mono">{kase.from} – {kase.to}</span> · {t('replay.caseShape', { conversations: kase.conversations.length,
      chats: kase.codex.length })}{data.latest && <> · {t('replay.judgedBy')} <When at={data.latest.at} /></>}</p>
    {checks.length > 0 && <Section title={t('replay.checksTitle')}>
      <ul className="dt-plain-list">{checks.map(check => <CheckLine key={check.index} check={check} />)}</ul>
    </Section>}
    <Section title={t('replay.timeline')} count={signals.length}>
      <ol className="dt-timeline">{signals.map((signal, index) => <SignalItem key={index} signal={signal} caseId={id} names={names} onChanged={reload}
        {...(signal.kind === 'dingtalk' && byMessage.get(signal.messageId) ? { scored: byMessage.get(signal.messageId)! } : {})}
        {...(signal.kind === 'dingtalk' && labels.get(second(signal.at)) ? { label: labels.get(second(signal.at))! } : {})} />)}</ol>
    </Section>
  </>
}

export function ReplayPage({ id, run }: { id?: string | undefined; run?: string | undefined }) {
  if (id) return <CaseView key={id} id={id} />
  if (run) return <RunResult key={run} id={run} />
  return <ReplayHome />
}
