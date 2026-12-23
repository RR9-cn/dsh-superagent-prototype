import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { agentEvents, type Agent, type ModelSelection } from '@deepseek-ai/dsh-agent'
import { type Session, type SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel, mainSessionModel } from '../src/app/role-models.ts'
const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })
async function fixture() {
  const ctx = new Context(); contexts.push(ctx)
  const projections = { register: async () => ({}), stateOf: () => undefined }
  ctx.reflect.provide('sessionProjections', projections)
  await ctx.plugin(SystemPrompt)
  const resolve = vi.fn(async value => value)
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  // DSH 0.3 owns session construction. Exercise the plugin hooks against an in-memory log.
  const events: SessionEvent[] = []
  const session = {
    id: SessionId('role-model'),
    snapshotEvents: () => [...events],
    requestHeader: () => events.findLast(e => e.type === 'request/header')?.data.header,
    append(type: string, data: unknown) {
      const event = { type, data, seq: events.length, time: Date.now() } as SessionEvent
      events.push(event)
      return event
    },
  } as unknown as Session
  const agent = { ctx, session } as Agent
  const host = { get current() { return session.requestHeader()?.config ?? { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') } }, assembled: undefined }

  const request = () => agentEvents(ctx, agent).waterfall('agent/request', { turn: 1, step: 1, signal: new AbortController().signal }, async () => host.current)
  const record = (selection: ModelSelection) => { const event = session.append('request/header', { header: { config: selection }, reason: 'initial' }); ctx.emit('session/event', session, event) }
  return { ctx, agent, host, resolve, flush, request, record }
}
it('keeps prompt variables and initial routing on the role model without saving the host default', async () => {
  const { ctx, agent, request, record, flush } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model' })
  expect((await ctx.systemPrompt.assemble()).variables).toMatchObject({ provider: 'worker-provider', model: 'worker-model' })
  const selected = await request()
  expect(selected).toEqual({ provider: 'worker-provider', model: 'worker-model' })
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(true)
  expect(flush).toHaveBeenCalledOnce()
  record(selected)
  // A retry of the same assembled step keeps the same model even after the header is persisted.
  expect(await request()).toEqual(selected)
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(selected)
})
it('lets a later explicit selection win without changing the in-flight assembled step', async () => {
  const { ctx, agent, host, request } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  Object.defineProperty(host, 'current', { value: manual, configurable: true })
  const event = agent.session.append('model/selection', manual); ctx.emit('session/event', agent.session, event)
  expect(await request()).toEqual({ provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(manual)
})
it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, resolve } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' })
  else agent.session.append('model/selection', existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
})
it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve, request } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  await ctx.systemPrompt.assemble()
  expect(await request()).toMatchObject({ provider: 'host', model: 'default' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})
it('reads the model selected on the main Session, a selection after its latest request first, and nothing before either', () => {
  const events: { type: string; data: unknown }[] = []
  const header = vi.fn<() => unknown>(() => undefined)
  const ctx = { agents: new Map([['main', { session: { requestHeader: header, snapshotEvents: () => events } }]]) } as never
  expect(mainSessionModel(ctx, 'main')).toBeNull()
  expect(mainSessionModel(ctx, 'missing')).toBeNull()
  header.mockReturnValue({ config: { provider: 'openscale', model: 'flash', extra: true } })
  events.push({ type: 'request/header', data: {} })
  expect(mainSessionModel(ctx, 'main')).toEqual({ provider: 'openscale', model: 'flash' })
  // Switching the model on the main Session applies before its next request.
  events.push({ type: 'model/selection', data: { provider: 'openscale', model: 'flash', reasoningEffort: 'high' } })
  expect(mainSessionModel(ctx, 'main')).toEqual({ provider: 'openscale', model: 'flash', reasoningEffort: 'high' })
  header.mockReturnValue({ config: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' } })
  events.push({ type: 'request/header', data: {} })
  expect(mainSessionModel(ctx, 'main')).toEqual({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' })
})

it('uses native pending selection over a temporary route and skips Main on restored Workers', async () => {
  const { ctx, agent, resolve } = await fixture()
  const manual = { provider: 'manual', model: 'two' }
  const temporary = { provider: 'other', model: 'temp' }
  const state = { pending: manual as typeof manual | null, lastUsed: temporary }
  ctx.reflect.provide('agents', new Map([['main', agent]]))
  vi.spyOn(ctx.sessionProjections, 'stateOf').mockReturnValue(state)
  const scan = vi.spyOn(agent.session, 'snapshotEvents')
  expect(mainSessionModel(ctx, 'main')).toEqual(manual)
  const source = vi.fn(() => manual)
  await initializeRoleModel(ctx, agent, source)
  state.pending = null
  expect(mainSessionModel(ctx, 'main')).toEqual(temporary)
  await initializeRoleModel(ctx, agent, source)
  expect(scan).not.toHaveBeenCalled()
  expect(source).not.toHaveBeenCalled()
  expect(resolve).not.toHaveBeenCalled()
})

it('does not install duplicate hooks or override a concurrent manual pick', async () => {
  const { ctx, agent, flush } = await fixture()
  const seed = { provider: 'worker', model: 'one' }
  const first = initializeRoleModel(ctx, agent, seed)
  agent.session.append('model/selection', { provider: 'manual', model: 'two' })
  await first
  expect(flush).not.toHaveBeenCalled()
  const other = await fixture()
  await Promise.all([1,2].map(() => initializeRoleModel(other.ctx, other.agent, seed)))
  expect(other.flush).toHaveBeenCalledOnce()
  expect(other.agent.session.snapshotEvents().filter(e => e.type === 'model/selection')).toHaveLength(1)
})
