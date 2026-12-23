/**
 * Messages: every message that came in, newest first, with what DSH did with it and the work it went to. The Source state,
 * Threads and Decision log it replaces as tabs stay one click away under it.
 */
import { receiptLabel, workerLabel } from './worker-labels.ts'
import { useEffect, useState } from 'react'
import { MESSAGE_RESULTS, type ApiResponse, type MessageResult } from '../app/api.ts'
import { ticketMark } from './marks.ts'
import { usePoll } from './api.ts'
import { Button, Icon, Input, Pill, Tag, type TagTone } from './controls.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { CollectionPage } from './collection.tsx'
import type { Route } from './route.ts'
import { actorName, reasonLabel, valueLabel } from './text.ts'
import { Hint, LoadMore, LoadState, When } from './widgets.tsx'

type Item = ApiResponse<'GET messages'>['items'][number]
const TONE: Record<Item['result'], TagTone> = { new: 'info', filed: 'outline', ignored: 'quiet', failed: 'danger', judging: 'neutral', filtered: 'quiet' }
const SUBPAGES = ['messages', 'source', 'trigger', 'eval'] as const

/** The pages under Messages: the message list, and the Source state, Threads and Decisions it summarizes. */
export function MessagePages({ current }: { current: typeof SUBPAGES[number] }) {
  const { t, navigate } = usePanel()
  return <div className="dt-subtabs dt-message-pages" role="tablist" aria-label={t('tab.messages')}>
    {SUBPAGES.map(page => <button key={page} type="button" role="tab" aria-selected={page === current} className="dt-subtab"
      onClick={() => navigate({ page } as Route, true)}>{t(page === 'messages' ? 'messages.list' : `tab.${page}`)}</button>)}
  </div>
}

function MessageLine({ item }: { item: Item }) {
  const { t, navigate } = usePanel()
  const open = item.thread ? () => navigate({ page: 'trigger', id: item.thread!, query: { trigger: item.id } }) : undefined
  const reason = reasonLabel(t, item.reason)
  return <li className="dt-row dt-message">
    <div className="dt-row-main">
      <div className="dt-row-meta"><span className="dt-mono"><When at={item.at} /></span><strong className="dt-event-actor">{item.operator ? item.source === 'dingtalk' ? t('replay.you') : t('messages.youVia', { source: valueLabel(t, 'source', item.source) })
          : item.senderName ?? actorName(t, item.actor)}</strong>
        {!item.human && <Tag tone="quiet">{t('messages.bot')}</Tag>}</div>
      <div className="dt-row-title">{open ? <button type="button" className="dt-open dt-message-text" onClick={open}>{item.text || t('empty')}</button>
        : <span className="dt-message-text">{item.text || t('empty')}</span>}</div>
      <div className="dt-work-dsh">
        <Tag tone={TONE[item.result]}>{t(`messages.result.${item.result}`)}</Tag>
        {item.work && <button type="button" className="dt-textlink" onClick={() => navigate({ page: 'execution', id: item.work!.id })}>{item.work.title}</button>}
        {item.via && <span>{t('work.placed', { via: t(`work.via.${item.via as 'quote'}`) })}</span>}
        {reason && <span className="dt-hint-inline dt-ellipsis" title={reason}>{reason}</span>}
      </div>
    </div>
  </li>
}

type UnifiedView = NonNullable<ApiResponse<'GET assessment'>>
type AssessmentItem = UnifiedView['items'][number]
const outcomeLabels: Record<string, string> = {
  worker:'直达事项',receipt:'核对回执',
  filtered: '订阅已过滤',
  pending: '待评估',
  running: '评估中',
  defer: '待补上下文',
  done: '已评估',
  ignore: '忽略',
  failed: '异常',
  blocked: '不可读取',
  existing: '归入已有',
  new: '新建事项',
}
const outcomeTones: Record<string, TagTone> = {
  pending: 'neutral',
  running: 'info',
  defer: 'outline',
  ignore: 'quiet',
  failed: 'danger',
  existing: 'info',
  new: 'info',
}
function currentOutcomes(item: AssessmentItem) {
  return item.results.filter((r) => r.effective).map((r) => r.fragment.outcome)
}
function sender(item: AssessmentItem) {
  return [
    item.source === 'codex' ? 'Codex' : '钉钉',
    item.message.self
      ? '你'
      : item.message.role === 'assistant'
        ? '助手'
        : (item.message.sender.name ?? item.message.sender.id ?? (item.message.attributionUncertain ? '发言人待确认' : '成员')),
  ].join(' · ')
}
function Subscription() {
  const { call } = usePanel()
  const groups = usePoll(() => call('GET assessment/subscription'), [])
  const [draft, setDraft] = useState('')
  const name = draft.trim()
  const change = useAction(async (action: 'add' | 'remove', name: string) => {
    await call('POST assessment/subscription', { body: { action, name } })
    if (action === 'add') setDraft('')
    await groups.reload()
  })
  const duplicate = groups.data?.includes(name)
  return <section className="dt-assessment-section">
    <h2>忽略群聊</h2>
    <p className="dt-hint">我会跳过这些钉钉群的新消息，包括 @我。完整群名相同的群都会被忽略。仍可查历史、主动拉取消息。</p>
    <LoadState error={groups.error} loading={!groups.data} />
    {groups.data && <div className="dt-assessment-list">
      <form className="dt-assessment-line" onSubmit={event => {
        event.preventDefault()
        if (name && !duplicate) void change.run('add', name)
      }}>
        <Input aria-label="完整群名" placeholder="输入完整群名" value={draft} disabled={change.busy}
          onChange={event => setDraft(event.target.value)} />
        <Button type="submit" variant="primary" disabled={!name || duplicate || change.busy}>{duplicate ? '已添加' : '添加'}</Button>
      </form>
      {!groups.data.length && <div className="dt-assessment-line"><p>还没有忽略的群聊</p></div>}
      {groups.data.map(group => <div className="dt-assessment-line" key={group}>
        <span>{group}</span>
        <Button disabled={change.busy} aria-label={`移除 ${group}`} onClick={() => void change.run('remove', group)}>移除</Button>
      </div>)}
    </div>}
  </section>
}

function UnifiedMessages() {
  const { call, navigate, t } = usePanel()
  const [tab, setTab] = useState('消息')
  const [source, setSource] = useState<'dingtalk' | 'codex' | undefined>()
  const [status, setStatus] = useState<string>()
  const [search, setSearch] = useState('')
  const [period, setPeriod] = useState(86400000)
  const [folded, setFolded] = useState(false)
  const [opened, setOpened] = useState<string>()
  const [inspecting, setInspecting] = useState(false)
  const [selectedMatter, setSelectedMatter] = useState<string>()
  const [correcting, setCorrecting] = useState<{ inputId: string; resultId: string }>()
  const [target, setTarget] = useState('')
  const [reason, setReason] = useState('')
  const [notice, setNotice] = useState('')
  const [before, setBefore] = useState<number>()
  const [diagnostics, setDiagnostics] = useState(false)
  const [offset, setOffset] = useState(0)
  const [query, setQuery] = useState('')
  const [linkedBefore, setLinkedBefore] = useState<number>()
  const [linkedMessage, setLinkedMessage] = useState<string>()
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 200)
    return () => clearTimeout(timer)
  }, [search])
  useEffect(() => {
    setInspecting(false)
    setCorrecting(undefined)
    setLinkedMessage(undefined)
  }, [source, status, query, period, before])
  const matters = usePoll(() => call('GET assessment/matters'), [])
  const collection = usePoll(async () => (tab === '来源' ? call('GET collection', {}) : undefined), [tab])
  const works = usePoll(
    async () =>
      tab === '评估' || tab === '执行'
        ? call('GET works', { query: { tracking: 'all', limit: 100, offset: tab === '执行' ? offset : 0 } })
        : undefined,
    [tab, offset],
  )
  const filtered = usePoll(
    () =>
      call('GET assessment', {
        query: { source, status, before, q: query || undefined, from: period ? Date.now() - period : undefined },
      }),
    [source, status, before, query, period],
  )
  const matter = matters.data?.find((m) => m.id === selectedMatter) ?? matters.data?.[0]
  const linked = usePoll(
    async () =>
      (tab === '事项' || linkedMessage) && matter
        ? { id: matter.id, page: await call('GET assessment', { query: { target: matter.id, before: linkedBefore } }) }
        : undefined,
    [tab, matter?.id, linkedBefore, linkedMessage],
  )
  const page = linked.data?.id === matter?.id ? linked.data?.page : undefined
  const refresh = async () => {
    setLinkedMessage(undefined)
    await Promise.all([filtered.reload(), matters.reload(), linked.reload()])
  }
  const retry = useAction(async (id: string,fragment?:string) => {
    const result = await call('POST assessment/retry', { body: { id,fragment } })
    setNotice(result.retried ? '已重新排队' : '消息状态已变化，请查看最新结果')
    await refresh()
  })
  const undo = useAction(async (inputId: string, resultId: string) => {
    const result = await call('POST assessment/correct', { body: { inputId, resultId, undo: true, reason: '撤销上次归属订正' } })
    setNotice(result.corrected ? '已恢复原归属，未重放执行动作。' : '原归属已变化，无法撤销。')
    setCorrecting(undefined)
    await refresh()
  })
  const correct = useAction(async () => {
    if (!correcting || !reason.trim()) return
    const result = await call('POST assessment/correct', {
      body: { ...correcting, target: target || undefined, reason: reason.trim() },
    })
    setNotice(result.corrected ? '归属已订正' : '归属已变化，请重新打开消息')
    setCorrecting(undefined)
    await refresh()
  })
  const view = filtered.data
  if (!view || filtered.error) return <LoadState error={filtered.error} loading={!filtered.error} />
  const selected = linkedMessage ? page?.items.find(item => item.id === linkedMessage) : view.items.find((item) => item.id === opened) ?? view.items[0]
  const total = Object.values(view.counts).reduce((n, c) => n + c, 0)
  const title = (id?: string) => matters.data?.find((m) => m.id === id)?.title
  const select = (item: AssessmentItem) => {
    setLinkedMessage(undefined)
    setOpened(item.id)
    setNotice('')
    setInspecting(true)
    setCorrecting(undefined)
  }
  const selectFilter = (value?: string) => {
    setStatus(value)
    setBefore(undefined)
    setInspecting(false)
    setTab('消息')
  }
  const assessmentCount = (name: string) =>
    name === 'pending'
      ? (view.counts.pending ?? 0) + (view.counts.running ?? 0)
      : name === 'failed'
        ? (view.counts.failed ?? 0) + (view.counts.blocked ?? 0)
        : name === 'defer'
          ? Math.max(view.outcomes.defer ?? 0, view.counts.defer ?? 0)
          : (view.outcomes[name] ?? 0)
  const tabs = (
    <div className="dt-subtabs dt-message-pages" role="tablist" aria-label="消息中心">
      {['消息', '事项', '来源', '订阅', '评估', '执行'].map((name) => (
        <button
          type="button"
          key={name}
          role="tab"
          className="dt-subtab"
          aria-selected={name === tab}
          onClick={() => {
            setTab(name)
            setInspecting(false)
            setCorrecting(undefined)
            setLinkedMessage(undefined)
          }}
        >
          {name}
        </button>
      ))}
    </div>
  )
  const metrics = (
    <div className="dt-assessment-filters">
      <Pill active={!status} onClick={() => selectFilter()}>
        全部 {total}
      </Pill>
      {['pending', 'defer', 'new', 'existing', 'ignore', 'failed'].map((name) => (
        <Pill key={name} active={status === name} onClick={() => selectFilter(status === name ? undefined : name)}>
          {outcomeLabels[name]} <strong>{assessmentCount(name)}</strong>
        </Pill>
      ))}
    </div>
  )
  const goToResult = (value?: string) => {
    setSearch('')
    setQuery('')
    selectFilter(value)
  }
  if (tab === '订阅') return <>{tabs}<Subscription /></>
  if (tab === '来源')
    return (
      <>
        {tabs}
        <LoadState error={collection.error} loading={!collection.data} />
        {['来源采集 · 最近 24 小时', '关联证据'].map((heading, index) => (
          <section className="dt-assessment-section" key={heading}>
            <h2>{heading}</h2>
            <div className="dt-assessment-list">
              {collection.data?.sources
                .filter((s) => ['codex', 'dingtalk'].includes(s.source) === (index === 0))
                .map((s) => (
                  <div key={s.source} className="dt-assessment-line">
                    <div>
                      <strong>
                        {s.source === 'dingtalk'
                          ? '钉钉'
                          : s.source === 'codex'
                            ? 'Codex'
                            : s.source === 'jenkins'
                              ? 'Jenkins'
                              : 'SuperAgent'}
                      </strong>
                      <p>
                        采集 {s.count} 条 · 补采 {s.recovered} 条 · 缺口 {s.gaps}
                        {s.last && (
                          <>
                            {' '}
                            · 最近一条 <When at={new Date(s.last).toISOString()} />
                          </>
                        )}
                      </p>
                      {index === 1 && <p>{s.source === 'jenkins' ? '构建结果' : '执行回执'}作为关联证据，不单独创建事项。</p>}
                    </div>
                    {index === 0 ? (
                      <Button
                        variant="outline"
                        onClick={() => {
                          setSource(s.source as 'codex' | 'dingtalk')
                          setPeriod(86400000)
                          goToResult()
                        }}
                      >
                        查看消息
                      </Button>
                    ) : (
                      <Button variant="outline" onClick={() => setTab('执行')}>
                        查看执行
                      </Button>
                    )}
                  </div>
                ))}
            </div>
          </section>
        ))}
        <Button variant="outline" onClick={() => setDiagnostics(!diagnostics)}>
          {diagnostics ? '收起采集诊断' : '采集诊断与补采'}
        </Button>
        {diagnostics && <CollectionPage />}
      </>
    )
  if (tab === '评估')
    return (
      <>
        {tabs}
        <section className="dt-assessment-section">
          <h2>
            事项发现 · {source === 'codex' ? 'Codex' : source ? '钉钉' : '全部来源'} ·{' '}
            {period === 86400000 ? '最近 24 小时' : period ? '最近 7 天' : '全部时间'}
          </h2>
          <div className="dt-collection-metrics dt-assessment-stats">
            {['', 'pending', 'defer', 'failed'].map((key) => (
              <button type="button" key={key} onClick={() => goToResult(key || undefined)}>
                {outcomeLabels[key] ?? '已入队'}
                <strong>{key ? assessmentCount(key) : total}</strong>
              </button>
            ))}
          </div>
          <p className="dt-hint">
            最早未评估 {view.oldestPending ? <When at={new Date(view.oldestPending).toISOString()} /> : '暂无'} · 最近成功{' '}
            {view.lastSuccess ? <When at={new Date(view.lastSuccess).toISOString()} /> : '暂无'}
          </p>
          {view.metrics && <div className="dt-assessment-list">
            <div className="dt-assessment-line"><strong>平均首次评估耗时</strong>
              <span>{view.metrics.meanDelayMs === undefined ? '暂无' : (view.metrics.meanDelayMs / 1000).toFixed(1) + ' 秒'}</span></div>
            <div className="dt-assessment-line"><strong>每百条送评消息的评估调用</strong>
              <span>{view.metrics.callsPerHundred ?? '暂无'} · 共 {view.metrics.calls} 次</span></div>
            <div className="dt-assessment-line"><strong>最早待补上下文</strong>
              <span>{view.metrics.oldestDeferred ? <When at={new Date(view.metrics.oldestDeferred).toISOString()} /> : '暂无'}</span></div>
            <div className="dt-assessment-line"><strong>同一业务对象待核对</strong><span>{view.metrics.conflicts} 条</span></div>
            <div className="dt-assessment-line"><strong>人工订正过的消息</strong><span>{view.metrics.corrected} 条</span></div>
          </div>}
          <h2>评估去向</h2>
          <div className="dt-assessment-list">
            {['new', 'existing', 'ignore'].map((name) => (
              <div key={name} className="dt-assessment-line">
                <strong>{outcomeLabels[name]}</strong>
                <Button variant="ghost" onClick={() => goToResult(name)}>
                  {assessmentCount(name)} 个片段 ›
                </Button>
              </div>
            ))}
          </div>
          <h2>事项跟进</h2>
          <div className="dt-assessment-list">
            <div className="dt-assessment-line">
              <div>
                <strong>正在跟进 {(works.data?.counts.waiting ?? 0) + (works.data?.counts.watch ?? 0)} 件事</strong>
                <p>
                  另有 {works.data?.record ?? 0} 件仅记录，{works.data?.completed ?? 0} 件已完成。
                </p>
              </div>
              <Button variant="outline" onClick={() => setTab('事项')}>
                查看事项
              </Button>
            </div>
          </div>
        </section>
      </>
    )
  if (tab === '执行') {
    const items = works.data?.items ?? []
    const dispatched = items.filter((w) => w.kind === 'ticket' || w.primary || w.lastExecution)
    return (
      <>
        {tabs}
        <section className="dt-assessment-section">
          <LoadState error={works.error} loading={!works.data} />
          <h2>执行与验收</h2>
          <div className="dt-assessment-list">
            {!dispatched.length && <p className="dt-hint">当前列表没有已派工的事项。</p>}
            {dispatched.map((w) => (
              <div key={w.id} className="dt-assessment-line">
                <div>
                  <strong>{w.kind === 'ticket' ? w.ticket.title : w.title}</strong>
                  <p>
                    {w.kind === 'ticket'
                      ? ticketMark(t, w.ticket).label
                      : w.primary
                        ? (w.primary.summary ?? w.progress)
                        : [valueLabel(t, 'outcome', w.lastExecution?.outcome), w.lastExecution?.summary ?? w.progress].join(
                            ' · ',
                          )}
                  </p>
                </div>
                <Button variant="outline" onClick={() => navigate({ page: 'execution', id: w.id })}>
                  查看依据
                </Button>
              </div>
            ))}
          </div>
          <h2>未派工</h2>
          <div className="dt-assessment-list">
            {items.map((w) =>
              w.kind === 'matter' && !w.primary && !w.lastExecution && (w.recordOnly || w.group !== 'done') ? (
                <div key={w.id} className="dt-assessment-line">
                  <div>
                    <strong>{w.title}</strong>
                    <p>
                      {w.recordOnly ? '仅记录' : '跟进中'} · {w.progress}
                    </p>
                  </div>
                  <Button variant="outline" onClick={() => navigate({ page: 'execution', id: w.id })}>
                    查看事项
                  </Button>
                </div>
              ) : null,
            )}
          </div>
          {offset > 0 && (
            <Button variant="ghost" onClick={() => setOffset(offset - 100)}>
              上一页
            </Button>
          )}
          {offset + 100 < (works.data?.total ?? 0) && (
            <Button variant="ghost" onClick={() => setOffset(offset + 100)}>
              下一页
            </Button>
          )}
        </section>
      </>
    )
  }
  if (tab === '事项')
    return (
      <>
        {tabs}
        <div className="dt-assessment-split" data-reading={inspecting}>
          <section className="dt-assessment-list">
            <h2>事项</h2>
            {matters.data?.map((m) => (
              <button
                type="button"
                className="dt-assessment-row"
                aria-current={m.id === matter?.id}
                key={m.id}
                onClick={() => {
                  setLinkedBefore(undefined)
                  setSelectedMatter(m.id)
                  setInspecting(true)
                }}
              >
                <strong>{m.title}</strong>
                <span className="dt-assessment-excerpt">{m.progress}</span>
                <Tag tone="quiet">
                  {m.closed ? '已完成' : m.tracking === 'record' ? '仅记录' : m.action === 'wait' ? '跟进中' : '可推进'}
                </Tag>
              </button>
            ))}
            <Button variant="ghost" onClick={() => navigate({ page: 'execution', query: { tracking: 'all' } })}>
              全部事项与工单
            </Button>
          </section>
          <aside className="dt-assessment-inspector">
            <Button className="dt-assessment-back" onClick={() => setInspecting(false)} icon={<Icon name="chevron-left" />}>
              返回列表
            </Button>
            {matter && (
              <>
                <h2>{matter.title}</h2>
                <p>{matter.progress}</p>
                <h3>关联消息</h3>
                <LoadState error={linked.error} loading={!page && !linked.error} />
                {page?.items.map((item) => (
                  <button
                    key={item.id}
                    className="dt-assessment-row"
                    onClick={() => {
                      setTab('消息')
                      select(item)
                      setLinkedMessage(item.id)
                    }}
                  >
                    <span className="dt-assessment-meta">
                      {sender(item)}
                      <When at={new Date(item.added).toISOString()} />
                    </span>
                    <span className="dt-assessment-excerpt">{item.text}</span>
                  </button>
                ))}
                {page?.next && (
                  <Button variant="ghost" onClick={() => setLinkedBefore(page.next)}>
                    下一页
                  </Button>
                )}
                {linkedBefore && (
                  <Button variant="ghost" onClick={() => setLinkedBefore(undefined)}>
                    返回最新
                  </Button>
                )}
                <Button variant="outline" onClick={() => navigate({ page: 'execution', id: matter.id })}>
                  查看完整时间线
                </Button>
              </>
            )}
          </aside>
        </div>
      </>
    )
  const groupKey = (item: AssessmentItem) =>
    folded
      ? JSON.stringify([item.source, item.conversation])
      : item.source === 'codex' && item.message.turnId
        ? JSON.stringify([item.conversation, item.message.turnId])
        : item.id
  const groups = new Map<string, AssessmentItem[]>()
  for (const item of view.items) {
    const key = groupKey(item)
    groups.set(key, [...(groups.get(key) ?? []), item])
  }
  const row = (item: AssessmentItem) => (
    <button
      type="button"
      key={item.id}
      className="dt-assessment-row"
      aria-current={item.id === selected?.id}
      onClick={() => select(item)}
    >
      <span className="dt-assessment-meta">
        <span>{sender(item)}</span>
        <When at={new Date(item.message.occurredAt ?? item.message.observedAt).toISOString()} />
      </span>
      <span className="dt-assessment-excerpt">{item.text || '消息内容不可用'}</span>
      <span className="dt-assessment-outcomes">
        {new Set(item.results.filter(r=>r.effective&&r.fragment.target).map(r=>r.fragment.target)).size>1&&
          <Tag tone="outline">关联 {new Set(item.results.filter(r=>r.effective&&r.fragment.target).map(r=>r.fragment.target)).size} 件事</Tag>}
        {[...new Set(currentOutcomes(item).length ? currentOutcomes(item) : [item.status])].map((outcome) => (
          <Tag key={outcome} tone={outcomeTones[outcome] ?? 'outline'}>
            {outcomeLabels[outcome]}
          </Tag>
        ))}
        <span>
          {[
            ...new Set(
              item.results
                .filter((r) => r.effective)
                .map((r) => title(r.fragment.target) ?? r.fragment.title)
                .filter(Boolean),
            ),
          ].join('、') ||
            item.reason ||
            item.results.find((r) => r.effective)?.fragment.reason}
        </span>
      </span>
    </button>
  )
  return (
    <>
      {tabs}
      <div className="dt-assessment-head">
        <div className="dt-assessment-toolbar">
          <Input
            icon={<Icon name="search" />}
            aria-label="搜索消息"
            maxLength={200}
            placeholder="搜索消息或事项"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value)
              setBefore(undefined)
            }}
          />
          <select
            className="dt-select"
            aria-label="来源"
            value={source ?? ''}
            onChange={(e) => {
              setSource((e.target.value || undefined) as typeof source)
              setBefore(undefined)
            }}
          >
            <option value="">全部来源</option>
            <option value="codex">Codex</option>
            <option value="dingtalk">钉钉</option>
          </select>
          <select
            className="dt-select"
            aria-label="时间范围"
            value={period}
            onChange={(e) => {
              setPeriod(Number(e.target.value))
              setBefore(undefined)
            }}
          >
            <option value={86400000}>最近 24 小时</option>
            <option value={604800000}>最近 7 天</option>
            <option value={0}>全部时间</option>
          </select>
        </div>
        <div className="dt-assessment-count">
          <span>
            {total} 条消息 · {view.matters} 件事项
          </span>
          <Button variant="ghost" onClick={() => setFolded(!folded)} icon={<Icon name="queue" />}>
            {folded ? '按时间看' : '按会话看'}
          </Button>
        </div>
        {metrics}
      </div>
      {notice && (
        <p className="dt-banner" role="status">
          {notice}
        </p>
      )}
      <div className="dt-assessment-split" data-reading={inspecting}>
        <section className="dt-assessment-list" aria-label="消息列表">
          {!view.items.length && <p className="dt-hint">没有符合条件的消息</p>}
          {[...groups.entries()].map(([id, items]) =>
            items.length === 1 ? (
              row(items[0]!)
            ) : (
              <details key={id} className="dt-assessment-group" open={!folded || items.some((item) => item.id === selected?.id)}>
                <summary>
                  {items[0]?.source === 'codex' ? 'Codex' : '钉钉'} · {folded ? '会话' : '同轮消息'} · {items.length} 条
                </summary>
                {items.map(row)}
              </details>
            ),
          )}
          {view.next && (
            <Button variant="ghost" onClick={() => setBefore(view.next)}>
              下一页
            </Button>
          )}
          {before && (
            <Button variant="ghost" onClick={() => setBefore(undefined)}>
              返回最新
            </Button>
          )}
        </section>
        <aside className="dt-assessment-inspector" aria-label="评估详情">
          <div className="dt-assessment-meta">
            <h2>评估详情</h2>
            <Button className="dt-assessment-back" onClick={() => setInspecting(false)} icon={<Icon name="chevron-left" />}>
              返回列表
            </Button>
          </div>
          {selected && (
            <>
              <div className="dt-assessment-quote">
                <span className="dt-assessment-meta">
                  {sender(selected)}
                  <When at={new Date(selected.added).toISOString()} />
                </span>
                <p className="dt-assessment-excerpt">{selected.text}</p>
              </div>
              {linkedMessage && (
                <Button variant="ghost" onClick={() => setLinkedMessage(undefined)}>
                  返回当前筛选结果
                </Button>
              )}
              <div className="dt-assessment-outcomes">
                {[...new Set(currentOutcomes(selected).length ? currentOutcomes(selected) : [selected.status])].map((outcome) => (
                  <Tag key={outcome} tone={outcomeTones[outcome] ?? 'outline'}>
                    {outcomeLabels[outcome]}
                  </Tag>
                ))}
              </div>
              {selected.delivery && <section className="dt-hint">
                <h3>Main 归属记录</h3>
                <p>事件 {selected.id} · 卡片 {String(selected.delivery.request)} · 第 {Number(selected.delivery.attempt)} 次</p>
                <p>{selected.delivery.progress?'已提交归属':selected.delivery.started?'处理中':selected.delivery.persisted?'已保存，等待处理':selected.delivery.accepted?'已接收':'排队中'}
                  {selected.delivery.error==='retry_limit'?' · 仍有未处理片段，可重新排队':selected.delivery.error==='queue_delay'?' · 排队时间较长':selected.delivery.error?' · 送达待核对':''}</p>
                {selected.operations.map(op=><p key={String(op.id)}>投递 {String(op.id)} · {receiptLabel(op.state)} {String(op.reason??op.turn??'')}</p>)}
              </section>}
              <h3>归属依据</h3>
              {(linkedMessage ? page?.items ?? [] : view.items)
                .filter((item) => selected.results.some((r) => r.effective && r.fragment.references.includes(item.id)))
                .map((item) => (
                  <button key={item.id} className="dt-assessment-row" onClick={() => {select(item); if(linkedMessage) setLinkedMessage(item.id)}}>
                    <span className="dt-assessment-meta">{sender(item)}</span>
                    <span className="dt-assessment-excerpt">{item.text}</span>
                  </button>
                ))}
              {selected.results
                .filter((r) => r.effective)
                .map((r) => (
                  <section key={r.id} className="dt-assessment-fragment">
                    <strong>{title(r.fragment.target) ?? r.fragment.title ?? outcomeLabels[r.fragment.outcome]}</strong>
                    <p>{r.fragment.reason}</p>
                    {r.worker&&<div className="dt-hint">
                      <strong>事项处理 · {workerLabel(r.worker)}</strong>
                      {r.worker.reason&&<p>{r.worker.reason}</p>}
                      {r.worker.next&&<p>下一步 · {r.worker.next}</p>}
                      {r.worker.state==='需手动重试'&&<Button variant="outline" disabled={retry.busy} onClick={()=>void retry.run(selected.id,r.id)}>重试事项处理</Button>}
                    </div>}
                    <blockquote>{selected.text.slice(r.fragment.start, r.fragment.end)}</blockquote>
                    {r.fragment.waitingFor && <p className="dt-hint">待补 {r.fragment.waitingFor}</p>}
                    {r.fragment.target && (
                      <Button
                        variant="outline"
                        onClick={() => {
                          setLinkedBefore(undefined)
                          setSelectedMatter(r.fragment.target)
                          setTab('事项')
                          setInspecting(true)
                        }}
                      >
                        查看事项
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      onClick={() => {
                        setCorrecting({ inputId: selected.id, resultId: r.id })
                        setTarget(r.fragment.target ?? '')
                        setReason('')
                      }}
                    >
                      订正归属
                    </Button>
                    {r.policy === 'manual-correction-v1' && r.supersedes && (
                      <Button variant="ghost" disabled={undo.busy} onClick={() => void undo.run(selected.id, r.id)}>
                        撤销订正
                      </Button>
                    )}
                  </section>
                ))}
              {selected.source==='codex' && <p>消费去向 · {selected.destination}</p>}
              {selected.reason && <p className="dt-hint">{selected.reason}</p>}
              {(['defer', 'failed'].includes(selected.status)||selected.delivery?.error==='retry_limit') && (
                <Button variant="outline" disabled={retry.busy} onClick={() => void retry.run(selected.id)}>
                  重试评估
                </Button>
              )}
              {correcting?.inputId === selected.id && (
                <section className="dt-assessment-correction" role="dialog" aria-label="订正消息归属">
                  <h2>订正消息归属</h2>
                  <label>
                    改归到{' '}
                    <select className="dt-select" value={target} onChange={(e) => setTarget(e.target.value)}>
                      <option value="">忽略</option>
                      {matters.data?.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.title}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    依据 <Input maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
                  </label>
                  <Button variant="primary" disabled={correct.busy || !reason.trim()} onClick={() => void correct.run()}>
                    保存订正
                  </Button>
                  <Button onClick={() => setCorrecting(undefined)}>取消</Button>
                </section>
              )}
              <h3>处理时间线</h3>
              <ol className="dt-assessment-timeline">
                <li>
                  采集 <When at={new Date(selected.message.observedAt).toISOString()} />
                </li>
                <li>
                  入队 <When at={new Date(selected.added).toISOString()} />
                </li>
                {selected.results.map((r) => (
                  <li key={r.id}>
                    <When at={new Date(r.at).toISOString()} /> · {r.supersedes ? '订正或复评' : '评估'} ·{' '}
                    {outcomeLabels[r.fragment.outcome]}
                    {!r.effective ? '（历史）' : ''}
                    <p>{r.fragment.reason}</p>
                    {r.worker&&<div className="dt-hint">
                      <strong>事项处理 · {workerLabel(r.worker)}</strong>
                      {r.worker.reason&&<p>{r.worker.reason}</p>}
                      {r.worker.next&&<p>下一步 · {r.worker.next}</p>}
                      {r.worker.state==='需手动重试'&&<Button variant="outline" disabled={retry.busy} onClick={()=>void retry.run(selected.id,r.id)}>重试事项处理</Button>}
                    </div>}
                  </li>
                ))}
                {['pending', 'failed'].includes(selected.status) && (
                  <li>
                    重试时间 <When at={new Date(selected.due).toISOString()} />
                  </li>
                )}
              </ol>
              <details>
                <summary>归一化消息与处理记录</summary>
                <pre>{JSON.stringify(selected.message, null, 2)}</pre>
                <p>
                  来源 {selected.source} · 消息序号 {selected.seq}
                </p>
                {selected.results
                  .filter((r) => r.effective)
                  .map((r) => (
                    <div key={r.id}>
                      <p>
                        {r.policy} · {r.batch}
                      </p>
                      {r.fragment.references.map((ref) => (
                        <p key={ref} className="dt-mono">
                          {ref}
                        </p>
                      ))}
                    </div>
                  ))}
              </details>
            </>
          )}
        </aside>
      </div>
    </>
  )
}

export function MessagesPage({ result }: { result: MessageResult }) {
  const { t } = usePanel()
  const { state } = usePanelData()
  if (!state) return <LoadState loading />
  if (state.unifiedAssessment)
    return (
      <>
        <h1 className="dt-page-heading">{t('tab.collection')}</h1>
        <UnifiedMessages />
      </>
    )
  return <LegacyMessagesPage result={result} />
}
function LegacyMessagesPage({ result }: { result: MessageResult }) {
  const { t, call, navigate } = usePanel()
  const [limit, setLimit] = useState(50)
  const { data, error, reload } = usePoll(() => call('GET messages', { query: { result, limit } }), [result, limit])
  // One early refresh while names warm up. Slow or unavailable DWS falls back to normal polling.
  useEffect(() => {
    if (!data?.namesPending) return
    const timer = setTimeout(() => { if (!document.hidden) void reload() }, 1000)
    return () => clearTimeout(timer)
  }, [data?.namesPending, result, limit, reload])
  const show = (value: MessageResult) => { setLimit(50); navigate({ page: 'messages', query: value === 'all' ? {} : { result: value } }, true) }
  return <>
    <h1 className="dt-page-heading">{t("tab.messages")}</h1>
    <MessagePages current="messages" />
    <Hint>{t('messages.intro')}{data?.since && <> {t('messages.window')} <When at={data.since} /></>}</Hint>
    {data && data.counts.filtered > 0 && result !== 'filtered' && <p className="dt-banner">
      {t('messages.filteredBanner', { count: data.counts.filtered })}{' '}
      <button type="button" className="dt-textlink" onClick={() => show('filtered')}>{t('messages.showFiltered')}</button>
    </p>}
    <div className="dt-filters">
      {MESSAGE_RESULTS.filter(value => value !== 'filtered' || result === 'filtered').map(value => <Pill key={value} active={result === value}
        onClick={() => show(value)}>{t(value === 'all' ? 'messages.all' : `messages.result.${value}`)}{data ? ` ${data.counts[value]}` : ''}</Pill>)}
    </div>
    <LoadState error={error} loading={!data} />
    {data && (data.items.length ? <ul className="dt-list dt-message-stream">{data.items.map(item => <MessageLine key={item.id} item={item} />)}</ul> : <Hint>{t('none')}</Hint>)}
    {data?.next_offset != null && <LoadMore onMore={() => setLimit(limit + 50)} />}
  </>
}
