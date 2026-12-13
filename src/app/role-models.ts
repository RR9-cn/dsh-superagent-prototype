/**
 * Every DSH judgment uses the main Session's model: this reads it and seeds it onto a new review session without mutating the
 * global DSH default.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { RoleModelSchema, type RoleModel } from '../policy.ts'
/**
 * The provider, model and reasoning effort selected on the main Session: a selection made after its latest request wins over
 * that request, so switching the model applies before the main Session asks anything; null before either, when DSH's default applies.
 */
export function mainSessionModel(ctx: Context, masterId: string): RoleModel | null {
  const session = ctx.agents.get(masterId as SessionId)?.session
  if (!session) return null
  const events = session.snapshotEvents()
  let config: { provider?: unknown; model?: unknown; reasoningEffort?: unknown } | undefined
  for (let index = events.length - 1; index >= 0 && !config; index--) {
    const event = events[index]!
    if (event.type === 'model/selection') config = event.data as ModelSelection
    else if (event.type === 'request/header') config = session.requestHeader()?.config
  }
  config ??= session.requestHeader()?.config
  return RoleModelSchema.safeParse({ provider: config?.provider, model: config?.model,
    ...(config?.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}) }).data ?? null
}

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/** Seed a role's configured model onto a brand-new session before its first request, leaving later manual or durable selections intact. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null): Promise<void> {
  if (!model) return
  if (agent.session.requestHeader() || agent.session.snapshotEvents().some(event => event.type === 'model/selection')) return
  const selected = await resolveRoleModel(ctx, model)
  // Avoid selectModel because it mutates the global DSH default; inject the selection for the initial request only.
  agent.session.append('model/selection', selected)
  let initial = true
  let assembled: ModelSelection | undefined
  agent.ctx.effect(() => {
    const disposers = [
      agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
        const selection = initial ? selected : undefined
        const result = await next()
        assembled = selection
        return selection ? { ...result, variables: { ...result.variables, provider: selection.provider, model: selection.model } } : result
      }, { prepend: true }),
      agent.ctx.on('agent/request', async (_payload, next) => {
        const result = await next()
        if (!assembled) return result
        const { reasoningEffort: _inherited, ...rest } = result
        return { ...rest, ...assembled }
      }, { prepend: true }),
      ctx.on('session/event', (session, event) => {
        if (session === agent.session && (event.type === 'request/header' || event.type === 'model/selection')) initial = false
      }),
    ]
    return () => disposers.forEach(dispose => dispose())
  })
  await ctx.sessionPersistence.flush()
}
