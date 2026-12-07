/** DingTalk live listener status and controls; a listening listener takes no space on the overview. */
import { Button } from './controls.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { Hint, KeyValues, Section } from './widgets.tsx'
export function DingTalkListenerSection() {
  const { call, t } = usePanel()
  const { state, reload, error } = usePanelData()
  const action = useAction(async (start: boolean) => {
    const result = start ? await call('POST dingtalk/listener/start') : await call('POST dingtalk/listener/stop')
    if (result.state === 'error' || result.state === 'unavailable') {
      throw new Error(result.detail ?? t(`dingTalkListener.${result.state}`))
    }
  }, { reload })
  const listener = state?.dingTalk?.listener
  const status = listener?.state ?? 'unavailable'
  if (status === 'listening' || status === 'unavailable') return null
  const canStart = status === 'stopped' || status === 'error'
  const canStop = status === 'starting'
  return <Section title={t('dingTalkListener')}>
    <KeyValues rows={[[t('dingTalkListener'), t(`dingTalkListener.${status}`)]]} />
    {listener?.detail && <Hint>{listener.detail}</Hint>}
    {(canStart || canStop) && <div className="dt-row-buttons">
      <Button variant="outline" disabled={action.busy || !!error} onClick={() => { void action.run(canStart) }}>
        {t(canStart ? 'dingTalkListenerStart' : 'dingTalkListenerStop')}
      </Button>
    </div>}
  </Section>
}
