import { outcomeLabel } from './marks.ts'
/**
 * Work: every Ticket and every matter in one list grouped by whom it waits on, a step counting down with its hold, and one
 * piece of work's course (messages and what DSH did with them, follow-up judgments, steps, reports and Codex turns).
 * A Ticket's page keeps its existing details below the course; a matter has a page of its own.
 */
import { receiptLabel, workerLabel } from './worker-labels.ts'
import { useEffect, useState } from 'react'
import { WORK_GROUPS, type ApiResponse, type WorkGroup } from '../app/api.ts'
import { ApiError, usePoll, type StateView } from './api.ts'
import { Icon, Modal, Input, Button, Pill, Tag } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { TicketLine } from './rows.tsx'
import { actorName, valueLabel } from './text.ts'
import { TicketPage } from './ticket.tsx'
import {
  ExternalLink,
  ClampText,
  ConfirmButton,
  Hint,
  LabelValue,
  LoadMore,
  LoadState,
  PageHead,
  Section,
  SessionButton,
  StageMark,
  StatusHead,
  When,
} from './widgets.tsx'

type Row = ApiResponse<'GET works'>['items'][number]
type Detail = ApiResponse<'GET works/:id'>
type Step = NonNullable<Row['step']>
type Event = Detail['events'][number]

/** The step counting down, with how long is left and its hold. */
export function StepLine({ workId, step, onHeld }: { workId: string; step: Step; onHeld: () => Promise<unknown> }) {
  const { t, call } = usePanel()
  const hold = useAction(() => call('POST mate/steps/hold', { body: { workId, stepId: step.id } }), { reload: onHeld })
  const approve = useAction(() => call('POST mate/steps/approve', { body: { workId, stepId: step.id } }), { reload: onHeld })
  const [, tick] = useState(0)
  useEffect(() => {
    if (step.preference) return
    const timer = setInterval(() => tick((v) => v + 1), 1000)
    return () => clearInterval(timer)
  }, [step.preference])
  if (step.preference)
    return (
      <div className="dt-banner">
        {step.quote} · 我建议{step.text}
        {step.preference === 'ask' && (
          <Button disabled={approve.busy} onClick={() => void approve.run()}>
            同意执行
          </Button>
        )}
        <Button variant="outline" disabled={hold.busy} onClick={() => void hold.run()}>
          不用了
        </Button>
      </div>
    )
  const left = Math.max(0, Math.round((Date.parse(step.dueAt) - Date.now()) / 1000))
  return (
    <div className="dt-banner dt-work-step">
      <span className="dt-banner-label">
        {t('work.stepLead', { minutes: Math.floor(left / 60), seconds: String(left % 60).padStart(2, '0') })}
      </span>{' '}
      {step.quote}
      {t('work.stepThen', { step: step.text })}
      {step.chat ? t('work.stepIn', { chat: step.chat }) : ''}{' '}
      <Button
        variant="primary"
        size="sm"
        disabled={hold.busy}
        onClick={() => {
          void hold.run()
        }}
      >
        {t('work.hold')}
      </Button>
    </div>
  )
}

export function MatterLine({ row, onChanged }: { row: Extract<Row, { kind: 'matter' }>; onChanged: () => Promise<void> }) {
  const { t, navigate } = usePanel()
  const state = row.group === 'you' ? 'warning' : row.group === 'done' ? 'idle' : row.group === 'watch' ? 'ongoing' : 'idle'
  return (
    <li className="dt-row dt-link dt-ticket">
      <div className="dt-ticket-stage">
        <StageMark state={state} icon={row.group === 'done' ? 'stop' : 'clock'} label={t(`work.matter.${row.group}`)} />
      </div>
      <div className="dt-ticket-body">
        <div className="dt-row-title">
          <button type="button" className="dt-open" onClick={() => navigate({ page: 'execution', id: row.id })}>
            {row.title}
          </button>
        </div>
        <div className="dt-row-meta dt-ticket-meta">
          <Tag tone="quiet">{t('work.matterKind')}</Tag>
          {row.paused && <Tag tone="quiet">已暂停跟进</Tag>}
          {!!row.ticketCount && <span>{row.ticketCount} 张开放工单</span>}
          {row.chats.map((chat) => (
            <span key={chat}>{t('work.chat', { chat })}</span>
          ))}
          <span className="dt-ticket-note" title={row.next}>
            {row.next || t('empty')}
          </span>
          <When at={row.at} />
        </div>
        {row.step && <StepLine workId={row.step.target ?? row.id} step={row.step} onHeld={onChanged} />}
      </div>
    </li>
  )
}

type MatterRow = Extract<Row, { kind: 'matter' }>
const names = { you: '需要你', working: '执行中', waiting: '跟进中', watch: '在留意', done: '已完成', active: '全部进行中' }
const tones = { you: 'ask', working: 'run', waiting: 'watch', watch: 'look', done: 'done' }
const icons = { you: 'ask', working: 'refresh', waiting: 'clock', watch: 'pull', done: 'decision' } as const
const stamp = (at: string) => new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
function Badge({ group }: { group: MatterRow['group'] }) {
  return (
    <span className={'state ' + tones[group]}>
      <Icon name={icons[group]} size={13} />
      {names[group]}
    </span>
  )
}
function Codex({ id, primary = false }: { id: string; primary?: boolean }) {
  return (
    <a
      className={primary ? 'dark' : 'light'}
      href={'codex://threads/' + encodeURIComponent(id)}
      target="_blank"
      rel="noopener noreferrer"
    >
      <Icon name="session" size={15} />
      打开 Codex
    </a>
  )
}
function Reply({
  ticket,
  reload,
}: {
  ticket: { id: string; updatedAt: string; action?: string; question?: string; summary?: string }
  reload: () => Promise<unknown>
}) {
  const { call, navigate } = usePanel()
  const [draft, edit] = useState('')
  const [opened, show] = useState<string>()
  const review = ticket.action === 'review'
  const action = useAction(
    async () => {
      const updatedAtMs = Date.parse(opened!)
      if (review) await call('POST mate/tickets/:id/accept-review', { id: ticket.id, body: { updatedAtMs } })
      else await call('POST mate/tickets/:id/answer', { id: ticket.id, body: { updatedAtMs, text: draft.trim() } })
      show(undefined)
      edit('')
    },
    { reload },
  )
  if (!review && ticket.action !== 'answer') return null
  return (
    <>
      <button className={review ? 'light' : 'plain'} onClick={() => show(ticket.updatedAt)}>
        {review ? '查看验收' : '回答'}
      </button>
      <Modal
        open={!!opened}
        title={review ? '验收工单' : '回答工单'}
        closeLabel="关闭"
        onClose={() => show(undefined)}
        footer={
          <>
            <Button variant="outline" onClick={() => navigate({ page: 'execution', id: ticket.id })}>
              查看工单
            </Button>
            <Button
              variant="primary"
              disabled={action.busy || opened !== ticket.updatedAt || (!review && !draft.trim())}
              onClick={() => void action.run()}
            >
              {review ? '验收通过' : '发送回答'}
            </Button>
          </>
        }
      >
        <p>{ticket.question || ticket.summary}</p>
        {!review && <Input value={draft} placeholder="补充给这张工单" onChange={(e) => edit(e.target.value)} />}
        {opened !== ticket.updatedAt && <Hint>工单已更新，请重新打开。</Hint>}
      </Modal>
    </>
  )
}
function Brief({ row, reload, list = false }: { row: MatterRow; reload: () => Promise<void>; list?: boolean }) {
  const { navigate } = usePanel()
  const go = () => navigate({ page: 'execution', id: row.id })
  const info = (
    <>
      <strong>{row.title}</strong>
      <p>{row.next || row.progress}</p>
    </>
  )
  return (
    <>
      {row.group === 'you' && !list ? (
        <div className="item ask">
          <button aria-label={row.title} className="bodyBtn" onClick={go}>
            {info}
            <span className="meta">
              <Icon name="message" size={13} />
              {row.source?.toLowerCase() === 'dingtalk' ? '钉钉' : row.source} · {stamp(row.at)} · {row.ticketCount} 张开放工单
            </span>
          </button>
          <div className="acts">
            {row.primary?.threadId && <Codex id={row.primary.threadId} primary />}
            {row.primary && (
              <Reply
                ticket={{ ...row.primary, question: row.primary.action === 'review' ? row.primary.summary || row.next : row.next }}
                reload={reload}
              />
            )}
          </div>
        </div>
      ) : (
        <button aria-label={row.title} className={list ? 'listRow' : 'brief'} onClick={go}>
          <div>{info}</div>
          {list && (
            <span className="meta">
              {row.ticketCount} 张开放工单 · {stamp(row.at)}
            </span>
          )}
          {row.mine ? (
            <span className="state mine">你在推进</span>
          ) : row.recordOnly ? (
            <span className="state done">仅记录</span>
          ) : row.stopped ? (
            <span className="state done">已停止</span>
          ) : row.paused ? (
            <span className="state done">已暂停跟进</span>
          ) : (
            <Badge group={row.group} />
          )}
          <span className="chev">›</span>
        </button>
      )}
      {row.step && <StepLine workId={row.step.target ?? row.id} step={row.step} onHeld={reload} />}
    </>
  )
}
export function Dashboard({ works, reload }: { works: ApiResponse<'GET works'>; reload: () => Promise<void> }) {
  const { navigate } = usePanel()
  const [all, expand] = useState(false)
  const rows = works.items.filter((r): r is MatterRow => r.kind === 'matter')
  const c = works.counts
  const stats = [
    ['you', '需要你', c.you],
    ['working', '执行中', c.working],
    ['waiting', '持续跟进', c.waiting + c.watch],
    ['done', '今日完成', works.today ?? 0],
  ] as const
  const open = (filter: WorkGroup = 'active') =>
    navigate({
      page: 'execution',
      query: {
        filter: filter === 'waiting' ? 'active' : filter,
        tracking: filter === 'waiting' ? '1' : filter === 'active' ? 'rest' : undefined,
        today: filter === 'done' ? '1' : undefined,
      },
    })
  const feed = works.activity ?? []
  return (
    <div className="dt-matters">
      <div className="heading">
        <h1>工作概览</h1>
        <span className="date">
          <Icon name="clock" />
          {new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' })}
        </span>
      </div>
      <div className="stats">
        {stats.map(([g, label, n]) => (
          <button key={g} className="stat" onClick={() => open(g)}>
            <span className={'metricIcon ' + tones[g]}>
              <Icon name={icons[g]} size={19} />
            </span>
            <span>
              {label}
              <b>{n}</b>
            </span>
            <span className="chev">›</span>
          </button>
        ))}
      </div>
      <div className="columns">
        <div>
          {[true, false].map((ask) => {
            const items = rows.filter((r) => (r.group === 'you') === ask)
            return (
              <section key={String(ask)}>
                <div className="sectionHead">
                  <h2>
                    {ask ? '需要你' : '正在推进和跟进'} <span className="num">{ask ? c.you : c.active - c.you}</span>
                  </h2>
                  {(!ask || c.you > items.length) && (
                    <button className="link" onClick={() => open(ask ? 'you' : 'active')}>
                      查看全部 ›
                    </button>
                  )}
                </div>
                <div className="box">
                  {items.slice(0, ask ? items.length : 6).map((row) => (
                    <Brief key={row.id} row={row} reload={reload} />
                  ))}
                  {!items.length && <div className="empty">{ask ? '暂时没有需要你处理的事' : '还没有进行中的事项'}</div>}
                </div>
              </section>
            )
          })}
        </div>
        <aside>
          <div className="sectionHead">
            <h2>今日动态</h2>
            <button className="link" hidden={feed.length <= 6} onClick={() => expand(!all)}>
              {all ? '收起' : '全部动态 ›'}
            </button>
          </div>
          <div className="box stream feed">
            {feed.slice(0, all ? undefined : 6).map((r, i) => (
              <button key={i} onClick={() => navigate({ page: 'execution', id: r.id })}>
                <span className="node">
                  <Icon name={r.source === 'Codex' ? 'session' : 'message'} />
                </span>
                <div className="grow">
                  <div className="meta">
                    <b>{r.title}</b>
                    <time>{stamp(r.at)}</time>
                  </div>
                  <p>{r.text}</p>
                </div>
              </button>
            ))}
            {!feed.length && <div className="empty">今天还没有新动态</div>}
          </div>
        </aside>
      </div>
    </div>
  )
}

export function WorksStatus({
  group,
  state,
  reload,
  query,
  today,
  tracking,
}: {
  tracking?: string
  query?: string
  today?: string
  group: WorkGroup
  state: StateView
  reload: () => Promise<void>
}) {
  const { t, call, navigate } = usePanel()
  const [limit, setLimit] = useState(30)
  const [q, search] = useState(query ?? '')
  const {
    data,
    error,
    reload: reloadWorks,
  } = usePoll(
    () => call('GET works', { query: { group, limit, q, tracking, ...(today ? { today } : {}) } }),
    [group, limit, q, today, tracking],
  )
  const {
    paused,
    load: { maxWorkers },
  } = state
  const pause = async () => {
    await call('POST executor/pause', { body: { paused: !paused } })
    await reload()
  }
  const status = state.setup.problem
    ? { tone: 'warning', label: t('executorWaitingSetup') }
    : paused
      ? { tone: 'warning', label: t('processingPaused') }
      : { tone: 'ongoing', label: t('executorRunning') }
  const action = paused ? 'resumeProcessing' : 'pauseProcessing'
  if (data?.version === 2)
    return (
      <div className="dt-matters">
        <div className="heading">
          <h1>
            事项 <span className="num">{data.total}</span>
          </h1>
          <input
            type="search"
            className="dt-matter-search"
            autoFocus={query !== undefined}
            value={q}
            aria-label="搜索事项"
            placeholder="搜索标题、来源、消息"
            maxLength={200}
            onChange={(e) => {
              search(e.target.value)
              setLimit(30)
            }}
          />
        </div>
        <div className="chips">
          <button className={tracking === 'all' ? 'chosen' : ''} onClick={() => navigate({ page: 'execution' }, true)}>
            全部 {data.counts.active + data.counts.done}
          </button>
          {WORK_GROUPS.filter((g) => g === 'working' || g === 'you').map((g) => (
            <button
              key={g}
              className={!tracking && g === group ? 'chosen' : ''}
              onClick={() => {
                setLimit(30)
                navigate({ page: 'execution', query: { filter: g } }, true)
              }}
            >
              {names[g]} {data.counts[g]}
            </button>
          ))}
          <button
            className={tracking === 'mine' ? 'chosen' : ''}
            onClick={() => navigate({ page: 'execution', query: { tracking: 'mine' } }, true)}
          >
            你在推进 {data.mine ?? 0}
          </button>
          {(['1', 'record', 'completed', 'stopped'] as const).map((v) => (
            <button
              key={v}
              className={tracking === v ? 'chosen' : ''}
              onClick={() => {
                setLimit(30)
                navigate({ page: 'execution', query: { tracking: v } }, true)
              }}
            >
              {v === '1' ? '持续跟进' : v === 'record' ? '仅记录' : v === 'completed' ? '已完成' : '已停止'}{' '}
              {v === '1'
                ? data.counts.waiting + data.counts.watch
                : v === 'completed'
                  ? data.completed
                  : v === 'record' ? data.record ?? 0 : data.counts.done - (data.completed ?? 0) - (data.record ?? 0)}
            </button>
          ))}
          {tracking === 'rest' && (
            <button className="chosen" onClick={() => navigate({ page: 'execution' }, true)}>
              推进和跟进 ×
            </button>
          )}
          {today && (
            <button className="chosen" onClick={() => navigate({ page: 'execution', query: { tracking: 'completed' } }, true)}>
              仅今天 ×
            </button>
          )}
        </div>
        <LoadState error={error} loading={false} />
        <div className="box">
          {data.items.map((row) =>
            row.kind === 'matter' ? (
              <Brief key={row.id} row={row} reload={reloadWorks} list />
            ) : (
              <ul key={row.id} className="dt-list">
                <TicketWorkLine row={row} onChanged={reloadWorks} />
              </ul>
            ),
          )}
          {!data.items.length && <div className="empty">{q ? '没有匹配的事项' : '当前没有这类事项'}</div>}
        </div>
        {data.next_offset != null && <LoadMore onMore={() => setLimit(limit + 30)} />}
        <details className="box pad">
          <summary>
            执行器 · {status.label} · {state.load.running} / {maxWorkers}
          </summary>
          <StatusHead hint={t('work.intro')} settings="execution" />
          <ConfirmButton
            label={t(action)}
            title={t(action)}
            message={t(paused ? 'resumeProcessingConfirm' : 'pauseProcessingConfirm')}
            onConfirm={pause}
          />
        </details>
      </div>
    )
  return (
    <>
      <StatusHead hint={t('work.intro')} settings="execution" />
      <div className="dt-row-meta dt-status-line">
        <span className="dt-status-text" data-state={status.tone}>
          {status.label}
        </span>
        {!state.setup.problem && (
          <>
            <LabelValue label={t('executingLabel')} value={`${state.load.running} / ${maxWorkers}`} />
            <LabelValue label={t('queuedLabel')} value={state.load.queued} />
          </>
        )}
        <ConfirmButton
          variant="outline"
          icon={paused ? 'play' : 'pause'}
          label={t(action)}
          title={t(action)}
          message={t(paused ? 'resumeProcessingConfirm' : 'pauseProcessingConfirm')}
          onConfirm={pause}
        />
      </div>
      <div className="dt-filters">
        {WORK_GROUPS.map((value) => (
          <Pill
            key={value}
            active={group === value}
            onClick={() => {
              setLimit(30)
              navigate({ page: 'execution', query: value === 'active' ? {} : { filter: value } }, true)
            }}
          >
            {t(`work.group.${value}`)}
            {data ? ` ${data.counts[value]}` : ''}
          </Pill>
        ))}
      </div>
      <LoadState error={error} loading={!data} />
      {data &&
        (data.items.length ? (
          <ul className="dt-list">
            {data.items.map((row) =>
              row.kind === 'ticket' ? (
                <TicketWorkLine key={row.id} row={row} onChanged={reloadWorks} />
              ) : (
                <MatterLine key={row.id} row={row} onChanged={reloadWorks} />
              ),
            )}
          </ul>
        ) : (
          <Hint>{t('none')}</Hint>
        ))}
      {data?.next_offset != null && <LoadMore onMore={() => setLimit(limit + 30)} />}
    </>
  )
}

function TicketWorkLine({ row, onChanged }: { row: Extract<Row, { kind: 'ticket' }>; onChanged: () => Promise<void> }) {
  return (
    <>
      {row.group === 'you' && row.ticket.stage === 'person' ? (
        <TicketLine ticket={row.ticket} question onChanged={onChanged} />
      ) : (
        <TicketLine ticket={row.ticket} />
      )}
      {row.step && (
        <li className="dt-row dt-work-step-row">
          <StepLine workId={row.step.target ?? row.id} step={row.step} onHeld={onChanged} />
        </li>
      )}
    </>
  )
}

function EventLine({ event }: { event: Event }) {
  const { t } = usePanel()
  const time = (
    <span className="dt-mono">
      <When at={event.at} />
    </span>
  )
  switch (event.kind) {
    case 'message':
      return (
        <li className="dt-event">
          <div className="dt-event-foot">
            {time}
            <strong className="dt-event-actor">
              {event.operator ? t('replay.you') : (event.senderName ?? actorName(t, event.actor))}
            </strong>
          </div>
          {event.origin && <div>{provenance(event,event.origin.conversationId)}</div>}
          <ClampText text={event.text || t('empty')} />
          {event.intake && (
            <div className="dt-work-dsh">
              <Tag tone="outline">{t('work.dsh')}</Tag>
              {event.intake.decision && (
                <span>{t(event.intake.decision === 'filed' ? 'work.filed' : `decision.${event.intake.decision}`)}</span>
              )}
              {event.intake.via && <span>{t('work.placed', { via: t(`work.via.${event.intake.via}`) })}</span>}
              {event.intake.reason && <span className="dt-hint-inline">{event.intake.reason}</span>}
            </div>
          )}
        </li>
      )
    case 'turn':
      return (
        <li className="dt-event dt-event-quiet">
          <div className="dt-event-foot">
            {time}
            <Tag tone="quiet">{t('work.chat', { chat: event.chat })}</Tag>
            <strong className="dt-event-actor">{t(event.by === 'operator' ? 'replay.byOperator' : 'replay.byDsh')}</strong>
            {event.status === 'running' && <Tag tone="info">{t('work.running')}</Tag>}
          </div>
          {event.asked && <ClampText text={event.asked} />}
          {event.replied && (
            <div className="dt-replay-reply">
              <ClampText text={event.replied} />
            </div>
          )}
        </li>
      )
    case 'followup':
      return (
        <li className="dt-event">
          <div className="dt-event-foot">
            {time}
            <Tag tone={event.decision === 'record' ? 'quiet' : 'info'}>
              {t('work.dsh')} · {t(`work.followup.${event.decision}`)}
            </Tag>
          </div>
          {event.step && <div className="dt-event-text">{event.step}</div>}
          {event.reason && <div className="dt-replay-why">{event.reason}</div>}
        </li>
      )
    case 'step':
      return (
        <li className="dt-event">
          <div className="dt-event-foot">
            {time}
            <Tag tone={event.state === 'announced' ? 'warning' : 'quiet'}>
              {t('work.dsh')} · {t('work.stepKind')}
            </Tag>
            <span>{t(`work.stepState.${event.state}`)}</span>
            {event.why && <span className="dt-hint-inline">{event.why}</span>}
          </div>
          <div className="dt-event-text">{event.text}</div>
        </li>
      )
    case 'report':
      return (
        <li className="dt-event">
          <div className="dt-event-foot">
            {time}
            <Tag tone="outline">{t('work.report', { state: valueLabel(t, 'report', event.state) })}</Tag>
          </div>
          <ClampText text={event.summary} />
        </li>
      )
  }
}

function provenance(item: {direct?:boolean; conversationName?:string; imageStatus?:string}, group:string, sender?:string) {
  const image = item.imageStatus === 'uncertain' ? '图片文字待核实' : item.imageStatus === 'unavailable' ? '图片未能识别' : item.imageStatus ? '图片未识别' : ''
  return [item.direct===undefined ? '钉钉' : item.direct ? '钉钉私聊' : '钉钉群聊', item.conversationName || group, sender, image].filter(Boolean).join(' · ')
}

function Course({ events }: { events: Event[] }) {
  const { t } = usePanel()
  return (
    <Section title={t('work.course')} count={events.length} hint={t('work.courseHint')}>
      {events.length ? (
        <ol className="dt-timeline">
          {events.map((event, index) => (
            <EventLine key={index} event={event} />
          ))}
        </ol>
      ) : (
        <Hint>{t('none')}</Hint>
      )}
    </Section>
  )
}

type Aggregate = NonNullable<Detail['aggregate']>
const entryNames = { fact: '事实', hypothesis: '假设', decision: '决定', question: '问题' }
const stages = { person: '要你', working: '执行中', idle: '跟进中', ended: '已结束' }
function MatterDetail({ detail, record, reload }: { detail: Detail; record: Aggregate; reload: () => Promise<void> }) {
  const { back, backLabel, call } = usePanel()
  const [tab, select] = useState(0)
  const [mode, open] = useState<'supplement' | 'complete'>()
  const [text, set] = useState('')
  const [type, kind] = useState<keyof typeof entryNames>('fact')
  const change = useAction(
    async (action: 'pause' | 'resume' | 'supplement' | 'complete') => {
      await call('POST matters/:id/change', {
        id: record.id,
        body: { revision: record.revision, action, text: action === mode ? text.trim() : '', type },
      })
      open(undefined)
      set('')
    },
    { reload },
  )
  const main = record.tickets.find((t) => t.id === record.primary)
  const sources = record.sources ?? []
  const events: {at:string;title:string;text?:string;worker?:typeof record.workers[number]}[] = [
    ...detail.events.map((e) => ({
      at: e.at,
      id: e.kind==='message' ? e.id : undefined,
      title: e.kind === 'turn' ? `Codex · ${e.chat} · ${e.by==='operator'?'你':'DSH'}` : e.kind === 'report' ? 'Codex' :
        e.kind === 'message' ? (e.origin ? provenance(e,e.origin.conversationId,e.operator?'你':e.senderName || e.origin.senderId) : '消息') : '事项',
      text:
        e.kind === 'turn'
          ? [e.asked, e.replied].filter(Boolean).join('\n')
          : e.kind === 'report'
            ? e.summary
            : e.kind === 'followup'
              ? e.reason || e.step
              : e.text,
    })),
    ...(record.workers??[]).map(w=>({id:w.id,at:w.at,worker:w,title:'事项处理 · '+workerLabel(w),
      text:[w.reason,w.next&&'下一步 · '+w.next,w.attempts&&'失败次数 · '+w.attempts].filter(Boolean).join('\n')})),
    ...record.actions.map(a=>({id:String(a.id),at:String(a.at),title:'执行回执 · '+receiptLabel(a.state),
      text:[a.ticket,a.turn,a.reason].filter(Boolean).join(' · ')})),
    ...record.changes.map((c) => ({
      at: c.at,
      title: c.reason === 'Codex 会话有新进展' ? 'Codex' : (c.source ?? '事项'),
      text: c.supplement || (['暂停自动跟进', '恢复自动跟进'].includes(c.reason) ? c.reason : c.progress),
    })),
  ]
    .filter(
      (e, i, all) =>
        ('id' in e && e.id) || all.findIndex((other) => other.at === e.at && (other.text === e.text || (!!e.text && other.text?.endsWith('\n' + e.text)))) ===
        i,
    )
    .sort((a, b) => b.at.localeCompare(a.at))
  return (
    <div className="dt-matters">
      <button className="plain back" onClick={back}>
        <Icon name="chevron-left" size={13} />
        返回{backLabel}
      </button>
      <div className="heading">
        <h1>{detail.title}</h1>
        {record.mine ? (
          <span className="state mine">你在推进</span>
        ) : record.recordOnly ? (
          <span className="state done">仅记录</span>
        ) : detail.group === 'done' && !record.closed ? (
          <span className="state done">已停止</span>
        ) : (
          <Badge group={detail.group} />
        )}
      </div>
      {detail.step && <StepLine workId={detail.step.target ?? detail.id} step={detail.step} onHeld={reload} />}
      <div className="columns">
        <div>
          <div className="summary box">
            {record.workers.filter(w=>w.state==='需手动重试').map(w=><div className="field" key={w.id}>
              <b>事项处理失败</b><p>{w.reason}</p>
              <Button variant="outline" onClick={async()=>{await call('POST matters/:id/retry-worker',{id:record.id,body:{event:w.id}});await reload()}}>重试这条进展</Button>
            </div>)}
            <div className="field">
              <b>当前进展</b>
              <p>{record.progress}</p>
            </div>
            <div className="field">
              <b>下一步</b>
              <p>
                {record.recordOnly ? '我会保留这条记录，暂不推进。' : record.paused
                  ? '已暂停跟进'
                  : detail.group === 'waiting' && main?.action === 'answer' && record.progress === record.next
                    ? '我会留意新进展。原问题保留在工单里，暂时不用补答。'
                    : record.next || '暂无'}
              </p>
            </div>
          </div>
          <div className="subtabs">
            {['动态时间线', '认知与记忆', '执行与工单 ' + record.tickets.length, '关联信息'].map((title, i) => (
              <button key={i} className={tab === i ? 'selected' : ''} aria-pressed={tab === i} onClick={() => select(i)}>
                {title}
              </button>
            ))}
          </div>
          <div className="detailContent">
            {tab === 0 ? (
              <div className="box stream">
                {events.map((e, i) => (
                  <div key={i} className="event">
                    <span className="node">
                      <Icon name={e.title.startsWith('Codex') ? 'session' : e.title === '事项' ? 'pull' : 'message'} />
                    </span>
                    <div className="grow">
                      <div className="meta">
                        <b>{e.title}</b>
                        <time title={e.at}>{stamp(e.at)}</time>
                      </div>
                      {'worker' in e && e.worker && <details>
                        <summary>{e.worker.input} · 查看处理记录</summary>
                        {e.worker.excerpt && <p>{e.worker.excerpt}</p>}
                        {e.worker.ticket && <p>工单 {e.worker.ticket}</p>}
                        {e.worker.entered && <p>送达会话 <When at={e.worker.entered} /></p>}
                        {e.worker.visible && <p>模型读到 <When at={e.worker.visible} /></p>}
                        {e.worker.decided && <p>处理完成 <When at={e.worker.decided} /></p>}
                        <p>增量编号 {e.worker.id}</p>
                      </details>}
                      <p style={{ whiteSpace: 'pre-wrap' }}>{e.text}</p>
                    </div>
                  </div>
                ))}
                {!events.length && <div className="empty">还没有动态</div>}
              </div>
            ) : (
              <div className="box pad">
                {tab === 3 && (
                  <>
                    <h2>关联来源</h2>
                    <p>{detail.matter?.background}</p>
                    {sources.map((s, i) => (
                      <p key={i}>
                        {s.source === 'DingTalk' ? provenance(s,s.group,s.senderName || s.senderId) : `Codex · ${s.conversationName || s.group}`} · <When at={s.at} />
                      </p>
                    ))}
                    <Course events={detail.events} />
                  </>
                )}
                <MatterRecord record={record} reload={reload} tab={tab} />
              </div>
            )}
          </div>
        </div>
        <aside>
          <div className="box pad">
            <h2>关联会话</h2>
            {record.worker && (
              <div>
                <p>DSH · 事项 Worker</p>
                {record.worker.delivered
                  ? <SessionButton sessionId={record.worker.sessionId} label="打开 Worker 会话" variant="outline" />
                  : <p className="meta">已绑定，等待首次投递</p>}
              </div>
            )}
            {detail.chats.map((chat) => (
              <div key={chat.threadId}>
                <p>Codex · {chat.title}</p>
                <Codex id={chat.threadId} />
              </div>
            ))}
            {!record.worker && !detail.chats.length && <p>还没有关联会话</p>}
          </div>
          {!record.closed && (
            <div className="box pad">
              <h2>事项操作</h2>
              <div className="stack" style={{ marginTop: 12 }}>
                {main && detail.group === 'you' && <Reply key={main.id} ticket={main} reload={reload} />}
                <button
                  className="light"
                  onClick={() => {
                    set('')
                    open('supplement')
                  }}
                >
                  补充信息
                </button>
                {!record.recordOnly && <button className="plain" disabled={change.busy} onClick={() => void change.run(record.paused ? 'resume' : 'pause')}>
                  {record.paused ? '恢复跟进' : '暂停跟进'}
                </button>}
                <button
                  className="plain"
                  onClick={() => {
                    set('')
                    open('complete')
                  }}
                >
                  结束事项
                </button>
              </div>
            </div>
          )}
          <div className="pad fine">
            关联来源 · {sources.length} 处
            <br />
            最近更新 {stamp(detail.matter!.at)}
          </div>
        </aside>
      </div>
      <Modal
        open={!!mode}
        title={mode === 'complete' ? '结束事项' : '补充信息'}
        closeLabel="关闭"
        onClose={() => open(undefined)}
        footer={
          <Button
            variant="primary"
            disabled={!text.trim() || change.busy || (mode === 'complete' && record.tickets.some((t) => t.stage !== 'ended'))}
            onClick={() => mode && void change.run(mode)}
          >
            {mode === 'complete' ? '确认目标达成' : '补充' + entryNames[type]}
          </Button>
        }
      >
        {mode === 'supplement' ? (
          <>
            <Hint>只记到事项里，不发送给工单。</Hint>
            <div className="dt-row-meta">
              {Object.entries(entryNames).map(([k, label]) => (
                <Pill key={k} active={type === k} onClick={() => kind(k as keyof typeof entryNames)}>
                  {label}
                </Pill>
              ))}
            </div>
          </>
        ) : (
          <Hint>{record.tickets.some((t) => t.stage !== 'ended') ? '请先处理开放工单。' : '请填写目标达成的依据。'}</Hint>
        )}
        <Input value={text} maxLength={500} onChange={(e) => set(e.target.value)} />
      </Modal>
    </div>
  )
}
const executionLabels:Record<string,string>={
  ready:'已就绪',dropped:'无需处理',running:'执行中',waiting:'等待中',completed:'已结束',interrupted:'已中断',aborted:'已中断',unknown:'待核对',
  conflict:'来源冲突',pending:'待发送',queued:'排队中',held:'已挂起',delivered:'已送达',failed:'失败',cancelled:'已取消',
  stopped:'已停止',accept:'验收通过',reject:'验收未通过',review:'待验收',blocked:'受阻',progress:'有进展'
}
function ExecutionTimeline({record}:{record:Aggregate}){
  const groups=new Map<string,Aggregate['execution']>()
  for(const entry of record.execution??[]){
    if(!groups.has(entry.thread))groups.set(entry.thread,[])
    groups.get(entry.thread)!.push(entry)
  }
  return <Section title="执行进展">
    {!groups.size && <Hint>还没有关联的 Codex 执行记录。</Hint>}
    {[...groups].map(([thread,entries])=><div key={thread} className="stream">
      <div className="meta"><b>{record.sources.find(s=>s.group===thread)?.conversationName || (thread?'Codex 会话':'等待会话回执')}</b>
        {thread && <Codex id={thread}/>}</div>
      {entries.map(e=><div className="event" key={e.id}>
        <div className="grow">
          <div className="meta"><b>{e.kind}</b><Tag tone="quiet">{executionLabels[e.state]??'待核对'}</Tag><When at={e.at}/></div>
          <p>{e.text}</p>{e.reason && <p>{e.reason}</p>}
          <details><summary>查看依据</summary><p className="dt-mono">{e.turn} {e.proof}</p></details>
        </div>
      </div>)}
    </div>)}
  </Section>
}
function MatterRecord({ record, reload, tab }: { record: Aggregate; reload: () => Promise<unknown>; tab: number }) {
  const { navigate, call, t } = usePanel()
  return (
    <>
      {tab === 1 && (
        <>
          <Section title="事项记忆" count={record.entries.length}>
            {Object.entries(entryNames).map(([kind, label]) => {
              const entries = record.entries.filter((e) => e.type === kind)
              return entries.length ? (
                <div key={kind}>
                  <strong>{label}</strong>
                  {entries.map(({ id, latest }) => (
                    <p key={id}>
                      {latest.text} {latest.resolution && <Tag tone="quiet">{latest.resolution}</Tag>}
                      <span className="dt-hint-inline">
                        {' '}
                        · {latest.sources.map((s) => (s.group === 'panel' ? '面板' : s.source)).join('、')} · <When at={latest.at} />
                      </span>
                    </p>
                  ))}
                </div>
              ) : null
            })}
            {!record.entries.length && <Hint>还没有记录</Hint>}
          </Section>
        </>
      )}
      {tab === 2 && <ExecutionTimeline record={record}/>}
      {tab === 2 && (
        <Section title="关联工单" count={record.tickets.length}>
          {!record.tickets.length && <Hint>{record.recordOnly ? '仅记录，未派工。' : '我在跟进这件事，还没有派工。'}</Hint>}
          {record.tickets.map((child) => (
            <div className="dt-row" key={child.id}>
              <div className="dt-row-main">
                <div className="dt-row-meta">
                  <Tag
                    tone={
                      child.action === 'failed' || child.action === 'acceptance_failed'
                        ? 'danger'
                        : child.stage === 'person'
                          ? 'warning'
                          : 'quiet'
                    }
                  >
                    {child.action
                      ? {
                          answer: '待回答',
                          review: '待验收',
                          blocked: '受阻',
                          delivery: '输入未送达',
                          failed: '执行失败',
                          acceptance_failed: '验收未通过',
                          queued: '排队中',
                        }[child.action]
                      : child.ended ? outcomeLabel(t,child.ended) : stages[child.stage]}
                  </Tag>
                  <button className="dt-open" onClick={() => navigate({ page: 'execution', id: child.id })}>
                    {child.title}
                  </button>
                  {child.scope&&<details>
                    <summary>执行范围与依据 · {({direct:'直接做',announce:'先说后做',ask:'先问我',remind:'只提醒'})[child.scope.level]}</summary>
                    <p>{child.scope.workspace} · {child.scope.environment} · 规则 v{child.scope.version}</p>
                    <p>委托 Codex</p>
                    <p>验收条件 · {child.scope.doneWhen?.join('、')}</p>
                    {child.scope.evidence.map((text,i)=><p key={i}>依据 · {text}</p>)}
                    {child.scope.reason&&<p>还缺什么 · {child.scope.reason}</p>}
                  </details>}
                  <Reply ticket={child} reload={reload} />
                  {child.retry && (
                    <ConfirmButton
                      label="重试"
                      title="重试工单"
                      message={child.title}
                      onConfirm={async () => {
                        await call('POST tickets/:id/retry', { id: child.id })
                        await reload()
                      }}
                    />
                  )}
                  {child.stage !== 'ended' && (
                    <ConfirmButton
                      label="停止工单"
                      title="只停止这张工单"
                      message={child.title}
                      onConfirm={async () => {
                        await call('POST tickets/:id/stop', { id: child.id })
                        await reload()
                      }}
                    />
                  )}
                </div>
                {child.question && <p>{child.question}</p>}
                {child.summary && <ClampText text={child.summary} />}
              </div>
            </div>
          ))}
        </Section>
      )}
      {tab === 3 && (
        <Section title="认知变化" count={record.revision}>
          <ol className="dt-timeline">
            {record.changes
              .filter(
                (c, i, all) => !i || c.at !== all[i - 1]?.at || c.progress !== all[i - 1]?.progress || c.next !== all[i - 1]?.next,
              )
              .map((c) => (
                <li className="dt-event" key={c.revision}>
                  <div className="dt-event-foot">
                    <When at={c.at} /> · 第 {c.revision} 版 · {c.reason || '记录进展'}
                  </div>
                  <ClampText text={c.progress} />
                  {c.next && <Hint>下一步 · {c.next}</Hint>}
                </li>
              ))}
          </ol>
          <details>
            <summary>查看消息处理与派工记录</summary>
            <p>
              已归属 · 事项 <code>{record.id}</code>
            </p>
            {record.evidence.map((e, i) => (
              <p key={i}>
                <When at={String(e.at)} /> · {String(e.reason)} · 来源 <code>{String(e.source)}</code> · 版本{' '}
                <code>{String(e.version)}</code>
              </p>
            ))}
            {record.decisions.map(d => <p key={String(d.id)}><When at={String(d.at)} /> · {
              (d.hold?'待条件':d.kind==='verify'?'已验收':({record:'无需排工',wait:'待条件',ask:'需要你确认',open:'开单判断',supply:'补输入',resume:'续办',verify:'核验结果',close:'结案判断'} as Record<string,string>)[String(d.kind)])
            } · {String(d.question || d.reason)}</p>)}
            {record.actions.map((a) => (
              <p key={String(a.id)}>
                <When at={String(a.at)} /> · 工单 {String(a.ticket)} · 派工 {String(a.assignment)} · {receiptLabel(a.state)} · 动作{' '}
                {String(a.id)}
                {a.reason ? ' · '+String(a.reason) : ''}
                {a.turn ? ' · Codex ' + String(a.turn) : ''}
              </p>
            ))}
            {record.turns.map((e, i) => (
              <p key={i}>
                <When at={new Date(Number(e.at)).toISOString()} /> · 工单 {String(e.ticket)} · Codex 轮次 {String(e.turn)} ·{' '}
                {String(e.status)}
              </p>
            ))}
          </details>
        </Section>
      )}
    </>
  )
}

function MatterPage({ detail, reload }: { detail: Detail; reload: () => Promise<void> }) {
  const { t, call, back } = usePanel()
  if (detail.aggregate) return <MatterDetail detail={detail} record={detail.aggregate} reload={reload} />
  const matter = detail.matter!
  const dismiss = async () => {
    await call('POST mate/matters/dismiss', { body: { items: [{ id: detail.id, at: matter.at }] } })
    back()
  }
  return (
    <>
      <PageHead title={detail.title}>
        {!detail.aggregate && detail.group !== 'done' && (
          <ConfirmButton
            variant="outline"
            label={t('work.dismiss')}
            title={t('work.dismiss')}
            message={t('work.dismissConfirm', { title: detail.title })}
            onConfirm={dismiss}
          />
        )}
      </PageHead>
      <div className="dt-row-meta dt-status-line">
        <Tag tone="quiet">{t('work.matterKind')}</Tag>
        <span>{t(`work.matter.${detail.group}`)}</span>
        <LabelValue label={t('ticketUpdatedLabel')} value={<When at={matter.at} />} />
      </div>
      {detail.step && <StepLine workId={detail.step.target ?? detail.id} step={detail.step} onHeld={reload} />}
      <Section title={t('work.state')}>
        <dl className="dt-kv">
          <dt>{t('work.progress')}</dt>
          <dd>{matter.progress || t('empty')}</dd>
          <dt>{t('work.next')}</dt>
          <dd>{matter.next || t('empty')}</dd>
          {matter.background && (
            <>
              <dt>{t('work.background')}</dt>
              <dd>{matter.background}</dd>
            </>
          )}
          <dt>{t('work.chats')}</dt>
          <dd>
            {detail.chats.length
              ? detail.chats.map((chat) => (
                  <div key={chat.threadId}>
                    <ExternalLink href={`codex://threads/${chat.threadId}`}>打开 Codex · {chat.title}</ExternalLink>
                    <span className="dt-hint-inline">
                      {' '}
                      · {t(chat.owner === 'dsh' ? 'work.chatDsh' : 'work.chatOperator')} ·{' '}
                      <span className="dt-mono">{chat.threadId.slice(0, 8)}</span>
                    </span>
                  </div>
                ))
              : t('work.noChat')}
          </dd>
        </dl>
      </Section>

      <Course events={detail.events} />
    </>
  )
}

/** One piece of work: a Ticket's page with its course on top, or a matter's page. */
export function WorkPage({ id }: { id: string }) {
  const { t, call, navigate } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET works/:id', { id }), [id])
  if (error instanceof ApiError && error.status === 403) return <LoadState loading={false} error={error} />
  if (!data)
    return error instanceof ApiError && error.missing ? (
      <>
        <PageHead title={t('term.ticket')} />
        <Hint>{t('work.notFound')}</Hint>
      </>
    ) : (
      <>
        <PageHead title={t('tab.execution')} />
        <LoadState error={error} loading={!error} />
      </>
    )
  if (data.kind === 'matter') return <MatterPage detail={data} reload={reload} />
  return (
    <TicketPage id={id}>
      {data.parent && (
        <Button variant="outline" onClick={() => navigate({ page: 'execution', id: data.parent })}>
          返回事项
        </Button>
      )}
      {data.step && <StepLine workId={id} step={data.step} onHeld={reload} />}
      <Course events={data.events} />
    </TicketPage>
  )
}
