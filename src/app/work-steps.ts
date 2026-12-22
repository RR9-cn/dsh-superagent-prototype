import type { DingTalkOrigin } from './dingtalk-origin.ts'
import type { ImageReading } from './dingtalk-image.ts'
import { family,record } from '../kv.ts'
import type { Store } from './store.ts'

/** A step not sent within this long, such as while the operator kept working in the chat, no longer fits and is dropped. */
export const STEP_STALE_MS = 6 * 3_600_000

/** A message cited for a step or a judgment; `from` says whether the operator, the requester or someone else wrote it. */
export interface WorkEvidence {
  id: string
  at: string
  from: 'operator' | 'requester' | 'other'
  sender?: string
  text: string
  origin?: DingTalkOrigin
  image?: ImageReading
}
/** A Codex chat a piece of work is pushed in: DSH's own chat for a ticket, the operator's own chat for a matter. */
export interface WorkChat { threadId: string; workspace: string; title: string; owner: 'dsh' | 'operator' }

export interface CollectionStepProof {
  connection: string
  generation: string
  waterline: number
  groups: string[]
  batchId: string
}
export interface WorkStep {
  id: string
  workId: string
  kind: 'ticket' | 'matter'
  title: string
  /** Where the step goes; a ticket's step always goes to the ticket. */
  chat?: WorkChat
  step: string
  reason: string
  /** The messages the judgment cited. */
  evidence: WorkEvidence[]
  level?:import('../core/scope.ts').Level
  preference?: 'ask'|'remind'
  confirmedAt?: string
  visibleAt?: string
  proposedAt: string
  dueAt: string
  state: 'announced' | 'held' | 'sent' | 'dropped'
  collectionProof?: CollectionStepProof
  settledAt?: string
  /** Why a step was dropped, or who held it. */
  why?: string
}
/** The latest step of a piece of work, by work ID; a ticket's work ID is its ticket ID. */
export const initiative = record<'remind'|'ask'|'announce'>('mate-initiative')
export const workStep = family<WorkStep>('work-step:')

/** The step a piece of work counts down, if any. */
export function currentStep(store: Pick<Store, 'get'>, workId: string): WorkStep | undefined {
  const step = store.get(workStep(workId))
  if(step?.level&&'db' in store&&!(store as Store).db.prepare("SELECT 1 FROM matter_dispatch WHERE id=? AND ticket=? AND state='pending'").get(step.id,workId))return
  return step?.state === 'announced' ? step : undefined
}

/** Every step counting down. */
export function announcedSteps(store: Pick<Store, 'keys' | 'get'>): WorkStep[] {
  return store.keys(workStep).flatMap(name => (step => step?.state === 'announced' ? [step] : [])(store.get(name)))
}

/** A short reply that only asks to hold, such as 「等等」 or 「先别」; anything longer goes on as usual. */
export function holdRequest(text: string): boolean {
  const message = text.normalize('NFKC').replace(/\s/g, '').replace(/[。.!！~～,，]+$/u, '')
  return /^(?:先)?(?:等等|等一下|等下|等会儿?|别动|别急|先别(?:做|发|动)?|暂停|hold(?:on)?|wait)(?:吧|啊|哈)?$/iu.test(message)
}

/** The formal batch owns the action receipt. Legacy steps continue using their existing state. */
function actionState(store: Partial<Pick<Store,'db'>>, step: WorkStep, state: string, now: number, ref?: string) {
  if (!step.collectionProof || !store.db) return
  if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='follow_action'").get()) return
  store.db.prepare('UPDATE follow_action SET state=?,updated_at=?,ref=coalesce(?,ref) WHERE intent_id=?').run(state,now,ref??null,step.id)
}

/** Holds the announced step `stepId`; returns the held step, or undefined when it is no longer counting down. */
export function holdStep(store: Pick<Store, 'get' | 'set' | 'atomic'> & Partial<Pick<Store,'db'>>, workId: string, stepId: string, by: string,
  now = Date.now()): WorkStep | undefined {
  return store.atomic(() => {
    const step = currentStep(store, workId)
    if (!step || step.id !== stepId) return undefined
    const held = { ...step, state: 'held' as const, settledAt: new Date(now).toISOString(), why: by }
    if(store.db?.prepare("SELECT 1 FROM sqlite_master WHERE name='matter_dispatch'").get())
      store.db.prepare("UPDATE matter_dispatch SET state='held',reason=? WHERE ticket=? AND ((id=? AND state='pending') OR state='queued')").run(by,workId,stepId)
    store.set(workStep(workId), held)
    actionState(store,step,'held',now)
    return held
  })
}

const speaker = (item: WorkEvidence) => item.from === 'operator' ? '你' : item.from === 'requester' ? '发起人' : '对方'
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}…` : text

/** 「原会话里对方说「已发布预发」」, the newest cited message. */
export function stepQuote(step: Pick<WorkStep, 'evidence'>): string {
  const item = step.evidence.at(-1)
  if (!item) return ''
  const text = clip(item.text, 60)
  return item.from === 'operator' ? `你在原会话说「${text}」` : `原会话里${speaker(item)}说「${text}」`
}

/** The countdown of a step in whole minutes, at least one, as its announcement says it. */
export const countdownMinutes = (step: Pick<WorkStep, 'proposedAt' | 'dueAt'>) =>
  Math.max(1, Math.round((Date.parse(step.dueAt) - Date.parse(step.proposedAt)) / 60_000))

export function vetoReason(store: Pick<Store,'get'>, ticket:string, operation:string, now=Date.now()) {
  const step=currentStep(store,ticket)
  if(!step || step.id!==operation) return '缺少对应步骤，请重新提议'
  const age=now-Date.parse(step.proposedAt)
  if(!(age>=0 && age<STEP_STALE_MS)) return '步骤已过期，请重新核对'
  const level=step.level??store.get(initiative)??'announce'
  if(level==='remind'||step.preference==='remind') return '仅提醒，未派工'
  if(level==='ask' && !step.confirmedAt || step.preference==='ask') return '等待本人确认'
  if(!step.visibleAt) return '等待 Mate 展示回执'
  const visible=Date.parse(step.visibleAt),due=Date.parse(step.dueAt)
  if(!(visible>=Date.parse(step.proposedAt) && visible<=now &&
    (level==='ask'?step.confirmedAt===step.visibleAt && due===visible:!step.confirmedAt && due>visible)))
    return '展示或确认回执无效，请重新提议'
  if(now<due) return '等待倒计时结束'
}
