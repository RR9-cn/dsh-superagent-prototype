import { usePoll } from './api.ts'
import { usePanel } from './provider.tsx'
import { Hint, Section } from './widgets.tsx'

export function DreamingPage() {
  const { call, t } = usePanel()
  const { data, error } = usePoll(() => call('GET dreaming'), [call], 3000)
  if (!data) return error ? <p className="dt-error" role="alert">{error.message}</p> : <Hint>{t('loading')}</Hint>
  const { maintenance, events } = data
  const date = maintenance?.finishedAt && new Date(maintenance.finishedAt).toLocaleDateString(undefined, { timeZone: 'Asia/Shanghai' })
  return <Section title={t('dreaming.dailyResults')}>
    {error && <p className="dt-error" role="alert">{error.message}</p>}
    {maintenance?.active && <Hint>{t('dreaming.maintenanceActive')}</Hint>}
    {date && maintenance ? <>
      <Hint>{t('dreaming.maintenanceDate', { date })}</Hint>
      <p>{maintenance.merged === undefined
        ? t('dreaming.maintenanceSummary', { revised: maintenance.revised, removed: maintenance.removed })
        : t('dreaming.maintenanceSummaryWithMerges', { revised: maintenance.revised, removed: maintenance.removed, merged: maintenance.merged })}</p>
    </> : !maintenance?.active && <Hint>{t('dreaming.maintenanceEmpty')}</Hint>}
    {events && <details>
      <summary>{t('dreaming.eventReview')}</summary>
      <p>{t('dreaming.eventReviewSummary', events)}</p>
      <p>{t('dreaming.eventMigrationSummary', events)}</p>
      {Boolean(events.pending || events.deferred || events.failed) && <Hint>{t('dreaming.eventReviewQueue', events)}</Hint>}
      {events.recent.length > 0 && <ul>
        {events.recent.map(({ id, uri, decision, migration }) => <li key={id}>
          <strong>{t(`dreaming.event.${decision.outcome}`)} · {'title' in decision ? decision.title : uri.split('/').at(-1)}</strong>
          <p>{'summary' in decision ? decision.summary : decision.reason}</p>
          {migration && <Hint>{t(decision.outcome === 'discard' && migration.status === 'complete'
            ? 'dreaming.eventDiscard.complete' : `dreaming.eventMigration.${migration.status}`)}</Hint>}
          {'quote' in decision && <details>
            <summary>{t('dreaming.eventReviewEvidence')}</summary>
            <blockquote>{decision.quote}</blockquote>
            <small>{uri}</small>
            {migration?.destination && <div><small>{migration.destination}</small></div>}
          </details>}
        </li>)}
      </ul>}
    </details>}
  </Section>
}
