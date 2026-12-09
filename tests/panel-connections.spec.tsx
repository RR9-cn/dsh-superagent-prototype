// @vitest-environment jsdom
// The Connections settings and the overview line about Codex Desktop.
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, all, find, click, type, text, at } from './fixtures/panel.tsx'
import { server, fakeForm } from './fixtures/panel-server.ts'

usePanel()
const connection = (relay: { available: boolean; reason?: string }) => ({
  mode: 'builtin' as const, roots: ['/srv/coding'], relay: { ...relay, localProjects: 2, at: '2026-12-09T12:00:00Z' },
  account: { status: 'verified', reason: '' }, socket: { present: true, path: '/tmp/relay.sock', reason: null }, relayThread: true,
  registration: { source: 'external' as const, command: '/Applications/Codex.app/node', entry: '/srv/codex-mcp-bridge/src/mcp-supervisor.mjs',
    envVars: ['CODEX_APP_TOOLS_PIPE_PATH'] },
  vendor: '/srv/dsh/vendor/codex-bridge/src/mcp-supervisor.mjs', configPath: '/home/me/.codex/config.toml',
  threads: [{ ticketId: 't1', title: '修复回归', workspace: '/srv/coding/widgets', threadId: '01a258b9-55f2-7f83-9721-b65c896fb8a9',
    state: 'running' as const }],
})

it('shows the Codex connection, points the relay at DSH and saves the authorized directories, which restarts DSH', async () => {
  server.codex = connection({ available: true })
  const { form, mutations } = fakeForm()
  server.form = form
  at({ page: 'settings', query: { group: 'connections' } })
  await mount()
  for (const expected of [zh.connectionsIntro, zh.codexConnected, zh['codexMode.builtin'], zh['codexAccount.verified'],
    zh['codexRelaySource.external'], '/srv/codex-mcp-bridge/src/mcp-supervisor.mjs', '修复回归',
    zh['codexState.running']]) expect(text()).toContain(expected)
  await click(zh.codexRelayInstall)
  expect(server.requests.some(request => request.method === 'POST' && request.path === 'codex/relay/install')).toBe(true)
  expect(document.querySelector('.dt-toast')?.textContent).toBe(zh.codexRelayInstalled.replace('{path}', '/home/me/.codex/config.toml'))
  expect(text()).toContain(zh['codexRelaySource.dsh'])
  expect(all('button').map(button => button.textContent)).not.toContain(zh.codexRelayInstall)
  await click(zh.codexRootAdd)
  const inputs = all('.dt-rows input') as HTMLInputElement[]
  await type(inputs.at(-1)!, '/Users/me/.codex/worktrees')
  await click(zh.save)
  expect(mutations).toEqual([{ revision: 1, ops: [{ op: 'set', path: ['codexProjectPaths'],
    value: ['/srv/coding', '/Users/me/.codex/worktrees'] }] }])
})

it('refuses a relative authorized directory and keeps the draft', async () => {
  server.codex = connection({ available: true })
  const { form, mutations } = fakeForm()
  server.form = form
  at({ page: 'settings', query: { group: 'connections' } })
  await mount()
  await click(zh.codexRootAdd)
  await type((all('.dt-rows input') as HTMLInputElement[]).at(-1)!, 'coding')
  await click(zh.save)
  expect(mutations).toEqual([])
  expect(document.querySelector('.dt-savebar [role="alert"]')?.textContent).toBe(zh.codexRootRelative.replace('{path}', 'coding'))
})

it('says on the overview only that Codex Desktop does not answer, with a way to its settings', async () => {
  server.codex = connection({ available: true })
  await mount()
  expect(text()).not.toContain(zh.problemCodexRelayFix)
  server.codex = connection({ available: false, reason: 'no companion socket' })
  await mount()
  expect(text()).toContain(zh.problemCodexRelay.replace('{reason}', 'no companion socket'))
  await click(zh.problemCodexRelayFix)
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['settingsGroup.connections'])
  expect(text()).toContain(zh.codexUnreachable)
  expect(find(zh.codexCheck)).toBeTruthy()
})
