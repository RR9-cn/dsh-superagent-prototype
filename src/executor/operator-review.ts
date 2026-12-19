import { redactSecrets } from '../infra/text.ts'
import { turnVersion } from '../app/matter-return.ts'
import { acceptanceEvidence, validatedAcceptance, type AcceptanceRequest, type AcceptanceDecision } from './codex-acceptance.ts'
import type { ThreadTurn } from './codex-thread-log.ts'

const batchSize = 12

/** The cursor advances over reviewed candidates, including unrelated chat. */
export function operatorBatch(candidates: ThreadTurn[], cursor?: string) {
  const start = cursor ? candidates.findLastIndex(t => turnVersion(t) === cursor) + 1 : 0
  const turns = candidates.slice(start, start + batchSize)
  const more = start + turns.length < candidates.length
  const evidence: AcceptanceRequest['evidence'] = []
  const operator = turns.map((turn,index) => {
    const records = acceptanceEvidence(turn.items, index === turns.length - 1 ? 12 : 2)
    // Native command IDs can recur in different turns.
    const scoped = records.map(record => ({...record, id: index + ':' + record.id}))
    evidence.push(...scoped)
    return {id:turn.id, at:new Date(turn.startedAt).toISOString(), text:redactSecrets(turn.text ?? '').slice(0,1200),
      reply:redactSecrets(turn.final ?? '').slice(0,1200), evidenceIds:scoped.map(e=>e.id)}
  })
  return {turns, input:{operator,evidence,more}}
}

export function selectOperatorTurns(batch: ReturnType<typeof operatorBatch>, input: AcceptanceRequest, decision: AcceptanceDecision) {
  const ids = decision.relatedTurnIds
  if (!ids || new Set(ids).size !== ids.length || ids.some(id=>!batch.turns.some(turn=>turn.id===id))) return
  const discovery=decision.discoveryTurnIds??[]
  if (new Set(discovery).size!==discovery.length || discovery.some(id=>ids.includes(id)||!batch.turns.some(turn=>turn.id===id))) return
  const selected = batch.turns.filter(turn=>ids.includes(turn.id))
  const allowed = batch.input.operator.filter(turn=>ids.includes(turn.id))
  const latestEvidenceIds = allowed.at(-1)?.evidenceIds ?? []
  const allowedIds = new Set(allowed.flatMap(turn=>turn.evidenceIds))
  const evidence = batch.input.evidence.filter(e=>allowedIds.has(e.id))
  const result = !selected.length || batch.input.more || !latestEvidenceIds.length
    ? {outcome:'uncertain' as const,reason:'本批仅记录关联进展。',checks:[]}
    : validatedAcceptance({...input,evidence,latestEvidenceIds},decision)
  return {...(discovery.length?{discovery}:{}),selected,decision:result}
}
