import { z } from 'zod'

const limit = 850

export function redactAcceptanceText(text: string): string {
  return text.replace(/-----BEGIN [^\n]+ PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]+ PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(/\b(?:Bearer\s+|(?:api[_ -]?key|access[_ -]?token|password|secret)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, '[redacted]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{12,})\b/g, '[redacted]')
}

export interface AcceptanceEvidence { id: string; command?: string; exitCode?: number; tool?: string; output: string }
export interface AcceptanceRequest {
  requests: { id: string; text: string }[]
  result: string
  evidence: AcceptanceEvidence[]
}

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

export function acceptanceEvidence(items: readonly unknown[]): AcceptanceEvidence[] {
  const results = new Map<string, AcceptanceEvidence>()
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    if (item.type === 'commandExecution' || item.type === 'CommandExecution') {
      const record = command.safeParse({ ...item, exitCode: item.exitCode ?? item.exit_code,
        output: item.aggregatedOutput ?? item.aggregated_output }).data
      if (!record) continue
      const output = redactAcceptanceText(record.output?.trim() ?? '')
      results.set(record.id, { id: record.id, command: redactAcceptanceText(record.command).slice(0, 400), exitCode: record.exitCode,
        output: output.length > limit * 2 ? output.slice(0, limit) + '\n[…]\n' + output.slice(-limit) : output })
    } else if (item.type === 'mcpToolCall' || item.type === 'McpToolCall') {
      const record = query.safeParse(item).data
      if (!record || record.result.isError) continue
      const text = z.object({ type: z.literal('text'), text: z.string() })
      const output = redactAcceptanceText(record.result.content.flatMap(part => text.safeParse(part).data?.text ?? []).join('\n'))
        .trim().slice(0, limit * 2)
      if (output) results.set(record.id, { id: record.id, tool: record.tool, output })
    }
  }
  return [...results.values()].slice(-16)
}

const citation = z.object({ requestId: z.string(), requirement: z.string().trim().min(2).max(240),
  evidenceId: z.string(), quote: z.string().trim().max(500) }).strict()
export const AcceptanceDecision = z.object({
  outcome: z.enum(['pass', 'fail', 'uncertain']),
  reason: z.string().trim().min(1).max(2000),
  checks: z.array(citation).max(12),
}).strict()
export type AcceptanceDecision = z.infer<typeof AcceptanceDecision>

/** Only an explicitly requested standalone test command can be compared without judgment. */
export function checkRequestedTest(input: AcceptanceRequest): AcceptanceDecision | undefined {
  if (input.requests.length !== 1) return
  const { id, text } = input.requests[0]!
  const expected = /^(?:请)?(?:运行|执行|run)\s*\x60((?:pnpm|npm|yarn|bun) (?:run )?(?:test|typecheck|check)(?: [\w./ -]+)?|(?:pytest|go test|cargo test)(?: [\w./ -]+)?)\x60[。.!]?$/i.exec(text.trim())?.[1]
  if (!expected) return
  const record = input.evidence.findLast(item => item.command === expected)
  if (!record || record.exitCode === undefined) return
  return { outcome: record.exitCode === 0 ? 'pass' : 'fail',
    reason: `已核对此轮执行的 ${expected}，退出码 ${record.exitCode}。`,
    checks: [{ requestId: id, requirement: expected, evidenceId: record.id, quote: `exit code ${record.exitCode}` }] }
}

/** A model judgment must reference the original requests and quote observed tool output. */
export function validatedAcceptance(input: AcceptanceRequest, decision: AcceptanceDecision): AcceptanceDecision {
  const grounded = decision.checks.filter(check => check.quote.length >= 4 &&
    input.requests.some(request => request.id === check.requestId)
    && input.evidence.some(item => item.id === check.evidenceId && item.output.includes(check.quote)
      && (decision.outcome !== 'pass' || item.exitCode === undefined || item.exitCode === 0)))
  if (decision.outcome === 'uncertain') return { ...decision, checks: grounded }
  const coversRequests = decision.outcome !== 'pass' || input.requests.every(request =>
    grounded.some(check => check.requestId === request.id))
  if (!grounded.length || grounded.length !== decision.checks.length || !coversRequests) {
    return { outcome: 'uncertain', reason: '复核结论未能匹配原始要求和本轮工具输出。', checks: [] }
  }
  return decision
}
