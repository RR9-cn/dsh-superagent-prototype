/**
 * Messages: every message that came in, newest first, with what DSH did with it and the work it went to. The Source state,
 * Threads and Decision log it replaces as tabs stay one click away under it.
 */
import { useEffect, useState } from 'react'
import { MESSAGE_RESULTS, type ApiResponse, type MessageResult } from '../app/api.ts'
import { usePoll } from './api.ts'
import { Pill, Tag, type TagTone } from './controls.tsx'
import { usePanel } from './provider.tsx'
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

export function MessagesPage({ result }: { result: MessageResult }) {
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
