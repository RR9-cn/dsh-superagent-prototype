/** Settings tab shell routing between stage settings, Prompts, and Deployment. */
import type { StateView } from './api.ts'
import { ConnectionsPage } from './connections.tsx'
import { DeploymentPage, type DeploymentForm } from './deployment.tsx'
import { Switch } from './controls.tsx'
import { EvalSettings, FollowSettings } from './eval.tsx'
import { ExecutionSettings } from './execution.tsx'
import { PromptsPage } from './prompts.tsx'
import { usePoll } from './api.ts'
import { useAction, usePanel } from './provider.tsx'
import { SETTINGS_GROUPS, settingsRoute, type SettingsGroup } from './route.ts'
import { ConfigHistory, SettingsProvider } from './settings-kit.tsx'
import { SourceSettings } from './source.tsx'

function MatePreferences() {
  const { call, t } = usePanel()
  const { data, reload } = usePoll(() => call('GET mate/snapshot'), [call])
  const save = useAction((level: 'remind' | 'ask' | 'announce' | 'scope') => call('POST mate/initiative', { body: { level } }), { reload })
  const quiet = useAction(() => call('POST mate/quiet', { body: { quiet: !data?.quiet } }), { reload })
  if (data?.version !== 2) return null
  return (
    <section className="dt-mate-preferences">
      <div className="dt-preference">
        <div><label htmlFor="mate-level">{t('mateLevel')}</label><p className="dt-hint">{t('mateHint')}</p></div>
        <select id="mate-level" className="dt-select" value={data.initiative} disabled={save.busy}
          onChange={event => void save.run(event.target.value as 'remind' | 'ask' | 'announce' | 'scope')}>
          {(['remind', 'ask', 'announce'] as const).map(level =>
            <option key={level} value={level}>{t(`mateLevel.${level}`)}</option>)}
          <option value="scope">{t('mateLocked')}</option>
        </select>
      </div>
      <div className="dt-preference">
        <div>{t('mateQuiet')}<p className="dt-hint">{t('mateQuietHint')}</p></div>
        <fieldset className="dt-fieldset" disabled={quiet.busy}>
          <Switch label={t('mateQuiet')} checked={!!data.quiet} onChange={() => void quiet.run()} />
        </fieldset>
      </div>
    </section>
  )
}
const STAGE_GROUPS: readonly SettingsGroup[] = ['source', 'eval', 'execution']
export function SettingsPage({
  group,
  query,
  state,
  deploymentForm,
}: {
  group: SettingsGroup
  query: { source?: string; version?: string }
  state: StateView
  deploymentForm: DeploymentForm
}) {
  const { t, navigate } = usePanel()
  const selected = group
  const content = (() => {
    switch (selected) {
      case 'general':
        return <div className="dt-general">
          <MatePreferences />
          <SettingsProvider>
            <FollowSettings />
            <ConfigHistory blocks={['eval']} />
          </SettingsProvider>
        </div>
      case 'source':
        return (
          <SettingsProvider>
            <SourceSettings {...(query.source ? { focus: query.source } : {})} />
          </SettingsProvider>
        )
      case 'eval':
        return (
          <SettingsProvider>
            <EvalSettings version={query.version} />
          </SettingsProvider>
        )
      case 'execution':
        return (
          <SettingsProvider>
            <ExecutionSettings />
          </SettingsProvider>
        )
      case 'connections':
        return <ConnectionsPage form={deploymentForm} />
      case 'prompts':
        return <PromptsPage />
      case 'deployment':
        return <DeploymentPage setup={state.setup} form={deploymentForm} />
    }
  })()
  return (
    <>
      <h1 className="dt-page-heading">{t('tab.settings')}</h1>
      <div className="dt-settings">
        <nav className="dt-settings-nav" aria-label={t('tab.settings')}>
          {SETTINGS_GROUPS.map((value) => (
            <button
              key={value}
              type="button"
              className="dt-settings-link"
              data-stage={STAGE_GROUPS.includes(value) || undefined}
              aria-current={value === selected ? 'page' : undefined}
              onClick={() => navigate(settingsRoute(value), true)}
            >
              {t(`settingsGroup.${value}`)}
            </button>
          ))}
        </nav>
        <div className="dt-settings-body">
          <h2 className="dt-settings-title">{t(`settingsGroup.${selected}`)}</h2>
          {content}
        </div>
      </div>
    </>
  )
}
