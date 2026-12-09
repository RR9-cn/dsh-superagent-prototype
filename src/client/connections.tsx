/**
 * Connections settings: one card per tool DSH hands tickets to. Codex Desktop is the only one; its card shows the relay,
 * the account, the authorized directories (edited through the host configuration form) and the chats in use.
 */
import type { ReactNode } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { usePoll } from './api.ts'
import { Button, Icon, Input, Tag } from './controls.tsx'
import type { DeploymentForm } from './deployment.tsx'
import { SaveBar, useDraft } from './draft.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { settingsRoute } from './route.ts'
import { Fields } from './settings-kit.tsx'
import { ExternalLink, Hint, KeyValues, LoadState, Section, When } from './widgets.tsx'

type Connection = ApiResponse<'GET codex/connection'>
type Op = Parameters<NonNullable<DeploymentForm>['mutate']>[0][number]

const absolute = (path: string) => path.startsWith('/')

/** The authorized directories, saved through the host configuration form; a change remounts DSH. */
function RootsSection({ roots, form }: { roots: string[]; form: DeploymentForm }) {
  const { t, notify } = usePanel()
  const snapshot = form?.state
  const editable = snapshot?.status === 'ready' && snapshot.writable
  const configured = editable ? (snapshot.value as Record<string, unknown>).codexProjectPaths : undefined
  const saved = Array.isArray(configured) ? configured.filter((path): path is string => typeof path === 'string') : roots
  const draft = useDraft({ saved, revision: editable ? snapshot.revision : undefined, reload: async () => {},
    save: async (value, revision) => {
      const paths = [...new Set(value.map(path => path.trim()).filter(Boolean))]
      const relative = paths.find(path => !absolute(path))
      if (relative) throw new Error(t('codexRootRelative', { path: relative }))
      const op: Op = paths.length ? { op: 'set', path: ['codexProjectPaths'], value: paths } : { op: 'unset', path: ['codexProjectPaths'] }
      if (!form || !await form.mutate([op], revision)) throw new Error(t('deploymentRefused'))
      notify(t('saved'))
      return { revision: revision + 1, restarting: true }
    } })
  const readOnly = !form ? t('deploymentNoForms') : snapshot?.status === 'loading' ? t('loading')
    : snapshot?.status === 'unavailable' ? t('deploymentUnavailable') : !editable ? t('deploymentReadOnly') : undefined
  const rows = draft.value
  return <form onSubmit={event => { void draft.submit(event) }}>
    <Fields disabled={draft.busy || !editable}>
      <Section title={t('codexRoots')} hint={t('codexRootsHint')}
        action={editable && <Button variant="ghost" size="sm" icon={<Icon name="plus" />} onClick={() => draft.edit([...rows, ''])}>
          {t('codexRootAdd')}</Button>}>
        {readOnly && <Hint>{readOnly}</Hint>}
        {rows.length ? <ul className="dt-rows" style={{ ['--dt-columns' as string]: 1 }}>{rows.map((path, index) =>
          <li key={index} className="dt-rows-item">
            <Input className="dt-mono" value={path} placeholder="/Users/me/coding" aria-label={t('codexRoots')} disabled={!editable}
              onChange={event => draft.edit(rows.map((row, at) => at === index ? event.target.value : row))} />
            {editable && <Button variant="ghost" size="sm" icon={<Icon name="trash" />} aria-label={t('codexRootRemove')}
              onClick={() => draft.edit(rows.filter((_, at) => at !== index))} />}
          </li>)}</ul> : <Hint>{t('codexRootsEmpty')}</Hint>}
      </Section>
    </Fields>
    {editable && <SaveBar {...draft} onDiscard={draft.discard} />}
  </form>
}

function RelayFacts({ data, onInstalled }: { data: Connection; onInstalled: () => Promise<unknown> }) {
  const { t, call, notify } = usePanel()
  const install = useAction(async () => {
    const result = await call('POST codex/relay/install')
    notify(result.changed ? t('codexRelayInstalled', { path: data.configPath }) : t('codexRelayCurrent'))
  }, { reload: onInstalled })
  const { relay, account, registration } = data
  const rows: [string, ReactNode][] = [
    [t('codexMode'), t(`codexMode.${data.mode}`)],
    [t('codexAccount'), account.status === 'verified' ? t('codexAccount.verified') : account.reason],
    [t('codexRelay'), <>{relay.available ? t('codexRelayOk', { count: relay.localProjects ?? 0 }) : relay.reason}
      {' · '}<When at={relay.at} /></>],
    [t('codexRelaySource'), <>{t(`codexRelaySource.${registration.source}`)}
      {registration.entry && registration.source === 'external' && <span className="dt-detail dt-mono">{registration.entry}</span>}</>],
    [t('codexRelayThread'), data.relayThread ? t('codexRelayThreadReady') : t('codexRelayThreadMissing')],
  ]
  return <>
    <KeyValues rows={rows} />
    {data.mode === 'off' && <Hint>{t('codexModeOffHint')}</Hint>}
    {data.mode === 'external' && <Hint>{t('codexModeExternalHint')}</Hint>}
    {registration.source !== 'dsh' && <>
      <Hint>{t('codexRelayInstallHint', { path: data.configPath })}</Hint>
      <div className="dt-row-buttons">
        <Button variant="outline" disabled={install.busy} onClick={() => { void install.run() }}>
          {t(registration.source === 'missing' ? 'codexRelayRegister' : 'codexRelayInstall')}</Button>
      </div>
    </>}
  </>
}

function Threads({ data }: { data: Connection }) {
  const { t, navigate } = usePanel()
  return <Section title={t('codexThreads')} count={data.threads.length} hint={t('codexThreadsHint')}>
    {!data.threads.length ? <Hint>{t('codexThreadsNone')}</Hint>
      : <ul className="dt-list">{data.threads.map(thread => <li key={thread.ticketId} className="dt-row">
        <div className="dt-row-main">
          <div className="dt-row-title">
            <button type="button" className="dt-textlink dt-row-name" onClick={() => navigate({ page: 'execution', id: thread.ticketId })}>
              {thread.title}</button>
            <Tag tone="outline">{t(`codexState.${thread.state}`)}</Tag>
          </div>
          <div className="dt-row-meta"><span className="dt-mono">{thread.workspace}</span>
            {thread.threadId ? <ExternalLink href={`codex://threads/${thread.threadId}`}><span className="dt-mono">{thread.threadId}</span>
            </ExternalLink> : <span>{t('codexThreadPending')}</span>}</div>
        </div>
      </li>)}</ul>}
  </Section>
}

/** Overview line shown only while direct Codex execution is on and its relay does not answer. */
export function CodexRelaySection() {
  const { t, navigate } = usePanel()
  const { state } = usePanelData()
  const codex = state?.codex
  if (!codex || codex.mode === 'off' || !codex.relay || codex.relay.available) return null
  return <Section title={t('codexCard')}>
    <p className="dt-error" role="status">{t('problemCodexRelay', { reason: codex.relay.reason ?? '' })}</p>
    <div className="dt-row-buttons">
      <Button variant="outline" onClick={() => navigate(settingsRoute('connections'))}>{t('problemCodexRelayFix')}</Button>
    </div>
  </Section>
}

export function ConnectionsPage({ form }: { form: DeploymentForm }) {
  const { t, call } = usePanel()
  const { reload: reloadState } = usePanelData()
  const { data, error, reload } = usePoll(() => call('GET codex/connection'), [], 30_000)
  const check = useAction(async () => { await reload(); await reloadState() })
  return <div className="dt-form">
    <Hint>{t('connectionsIntro')}</Hint>
    <div className="dt-card">
      <div className="dt-card-head">
        <div className="dt-row-main"><div className="dt-row-title">
          <span className="dt-card-title">{t('codexCard')}</span>
          {data && <Tag tone={data.relay.available ? 'success' : 'danger'}>{t(data.relay.available ? 'codexConnected' : 'codexUnreachable')}</Tag>}
        </div></div>
        <Button variant="ghost" size="sm" icon={<Icon name="refresh" />} disabled={check.busy} onClick={() => { void check.run() }}>
          {t('codexCheck')}</Button>
      </div>
      <LoadState error={error} loading={!data} />
      {data && <RelayFacts data={data} onInstalled={reload} />}
    </div>
    {data && <RootsSection roots={data.roots} form={form} />}
    {data && <Threads data={data} />}
  </div>
}
