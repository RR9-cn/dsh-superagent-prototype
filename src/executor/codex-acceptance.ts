import { z } from 'zod'
import { redactSecrets } from '../infra/text.ts'

const limit = 850

export interface AcceptanceEvidence { id: string; command?: string; exitCode?: number; tool?: string; output: string }

const commandText = z.union([z.string(), z.array(z.string()).min(1)]).transform(value => {
  if (typeof value === 'string') return value
  const [program, flag, body] = value
  return value.length === 3 && /(?:^|\/)(?:sh|bash|zsh)$/.test(program!) && (flag === '-c' || flag === '-lc')
    ? body! : value.join(' ')
})
const command = z.object({ id: z.string(), command: commandText, status: z.enum(['completed', 'failed']),
  exitCode: z.number().int(), output: z.string().nullish() })
const query = z.object({ id: z.string(), tool: z.string(), status: z.literal('completed'),
  readOnlyHint: z.literal(true), result: z.object({ content: z.array(z.unknown()),
    isError: z.boolean().optional() }) })

export function acceptanceEvidence(items: readonly unknown[], max = 16): AcceptanceEvidence[] {
  const results = new Map<string, AcceptanceEvidence>()
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    if (item.type === 'commandExecution' || item.type === 'CommandExecution') {
      const record = command.safeParse({ ...item, exitCode: item.exitCode ?? item.exit_code,
        output: item.aggregatedOutput ?? item.aggregated_output }).data
      if (!record) continue
      const output = redactSecrets(record.output?.trim() ?? '')
      results.set(record.id, { id: record.id, command: redactSecrets(record.command).slice(0, 400), exitCode: record.exitCode,
        output: output.length > limit * 2 ? output.slice(0, limit) + '\n[…]\n' + output.slice(-limit) : output })
    } else if (item.type === 'mcpToolCall' || item.type === 'McpToolCall') {
      const record = query.safeParse(item).data
      if (!record || record.result.isError) continue
      const text = z.object({ type: z.literal('text'), text: z.string() })
      const output = redactSecrets(record.result.content.flatMap(part => text.safeParse(part).data?.text ?? []).join('\n'))
        .trim().slice(0, limit * 2)
      if (output) results.set(record.id, { id: record.id, tool: record.tool, output })
    }
  }
  return [...results.values()].slice(-max)
}

const citation = z.object({ requestId: z.string(), requirement: z.string().trim().min(2).max(240),
  evidenceId: z.string(), quote: z.string().trim().max(500) }).strict()
export const AcceptanceDecision = z.object({
  outcome: z.enum(['pass', 'fail', 'uncertain']),
  reason: z.string().trim().min(1).max(2000),
  checks: z.array(citation).max(12),
  relatedTurnIds: z.array(z.string()).max(12).nullish(),
  discoveryTurnIds: z.array(z.string()).max(12).nullish(),
  reassessment: z.object({
    kind: z.enum(['goal_met','question_obsolete']),
    evidenceId: z.string(), quote: z.string().trim().min(4).max(300), next: z.string().max(500),
  }).strict().nullish(),
}).strict()
export type AcceptanceDecision = z.infer<typeof AcceptanceDecision>
