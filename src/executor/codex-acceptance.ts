import { z } from 'zod'
import { redactSecrets } from '../infra/text.ts'

const limit = 850

export interface AcceptanceEvidence { id: string; command?: string; exitCode?: number; tool?: string; output: string }
export interface AcceptanceRequest {
  delivery?:{ticket:string;assignment:string;version:string}
  requests: { id: string; text: string }[]
  result: string
  context?: { goal: string; background: string; progress?: string; question?: string; supplements?: string[]; notes?: string[] }
  latestEvidenceIds?: string[]
  evidence: AcceptanceEvidence[]
  /** Untrusted candidate turns, in chronological order. */
  operator?: { id: string; at: string; text: string; reply: string; evidenceIds: string[] }[]
  more?: boolean
  /** Matched delegation references are context only, never acceptance evidence. */
  delegations?: { relation: string; threadId: string; turnId: string; state: string }[]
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

/**
 * Up to `max` tool records from the turns of a whole chat, oldest first. Each turn gives its latest record in turn, newest
 * turn first, so a long later turn cannot crowd out an earlier one's commit, push or deployment.
 */
export function chatEvidence(turns: readonly (readonly unknown[])[], max = 24): AcceptanceEvidence[] {
  const lists = turns.map(items => acceptanceEvidence(items, 200))
  // Within a turn, records that change or verify the delivered state come first, newest first, then the rest.
  const order = lists.map(list => {
    const newest = list.map((_, index) => index).reverse()
    return [...newest.filter(index => MILESTONE.test(list[index]!.command ?? '')), ...newest.filter(index => !MILESTONE.test(list[index]!.command ?? ''))]
  })
  const chosen = lists.map(() => new Set<number>())
  let total = 0
  while (total < max && order.some((indexes, turn) => chosen[turn]!.size < indexes.length)) {
    for (let turn = lists.length - 1; turn >= 0 && total < max; turn--) {
      const next = order[turn]![chosen[turn]!.size]
      if (next !== undefined) { chosen[turn]!.add(next); total++ }
    }
  }
  return lists.flatMap((list, turn) => list.filter((_, index) => chosen[turn]!.has(index)))
}
/** Commands that change or verify what was delivered: commits and pushes, deployments, and test runners. */
const MILESTONE = /\bgit\b[\s'",]+(?:push|commit|merge)\b|\bgit push\b|refs\/heads\/|jenkins|kubectl|\bdeploy|\b(?:pnpm|npm|yarn|gradlew|mvn|pytest|cargo test|go test)\b/i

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
  const review = decision.reassessment
  const latest = (id: string) => input.latestEvidenceIds?.includes(id)
  if (review && (!input.context || !latest(review.evidenceId) ||
      !input.evidence.some(item => item.id === review.evidenceId && (item.exitCode ?? 0) === 0 && item.output.includes(review.quote)))) {
    decision = { ...decision, reassessment: undefined }
  }
  if (decision.outcome === 'pass' && input.latestEvidenceIds && !grounded.some(c => latest(c.evidenceId))) {
    return { outcome:'uncertain', reason:'缺少本次操作的直接验收证据。', checks:[] }
  }
  if (decision.outcome === 'uncertain') return { ...decision, checks: grounded }
  const coversRequests = decision.outcome !== 'pass' || input.requests.every(request =>
    grounded.some(check => check.requestId === request.id))
  if (!grounded.length || grounded.length !== decision.checks.length || !coversRequests) {
    return { outcome: 'uncertain', reason: '复核结论未能匹配原始要求和本轮工具输出。', checks: [] }
  }
  return decision
}
