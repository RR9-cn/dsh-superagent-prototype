// @vitest-environment jsdom
// The Settings groups, drafts, save bars and history.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Fields } from '../src/client/settings-kit.tsx'
import { expect, it, onTestFinished } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, settle, all, find, tab, click, type, text, field, under } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
it('keeps a person\'s own value where another save changed the same setting, and says so', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  await type(field<HTMLInputElement>(zh.blockedCommands), 'my-command')
  server.settings = { ...server.settings, executor: { ...server.settings.executor, blockedCommands: ['another-command'] } }
  server.revisions.executor = 1
  await click(zh.save)
  expect(document.querySelector('.dt-savebar [role="alert"]')?.textContent).toBe(zh.saveConflict)
  expect(field<HTMLInputElement>(zh.blockedCommands).value).toBe('my-command')
  await click(zh.save)
  expect(server.settings.executor.blockedCommands).toEqual(['my-command'])
})

it('saves the Eval block on the Policy settings and the Executor with its execution environment on the Execution settings, each against its own revision', async () => {
  await mount()
  await under(zh['tab.eval'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  await click(zh['mode.auto'])
  await type(field<HTMLInputElement>(zh.evalTimeout), '180')
  expect(text()).toContain(zh.assessorModelHint)
  await click(zh.save)
  expect(server.settings.eval).toEqual({ mode: 'auto', timeoutSeconds: 180, stepCountdownSeconds: 120, followDailySteps: 12, followDailyJudgments: 48 })
  await click(find(zh['promptPart.runtime/work'], '.dt-settings-link'))
  expect(text()).not.toContain(zh.maxWorkers)
  expect(text()).not.toContain(zh.prepareCommand)
  await type(field<HTMLInputElement>(zh.blockedCommands), 'local-one  local-two')
  await click(zh.save)
  expect(server.settings.executor.blockedCommands).toEqual(['local-one', 'local-two'])
  expect(server.requests.filter(request => request.method === 'PUT').map(request => request.path)).toEqual(['settings/eval',
    'settings/executor'])
})

it('loads configuration history on demand with localized changes, Source field labels and notified Tickets', async () => {
  server.history = { current: 3, policyVersion: 'abcdef1234567890', items: [{ revision: 3, savedAt: '2026-09-22T00:00:00Z',
    source: 'sync', policyVersion: 'abcdef1234567890', policyChanged: true, notified: [{ id: 't1', title: '修复回归' }], block: 'policy',
    changes: [{ code: 'mode', from: 'off', to: 'observe' }, { code: 'sourceRowsAdded', source: 'feishu', field: 'allowed', items: ['Bob'],
      part: true }, { code: 'sourceField', source: 'feishu', field: 'syncChat', from: '', to: 'oc_team', part: true }] }] }
  await mount()
  await under(zh['tab.eval'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(server.requests.some(request => request.path === 'policy/history')).toBe(false)
  await click(zh.configHistory)
  for (const expected of ['第 3 次保存 · 从群同步', '生成策略版本 abcdef12', '接单模式：关闭 → 仅观察', '飞书 · 能发起工作的飞书用户 新增：Bob', '飞书 · 同步来源群：未设置 → oc_team',
    '因策略变更通知了 1 个进行中的工单：修复回归']) expect(text()).toContain(expected)
})

it('shows save and discard only while a settings block has edits, at the end of that block', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(all('.dt-savebar')).toHaveLength(0)
  await type(field<HTMLInputElement>(zh.blockedCommands), 'my-command')
  expect(all('.dt-savebar')).toHaveLength(1)
  await type(field<HTMLInputElement>(zh.blockedCommands), server.settings.executor.blockedCommands.join(' '))
  expect(all('.dt-savebar')).toHaveLength(0)
  await type(field<HTMLInputElement>(zh.blockedCommands), 'my-command')
  await click(zh.discard)
  expect(all('.dt-savebar')).toHaveLength(0)
  // A save submitted from a field keeps the focus there; one from the bar hands it to the block when the bar closes.
  const commands = field<HTMLInputElement>(zh.blockedCommands)
  await type(commands, 'saved-command')
  commands.focus()
  await act(async () => { commands.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.settings.executor.blockedCommands).toEqual(['saved-command'])
  expect(document.activeElement).toBe(commands)
  await type(commands, 'other-command')
  const save = find(zh.save)
  save.focus()
  await click(save)
  expect(all('.dt-savebar')).toHaveLength(0)
  expect(document.activeElement).toBe(commands.form)
  await click(find(zh['term.source'], '.dt-settings-link'))
  expect(all('.dt-savebar')).toHaveLength(0)
  const feishu = all('.dt-card').find(card => card.querySelector('.dt-card-title')?.textContent === '飞书')!
  await type(field<HTMLInputElement>('机器人的 lark-cli'), 'lark-other')
  expect(feishu.lastElementChild!.classList.contains('dt-savebar')).toBe(true)
  // The agent CLI is read by setup, so the bar warns that saving restarts dsh-superagent and interrupts running work.
  expect(feishu.lastElementChild!.textContent).toContain('2 个进行中的派工会中断')
})

it('gives the focus back to the field that had it once a block\'s save ends', async () => {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  onTestFinished(() => { act(() => { root.unmount() }); container.remove() })
  const render = (disabled: boolean) => act(async () => { root.render(<Fields disabled={disabled}><input aria-label="value" /></Fields>) })
  await render(false)
  const input = container.querySelector('input')!
  input.focus()
  await render(true)
  // jsdom does not blur a control when it becomes disabled; move focus away manually.
  const elsewhere = document.createElement('button'); document.body.append(elsewhere); elsewhere.focus(); elsewhere.remove()
  expect(document.activeElement).toBe(document.body)
  await render(false)
  expect(document.activeElement).toBe(input)
})

it('lists the settings groups stages first, opens each stage\'s group from its status, and returns to the last group opened',
  async () => {
  await mount()
  await click(tab(zh['tab.settings']))
  expect(all('.dt-settings-link').map(link => link.textContent)).toEqual(['通用', '来源', '评估', '执行', '连接', '提示词', '部署'])
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['settingsGroup.general'])
  for (const [page, group] of [['来源', '来源'], ['评估', '评估'], ['事项', '执行']] as const) {
    if (page === '事项') await click(tab(page)); else await under(page)
    await click(find(zh['tab.settings'], '.dt-status-head button'))
    expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(group)
  }
  // The Trigger stage has no settings, so its status offers none.
  await under(zh['tab.trigger'])
  expect(all('.dt-status-head button').map(button => button.textContent)).not.toContain(zh['tab.settings'])
  await click(tab(zh['tab.settings']))
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['promptPart.runtime/work'])
  await under(zh['tab.trigger'])
  await remount()
  await click(tab(zh['tab.settings']))
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['promptPart.runtime/work'])
})

it('keeps immediate Mate controls and follow-up limits in General with independent Eval drafts', async () => {
  await mount()
  await click(tab(zh['tab.settings']))
  const level = field<HTMLSelectElement>(zh.mateLevel)
  expect(level.value).toBe('ask')
  expect(level.options[3]?.value).toBe('scope')
  await type(level, 'remind')
  await click(document.querySelector<HTMLButtonElement>('.dt-preference [role=switch]')!)
  expect(server.requests).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: 'mate/initiative', body: { level: 'remind' } }),
    expect.objectContaining({ path: 'mate/quiet', body: { quiet: true } }),
  ]))
  const countdown = field<HTMLInputElement>(zh.stepCountdown)
  await type(countdown, '29')
  expect(countdown.checkValidity()).toBe(false)
  await type(countdown, '90')
  await click(find(zh['settingsGroup.eval'], '.dt-settings-link'))
  expect(text()).not.toContain(zh.stepCountdown)
  expect(document.querySelector('#mate-level')).toBeNull()
  await type(field<HTMLInputElement>(zh.evalTimeout), '180')
  await click(zh.save)
  expect(server.settings.eval.stepCountdownSeconds).toBe(120)
  await click(find(zh['settingsGroup.general'], '.dt-settings-link'))
  expect(field<HTMLInputElement>(zh.stepCountdown).value).toBe('90')
  await click(zh.save)
  expect(server.settings.eval).toMatchObject({ stepCountdownSeconds: 90, timeoutSeconds: 180 })
  await click(zh.configHistory)
  expect(server.requests.some(request => request.path === 'policy/history')).toBe(true)
})

it('starts without grants and saves an explicit project rule in Execution settings',async()=>{
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'],'.dt-status-head button'))
  expect(text()).toContain('无需逐个授权')
  await click('添加规则')
  await type(document.querySelector<HTMLInputElement>('[aria-label="真实工作区"]')!,'/tmp/fixture')
  expect(document.querySelector('[aria-label="副本文件清单"]')).toBeNull()
  expect(document.querySelector('[aria-label="动作"]')).toBeNull()
  await click(zh.save)
  expect(server.settings.executor.autonomy?.rules).toEqual([{workspace:'/tmp/fixture',environment:'local',action:'dispatch',level:'ask'}])
  expect(server.settings.executor.autonomy).not.toHaveProperty('files')
  await click('移除规则')
  await click(zh.save)
  expect(server.settings.executor.autonomy?.rules).toEqual([])
})
