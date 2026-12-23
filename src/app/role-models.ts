/**
 * Every DSH judgment uses the main Session's model: this reads it and seeds it onto a new review session without mutating the
 * global DSH default.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection, ModelSelectionProjectionState } from '@deepseek-ai/dsh-agent'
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
  const projected = ctx.get?.('sessionProjections')?.stateOf(session, 'modelSelection') as ModelSelectionProjectionState | undefined
  // A temporary request route does not consume a different pending manual pick.
  let config = projected?.pending ?? projected?.lastUsed
  if (!projected) {
    const last = session.snapshotEvents().findLast(e => e.type === 'model/selection' || e.type === 'request/header')
    config = last?.type === 'model/selection' ? last.data : session.requestHeader()?.config
  }
  return RoleModelSchema.safeParse({ provider: config?.provider, model: config?.model,
    ...(config?.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}) }).data ?? null
}

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

function configured(ctx: Context, agent: Agent) {
  const session = agent.session
  if (session.requestHeader()) return true
  const state = ctx.get?.('sessionProjections')?.stateOf(session, 'modelSelection') as ModelSelectionProjectionState | undefined
  return state ? !!(state.pending || state.lastUsed) : session.snapshotEvents().some(e => e.type === 'model/selection')
}

/** Seed only an unconfigured Session. Recheck after provider resolution for concurrent manual picks or deliveries. */
export async function initializeRoleModel(ctx: Context, agent: Agent, source: RoleModel | null | (() => RoleModel | null), disposers?: (() => void)[]): Promise<void> {
  if (!source || configured(ctx, agent)) return
  const model = typeof source === 'function' ? source() : source
  if (!model) return
  const selected = await resolveRoleModel(ctx, model)
  if (configured(ctx, agent)) return
  // Avoid selectModel because it mutates the global DSH default; inject the selection for the initial request only.
  agent.session.append('model/selection', selected)
  let initial = true
  let assembled: ModelSelection | undefined
  const release = agent.ctx.effect(() => {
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
  disposers?.push(release)
  await ctx.sessionPersistence.flush()
}
