/**
 * Work: every Ticket and every matter in one list grouped by whom it waits on, a step counting down with its hold, and one
 * piece of work's course (messages and what DSH did with them, follow-up judgments, steps, reports and Codex turns).
 * A Ticket's page keeps its existing details below the course; a matter has a page of its own.
 */
import { useState } from 'react'
import { WORK_GROUPS, type ApiResponse, type WorkGroup } from '../app/api.ts'
import { ApiError, usePoll, type StateView } from './api.ts'
import { Button, Pill, Tag } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { TicketLine } from './rows.tsx'
import { actorName, valueLabel } from './text.ts'
import { TicketPage } from './ticket.tsx'
import { ClampText, ConfirmButton, Hint, LabelValue, LoadMore, LoadState, PageHead, Section, StageMark, StatusHead, When } from './widgets.tsx'

type Row = ApiResponse<'GET works'>['items'][number]
type Detail = ApiResponse<'GET works/:id'>
type Step = NonNullable<Row['step']>
type Event = Detail['events'][number]

/** The step counting down, with how long is left and its hold. */
export function StepLine({ workId, step, onHeld }: { workId: string; step: Step; onHeld: () => Promise<unknown> }) {
  const { t, call } = usePanel()
  const hold = useAction(() => call('POST mate/steps/hold', { body: { workId, stepId: step.id } }), { reload: onHeld })
  const left = Math.max(0, Math.round((Date.parse(step.dueAt) - Date.now()) / 1000))
  return <div className="dt-banner dt-work-step">
    <span className="dt-banner-label">{t('work.stepLead', { minutes: Math.floor(left / 60), seconds: String(left % 60).padStart(2, '0') })}</span>{' '}
    {step.quote}{t('work.stepThen', { step: step.text })}{step.chat ? t('work.stepIn', { chat: step.chat }) : ''}{' '}
    <Button variant="primary" size="sm" disabled={hold.busy} onClick={() => { void hold.run() }}>{t('work.hold')}</Button>
  </div>
}

function MatterLine({ row, onChanged }: { row: Extract<Row, { kind: 'matter' }>; onChanged: () => Promise<void> }) {
  const { t, navigate } = usePanel()
  const state = row.group === 'you' ? 'warning' : row.group === 'done' ? 'idle' : row.group === 'watch' ? 'ongoing' : 'idle'
  return <li className="dt-row dt-link dt-ticket">
    <div className="dt-ticket-stage"><StageMark state={state} icon={row.group === 'done' ? 'stop' : 'clock'} label={t(`work.matter.${row.group}`)} /></div>
    <div className="dt-ticket-body">
      <div className="dt-row-title"><button type="button" className="dt-open" onClick={() => navigate({ page: 'execution', id: row.id })}>{row.title}</button></div>
      <div className="dt-row-meta dt-ticket-meta">
        <Tag tone="quiet">{t('work.matterKind')}</Tag>
        {row.chats.map(chat => <span key={chat}>{t('work.chat', { chat })}</span>)}
        <span className="dt-ticket-note" title={row.next}>{row.next || t('empty')}</span>
        <When at={row.at} />
      </div>
      {row.step && <StepLine workId={row.id} step={row.step} onHeld={onChanged} />}
    </div>
  </li>
}

export function WorksStatus({ group, state, reload }: { group: WorkGroup; state: StateView; reload: () => Promise<void> }) {
  const { t, call, navigate } = usePanel()
  const [limit, setLimit] = useState(30)
  const { data, error, reload: reloadWorks } = usePoll(() => call('GET works', { query: { group, limit } }), [group, limit])
  const { paused, load: { maxWorkers } } = state
  const pause = async () => { await call('POST executor/pause', { body: { paused: !paused } }); await reload() }
  const status = state.setup.problem ? { tone: 'warning', label: t('executorWaitingSetup') } : paused ? { tone: 'warning', label: t('processingPaused') }
    : { tone: 'ongoing', label: t('executorRunning') }
  const action = paused ? 'resumeProcessing' : 'pauseProcessing'
  return <>
    <StatusHead hint={t('work.intro')} settings="execution" />
    <div className="dt-row-meta dt-status-line">
      <span className="dt-status-text" data-state={status.tone}>{status.label}</span>
      {!state.setup.problem && <>
        <LabelValue label={t('executingLabel')} value={`${state.load.running} / ${maxWorkers}`} /><LabelValue label={t('queuedLabel')} value={state.load.queued} />
      </>}
      <ConfirmButton variant="outline" icon={paused ? 'play' : 'pause'} label={t(action)} title={t(action)}
        message={t(paused ? 'resumeProcessingConfirm' : 'pauseProcessingConfirm')} onConfirm={pause} />
    </div>
    <div className="dt-filters">
      {WORK_GROUPS.map(value => <Pill key={value} active={group === value} onClick={() => { setLimit(30)
        navigate({ page: 'execution', query: value === 'active' ? {} : { filter: value } }, true) }}>
        {t(`work.group.${value}`)}{data ? ` ${data.counts[value]}` : ''}</Pill>)}
    </div>
    <LoadState error={error} loading={!data} />
    {data && (data.items.length ? <ul className="dt-list">{data.items.map(row => row.kind === 'ticket'
      ? <TicketWorkLine key={row.id} row={row} onChanged={reloadWorks} />
      : <MatterLine key={row.id} row={row} onChanged={reloadWorks} />)}</ul> : <Hint>{t('none')}</Hint>)}
    {data?.next_offset != null && <LoadMore onMore={() => setLimit(limit + 30)} />}
  </>
}

function TicketWorkLine({ row, onChanged }: { row: Extract<Row, { kind: 'ticket' }>; onChanged: () => Promise<void> }) {
  return <>
    {row.ticket.stage === 'person' ? <TicketLine ticket={row.ticket} question onChanged={onChanged} /> : <TicketLine ticket={row.ticket} />}
    {row.step && <li className="dt-row dt-work-step-row"><StepLine workId={row.id} step={row.step} onHeld={onChanged} /></li>}
  </>
}

function EventLine({ event }: { event: Event }) {
  const { t } = usePanel()
  const time = <span className="dt-mono"><When at={event.at} /></span>
  switch (event.kind) {
    case 'message': return <li className="dt-event">
      <div className="dt-event-foot">{time}<strong className="dt-event-actor">{event.operator ? t('replay.you') : event.senderName ?? actorName(t, event.actor)}</strong></div>
      <ClampText text={event.text || t('empty')} />
      {event.intake && <div className="dt-work-dsh">
        <Tag tone="outline">{t('work.dsh')}</Tag>
        {event.intake.decision && <span>{t(event.intake.decision === 'filed' ? 'work.filed' : `decision.${event.intake.decision}`)}</span>}
        {event.intake.via && <span>{t('work.placed', { via: t(`work.via.${event.intake.via}`) })}</span>}
        {event.intake.reason && <span className="dt-hint-inline">{event.intake.reason}</span>}
      </div>}
    </li>
    case 'turn': return <li className="dt-event dt-event-quiet">
      <div className="dt-event-foot">{time}<Tag tone="quiet">{t('work.chat', { chat: event.chat })}</Tag>
        <strong className="dt-event-actor">{t(event.by === 'operator' ? 'replay.byOperator' : 'replay.byDsh')}</strong>
        {event.status === 'running' && <Tag tone="info">{t('work.running')}</Tag>}</div>
      {event.asked && <ClampText text={event.asked} />}
      {event.replied && <div className="dt-replay-reply"><ClampText text={event.replied} /></div>}
    </li>
    case 'followup': return <li className="dt-event">
      <div className="dt-event-foot">{time}<Tag tone={event.decision === 'record' ? 'quiet' : 'info'}>{t('work.dsh')} · {t(`work.followup.${event.decision}`)}</Tag></div>
      {event.step && <div className="dt-event-text">{event.step}</div>}
      {event.reason && <div className="dt-replay-why">{event.reason}</div>}
    </li>
    case 'step': return <li className="dt-event">
      <div className="dt-event-foot">{time}<Tag tone={event.state === 'announced' ? 'warning' : 'quiet'}>{t('work.dsh')} · {t('work.stepKind')}</Tag>
        <span>{t(`work.stepState.${event.state}`)}</span>{event.why && <span className="dt-hint-inline">{event.why}</span>}</div>
      <div className="dt-event-text">{event.text}</div>
    </li>
    case 'report': return <li className="dt-event">
      <div className="dt-event-foot">{time}<Tag tone="outline">{t('work.report', { state: valueLabel(t, 'report', event.state) })}</Tag></div>
      <ClampText text={event.summary} />
    </li>
  }
}

function Course({ events }: { events: Event[] }) {
  const { t } = usePanel()
  return <Section title={t('work.course')} count={events.length} hint={t('work.courseHint')}>
    {events.length ? <ol className="dt-timeline">{events.map((event, index) => <EventLine key={index} event={event} />)}</ol> : <Hint>{t('none')}</Hint>}
  </Section>
}

function MatterPage({ detail, reload }: { detail: Detail; reload: () => Promise<void> }) {
  const { t, call, back } = usePanel()
  const matter = detail.matter!
  const dismiss = async () => { await call('POST mate/matters/dismiss', { body: { items: [{ id: detail.id, at: matter.at }] } }); back() }
  return <>
    <PageHead title={detail.title}>
      {detail.group !== 'done' && <ConfirmButton variant="outline" label={t('work.dismiss')} title={t('work.dismiss')}
        message={t('work.dismissConfirm', { title: detail.title })} onConfirm={dismiss} />}
    </PageHead>
    <div className="dt-row-meta dt-status-line">
      <Tag tone="quiet">{t('work.matterKind')}</Tag><span>{t(`work.matter.${detail.group}`)}</span>
      <LabelValue label={t('ticketUpdatedLabel')} value={<When at={matter.at} />} />
    </div>
    {detail.step && <StepLine workId={detail.id} step={detail.step} onHeld={reload} />}
    <Section title={t('work.state')}>
      <dl className="dt-kv">
        <dt>{t('work.progress')}</dt><dd>{matter.progress || t('empty')}</dd>
        <dt>{t('work.next')}</dt><dd>{matter.next || t('empty')}</dd>
        {matter.background && <><dt>{t('work.background')}</dt><dd>{matter.background}</dd></>}
        <dt>{t('work.chats')}</dt><dd>{detail.chats.length ? detail.chats.map(chat => <div key={chat.threadId}>{chat.title}
          <span className="dt-hint-inline"> · {t(chat.owner === 'dsh' ? 'work.chatDsh' : 'work.chatOperator')} · <span className="dt-mono">{chat.threadId.slice(0, 8)}</span></span></div>)
          : t('work.noChat')}</dd>
      </dl>
    </Section>
    <Course events={detail.events} />
  </>
}

/** One piece of work: a Ticket's page with its course on top, or a matter's page. */
export function WorkPage({ id }: { id: string }) {
  const { t, call } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET works/:id', { id }), [id])
  if (!data) return error instanceof ApiError && error.missing ? <><PageHead title={t('term.ticket')} /><Hint>{t('work.notFound')}</Hint></>
    : <><PageHead title={t('tab.execution')} /><LoadState error={error} loading={!error} /></>
  if (data.kind === 'matter') return <MatterPage detail={data} reload={reload} />
  return <TicketPage id={id}>
    {data.step && <StepLine workId={id} step={data.step} onHeld={reload} />}
    <Course events={data.events} />
  </TicketPage>
}

