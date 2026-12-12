/**
 * Replay evaluation: the evaluation set with each case's latest result, starting a replay, a run's result with what changed
 * since the run before it, and one case's timeline of DingTalk messages and Codex turns with its expectations pinned on.
 */
import { useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { usePoll } from './api.ts'
import { Button, Icon, Tag, type TagTone } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { ClampText, Hint, LabelValue, LoadState, PageHead, Section, When } from './widgets.tsx'

type Overview = ApiResponse<'GET evals'>
type Run = ApiResponse<'GET evals/runs/:id'>
type CasePage = ApiResponse<'GET evals/cases/:id'>
type Kase = CasePage['case']
type Expectation = Kase['expect'][number]
type Judged = Run['cases'][string]['judged'][number]
type Verdict = Judged['verdict']
type Signal = Kase['signals'][number]

const BEIJING = 8 * 3_600_000
/** Beijing time of a signal, as the expectations name it. */
const second = (at: string) => new Date(Date.parse(at) + BEIJING).toISOString().slice(11, 19)
const day = (at: string) => new Date(Date.parse(at) + BEIJING).toISOString().slice(5, 10)
const TONE: Record<Verdict, TagTone> = { pass: 'success', fail: 'danger', pending: 'warning' }
/** One expectation across runs, by what it checks rather than its position, so an edited case still compares. */
const identity = (item: Expectation) => JSON.stringify([item.when ?? '', item.by ?? '', item.then, item.work ?? '', item.chat ?? '',
  item.equals ?? '', (item.mentions ?? []).join('|')])

function VerdictTag({ verdict }: { verdict: Verdict }) {
  const { t } = usePanel()
  return <Tag tone={TONE[verdict]}>{t(`replay.verdict.${verdict}`)}</Tag>
}

function Counts({ pass, fail, pending }: { pass: number; fail: number; pending: number }) {
  const { t } = usePanel()
  return <span className="dt-replay-counts">
    <Tag tone="success">{t('replay.countPass', { count: pass })}</Tag>
    {fail > 0 && <Tag tone="danger">{t('replay.countFail', { count: fail })}</Tag>}
    {pending > 0 && <Tag tone="warning">{t('replay.countPending', { count: pending })}</Tag>}
  </span>
}

/** What an expectation asks, in words: the message time, the check and the work it belongs to. */
function ExpectationText({ item, bare }: { item: Expectation; bare?: boolean | undefined }) {
  const { t } = usePanel()
  const subject = bare && !item.by ? '' : item.when ? t('replay.at', { time: item.when }) : item.by ? t('replay.by', { time: item.by }) : t('replay.wholeCase')
  const detail = item.then === 'work_count' ? ` ${item.equals ?? ''}` : item.mentions?.length ? `（${item.mentions.join('、')}）` : ''
  return <span>{subject && <><span className="dt-mono">{subject}</span> </>}{t(`replay.then.${item.then}`)}{detail}
    {item.work && <span className="dt-hint-inline"> · {item.work}</span>}</span>
}

/** One expectation with its verdict; `bare` leaves out the message time where the row already sits under that message. */
function ExpectationRow({ item, judged, previous, bare }: { item: Expectation; judged?: Judged; previous?: Verdict; bare?: boolean }) {
  const { t } = usePanel()
  const changed = judged && previous && previous !== judged.verdict
  return <li className="dt-replay-expect" data-verdict={judged?.verdict}>
    <div className="dt-replay-expect-head">
      {judged ? <VerdictTag verdict={judged.verdict} /> : <Tag tone="quiet">{t('replay.notRun')}</Tag>}
      <ExpectationText item={item} bare={bare} />
      {changed && <Tag tone={judged.verdict === 'fail' ? 'danger' : 'info'}>{t(judged.verdict === 'fail' ? 'replay.regressed' : 'replay.fixed')}</Tag>}
    </div>
    {item.why && <div className="dt-replay-why">{item.why}</div>}
    {item.confirm && <div className="dt-replay-why">{t('replay.question', { question: item.confirm })}</div>}
    {judged && judged.verdict !== 'pass' && <div className="dt-replay-actual">{t('replay.actual', { actual: judged.actual })}</div>}
  </li>
}

/** The evaluation set, its latest replay and the history of replays. */
function ReplayHome() {
  const { t, call, navigate } = usePanel()
  const [running, setRunning] = useState(false)
  const { data, error, reload } = usePoll(() => call('GET evals'), [running], running ? 3000 : 10_000)
  if (data && !!data.running !== running) setRunning(!!data.running)
  const start = useAction(() => call('POST evals/runs', { body: {} }), { reload })
  const stop = useAction(() => call('POST evals/runs/stop'), { reload })
  const latest = data?.runs[0]
  const previous = data?.runs.find(run => run !== latest && run.status === 'done')
  return <>
    <div className="dt-status-head">
      <h2 className="dt-status-title">{t('replay.title')}</h2>
      <span className="dt-actions">
        {data?.running ? <Button variant="outline" size="sm" icon={<Icon name="stop" size={14} />} disabled={stop.busy}
          onClick={() => { void stop.run() }}>{t('replay.stop')}</Button>
          : <Button variant="primary" size="sm" icon={<Icon name="play" size={14} />} disabled={start.busy || !data?.cases.length}
            onClick={() => { void start.run() }}>{t('replay.runAll')}</Button>}
      </span>
    </div>
    <Hint>{t('replay.intro')}</Hint>
    <LoadState error={error} loading={!data} />
    {latest && <LatestRun run={latest} total={data!.cases.length} onOpen={() => navigate({ page: 'replay', query: { run: latest.id } })} />}
    {data && <Section title={t('replay.cases')} count={data.cases.length}>
      {data.cases.length ? <ul className="dt-list">{data.cases.map(kase => {
        const result = latest?.cases[kase.id]
        const before = previous?.cases[kase.id]
        const worse = result && before && result.fail > before.fail
        return <li key={kase.id} className="dt-row dt-link">
          <div className="dt-row-main">
            <div className="dt-row-title"><button type="button" className="dt-open"
              onClick={() => navigate({ page: 'replay', id: kase.id })}>{kase.title}</button></div>
            <div className="dt-row-meta">
              <span className="dt-mono">{kase.from} – {kase.to.slice(-8)}</span>
              <span>{t('replay.caseSize', { messages: kase.messages, turns: kase.turns, expectations: kase.expectations })}</span>
              {result?.status === 'done' && <Counts {...result} />}
              {result && result.status !== 'done' && <Tag tone={result.status === 'failed' ? 'danger' : 'quiet'}>{t(`replay.caseStatus.${result.status}`)}</Tag>}
              {worse && <Tag tone="danger">{t('replay.worse', { count: result.fail - before.fail })}</Tag>}
            </div>
          </div>
        </li>
      })}</ul> : <Hint>{t('replay.noCases')}</Hint>}
    </Section>}
    {data && data.runs.length > 0 && <Section title={t('replay.history')} count={data.runs.length}>
      <ul className="dt-list">{data.runs.map(run => <li key={run.id} className="dt-row dt-link">
        <div className="dt-row-main">
          <div className="dt-row-title"><button type="button" className="dt-open"
            onClick={() => navigate({ page: 'replay', query: { run: run.id } })}><When at={run.at} /></button></div>
          <div className="dt-row-meta">
            {run.status === 'done' ? <Counts {...run} /> : <Tag tone="quiet">{t(`replay.runStatus.${run.status}`)}</Tag>}
            <LabelValue label={t('replay.code')} value={<span className="dt-mono">{run.code}</span>} />
            <span>{run.model}</span><span>{t('replay.calls', { count: run.calls })}</span>
          </div>
        </div>
      </li>)}</ul>
    </Section>}
  </>
}

function LatestRun({ run, total, onOpen }: { run: Overview['runs'][number]; total: number; onOpen: () => void }) {
  const { t } = usePanel()
  const done = Object.values(run.cases).filter(item => item.status === 'done' || item.status === 'failed').length
  const verdict = run.status === 'running' ? t('replay.progress', { done, total: Object.keys(run.cases).length || total })
    : run.status === 'stopped' ? t('replay.runStatus.stopped')
    : run.releasable ? t('replay.releasable') : t('replay.notReleasable', { count: run.fail + run.failedCases.length })
  return <p className={run.status === 'done' && !run.releasable ? 'dt-banner dt-danger' : 'dt-banner'}>
    <span className="dt-banner-label">{verdict}</span>{' '}
    {run.status === 'done' && <Counts {...run} />}{' '}
    <span className="dt-hint-inline">{t('replay.runMeta', { code: run.code, model: run.model, calls: run.calls })} · <When at={run.at} /></span>{' '}
    <button type="button" className="dt-textlink" onClick={onOpen}>{t('replay.openRun')}</button>
  </p>
}

/** One run: totals, what changed since the run before it, then each case's expectations that did not pass. */
function RunResult({ id }: { id: string }) {
  const { t, call, navigate } = usePanel()
  const [running, setRunning] = useState(true)
  const { data: overview } = usePoll(() => call('GET evals'), [], 60_000)
  const { data: run, error } = usePoll(() => call('GET evals/runs/:id', { id }), [id, running], running ? 3000 : 600_000)
  if (run && (run.status === 'running') !== running) setRunning(run.status === 'running')
  const index = overview?.runs.findIndex(item => item.id === id) ?? -1
  const priorId = index >= 0 ? overview!.runs.slice(index + 1).find(item => item.status === 'done')?.id : undefined
  const { data: prior } = usePoll(async () => priorId ? call('GET evals/runs/:id', { id: priorId }) : null, [priorId], 600_000)
  const titles = new Map(overview?.cases.map(kase => [kase.id, kase.title]))
  if (!run) return <><PageHead title={t('replay.runTitle')} /><LoadState error={error} loading /></>
  const before = (caseId: string, item: Expectation) => prior?.cases[caseId]?.judged.find(entry => identity(entry.expectation) === identity(item))?.verdict
  const all = Object.entries(run.cases).flatMap(([caseId, entry]) => entry.judged.map(judged => ({ caseId, judged, previous: before(caseId, judged.expectation) })))
  const regressed = all.filter(item => item.previous === 'pass' && item.judged.verdict === 'fail')
  const fixed = all.filter(item => item.previous === 'fail' && item.judged.verdict === 'pass')
  const totals = { pass: all.filter(item => item.judged.verdict === 'pass').length, fail: all.filter(item => item.judged.verdict === 'fail').length,
    pending: all.filter(item => item.judged.verdict === 'pending').length }
  const list = (items: typeof all) => <ul className="dt-plain-list">{items.map(item => <ExpectationRow key={`${item.caseId}:${item.judged.index}`}
    item={item.judged.expectation} judged={item.judged} {...item.previous ? { previous: item.previous } : {}} />)}</ul>
  return <>
    <PageHead title={t('replay.runTitle')} />
    <p className={run.status === 'done' && totals.fail ? 'dt-banner dt-danger' : 'dt-banner'}>
      <span className="dt-banner-label">{run.status === 'running' ? t('replay.runStatus.running') : run.status === 'stopped'
        ? t('replay.runStatus.stopped') : totals.fail ? t('replay.notReleasable', { count: totals.fail }) : t('replay.releasable')}</span>{' '}
      <Counts {...totals} />{' '}
      <span className="dt-hint-inline">{t('replay.runMeta', { code: run.code, model: run.model,
        calls: Object.values(run.cases).reduce((sum, entry) => sum + entry.calls, 0) })} · <When at={run.at} /></span>
    </p>
    {prior && <Section title={t('replay.changes')} hint={t('replay.changesHint')}>
      {regressed.length || fixed.length ? <>{list(regressed)}{list(fixed)}</> : <Hint>{t('replay.noChanges')}</Hint>}
    </Section>}
    {Object.entries(run.cases).map(([caseId, entry]) => {
      const open = entry.judged.filter(item => item.verdict !== 'pass')
      return <Section key={caseId} title={titles.get(caseId) ?? caseId}
        badge={entry.status === 'done' ? <Counts pass={entry.judged.length - open.length} fail={open.filter(item => item.verdict === 'fail').length}
          pending={open.filter(item => item.verdict === 'pending').length} /> : <Tag tone={entry.status === 'failed' ? 'danger' : 'quiet'}>
          {t(`replay.caseStatus.${entry.status}`)}</Tag>}
        action={<Button variant="ghost" size="sm" onClick={() => navigate({ page: 'replay', id: caseId })}>{t('replay.openCase')}</Button>}>
        {entry.error && <p className="dt-error">{entry.error}</p>}
        {open.length ? <ul className="dt-plain-list">{open.map(item => <ExpectationRow key={item.index} item={item.expectation} judged={item}
          {...(previous => previous ? { previous } : {})(before(caseId, item.expectation))} />)}</ul>
          : entry.status === 'done' && <Hint>{t('replay.allPassed')}</Hint>}
      </Section>
    })}
  </>
}

function SignalItem({ signal, pinned }: { signal: Signal; pinned: { item: Expectation; judged?: Judged }[] }) {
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
    {pinned.length > 0 && <ul className="dt-plain-list">{pinned.map(({ item, judged }, index) => <ExpectationRow key={index} item={item} bare
      {...judged ? { judged } : {}} />)}</ul>}
  </li>
}

/** One case: its window, expectations about the whole case, and the timeline with expectations on the messages they name. */
function CaseView({ id }: { id: string }) {
  const { t, call, navigate } = usePanel()
  const { data, error } = usePoll(() => call('GET evals/cases/:id', { id }), [id], 60_000)
  const start = useAction(async () => {
    const run = await call('POST evals/runs', { body: { cases: [id] } })
    navigate({ page: 'replay', query: { run: run.id } })
  })
  if (!data) return <><PageHead title={t('replay.caseTitle')} /><LoadState error={error} loading /></>
  const kase = data.case
  const judged = data.latest?.cases[id]?.judged ?? []
  const result = (item: Expectation) => judged.find(entry => identity(entry.expectation) === identity(item))
  const pin = (item: Expectation) => ({ item, ...(found => found ? { judged: found } : {})(result(item)) })
  const whole = kase.expect.filter(item => !item.when)
  const signals = [...kase.signals].sort((a, b) => a.at.localeCompare(b.at))
  const placed = new Set<Expectation>()
  return <>
    <PageHead title={kase.title}>
      <Button variant="outline" size="sm" icon={<Icon name="play" size={14} />} disabled={start.busy} onClick={() => { void start.run() }}>
        {t('replay.runCase')}</Button>
    </PageHead>
    <p className="dt-hint"><span className="dt-mono">{kase.from} – {kase.to}</span> · {t('replay.caseShape', { conversations: kase.conversations.length,
      chats: kase.codex.length })}{data.latest && <> · {t('replay.judgedBy')} <When at={data.latest.at} /></>}</p>
    {whole.length > 0 && <Section title={t('replay.wholeCase')}>
      <ul className="dt-plain-list">{whole.map((item, index) => <ExpectationRow key={index} bare {...pin(item)} />)}</ul>
    </Section>}
    <Section title={t('replay.timeline')} count={signals.length}>
      <ol className="dt-timeline">{signals.map((signal, index) => {
        const pinned = signal.kind === 'dingtalk' ? kase.expect.filter(item => item.when === second(signal.at) && !placed.has(item)) : []
        for (const item of pinned) placed.add(item)
        return <SignalItem key={index} signal={signal} pinned={pinned.map(pin)} />
      })}</ol>
    </Section>
  </>
}

export function ReplayPage({ id, run }: { id?: string | undefined; run?: string | undefined }) {
  if (id) return <CaseView key={id} id={id} />
  if (run) return <RunResult key={run} id={run} />
  return <ReplayHome />
}
