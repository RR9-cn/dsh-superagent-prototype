/** Execution settings group (managed shell settings). */
import { useState } from 'react'
import { TICKET_FILTERS, type TicketFilter } from '../app/api.ts'
import { usePoll, type StateView } from './api.ts'
import { Input, Pill } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { TicketLine } from './rows.tsx'
import { ConfigHistory, Field, Fields, useBlockDraft, useSettings } from './settings-kit.tsx'
import { ConfirmButton, Hint, LabelValue, LoadMore, LoadState, StatusHead } from './widgets.tsx'

export function ExecutionSettings() {
  const { t } = usePanel()
  const { blocks } = useSettings().settings
  const executor = blocks.executor.value
  const saved = { blockedCommands: executor.blockedCommands.join(' ') }
  const draft = useBlockDraft('executor', saved, blocks.executor.revision,
    value => ({ ...executor, blockedCommands: value.blockedCommands.split(/[\s,]+/).filter(Boolean) }))
  return <div className="dt-form">
    <form className="dt-form" onSubmit={event => { void draft.submit(event) }}>
      <Fields disabled={draft.busy}>
        <Field label={t('blockedCommands')} hint={t('blockedCommandsHint')}>
          <Input className="dt-mono" value={draft.value.blockedCommands} placeholder={t('blockedCommandsNone')} spellCheck={false}
            onChange={event => draft.edit({ blockedCommands: event.target.value })} />
        </Field>
      </Fields>
      <SaveBar {...draft} onDiscard={draft.discard} />
    </form>
    <ConfigHistory blocks={['executor', 'pause']} />
  </div>
}
