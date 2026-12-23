import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** DSH 0.3 exposes the provider directory and model list on the LLM service. */
export async function modelCatalog(ctx: Context, session: string) {
  const providers = ctx.llm.listProviders()
  const results = await Promise.allSettled(providers.map(p => ctx.llm.listModels(p.id)))
  return {
    default: ctx.agents.get(session as SessionId)?.model.current() ?? null,
    routableProviders: providers.map(p => p.id),
    groups: results.flatMap((r, i) => r.status === 'fulfilled' ? [{ ...providers[i]!, models: r.value }] : []),
    failures: results.flatMap((r, i) => r.status === 'rejected' ? [{ provider: providers[i]!.id, message: 'Model list unavailable' }] : []),
  }
}
export type ModelCatalog = Awaited<ReturnType<typeof modelCatalog>>
