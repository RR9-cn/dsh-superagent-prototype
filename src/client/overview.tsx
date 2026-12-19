/** Home page: steps about to run, work waiting on the operator, problems while they exist, and one line of counts. */
import type { ReactNode } from 'react'
import { usePoll, type Problem } from './api.ts'
import { Button, Icon } from './controls.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { setupPage, settingsRoute, type Route } from './route.ts'
import { TicketLine } from './rows.tsx'
import { healthText, localized, reasonLabel, valueLabel, readableMarkers } from './text.ts'
import { CheckSetupButton, ConfirmButton, Hint, LoadState, Section, SetupMessage } from './widgets.tsx'
import { CodexRelaySection } from './connections.tsx'
import { StepLine, Dashboard } from './works.tsx'
import { DingTalkListenerSection } from './dingtalk.tsx'

function ProblemLine({ problem, onChanged }: { problem: Problem; onChanged: () => Promise<void> }) {
  const { t, call, navigate } = usePanel()
  const post = useAction((request: () => Promise<unknown>) => request(), { reload: onChanged })
  const row = (title: string, detail: ReactNode, route: Route | undefined, hint?: string, actions?: ReactNode) => <li
    className="dt-row dt-link dt-att dt-att-error">
    <div className="dt-row-main">
      <div className="dt-att-what">{route ? <button type="button" className="dt-open dt-open-wrap"
        onClick={() => navigate(route)}>{title}</button> : title}</div>
      {detail}{hint && <Hint>{hint}</Hint>}{actions && <div className="dt-row-meta dt-row-buttons">{actions}</div>}
    </div>
  </li>
  const go = (label: string, route: Route) => <Button variant="outline" size="sm" icon={<Icon name="settings"
    size={14} />} onClick={() => navigate(route)}>{label}</Button>
  const raw = (text: string | undefined) => text && <p className="dt-error dt-clamp dt-mono">{text}</p>
  const worded = (text: string) => <p className="dt-error">{text}</p>
  switch (problem.kind) {
    // A failed Feishu bot check pauses only the Feishu Source; other setup problems halt the entire service.
    case 'setup': return row(t(problem.place === 'feishu' ? 'problemSetupFeishu' : 'problemSetup'), <p className="dt-error"><SetupMessage
      problem={problem} /></p>,
      setupPage(problem.place), t(`problemSetupFix.${problem.place}`), <CheckSetupButton />)
    case 'no-source': return row(t('problemNoSource'), undefined, settingsRoute('source'), undefined, go(t('actionOpenSources'),
      settingsRoute('source')))
    case 'no-allowed': return row(t('problemNoAllowed'), undefined, settingsRoute('eval'), undefined, go(t('actionAddAllowed'),
      settingsRoute('eval')))
    case 'executor-paused': return row(t('problemPaused'), undefined, { page: 'execution' }, undefined,
      <ConfirmButton variant="outline" icon="play" label={t('resumeProcessing')} title={t('resumeProcessing')}
        message={t('resumeProcessingConfirm')}
        onConfirm={async () => { await call('POST executor/pause', { body: { paused: false } }); await onChanged() }} />)
    case 'runtime-error': return row(t('problemRuntime', { name: valueLabel(t, 'health', problem.name) }), raw(problem.detail), undefined)
    case 'source-error': {
      const health = problem.source.health
      return row(t('sourceError', { source: localized(t, problem.source.title) }), health.code ? worded(healthText(t, health))
        : raw(health.detail), { page: 'source' }, t('sourceErrorHint'))
    }
    case 'eval-overdue': return row(t('problemEvalOverdue', { thread: readableMarkers(t, problem.thread.title) }), undefined, { page: 'trigger',
      id: problem.thread.key })
    case 'eval-unavailable': return row(t('problemEvalUnavailable', { thread: readableMarkers(t, problem.thread.title) }), raw(reasonLabel(t,
      problem.reason)),
      { page: 'trigger', id: problem.thread.key, query: { trigger: problem.triggerId } }, undefined, <>
        <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} disabled={post.busy}
          onClick={() => { void post.run(() => call('POST triggers/:id/requeue', { id: problem.triggerId })) }}>{t('requeue')}</Button>
        <Button variant="outline" size="sm" icon={<Icon name="dismiss" size={14} />} disabled={post.busy}
          onClick={() => { void post.run(() => call('POST decisions/:id/dismiss', { id: problem.decisionId })) }}>{t('dismiss')}</Button>
      </>)
    case 'outgoing': return row(t('problemReply', { source: valueLabel(t, 'source', problem.outgoing.channel.source),
      attempts: problem.outgoing.attempts }),
      raw(problem.outgoing.error), undefined)
  }
}

/** The latest replay when it cannot ship, as a banner linking to its result. */
function ReplayBanner() {
  const { t, call, navigate } = usePanel()
  // Replay evaluation exists only with direct Codex execution; without it the request fails and nothing shows.
  const { data } = usePoll(() => call('GET evals').catch(() => undefined), [], 60_000)
  const latest = data?.runs[0]
  if (!latest || latest.status !== 'done' || latest.releasable) return null
  return <p className="dt-banner dt-danger">{t('home.replayFailed', { code: latest.code, count: latest.severe + latest.checks.fail })}{' '}
    <button type="button" className="dt-textlink" onClick={() => navigate({ page: 'replay', query: { run: latest.id } })}>{t('replay.openRun')}</button></p>
}

/**
 * Home answers one question, whether anything needs the operator now: steps about to run, which they can hold, and work
 * waiting on them. System problems show only while they exist; everything else is one line of counts linking to its page.
 */
export function OverviewPage() {
  const { t, call, navigate } = usePanel()
  const { setup } = usePanelData()
  const { data, error, reload } = usePoll(() => call('GET overview'), [])
  const { data: works, error:worksError, reload: reloadWorks } = usePoll(() => call('GET works', { query: { group: 'active', limit: 100,feed:'1' } }), [])
  if (!data) return <LoadState error={error} loading />
  const steps = (works?.items ?? []).filter(row => row.step)
  const counts = works?.counts
  const stat = (label: string, value: ReactNode, route?: Route) => <span className="dt-stat">
    <span className="dt-stat-label">{label}</span>
    {route ? <button type="button" className="dt-textlink dt-stat-value" onClick={() => navigate(route)}>{value}</button> : <span
      className="dt-stat-value">{value}</span>}
  </span>
  const link = (label: string, route: Route) => <button type="button" className="dt-textlink dt-more-link" onClick={() => navigate(route)}>{label}</button>
  return <>
    {error && <LoadState error={error} loading={false} />}
    <DingTalkListenerSection />
    <CodexRelaySection />
    <ReplayBanner />
    {data.problems.length > 0 && <Section title={t('problems')} count={data.problems.length}>
      <ul className="dt-list dt-cards">{data.problems.map((problem, index) => <ProblemLine key={index} problem={problem}
        onChanged={reload} />)}</ul>
    </Section>}
    {worksError && <LoadState loading={false} error={worksError}/>}
    {!works ? null : works.version===1 ? <Dashboard works={works} reload={reloadWorks}/> : <>
    {steps.length > 0 && <Section title={t('home.now')} count={steps.length} hint={t('home.nowHint')}>
      <ul className="dt-list dt-cards">{steps.map(row => <li key={row.id} className="dt-row dt-link">
        <div className="dt-row-main">
          <button type="button" className="dt-open dt-open-wrap" onClick={() => navigate({ page: 'execution', id: row.id })}>
            {row.kind === 'ticket' ? row.ticket.title : row.title}</button>
          <StepLine workId={row.id} step={row.step!} onHeld={reloadWorks} />
        </div>
      </li>)}</ul>
    </Section>}
    <Section title={t('pendingTickets')} count={data.person.length}>
      {data.person.length ? <ul className="dt-list dt-cards">{data.person.map(ticket => <TicketLine key={ticket.id} ticket={ticket} question
        onChanged={reload} />)}</ul>
        : <Hint>{t('needsYouNone')}</Hint>}
    </Section>
    <Section title={t('home.rest')} action={<>{link(t('home.allWork'), { page: 'execution' })} {link(t('home.allMessages'), { page: 'messages' })}</>}>
      {/* Pauses surface in `problems` above, so the counts render the same in both states; while setup waits, nothing runs. */}
      <div className="dt-stats">
        {counts && <>
          {stat(t('work.group.working'), counts.working, { page: 'execution', query: { filter: 'working' } })}
          {stat(t('work.group.waiting'), counts.waiting, { page: 'execution', query: { filter: 'waiting' } })}
          {stat(t('work.group.watch'), counts.watch, { page: 'execution', query: { filter: 'watch' } })}
        </>}
        {setup?.problem ? stat(t('term.executor'), t('executorWaitingSetup'))
          : <>{stat(t('executingLabel'), `${data.executor.running} / ${data.executor.maxWorkers}`)}{stat(t('queuedLabel'), data.executor.queued)}</>}
      </div>
      <div className="dt-stats">
        <span className="dt-stat"><span className="dt-stat-label">{t('lastDay')}</span></span>
        {stat(t('flowReceivedLabel'), data.flow.received)}
        {stat(t('flowFilteredLabel'), data.flow.filtered, data.flow.filtered ? { page: 'source' } : undefined)}
        {stat(t('flowJudgedLabel'), data.flow.judged)}
        {stat(t('flowAcceptedLabel'), data.flow.accepted, { page: 'eval', query: { window: '24h' } })}
        {data.flow.dropped > 0 && stat(t('flowDroppedLabel'), data.flow.dropped, { page: 'source' })}
      </div>
    </Section></>}
  </>
}
