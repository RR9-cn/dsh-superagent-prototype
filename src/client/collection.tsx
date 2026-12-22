import { useEffect, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { NormalizedItem } from '../app/collection/normalize.ts'
import type { CollectionSource } from '../app/collection/store.ts'
import { ApiError, usePoll } from './api.ts'
import { useAction, usePanel } from './provider.tsx'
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
  const { call, t } = usePanel()
  const [selected, select] = useState<CollectionSource>()
  const [filter, setFilter] = useState<CollectionSource>()
  const [offset, setOffset] = useState(0)
  const [drawer, setDrawer] = useState<'logs'>()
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
  const { data, error, reload } = usePoll(() => call('GET collection', { query: { source: filter, offset } }), [filter, offset])
  const action = useAction((mode: 'check' | 'pull', source?: CollectionSource) => mode === 'check'
    ? call('POST collection/check', { body: source ? { source } : {} })
    : call('POST collection/readback', { body: source ? { source } : {} }), { reload })
  const chooseFilter = (source?: CollectionSource) => { setFilter(source); setOffset(0) }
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
      {drawer && <aside className="dt-collection-drawer" aria-label={t('collection.logs')}>
        <div className="dt-collection-head"><strong>{t('collection.logs')}</strong>
          <button className="dt-btn dt-btn-outline" onClick={() => setDrawer(undefined)}>{t('collection.close')}</button></div>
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
      </aside>}
    </>}
  </section>
}
