import { z } from 'zod'

export const Action = z.enum(['dispatch', 'logs', 'push', 'send', 'merge', 'release', 'production'])
export type Action = z.infer<typeof Action>
export const levels = ['remind', 'ask', 'announce', 'direct'] as const
export type Level = (typeof levels)[number]
export const Autonomy = z
  .object({
    version: z.number().int().nonnegative(),
    ceiling: z.enum(levels),
    rules: z
      .array(
        z
          .object({
            workspace: z.string().startsWith('/'),
            environment: z.string().trim().min(1),
            action: Action,
            level: z.enum(levels),
          })
          .strict(),
      )
      .max(256),
  })
  .strict()
export type Autonomy = z.infer<typeof Autonomy>
export interface Request {
  workspace: string
  environment: string
  actions: Action[]
  capabilities: Action[]
  preference?: Level
}
export function evaluateScope(
  config: Autonomy | undefined,
  request: Request,
  matter: { paused?: boolean; allowed?: Action[]; workspaces?: string[] } = {},
  team: Partial<Record<Action, Level>> = {},
) {
  const { workspace, environment, actions, capabilities } = request
  const steps = actions.map((action) => {
    const rules = config?.rules.filter(
      (r) => r.workspace === workspace && r.environment === environment && r.action === action,
    )
    const reason =
      !workspace || !environment
        ? '目标不清'
        : matter.paused ||
            (matter.allowed && !matter.allowed.includes(action)) ||
            (matter.workspaces && !matter.workspaces.includes(workspace))
          ? '事项已限制'
          : action === 'merge' || action === 'release' || team[action] === 'remind'
            ? '团队规则仅提醒'
            : !rules?.length && !(action === 'dispatch' && environment === 'local')
              ? '未授权'
              : !capabilities.includes(action)
                ? '执行器缺少受控能力'
                : undefined
    const level = reason
      ? 'remind'
      : levels[
          Math.min(
            ...[
              config?.ceiling ?? 'direct',
              request.preference ?? 'direct',
              team[action] ?? 'direct',
              ...(rules ?? []).map((r) => r.level),
            ].map((l) => levels.indexOf(l)),
          )
        ]!
    return { action, level, reason: reason ?? (level === 'remind' ? '配置仅提醒' : undefined) }
  })
  const level = steps.length ? levels[Math.min(...steps.map((s) => levels.indexOf(s.level)))]! : 'remind'
  return { version: config?.version, level, steps }
}
export type Authorization = Request &
  ReturnType<typeof evaluateScope> & {
    matter: string
    facts: { id: string; version: string; text: string; event?: string; report?: string; commitment?: string }[]
  }
