import { useEffect, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { NormalizedItem } from '../app/collection/normalize.ts'
import type { CollectionSource } from '../app/collection/store.ts'
import { ApiError, usePoll } from './api.ts'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { LoadState } from './widgets.tsx'

const environment = (value: string) =>
  value === 'test' || value === 'staging' || value === 'production' ? `collection.jenkins.environment.${value}` as const : 'collection.unknown'
const buildResult = {
  SUCCESS: 'collection.jenkins.result.success',
  FAILURE: 'collection.jenkins.result.failure',
  UNSTABLE: 'collection.jenkins.result.unstable',
  ABORTED: 'collection.jenkins.result.aborted',
  NOT_BUILT: 'collection.jenkins.result.notBuilt',
  running: 'collection.jenkins.result.running',
} as const
type Row = ApiResponse<'GET collection'>['sources'][number]
const time = (value?: number) => value === undefined ? '—' : new Date(value).toLocaleString([], {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
})

function NormalizedDetails({ item }: { item: NormalizedItem }) {
  const { t } = usePanel()
  const message = item.kind === 'message' ? item : undefined
  const build = item.kind === 'build' ? item : undefined
  const deploy = build?.deployment
  const result = build && (buildResult[build.result as keyof typeof buildResult] ?? 'collection.unknown')
  const fields = [
    [t('collection.observedAt'), time(item.observedAt)],
    [t('collection.conversation'), message?.conversationId ?? (item.kind === 'turn' ? item.conversationId : undefined)],
    [t('collection.sender'), message && (message.sender.name ?? message.sender.id ?? message.role ?? t('collection.unknown'))],
    [t('collection.sentBy'), message?.sentBy && t(`collection.actor.${message.sentBy}`)],
    [t('collection.replyTo'), message?.replyTo?.id],
    [t('collection.turn'), message?.turnId ?? (item.kind === 'turn' ? item.turnId : undefined)],
    [t('collection.startedAt'), item.kind === 'build' ? time(item.startedAt) : undefined],
    [t('collection.endedAt'), item.kind === 'build' && item.endedAt !== undefined ? time(item.endedAt) : undefined],
    [t('collection.state'), result ? t(result) : item.kind === 'turn' || item.kind === 'action' ? item.state : undefined],
    [t('collection.jenkins.source'), build?.sourceEnvironment && t(environment(build.sourceEnvironment))],
    [t('collection.jenkins.trigger'), build?.triggerAccounts?.join(' · ')],
    [t('collection.jenkins.branch'), build?.requestedBranch],
    [t('collection.jenkins.commit'), build?.commit],
    [t('collection.jenkins.test'), build?.test && t('collection.unknown')],
    [t('collection.jenkins.deploy'), build?.instance && t(deploy?.conflict ? 'collection.jenkins.conflict' :
      deploy?.state === 'submitted' ? 'collection.jenkins.submitted' : 'collection.jenkins.unconfirmed')],
    [t('collection.jenkins.target'), deploy?.environment && t(environment(deploy.environment))],
    [t('collection.jenkins.namespace'), deploy?.namespace],
    [t('collection.jenkins.image'), deploy?.image],
    [t('collection.jenkins.push'), [deploy?.pushedImage, deploy?.digest].filter(Boolean).join(' · ')],
    [t('collection.jenkins.workload'), deploy?.deployment && `${deploy.deployment.name} · ${deploy.deployment.operation}`],
    [t('collection.jenkins.service'), deploy?.service && `${deploy.service.name} · ${deploy.service.operation}`],
    [t('collection.jenkins.pods'), deploy?.pods.map(pod => `${pod.name} ${pod.ready} ${pod.state}`).join(' · ')],
    [t('collection.jenkins.readiness'), build?.instance && t('collection.jenkins.readinessUnknown')],
    [t('collection.jenkins.failureStage'), deploy?.failureStage && t(`collection.jenkins.stage.${deploy.failureStage}`)],
    [t('collection.jenkins.changes'), build?.changes && `${build.changes.commits.length} · ${build.changes.paths}${build.changes.truncated ? '+' : ''}`],
    [t('collection.issues'), item.issues?.map(issue => t(`collection.issue.${issue}`)).join(' · ')],
  ]
  return <>
    {message?.parts.map((part, index) => part.type === 'text' ? <p key={index}>{part.text}</p> :
      <p key={index}>{t(`collection.part.${part.type}`)} {[part.name, 'preview' in part ? part.preview : undefined, part.ref].filter(Boolean).join(' · ')}</p>)}
    {!!build?.url && (/^https:\/\//.test(build.url) || /^http:\/\/ci-acktest\.fshows\.com:8888\/jenkins\/job\//.test(build.url)) &&
      <a href={build.url} target="_blank" rel="noreferrer">{t('collection.jenkins.open')}</a>}
    {message?.builds?.map(link => link.url && (/^https:\/\//.test(link.url) || /^http:\/\/ci-acktest\.fshows\.com:8888\/jenkins\/job\//.test(link.url)) &&
      <p key={`${link.job}/${link.build}`}><a href={link.url} target="_blank" rel="noreferrer">{link.job} #{link.build}</a>
        {link.sourceEnvironment && <> · {t(environment(link.sourceEnvironment))}</>}</p>)}
    <dl>{fields.flatMap(([label, value]) => value ? [<div key={label}><dt>{label}</dt><dd>{value}</dd></div>] : [])}</dl>
  </>
}

type DelegationPage = ApiResponse<'GET collection/delegations'>
type Relation = DelegationPage['items'][number]
type Endpoint = NonNullable<Relation['source']>

function DelegationDetails({ threadId, cursor, next, reset, visit }: {
  threadId: string; cursor?: string; next: (cursor: string) => void; reset: () => void; visit: (thread: string) => void
}) {
  const { t, call } = usePanel()
  const { data, error } = usePoll(() => call('GET collection/delegations', { query: { threadId, cursor } }), [threadId, cursor])
  if (error || !data) return <>
    <LoadState error={error} loading={!error} />
    {error instanceof ApiError && error.status === 409 &&
      <button className="dt-btn dt-btn-outline" onClick={reset}>{t('collection.delegations.reload')}</button>}
  </>
  const link = (end: Endpoint | null) => end ? <>
    {end.threadId === threadId ? <code>{end.threadId}</code> :
      <button className="dt-btn dt-btn-ghost" onClick={() => visit(end.threadId)}><code>{end.threadId}</code></button>}
    {end.turnId && <> · <code>{end.turnId}</code></>}
  </> : t('collection.delegations.unverified')
  const relations = (items: Relation[]) => <ul className="dt-list dt-collection-records">{items.map(item => <li key={item.id}>
    <details>
      <summary><time>{time(item.at)}</time> · {t(item.sameTurn ? 'collection.delegations.sameTurn' : `collection.delegations.${item.kind}`)} · {t(`collection.delegations.${item.link}`)}
        {!item.sameTurn && <> · {t(`collection.delegations.state.${item.execution}`)}</>}</summary>
      <dl>
        <div><dt>{t('collection.delegations.from')}</dt><dd>{link(item.source)}</dd></div>
        <div><dt>{t('collection.delegations.to')}</dt><dd>{link(item.target)}</dd></div>
        {item.sameTurn && <div><dt>{t('collection.delegations.sharedExecution')}</dt>
          <dd>{t(`collection.delegations.state.${item.execution}`)}</dd></div>}
        {item.firstResultRead && <div><dt>{t('collection.delegations.first')}</dt><dd>{time(item.firstResultRead.at)}
          {' · '}{link(item.firstResultRead.observer)} · <code>{item.firstResultRead.method}</code></dd></div>}
        {item.latestObservation && <div><dt>{t('collection.delegations.latest')}</dt><dd>{time(item.latestObservation.at)}
          {' · '}{link(item.latestObservation.observer)} · {t(`collection.delegations.state.${item.latestObservation.state}`)}</dd></div>}
        {item.observationConflict && <div><dt>{t('collection.delegations.state.conflict')}</dt><dd>{t('collection.delegations.observationConflict')}</dd></div>}
        {[item.work, item.sourceWork].map((work, index) => work && <div key={index}>
          <dt>{t(index === 0 ? 'collection.delegations.work' : 'collection.delegations.sourceWork')}</dt>
          <dd><code>{work.id}</code>{work.historical && <> · {t('collection.delegations.historical')}</>}
            {work.current && <> · {t('collection.delegations.current')}</>}
            {work.acceptanceChecked && <> · {t('collection.delegations.acceptanceChecked')}</>}</dd></div>)}
      </dl>
      <details><summary>{t('collection.delegations.evidence')}</summary>
        {[...new Set([...item.evidence, item.firstResultRead?.evidence, item.latestObservation?.evidence].filter(Boolean))]
          .map(ref => <p key={ref}><code>{ref}</code></p>)}
      </details>
    </details>
  </li>)}</ul>
  return <>
    {data.executionTurns > 0 && <p className="dt-hint">{t('collection.delegations.turnCount', { count: data.executionTurns })}</p>}
    {data.items.length > 0 && relations(data.items)}
    {data.pending.length > 0 && <><h4>{t('collection.delegations.unmatchedSends')}</h4>{relations(data.pending)}</>}
    {data.agentActivity.length > 0 && <><h4>{t('collection.delegations.agents', { count: data.agentActivity.length })}</h4>
      <ul className="dt-list dt-collection-records">{data.agentActivity.map(activity => <li key={activity.id}>
        <details><summary><time>{time(activity.at)}</time> · {t(`collection.delegations.agent.${activity.kind}`)}
          {' · '}{activity.agentThreadId ?? t('collection.delegations.unverified')}</summary>
          <p>{link(activity.parent)}{activity.category && <> · {t(`collection.delegations.category.${activity.category}`)}</>}</p>
          <p><code>{activity.evidence}</code></p>
        </details>
      </li>)}</ul></>}
    {!data.items.length && !data.pending.length && !data.agentActivity.length &&
      <p className="dt-hint">{t('collection.delegations.empty')}</p>}
    {data.next && <button className="dt-btn dt-btn-outline" onClick={() => next(data.next!)}>{t('collection.next')}</button>}
  </>
}

function Delegations({ root }: { root: string }) {
  const { t } = usePanel()
  const [trail, setTrail] = useState([root])
  const [pages, setPages] = useState<string[]>([])
  const [generation, setGeneration] = useState(0)
  const thread = trail.at(-1)!
  const visit = (next: string) => { setTrail([...trail, next]); setPages([]) }
  const reset = () => { setPages([]); setGeneration(generation + 1) }
  return <div className="dt-collection-delegations">
    <div className="dt-collection-actions">
      {trail.length > 1 && <button className="dt-btn dt-btn-outline" onClick={() => { setTrail(trail.slice(0, -1)); setPages([]) }}>
        {t('collection.delegations.back')}</button>}
      {pages.length > 0 && <button className="dt-btn dt-btn-outline" onClick={() => setPages(pages.slice(0, -1))}>{t('collection.prev')}</button>}
      {thread !== root && <code>{thread}</code>}
    </div>
    <DelegationDetails key={JSON.stringify([thread, pages.at(-1), generation])} threadId={thread} cursor={pages.at(-1)}
      next={cursor => setPages([...pages, cursor])} reset={reset} visit={visit} />
  </div>
}

function DelegationDisclosure({ thread }: { thread: string }) {
  const { t } = usePanel()
  const [opened, setOpened] = useState(false)
  return <details onToggle={event => setOpened(event.currentTarget.open)}>
    <summary>{t('collection.delegations.title')}</summary>
    {opened && <Delegations root={thread} />}
  </details>
}

function Records({ source, delegations }: { source: CollectionSource; delegations?: boolean }) {
  const { call, t } = usePanel()
  const [offset, setOffset] = useState(0)
  const { data, error } = usePoll(() => call('GET collection/records', { query: { source, offset, limit: 10, normalized: true } }), [source, offset])
  return <>
    <LoadState error={error} loading={!data} />
    {!!data?.unsupported && <p className="dt-hint">{t('collection.unsupported', { count: data.unsupported })}</p>}
    {data && (data.items.length ? <ul className="dt-list dt-collection-records">{data.items.map(record => {
      const item = record.normalized
      const at = item ? item.occurredAt ?? item.observedAt : record.at
      const kind = item ? t(`collection.kind.${item.kind}`) : record.kind
      return <li key={record.seq}><details>
        <summary><time>{time(at)}</time>{item?.occurredAt === null && <small> · {t('collection.observedAt')}</small>}
          {' '}<b>{kind}</b> {item?.kind === 'action' ? item.action : record.group} {record.build !== undefined && `#${record.build}`}
          {item?.kind === 'build' && item.sourceEnvironment && <> · {t(environment(item.sourceEnvironment))} · {t(buildResult[item.result as keyof typeof buildResult] ?? 'collection.unknown')}</>}
          {(item?.partial ?? record.partial) && <small> · {t('collection.partial')}</small>}</summary>
        {item && <NormalizedDetails item={item} />}
        {delegations && record.group && <DelegationDisclosure thread={record.group} />}
        <details open={item ? undefined : true}>
          <summary>{t('collection.sourceRecord')}</summary>
          {record.text && <p>{record.text}</p>}
          <dl>{Object.entries({ id: record.id, work: record.work, direction: record.direction, ...record.detail })
            .filter(([,value]) => value !== undefined && value !== null).map(([key, value]) => <div key={key}>
              <dt>{key}</dt><dd>{key === 'url' && typeof value === 'string' && /^https:\/\//.test(value)
                ? <a href={value} target="_blank" rel="noreferrer">{value}</a>
                : typeof value === 'object' ? JSON.stringify(value) : String(value)}</dd>
            </div>)}</dl>
        </details>
      </details></li>
    })}</ul> : <p className="dt-hint">{t('none')}</p>)}
    {data && (offset > 0 || data.more) && <div className="dt-collection-actions">
      <button className="dt-btn dt-btn-outline" disabled={!offset} onClick={() => setOffset(offset - 10)}>{t('collection.prev')}</button>
      <button className="dt-btn dt-btn-outline" disabled={!data.more} onClick={() => setOffset(offset + 10)}>{t('collection.next')}</button>
    </div>}
  </>
}

function ConsumedMessageRecord({ group, seq, id }: { group: string; seq: number; id: string }) {
  const { call, t } = usePanel()
  const { data, error } = usePoll(() => call('GET collection/records', { query: {
    source: 'dingtalk', group, after: seq - 1, offset: 0, limit: 1, normalized: true,
  } }), [group, seq])
  const record = data?.items.find(item => item.seq === seq && item.id === id)
  if (error || !data) return <LoadState error={error} loading={!data} />
  if (!record) return <p className="dt-hint">{t('none')}</p>
  return record.normalized ? <NormalizedDetails item={record.normalized} /> : <p>{record.text}</p>
}

function ConsumedMessageDisclosure({ group, seq, id }: { group: string; seq: number; id: string }) {
  const { t } = usePanel()
  const [opened, setOpened] = useState(false)
  return <details onToggle={event => setOpened(event.currentTarget.open)}>
    <summary>{t('collection.sourceRecord')}</summary>
    {opened && <ConsumedMessageRecord group={group} seq={seq} id={id} />}
  </details>
}

function VolumeStrip({ source }: { source: Row }) {
  const { t } = usePanel()
  const volume = source.volume ?? []
  const max = Math.max(1, ...volume)
  return <span className="dt-collection-volume" role="img" aria-label={t('collection.volume')}>
    {volume.map((count, index) => <i key={index} style={{ height: `${count / max * 100}%` }}
      title={`${time(source.strip[index]?.from)} – ${time(source.strip[index]?.to)} · ${count}`} />)}
  </span>
}

function CoverageStrip({ source }: { source: Row }) {
  const { t } = usePanel()
  return <span className="dt-collection-strip" role="img" aria-label={t('collection.coverageLabel', {
    gaps: source.gaps, unknown: source.strip.filter(cell => cell.state === 'unknown').length,
  })}>{source.strip.map(({ from, to, state }) =>
    <i key={from} aria-hidden="true" data-state={state} title={`${time(from)} – ${time(to)} · ${t(`collection.coverage.${state}`)}`} />)}</span>
}

export function CollectionPage() {
  const unified = usePanelData().state?.unifiedAssessment
  const { call, t, navigate } = usePanel()
  const [selected, select] = useState<CollectionSource>()
  const [filter, setFilter] = useState<CollectionSource>()
  const [offset, setOffset] = useState(0)
  const [consumptionOffset, setConsumptionOffset] = useState(0)
  const [consumer, setConsumer] = useState<CollectionSource>('dingtalk')
  const [drawer, setDrawer] = useState<'logs' | 'trace' | 'sync'>()
  const [traceQuery, setTraceQuery] = useState('')
  useEffect(() => {
    if (!drawer && !selected) return
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setDrawer(undefined)
      select(undefined)
    }
    document.addEventListener('keydown', closeOnEscape)
    return () => document.removeEventListener('keydown', closeOnEscape)
  }, [drawer, selected])
  const { data, error, reload } = usePoll(() => call('GET collection', { query: { source: filter, offset, ...(consumptionOffset ? { consumptionOffset } : {}) } }), [filter, offset, consumptionOffset])
  const action = useAction((mode: 'check' | 'pull', source?: CollectionSource) => mode === 'check'
    ? call('POST collection/check', { body: source ? { source } : {} })
    : call('POST collection/readback', { body: source ? { source } : {} }), { reload })
  const chooseFilter = (source?: CollectionSource) => { setFilter(source); setOffset(0) }
  const matchesTrace = (...values: unknown[]) => values.some(value => String(value).toLowerCase().includes(traceQuery.trim().toLowerCase()))
  const traces = data?.discovery?.recent.filter(item => matchesTrace(item.group, item.message, item.state, item.admission)) ?? []
  const followTraces = data?.consumption?.scopes.flatMap(scope => scope.rows.filter(row =>
    matchesTrace(scope.title, scope.group, row.message_id, row.state, row.reason)).map(row => ({ scope, row }))) ?? []
  const discoveryCount = (state: string) => data?.discovery?.counts.find(item => item.state === state)?.count ?? 0
  const names = (source: CollectionSource) => t(`collection.source.${source}`)
  const enabled = data?.sources.filter(item => item.state !== 'disabled') ?? []
  const gaps = enabled.filter(item => item.gaps > 0 || item.state === 'attention' || item.history?.state === 'attention')
  return <section className="dt-collection">
    <div className="dt-collection-head"><div><h1>{t('collection.title')}</h1>
      <p className="dt-hint">{t('collection.lastDay')}{data && <> · {time(data.now)}</>}</p></div>
      <button className="dt-btn dt-btn-outline" disabled={action.busy || !enabled.length}
        onClick={() => void action.run('check')}>{t(action.busy ? 'collection.running' : 'collection.check')}</button></div>
    <LoadState error={error} loading={!data} />
    {data && <>
      {gaps.map(gap => <div key={gap.source} className="dt-banner dt-collection-head" role="status"><div className="dt-collection-incident">
        <strong>{t('collection.needsReview', { source: names(gap.source) })}</strong>
        {gap.periods[0] && <p>{time(gap.periods[0].from)} – {time(gap.periods[0].to)}</p>}
        {gap.history?.detail && <p>{gap.history.detail}</p>}
        {gap.next && <small>{t('collection.retryAt', { time: time(gap.next) })}</small>}
      </div><button className="dt-btn dt-btn-outline" disabled={action.busy || !!gap.busy}
        onClick={() => void action.run('pull', gap.source)}>{t('collection.readback')}</button></div>)}
      {!gaps.length && enabled.length > 0 && <p className="dt-hint">{t('collection.noKnownGaps')}</p>}
      <dl className="dt-collection-summary">
        <div><dt>{t('collection.enabled')}</dt><dd>{enabled.length} / {data.sources.length}</dd></div>
        <div><dt>{t('collection.new')}</dt><dd>{data.sources.reduce((n, item) => n + item.count, 0)}</dd></div>
        <div><dt>{t('collection.recovered')}</dt><dd>{data.sources.reduce((n, item) => n + item.recovered, 0)}</dd></div>
        <div><dt>{t('collection.gaps')}</dt><dd>{data.sources.reduce((n, item) => n + item.gaps, 0)}</dd></div>
      </dl>
      <div className="dt-collection-head"><h2>{t('collection.sources')}</h2>
        <button className="dt-btn dt-btn-ghost" onClick={() => setDrawer('logs')}>{t('collection.logs')} ›</button>
        <div className="dt-collection-key"><span><i className="dt-collection-volume-key" />{t('collection.volume')}</span>{(['checked','recovered','gap','unknown'] as const).map(state =>
          <span key={state}><i data-state={state} />{t(`collection.coverage.${state}`)}</span>)}</div></div>
      <div className="dt-collection-table">
        <div className="dt-collection-grid dt-collection-label">
          <span>{t('collection.source')}</span><span>{t('collection.status')}</span><span className="dt-collection-axis"><time>{time(data.now - 24 * 60 * 60 * 1000)}</time><time>{time(data.now)}</time></span>
          <span>{t('collection.new')}</span><span>{t('collection.recovered')}</span><span>{t('collection.lastCheck')}</span>
        </div>
        {data.sources.map(source => <div key={source.source}>
          <button className="dt-collection-grid dt-collection-source" aria-expanded={selected === source.source && !drawer}
            onClick={() => { setDrawer(undefined); select(selected === source.source ? undefined : source.source) }}>
            <span className="dt-collection-identity"><strong>{names(source.source)}</strong><small>{t(`collection.method.${source.source}`)}</small></span>
            <span data-health={source.state}>{source.codex ? <>
              {t(source.history?.state === 'attention' ? 'collection.codex.retry' :
                source.state === 'attention' ? 'collection.status.attention' :
                source.codex.remaining ? 'collection.codex.pending' : 'collection.codex.poll')}
              <small>{t('collection.codex.affected', { count: source.codex.affected })}</small>
            </> : t(`collection.status.${source.state}`)}
              {source.listener === 'listening' && <small>{t('collection.listening')}</small>}</span>
            <span className="dt-collection-chart">
              {source.volume && source.state !== 'disabled' && <VolumeStrip source={source} />}
              {source.state !== 'disabled' && <CoverageStrip source={source} />}
              {source.state === 'disabled' && <span className="dt-hint">—</span>}
            </span>
            <span className="dt-collection-row-count"><small>{t('collection.new')}</small>{source.state === 'disabled' ? '—' : source.count}</span>
            <span className="dt-collection-row-count"><small>{t('collection.recovered')}</small>{source.state === 'disabled' ? '—' : source.recovered}</span><time className="dt-collection-last-check">{source.codex && <small>{t('collection.codex.complete')}</small>}
              {time(source.codex ? source.codex.complete : source.last)}</time>
          </button>
          {selected === source.source && !drawer && <aside className="dt-collection-drawer dt-collection-source-detail" aria-label={names(source.source)}>
            <div className="dt-collection-head"><h2>{names(source.source)}</h2>
              <button className="dt-btn dt-btn-outline" onClick={() => select(undefined)}>{t('collection.close')}</button></div>
            {source.state !== 'disabled' && <>
              <p>{t('collection.new')} {source.count} · {t('collection.recovered')} {source.recovered}</p>
              {source.volume && <VolumeStrip source={source} />}
              <CoverageStrip source={source} />
            </>}
            {source.periods.map(period => <p key={period.from}>{t('collection.coverage.gap')} · {time(period.from)} – {time(period.to)}</p>)}
            <p className="dt-hint">{t(`collection.scope.${source.source}`)}</p>
            {source.jenkins && <p>{source.jenkins.name} · {t(environment(source.jenkins.environment))}</p>}
            {source.source === 'jenkins' && <p className="dt-hint">{t('collection.jenkins.productionUnavailable')}</p>}
            {source.codex && <>
              <p>{t('collection.codex.latest')} · {time(source.codex.latest)} · {t('collection.codex.complete')} · {time(source.codex.complete)}</p>
              <p>{t('collection.codex.backlog', { count: source.codex.remaining })} · {t('collection.codex.access', {
                roots: source.codex.workspaces, files: source.codex.files,
              })}</p>
              <p>{t('collection.codex.gaps', { count: source.codex.gaps })}
                {source.codex.reasons.map(reason => <span key={reason}> · {t(`collection.codex.${reason}`)}</span>)}</p>
            </>}
            {source.check && <p>{t('collection.check')} · {time(source.check.at)} · {source.check.detail}</p>}
            {source.history && <p>{t('collection.readback')} · {time(source.history.at)} · {source.history.detail}</p>}
            <div className="dt-collection-actions">
              <button className="dt-btn dt-btn-outline" disabled={action.busy || !!source.busy || source.state === 'disabled'}
                onClick={() => void action.run('pull', source.source)}>{t('collection.readback')}</button>
              <button className="dt-btn dt-btn-outline" disabled={action.busy || !!source.busy || source.state === 'disabled'}
                onClick={() => void action.run('check', source.source)}>{t('collection.check')}</button>
              <button className="dt-btn dt-btn-ghost" onClick={() => { chooseFilter(source.source); setDrawer('logs') }}>
                {t('collection.onlyLogs')}</button>
            </div>
            {source.state !== 'disabled' && !source.blocked && <Records source={source.source} delegations={source.delegations} />}
          </aside>}
        </div>)}
      </div>
      <p className="dt-hint">{t('collection.caption')}</p>
      <div className="dt-collection-head"><h2>{t('collection.consumer')}</h2>
        {consumer === 'dingtalk' && <button className="dt-btn dt-btn-ghost" onClick={() => setDrawer('trace')}>{t('collection.trace')} ›</button>}
      </div>
      <div className="dt-collection-actions" role="group" aria-label={t('collection.consumer')}>
        {(['dingtalk', 'codex', 'superagent', 'jenkins'] as const).map(source =>
          <button key={source} className="dt-btn dt-btn-outline" aria-pressed={consumer === source}
            onClick={() => setConsumer(source)}>{names(source)}</button>)}
      </div>
      {consumer === 'dingtalk' ? <div className="dt-collection-consumers">
      {data.discovery && <section className="dt-collection-consumer-card">
        <div><h2>{t('collection.discovery.title')}</h2><p className="dt-hint">{t('collection.discoveryCumulative')} · {t(`collection.mode.${data.discovery.mode}`)}</p></div>
        <dl className="dt-collection-metrics">
          <div><dt>{t('collection.discoveryNewMatter')}</dt><dd>{discoveryCount('matter')}</dd></div>
          <div><dt>{t('collection.discoveryExisting')}</dt><dd>{discoveryCount('existing')}</dd></div>
          <div><dt>{t('collection.discoveryRouteFailed')}</dt><dd data-error={discoveryCount('route-failed') > 0}>{discoveryCount('route-failed')}</dd></div>
          <div><dt>{t('collection.discoveryMessages')}</dt><dd>{data.discovery.lastDay.messages}</dd></div>
        </dl>
        <details className="dt-collection-consumer-details"><summary>{t('collection.diagnostics')}</summary>
        <p>{t('collection.discovery.day', data.discovery.lastDay)} · {t('collection.discovery.matter', { state: t(data.discovery.matterEnabled ? 'collection.follow.on' : 'collection.follow.off') })}</p>
        <p className="dt-hint">{t('collection.discoveryStateMeaning')}</p>
        <p className="dt-hint">{t('collection.runCounters')}</p>
        <p>{t('collection.discovery.metrics', { mode: t(`collection.mode.${data.discovery.mode}`), push: data.discovery.push, scans: data.discovery.scans,
          errors: data.discovery.errors, success: time(data.discovery.lastSuccess || undefined) })}</p>
        <details open><summary>{t('collection.discovery.counts')}</summary>
          <ul className="dt-list">{data.discovery.counts.map(item => <li key={item.state}>{item.state} · {item.count}</li>)}</ul>
        </details>
        <details><summary>{t('collection.discovery.recent')}</summary>
          <ul className="dt-list">{data.discovery.recent.map(item => <li key={item.group+item.message}>
            <time>{time(item.updated)}</time> · {item.group} · {item.message} · {item.state}
            <p>{t('collection.discovery.admission',{admission:item.admission,seq:item.seq})}</p>
            <p>{t('collection.discovery.route',{owner:item.owner??'—',decision:item.decision??'—'})}</p>
            {!!item.failures && <p>{t('collection.discovery.retry',{count:item.failures,retry:time(item.retryAt)})}</p>}
            {!!item.seq && <ConsumedMessageDisclosure group={item.group} seq={item.seq} id={item.record} />}
          </li>)}</ul>
        </details>
        </details>
      </section>}
      {!data.discovery && <p className="dt-hint">{unified ? '事项发现和归属见「评估」。下方仅统计已有事项的跟进。' : t('collection.discoveryUnavailable')}</p>}
      {!data.consumption && <p className="dt-hint">{t('collection.follow.disabled')}</p>}
      {data.consumption && <section className="dt-collection-consumer-card">
        <h2>{t(data.consumption.live ? 'collection.follow.live' : 'collection.follow.title')}</h2>
        <dl className="dt-collection-metrics">
          <div><dt>{t('collection.followScopes')}</dt><dd>{data.consumption.scopes.length}</dd></div>
          <div><dt>{t('collection.follow.pending')}</dt><dd>{data.consumption.scopes.reduce((sum, scope) => sum + scope.pending, 0)}</dd></div>
          <div><dt>{t('collection.follow.deferred')}</dt><dd>{data.consumption.scopes.reduce((sum, scope) => sum + scope.deferred, 0)}</dd></div>
          <div><dt>{t('collection.runErrors')}</dt><dd>{data.consumption.errors}</dd></div>
        </dl>
        <details className="dt-collection-consumer-details"><summary>{t('collection.diagnostics')}</summary>
        <p className="dt-hint">{t('collection.scopeCounter')}</p>
        <p>{t(data.consumption.paused ? 'collection.follow.paused' : data.consumption.authorized ? 'collection.follow.ready' : 'collection.follow.unavailable')}
          {' · '}{t('collection.follow.push', { state: t(data.consumption.pushEnabled ? 'collection.follow.on' : 'collection.follow.off') })}</p>
        <p>{t('collection.follow.metrics', { push: data.consumption.push, merged: data.consumption.merged, pull: data.consumption.pull,
          found: data.consumption.pullFound, initial: data.consumption.initialRead, errors: data.consumption.errors, success: time(data.consumption.lastSuccess || undefined) })}</p>
        <p>{t('collection.follow.activity', { push: time(data.consumption.lastPush || undefined), pull: time(data.consumption.lastPull || undefined),
          count: data.consumption.scopes.length })}</p>
        {!!data.consumption.actions.length && <details><summary>{t('collection.follow.actions')}</summary>
          <ul className="dt-list">{data.consumption.actions.map(action=><li key={action.intent}>
            {time(action.updated)} · <button className="dt-textlink" onClick={()=>navigate({page:'execution',id:action.matterId??action.workId})}>查看事项</button> · {action.workId} · {action.kind} · {action.state} · {action.intent}
          </li>)}</ul>
        </details>}
        {data.consumption.lastError && <p role="status">{data.consumption.lastError}</p>}
        {data.consumption.scopes.map(scope => <details key={scope.work + scope.group}>
          <summary>{scope.title} · {scope.group} · {t('collection.follow.scope', { pending: scope.pending, deferred: scope.deferred })}{data.consumption?.live && <> · {t('collection.follow.confirmed', { count: scope.confirmed })}</>}</summary>
          <button className="dt-textlink" onClick={()=>navigate({page:'execution',id:scope.matterId??scope.work})}>打开事项 · {scope.title}</button>
          <p>{t('collection.follow.progress', { seq: scope.lastSeq, waterline: scope.waterline,
            backlog: scope.backlog.count, oldest: time(scope.backlog.oldest), versions: scope.versions, recovered: scope.recovered,
            delay: Math.round(scope.maxDelay / 1000) })}</p>
          <p>{t('collection.follow.messages', { last: time(scope.at || undefined), oldest: time(scope.oldest || undefined), total: scope.total })}</p>
          {[scope.scan, scope.actual].map((diff, i) => diff && <p key={i}>
            {t(i ? 'collection.follow.actual' : 'collection.follow.scan')} · {time(diff.at)} · {t('collection.follow.diff', {
              waterline: diff.waterline, status: t(diff.comparable ? 'collection.follow.comparable' : 'collection.follow.crossTime'),
              raw: diff.raw, old: diff.old, shadow: diff.shadow, oldOnly: diff.oldOnly, shadowOnly: diff.shadowOnly })}
            {' · '}{t('collection.follow.reasons', { missing: diff.oldMissingRecord, excluded: diff.oldExcluded, deferred: diff.oldDeferred })}
            {diff.actual !== undefined && <> · {t('collection.follow.missing', { actual: diff.actual, missing: diff.actualMissing ?? 0 })} · {t('collection.follow.selection', { selected: diff.selected, missing: diff.actualSelectedMissing ?? 0 })}</>}
          </p>)}
          <ul className="dt-list">{scope.rows.map(row => <li key={row.message_id}>
            <time>{time(row.event_at)}</time> · {row.message_id} · {t(row.state === 'pending' ? 'collection.follow.pending' :
              row.state === 'excluded' ? 'collection.follow.excluded' : 'collection.follow.deferred')} · {row.reason} · {row.first_seq} → {row.latest_seq}
            {row.confirmedBatch && <> · {t('collection.follow.batch',{batch:row.confirmedBatch})}</>}{row.oldCandidate && <> · {t('collection.follow.oldCandidate')}</>}{row.actualInput && <> · {t('collection.follow.actual')}</>}
            <ConsumedMessageDisclosure group={scope.group} seq={row.latest_seq} id={row.message_id} />
          </li>)}</ul>
          <div className="dt-collection-actions">
            <small>{scope.total} · {scope.rows.length ? scope.offset + 1 : 0}–{Math.min(scope.offset + scope.rows.length, scope.total)}</small>
            <button className="dt-btn dt-btn-outline" disabled={!scope.offset} onClick={() => setConsumptionOffset(Math.max(0, scope.offset - 30))}>{t('collection.prev')}</button>
            <button className="dt-btn dt-btn-outline" disabled={scope.offset + 30 >= scope.total} onClick={() => setConsumptionOffset(scope.offset + 30)}>{t('collection.next')}</button>
          </div>
        </details>)}
        </details>
      </section>}
        {(data.discovery || data.consumption) && <button className="dt-btn dt-btn-ghost" onClick={() => setDrawer('sync')}>{t('collection.pushPull')} ›</button>}
      </div> : <div className="dt-collection-consumer-card">
        {consumer === 'codex' && data.codexConsumption ? <>
          <div className="dt-collection-head">
            <h2>{names(consumer)} · {t(data.codexConsumption.mode === 'live' ? 'collection.codex.follow' : 'collection.diagnostics')}</h2>
            <span className="dt-hint">{unified ? '统一事项评估 · 以下为执行回流' : <>{t('collection.codex.discovery')} · {t(data.codexConsumption.discovery === 'live'
              ? 'collection.codex.discoveryLive' : data.codexConsumption.discovery === 'shadow'
              ? 'collection.codex.discoveryShadow' : 'collection.codex.discoveryOff')}</>}</span>
          </div>
          <dl className="dt-collection-metrics">
            <div><dt>{t('collection.codex.threads')}</dt><dd>{data.codexConsumption.threads}</dd></div>
            <div><dt>{t('collection.codex.candidates')}</dt><dd>{data.codexConsumption.candidates}</dd></div>
            <div><dt>{t('collection.codex.adopted')}</dt><dd>{data.codexConsumption.adopted}</dd></div>
            <div><dt>{t('collection.codex.failed')}</dt><dd data-error={data.codexConsumption.failed > 0}>{data.codexConsumption.failed}</dd></div>
          </dl>
          <p className="dt-hint">{t(!data.codexConsumption.available ? 'collection.codex.scopeUnavailable'
            : data.codexConsumption.mode === 'shadow' ? 'collection.codex.shadow'
            : data.codexConsumption.subscriptions ? 'collection.codex.live' : 'collection.codex.empty')}</p>
          <details className="dt-collection-consumer-details" open={!!(data.codexConsumption.gaps || data.codexConsumption.unavailable)}>
            <summary>{t('collection.diagnostics')}</summary>
            <dl className="dt-collection-metrics">
              <div><dt>{t('collection.codex.subscriptions')}</dt><dd>{data.codexConsumption.subscriptions}</dd></div>
              <div><dt>{t('collection.codex.turns')}</dt><dd>{data.codexConsumption.turns}</dd></div>
              <div><dt>{t('collection.codex.excluded')}</dt><dd>{data.codexConsumption.excluded}</dd></div>
              <div><dt>{t('collection.codex.delegationCandidates')}</dt><dd>{data.codexConsumption.delegations}</dd></div>
            </dl>
            <div className="dt-collection-incident">
              <span>{t('collection.codex.gapsLabel')} · {data.codexConsumption.gaps}</span>
              <span>{t('collection.codex.unavailable')} · {data.codexConsumption.unavailable}</span>
              <span>{t('collection.codex.last')} · {time(data.codexConsumption.last || undefined)}</span>
            </div>
          </details>
          {data.codexConsumption.recent.length > 0 && <details className="dt-collection-consumer-details"><summary>{t('collection.codex.recent')}</summary>
            <ul className="dt-list dt-collection-records">{data.codexConsumption.recent.map(row=><li key={row.target+row.turn+row.revision}>
              <details><summary>{time(row.at)} · {t('collection.codex.delivery.'+row.state as 'collection.codex.delivery.candidate')} · {row.turn}</summary>
                <p>{row.target} · {row.thread}</p><p>{t('collection.codex.quiet')} · {time(row.due)}</p>{row.reason && <p>{row.reason}</p>}
              </details></li>)}</ul></details>}
        </> : <><strong>{names(consumer)}</strong>
          <p>{unified && consumer === 'codex' ? '事项发现和归属见「评估」。执行回流未启用。' : t(consumer === 'codex' ? 'collection.codex.legacy'
            : consumer === 'jenkins' && data.sources.find(source => source.source === consumer)?.state === 'disabled'
              ? 'collection.consumerDisabled' : consumer === 'superagent' ? 'collection.consumerReconcile' : 'collection.consumerCollected')}</p>
        </>}
      </div>}
      {drawer && <aside className="dt-collection-drawer" aria-label={t(drawer === 'logs' ? 'collection.logs' : drawer === 'trace' ? 'collection.trace' : 'collection.pushPull')}>
        <div className="dt-collection-head"><strong>{t(drawer === 'logs' ? 'collection.logs' : drawer === 'trace' ? 'collection.trace' : 'collection.pushPull')}</strong>
          <button className="dt-btn dt-btn-outline" onClick={() => setDrawer(undefined)}>{t('collection.close')}</button></div>
        {drawer === 'logs' ? <>
      <div className="dt-collection-head"><select className="dt-input" aria-label={t('collection.source')} value={filter ?? ''}
          onChange={event => chooseFilter((event.target.value || undefined) as CollectionSource | undefined)}>
          <option value="">{t('collection.allSources')}</option>
          {data.sources.map(item => <option key={item.source} value={item.source}>{names(item.source)}</option>)}
        </select></div>
      {data.logs.items.length ? <ul className="dt-list dt-collection-logs">{data.logs.items.map(item => <li key={item.seq}>
        <time>{time(item.at)}</time><b>{names(item.source)}</b><span>{t(item.kind === 'gap' ? 'collection.coverage.gap' :
          item.kind === 'check' ? 'collection.check' : item.kind === 'correction' ? 'collection.correction' : 'collection.readback')}</span><details><summary>{item.detail}</summary><p>{time(item.at)} · {names(item.source)}</p><button className="dt-btn dt-btn-ghost" onClick={() => { select(item.source); setDrawer(undefined) }}>{t('collection.sourceRecord')}</button></details>
      </li>)}</ul> : <p className="dt-hint">{t('none')}</p>}
      <div className="dt-collection-actions">
        <small>{t('collection.logCount', { count: data.logs.total })}</small>
        <button className="dt-btn dt-btn-outline" disabled={!offset} onClick={() => setOffset(offset - 5)}>{t('collection.prev')}</button>
        <button className="dt-btn dt-btn-outline" disabled={offset + 5 >= data.logs.total} onClick={() => setOffset(offset + 5)}>{t('collection.next')}</button>
      </div>
        </> : drawer === 'trace' ? <>
          <input className="dt-input" value={traceQuery} onChange={event => setTraceQuery(event.target.value)}
            aria-label={t('collection.traceSearch')} placeholder={t('collection.traceSearch')} />
          <p className="dt-hint">{t('collection.traceRecent')}</p>
          <h3>{t('collection.discovery.title')}</h3>
          <ul className="dt-list dt-collection-records">{traces.map(item =>
            <li key={item.group + item.message}><details><summary>{time(item.updated)} · {item.state} · {item.message}</summary>
              <p>{item.group} · {t('collection.discovery.admission', { admission: item.admission, seq: item.seq })}</p>
              <p>{t('collection.discovery.route', { owner: item.owner ?? '—', decision: item.decision ?? '—' })}</p>
              {!!item.seq && <ConsumedMessageDisclosure group={item.group} seq={item.seq} id={item.record} />}
            </details></li>)}</ul>
          <h3>{t('collection.followTrace')}</h3>
          <ul className="dt-list dt-collection-records">{followTraces.map(({ scope, row }) =>
            <li key={JSON.stringify([scope.work, scope.group, row.message_id])}><details>
              <summary>{scope.title} · {row.message_id} · {t(row.state === 'pending' ? 'collection.follow.pending' : row.state === 'excluded' ? 'collection.follow.excluded' : 'collection.follow.deferred')}</summary>
              <p>{scope.group} · {row.reason} · {row.first_seq} → {row.latest_seq}</p>
              {row.confirmedBatch && <p>{t('collection.follow.batch', { batch: row.confirmedBatch })}</p>}
              <ConsumedMessageDisclosure group={scope.group} seq={row.latest_seq} id={row.message_id} />
            </details></li>)}</ul>
          {!traces.length && !followTraces.length && <p className="dt-hint">{t('none')}</p>}
        </> : <>
          <p className="dt-hint">{t('collection.runCounters')}</p>
          {data.discovery && <p>{t('collection.discovery.title')} · {t('collection.discovery.metrics', { mode: t(`collection.mode.${data.discovery.mode}`), push: data.discovery.push, scans: data.discovery.scans, errors: data.discovery.errors, success: time(data.discovery.lastSuccess || undefined) })}</p>}
          {data.consumption && <><p>{t('collection.follow.activity', { push: time(data.consumption.lastPush || undefined), pull: time(data.consumption.lastPull || undefined), count: data.consumption.scopes.length })}</p>
            <p>{t('collection.follow.metrics', { push: data.consumption.push, merged: data.consumption.merged, pull: data.consumption.pull, found: data.consumption.pullFound, initial: data.consumption.initialRead, errors: data.consumption.errors, success: time(data.consumption.lastSuccess || undefined) })}</p></>}
        </>}
      </aside>}
    </>}
  </section>
}
