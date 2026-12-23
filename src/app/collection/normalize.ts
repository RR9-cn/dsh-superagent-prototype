import { deploymentSchema, changeHints, type DeploymentEvidence } from './jenkins-evidence.ts'
import { key } from '../../core/index.ts'
import type { CollectedRecord, CollectionSource } from './store.ts'
import { superAgentKinds } from './superagent.ts'

export const messageKinds = { dingtalk: ['message'], codex: ['user-message', 'assistant-message'] } as const
const turnKinds = ['turn-started', 'turn-completed', 'turn-interrupted', 'turn-waiting']
export const recognizedKinds = {
  dingtalk: messageKinds.dingtalk, codex: [...messageKinds.codex, ...turnKinds], jenkins: ['build'], superagent: superAgentKinds,
}

export type CollectionRef = { source: CollectionSource; connection: string; id: string }
type Issue = 'truncated' | 'conflict' | 'missing' | 'unsupported'
type Part =
  | { type: 'text'; text: string }
  | { type: 'image' | 'file'; ref: string; name?: string }
  | { type: 'card' | 'forward' | 'unknown'; preview?: string; ref?: string; name?: string }

interface Base {
  ref: CollectionRef
  seq: number
  occurredAt: number | null
  observedAt: number
  workId?: string
  partial: boolean
  issues?: Issue[]
}
export interface NormalizedMessage extends Base {
  historical?:boolean
  kind: 'message'
  conversationId: string
  sender: { id?: string; name?: string; type: 'person' | 'bot' | 'agent' | 'unknown' }
  self: boolean | null
  /** Current account display name for reasoning only, never a credential or message identifier. */
  accountName?: string
  sentBy?: 'operator' | 'superagent' | 'tool'
  role?: 'user' | 'assistant'
  parts: Part[]
  replyTo?: CollectionRef
  turnId?: string
  /** Readable content without verified speaker attribution. Never establishes a mandate. */
  attributionUncertain?: boolean
  firstOperatorInput?: true
  workspace?: string
  nativeId?: string
  addressed?: 'direct' | 'mention'
  deleted: null
  builds?: { job: string; build: number; url?: string; instance?: string; sourceEnvironment?: string }[]
}
export type NormalizedItem = NormalizedMessage
  | (Base & { kind: 'turn'; conversationId: string; turnId?: string; state: string; initiatedBy?: string })
  | (Base & { kind: 'build'; job: string; number: number; result: string; startedAt: number; endedAt?: number;
    instance?: string; sourceEnvironment?: string; url?: string; queueId?: number; scm?: string;
    triggerAccounts?: string[]; requestedBranch?: string; branch?: string; checkoutBranches?: string[]; commit?: string;
    deployment?: DeploymentEvidence; test?: 'unknown'; changes?: { commits: string[]; paths: number; truncated?: boolean } })
  | (Base & { kind: 'action'; action: string; state?: string })

export const connectionId = (source: CollectionSource, account: string) => key('collection-connection-v1', source, account)
export const collectionString = (value: unknown) => typeof value === 'string' && value.length ? value : undefined
const millis = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined
const entries = (value: unknown) => Array.isArray(value) ? value.map(object) : []

function dingTalkParts(record: CollectedRecord, detail: Record<string, unknown>): Part[] {
  const parts: Part[] = []
  const text = collectionString(record.text)
  if (text) parts.push(detail.bodyType === 'card' ? { type: 'card', preview: text } : { type: 'text', text })
  for (const item of entries(detail.forward)) {
    const preview = collectionString(item.text), ref = collectionString(item.message)
    if (ref || preview) parts.push({ type: 'forward', ref, preview })
  }
  for (const item of entries(detail.attachments)) {
    const ref = collectionString(item.reference)
    if (ref) parts.push({ type: item.type === 'image' || item.type === 'file' ? item.type : 'unknown', ref, name: collectionString(item.name) })
  }
  return parts
}

export function normalize(record: CollectedRecord & { source: CollectionSource; seq: number; added: number }, account: string): NormalizedItem | undefined {
  const { source, seq, added, kind } = record
  const detail = object(record.detail)
  const ref = { source, connection: connectionId(source, account), id: record.id }
  const issues = new Set<Issue>()
  if (detail.conflict || detail.identityConflict || detail.quoteConflict) issues.add('conflict')
  if (detail.truncated || detail.partsTruncated) issues.add('truncated')
  if (detail.unsupported) issues.add('unsupported')
  const occurredAt = detail.timeBasis === 'observed' ? null : millis(record.at) ?? null
  const base = (at = occurredAt): Base => ({
    ref, seq, occurredAt: at, observedAt: added, workId: collectionString(record.work),
    partial: !!record.partial || issues.size > 0,
    ...(issues.size ? { issues: [...issues] } : record.partial ? { issues: ['missing'] } : {}),
  })
  const group = collectionString(record.group)
  const state = collectionString(detail.state)
  const turnId = collectionString(detail.turn)
  if (source === 'dingtalk' && kind === 'message' && group) {
    const parts = dingTalkParts(record, detail)
    if (!parts.length) issues.add('missing')
    const receipt = Array.isArray(detail.channels) && detail.channels.includes('receipt')
    const id = detail.identityConflict ? undefined : collectionString(detail.sender)
    const quote = detail.quoteConflict ? undefined : collectionString(detail.quote)
    return { ...base(), kind: 'message', conversationId: group, sender: { id, type: 'unknown' },
      self: receipt || record.direction === 'out' && !detail.identityConflict ? true : id && record.direction === 'in' ? false : null,
      sentBy: receipt ? 'superagent' : undefined, parts, nativeId: collectionString(detail.message),
      addressed: detail.mention === true ? 'mention' : detail.direct === true ? 'direct' : undefined,
      replyTo: quote ? { ...ref, id: key(group, quote) } : undefined, deleted: null }
  }
  if (source === 'codex' && group) {
    if (turnKinds.includes(kind)) {
      return { ...base(), kind: 'turn', conversationId: group, turnId, state: kind.slice(5),
        initiatedBy: collectionString(detail.initiatedBy ?? detail.origin) }
    }
    if (kind === 'user-message' || kind === 'assistant-message') {
      const assistant = kind === 'assistant-message'
      const sentBy = !assistant && (detail.sentBy === 'operator' || detail.sentBy === 'tool' || detail.sentBy === 'superagent')
        ? detail.sentBy : undefined
      const parts: Part[] = entries(detail.parts).flatMap((part): Part[] => {
        const text = collectionString(part.text)
        if (part.type === 'text' && text) return [{ type: 'text', text }]
        return part.type === 'unknown' ? [{ type: 'unknown' }] : []
      })
      const text = collectionString(record.text)
      if (!parts.length && text) parts.push({ type: 'text', text })
      if (!parts.length) issues.add('missing')
      return { ...base(), kind: 'message', conversationId: group, turnId, sender: { type: assistant ? 'agent' : sentBy === 'operator' ? 'person' : 'unknown' },
        role: assistant ? 'assistant' : 'user', self: assistant || sentBy === 'superagent' || sentBy === 'tool' ? false : sentBy === 'operator' ? true : null,
        sentBy, parts, deleted: null }
    }
  }
  const number = millis(record.build)
  if (source === 'jenkins' && kind === 'build' && group && number !== undefined) {
    const startedAt = millis(detail.started) ?? millis(record.at)
    if (startedAt === undefined) return
    const endedAt = state === 'running' ? undefined : millis(detail.ended)
    if (!state) issues.add('missing')
    const deployment = deploymentSchema.safeParse(detail.deployment).data
    if (deployment?.conflict) issues.add('conflict')
    if (deployment?.truncated) issues.add('truncated')
    return { ...base(endedAt ?? startedAt), kind: 'build', job: group, number, startedAt, endedAt, result: state ?? 'unknown',
      instance: collectionString(detail.instance), sourceEnvironment: collectionString(detail.sourceEnvironment),
      url: collectionString(detail.url), queueId: millis(detail.queueId), scm: collectionString(detail.scm),
      triggerAccounts: strings(detail.triggerAccounts), requestedBranch: collectionString(detail.requestedBranch),
      branch: collectionString(detail.branch), checkoutBranches: strings(detail.checkoutBranches ?? detail.branch), commit: collectionString(detail.commit),
      changes: changeHints.safeParse(detail.changes).data, deployment, test: detail.test === 'unknown' ? detail.test : undefined }
  }
  if (source === 'superagent' && superAgentKinds.includes(kind)) {
    return { ...base(), kind: 'action', action: kind, state: state ?? collectionString(detail.outcome) }
  }
}
