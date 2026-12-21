import { levels, type Autonomy } from '../core/scope.ts'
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
  const empty: Autonomy = { version: 0, ceiling: 'direct', rules: [] }
  const saved = { autonomy: executor.autonomy ?? empty, blockedCommands: executor.blockedCommands.join(' ') }
  const draft = useBlockDraft('executor', saved, blocks.executor.revision, (value) => ({
    ...executor,
    autonomy: value.autonomy,
    blockedCommands: value.blockedCommands.split(/[\s,]+/).filter(Boolean),
  }))
  const a = draft.value.autonomy
  const edit = (patch: Partial<Autonomy>) => draft.edit({ ...draft.value, autonomy: { ...a, ...patch } })
  const labels = { direct: '直接做', announce: '先说后做', ask: '先问我', remind: '只提醒' }
  return (
    <div className="dt-form">
      <form
        className="dt-form"
        onSubmit={(event) => {
          void draft.submit(event)
        }}
      >
        <Fields disabled={draft.busy}>
          <Field
            label={'自主工作范围 · v' + a.version}
            hint="Codex 范围内的本地项目默认可派工。规则只收窄范围，移除后恢复全局设置。合并和发布只提醒。"
          >
            <div className="dt-form">
              <label>
                全局上限{' '}
                <select
                  className="dt-select"
                  value={a.ceiling}
                  onChange={(e) => edit({ ceiling: e.target.value as Autonomy['ceiling'] })}
                >
                  {levels.map((l) => (
                    <option key={l} value={l}>
                      {labels[l]}
                    </option>
                  ))}
                </select>
              </label>
              {!a.rules.length && <p className="dt-hint">所有项目沿用全局设置，无需逐个授权。</p>}
              {a.rules.map((rule, i) => {
                const change = (patch: Partial<typeof rule>) =>
                  edit({ rules: a.rules.map((r, n) => (i === n ? { ...r, ...patch } : r)) })
                return (
                  <div key={i} className="dt-form">
                    <Input
                      aria-label="真实工作区"
                      placeholder="工作区绝对路径"
                      value={rule.workspace}
                      onChange={(e) => change({ workspace: e.target.value })}
                    />
                    <Input
                      aria-label="环境"
                      value={rule.environment}
                      onChange={(e) => change({ environment: e.target.value })}
                    />
                    <select
                      aria-label="主动程度"
                      className="dt-select"
                      value={rule.level}
                      onChange={(e) => change({ level: e.target.value as typeof rule.level })}
                    >
                      {levels.map((l) => (
                        <option key={l} value={l}>
                          {labels[l]}
                        </option>
                      ))}
                    </select>
                    <button type="button" onClick={() => edit({ rules: a.rules.filter((_, n) => i !== n) })}>
                      移除规则
                    </button>
                  </div>
                )
              })}
              <button
                type="button"
                onClick={() =>
                  edit({ rules: [...a.rules, { workspace: '', environment: 'local', action: 'dispatch', level: 'ask' }] })
                }
              >
                添加规则
              </button>
              <p className="dt-hint">
                我按项目把工单交给 Codex，跟进进度并验收。Codex 自己决定如何完成和验证。
              </p>
            </div>
          </Field>
          <Field label={t('blockedCommands')} hint={t('blockedCommandsHint')}>
            <Input
              className="dt-mono"
              value={draft.value.blockedCommands}
              placeholder={t('blockedCommandsNone')}
              spellCheck={false}
              onChange={(event) => draft.edit({ ...draft.value, blockedCommands: event.target.value })}
            />
          </Field>
        </Fields>
        <SaveBar {...draft} onDiscard={draft.discard} />
      </form>
      <ConfigHistory blocks={['executor', 'pause']} />
    </div>
  )
}
