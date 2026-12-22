/** Read-only projection of historical follow-up decisions. */
import { family } from '../kv.ts'
import { safeBody } from './dingtalk-image.ts'
import type { Store } from './store.ts'
import { workStep, type WorkEvidence } from './work-steps.ts'
const BEIJING = 8 * 3_600_000

export interface FollowDecision {
  kind: 'record' | 'forward' | 'advance' | 'done'
  step?: string | null
  evidence_ids?: string[] | null
  question_status?: 'blocking' | 'alternative'
  state?: { progress?: string | null; next?: string | null; action?: 'act' | 'wait' | 'none' | null } | null
  merge_ids?: string[] | null
  reason?: string | null
  constraints?: string[]
  unresolved?: string[]
}
export interface FollowEntry { at: string; through: string; decision: FollowDecision; evidence: WorkEvidence[]; chat?: string }
export interface FollowRecord {

  /** The newest message time judged so far, and the message IDs at exactly that time. */
  through: string
  seen: string[]
  /** The Beijing day the daily counts belong to. */
  day: string
  judged: number
  acted: number
  decisions: FollowEntry[]
}
export const workFollowup = family<FollowRecord>('work-followup:')
const beijingDay = (time: number) => new Date(time + BEIJING).toISOString().slice(0, 10)
export function followView(store: Pick<Store, 'get'>, workId: string, now = Date.now()) {
  const record = store.get(workFollowup(workId))
  const today = record?.day === beijingDay(now)
  return { step: store.get(workStep(workId)) ?? null, through: record?.through ?? null,
    judgedToday: today ? record.judged : 0, actedToday: today ? record.acted : 0, decisions: (record?.decisions ?? []).map(entry=>({...entry,
      evidence:entry.evidence.map(({image,text,...item})=>({...item,text:safeBody(text),...(image && {image:{status:image.status}})}))})) }
}
