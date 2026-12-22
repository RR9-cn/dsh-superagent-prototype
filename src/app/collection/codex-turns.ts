import { key } from '../../core/index.ts'
import type { CollectedRecord } from './store.ts'

export interface CodexChange {
  seq: number
  scope: string
  added: number
  recovered: boolean
  record: CollectedRecord
}

export interface CodexTurn {
  id: string
  revision: string
  startedAt?: number
  endedAt?: number
  status: 'running' | 'waiting' | 'completed' | 'interrupted' | 'unknown' | 'conflict'
  origin: 'operator' | 'superagent' | 'tool' | 'unknown'
  inputs: { id: string; text?: string; sentBy?: string; untrusted?: boolean }[]
  final?: string
  finalRef?: string
  gaps: string[]
  evidence: string[]
  source: number[]
}

/** Fold the latest version of each native record at a fixed ledger waterline. */
export function foldCodexTurns(changes: CodexChange[]): CodexTurn[] {
  const records = new Map<string, CodexChange>()
  const first=new Map<string,number>()
  for (const change of changes) {
    if (!records.has(change.record.id)) first.set(change.record.id,change.seq)
    records.set(change.record.id, change)
  }
  const groups = new Map<string, CodexChange[]>()
  for (const change of records.values()) {
    const id = change.record.detail?.turn
    if (typeof id !== 'string' || !id) continue
    const rows = groups.get(id) ?? []
    rows.push(change)
    groups.set(id, rows)
  }
  return [...groups].map(([id, rows]): CodexTurn => {
    rows.sort((a,b) => a.record.at - b.record.at || first.get(a.record.id)! - first.get(b.record.id)!)
    const starts = rows.filter(row => row.record.kind === 'turn-started')
    const ends = rows.filter(row => ['turn-completed','turn-interrupted'].includes(row.record.kind))
    const start = starts[0]?.record
    const end = ends.at(-1)?.record
    const candidate = start?.detail?.origin
    const origin: CodexTurn['origin'] = candidate === 'operator' || candidate === 'superagent' || candidate === 'tool' ? candidate : 'unknown'
    const conflict = starts.length > 1 || ends.length > 1 || rows.some(row => row.record.kind==='turn-started' && row.record.detail?.identityConflict || row.record.detail?.conflict)
    const status: CodexTurn['status'] = conflict ? 'conflict' : end?.kind === 'turn-completed' ? 'completed' : end ? 'interrupted'
      : rows.some(row => row.record.kind === 'turn-waiting') ? 'waiting' : start ? 'running' : 'unknown'
    const inputs = rows.filter(row => row.record.kind === 'user-message').map(({ record }) => ({
      id: record.id, text: record.text, untrusted:record.partial || !!record.detail?.identityConflict || undefined, sentBy: typeof record.detail?.sentBy === 'string' ? record.detail.sentBy : undefined,
    }))
    const gaps = [...(!start ? ['missing-start'] : []), ...(conflict ? ['conflict'] : []),
      ...(status === 'completed' && !end?.text ? ['missing-final'] : [])]
    const evidence = rows.filter(row => row.record.kind === 'turn-evidence').flatMap(row =>
      typeof row.record.detail?.evidenceFingerprint === 'string' ? [row.record.detail.evidenceFingerprint] : [])
    // A repeated phrase earlier in the same turn is not the terminal item.
    const lastMessage=rows.findLast(({record})=>record.kind==='assistant-message' || record.kind==='user-message')?.record
    const finalRef=end?.text && end.kind==='turn-completed' ?
      (lastMessage?.kind==='assistant-message' && lastMessage.text===end.text ? lastMessage.id : end.id) : undefined
    const facts = { id, evidence, startedAt: start?.at, endedAt: end?.at, status, origin, inputs, final: end?.text, gaps }
    return { ...facts, finalRef, revision: key(JSON.stringify(facts)), source: rows.map(row => row.seq) }
  }).sort((a,b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.id.localeCompare(b.id))
}

/** Composer start proves the turn origin. Individually unattributed text is context for discovery, never a mandate. */
export function codexDiscoveryInput(turn: CodexTurn) {
  if (turn.origin !== 'operator') return
  const clean=turn.inputs.filter(input=>!input.untrusted && input.sentBy!=='tool' && input.text &&
    !/^\s*(?:# AGENTS\.md instructions|<environment_context|<user_instructions|<instructions|<subagent_notification|<codex_delegation)/u.test(input.text))
  const verified=clean.some(input=>input.sentBy==='operator')
  const text=clean.map(input=>input.text).join('\n').trim()
  return text ? {text,authorConfidence:verified && clean.every(input=>input.sentBy==='operator')?'verified-input' as const:'composer-context' as const} : undefined
}
