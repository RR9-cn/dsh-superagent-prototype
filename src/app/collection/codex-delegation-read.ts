import { statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { key } from '../../core/index.ts'
import { within } from '../../executor/codex-history.ts'
import type { TurnState } from './codex-delegation.ts'
import { codexFileId, type DelegationPartition } from './codex.ts'
import { canonical, readableDirectory, day, type CollectionStore } from './store.ts'
import { dispatchCandidates, dispatchSeeds, evidenceRows, evidenceWaterline, type EvidenceRow } from './codex-evidence.ts'

export interface DelegationQuery {
  threadId?: string
  turnId?: string
  workId?: string
  direction?: 'incoming' | 'outgoing' | 'both'
  limit: number
  cursor?: string
}
interface Endpoint { threadId: string; turnId: string | null }
interface Observation { observer: Endpoint; at: number; state: TurnState; method: 'wait_threads' | 'read_thread'; evidence: string }
interface WorkLink { id: string; historical: boolean; current: boolean; acceptanceChecked: boolean | null }
export interface Relation {
  id: string
  at: number
  kind: 'create' | 'followup'
  sameTurn: boolean
  source: Endpoint | null
  target: Endpoint
  link: 'matched' | 'received' | 'conflict' | 'pending'
  execution: 'completed' | 'interrupted' | 'started' | 'unknown' | 'conflict'
  resultReadBySource: true | null
  firstResultRead: Observation | null
  latestObservation: Observation | null
  observationConflict: boolean
  workId: string | null
  work: WorkLink | null
  sourceWork: WorkLink | null
  evidence: string[]
}
export interface AgentActivity {
  id: string
  at: number
  kind: 'started' | 'interacted' | 'completed' | 'communication'
  parent: Endpoint
  agentThreadId: string | null
  category: EvidenceRow['category']
  triggersTurn: boolean | undefined
  evidence: string
}
interface Access { workspace: string; file?: string; native: boolean }
interface Position { time: number; seq: number }
export interface DelegationSnapshot { through: number; evidenceThrough: number; asOf: number; access?: string; position?: Position }
const endpoint = (threadId: string, turnId?: string): Endpoint => ({ threadId, turnId: turnId ?? null })
const reference = (fact: EvidenceRow) => key(fact.owner, fact.identity, String(fact.seq))
const empty = () => ({ items: [] as Relation[], pending: [] as Relation[], agentActivity: [] as AgentActivity[], executionTurns: 0, more: false })
export const disabledDelegations = () => ({ ...empty(), next: undefined as string | undefined })
const nativeSources = new Set(['cli', 'vscode', '{"custom":"atlas"}', '{"custom":"chatgpt"}'])

function currentAccess(journal: CollectionStore, context: DelegationPartition, roots: string[], ids: Set<string>, agents: boolean) {
  const access = new Map<string, Access>()
  const children = new Set<string>()
  if (!ids.size || !roots.length) return { access, children }
  let db: DatabaseSync
  try { db = new DatabaseSync(join(context.home, 'state_5.sqlite'), { readOnly: true }) } catch { return { access, children } }
  const args = JSON.stringify([...ids])
  try {
    for (const row of db.prepare(`SELECT id,cwd,rollout_path,source FROM threads WHERE archived=0
      AND id IN (SELECT value FROM json_each(?)) ORDER BY id`).all(args)) {
      const { id, cwd, rollout_path, source } = row
      if (typeof id !== 'string' || typeof cwd !== 'string' || typeof rollout_path !== 'string') continue
      const workspace = canonical(cwd)
      if (!workspace || !readableDirectory(workspace) || !roots.some(root => within(root, workspace))) continue
      if (!nativeSources.has(String(source))) {
        if (agents && typeof source === 'string' && source.startsWith('{')) {
          try { if (JSON.parse(source)?.subagent) access.set(id, { workspace, native: false }) } catch {}
        }
        continue
      }
      const file = canonical(rollout_path)
      if (!file?.endsWith(`-${id}.jsonl`) || !within(join(context.home, 'sessions'), file)) continue
      try {
        const stat = statSync(file)
        const fileId = codexFileId(stat)
        const progress = journal.cursor<{ file: string; offset: number; skipTo?: number; scope?: string }>(key('codex-rollout', context.home, id))
        if (!stat.isFile() || progress && (progress.file !== fileId || stat.size < (progress.skipTo ?? progress.offset) ||
          progress.scope && progress.scope !== key(workspace))) continue
        access.set(id, { workspace, file: fileId, native: true })
      } catch {}
    }
    if (agents && db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='thread_spawn_edges'").get()) {
      try {
        for (const edge of db.prepare(`SELECT parent_thread_id,child_thread_id FROM thread_spawn_edges
          WHERE parent_thread_id IN (SELECT value FROM json_each(?1)) AND child_thread_id IN (SELECT value FROM json_each(?1))`)
          .all({ '?1': args })) {
          const parent = String(edge.parent_thread_id), child = String(edge.child_thread_id)
          if (access.get(parent)?.native && access.get(child)?.native === false) children.add(key(parent, child))
        }
      } catch { /* Desktop versions can have a different spawn index schema. */ }
    }
  } catch { access.clear(); children.clear() } finally { db.close() }
  return { access, children }
}

function groupBy<T>(rows: T[], group: (row: T) => string) {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const name = group(row)
    const existing = groups.get(name)
    if (existing) existing.push(row)
    else groups.set(name, [row])
  }
  return groups
}

function relation(receive: EvidenceRow, send: EvidenceRow | undefined, conflict: boolean, sameTurn: boolean,
  turns: EvidenceRow[], reads: EvidenceRow[], work: WorkLink | null, sourceWork: WorkLink | null): Relation {
  const completed = turns.some(fact => fact.state === 'completed')
  const interrupted = turns.some(fact => fact.state === 'interrupted')
  const execution = completed && interrupted ? 'conflict' : completed ? 'completed' : interrupted ? 'interrupted' :
    turns.some(fact => fact.state === 'started') ? 'started' : 'unknown'
  const observations = send ? reads.filter(read => read.owner === send.owner && read.at >= Math.max(receive.at, send.at))
    .sort((a, b) => a.at - b.at || a.seq - b.seq) : []
  const finish = observations.filter(read => read.state === 'completed' || read.state === 'interrupted')
  const state = new Set(finish.map(read => read.state))
  const observationConflict = state.size > 1 || execution === 'conflict' ||
    state.size > 0 && (execution === 'completed' || execution === 'interrupted') && !state.has(execution)
  const describe = (fact?: EvidenceRow): Observation | null => fact && fact.method ? {
    observer: endpoint(fact.owner, fact.turn), at: fact.at, state: fact.state ?? 'unknown', method: fact.method, evidence: reference(fact),
  } : null
  return {
    id: reference(receive), at: receive.at, kind: receive.operation!, sameTurn,
    source: send ? endpoint(send.owner, send.turn) : null, target: endpoint(receive.owner, receive.turn),
    link: conflict ? 'conflict' : send ? 'matched' : 'received', execution,
    resultReadBySource: !observationConflict && finish.length ? true : null,
    firstResultRead: !observationConflict ? describe(finish[0]) : null, latestObservation: describe(observations.at(-1)),
    observationConflict, workId: work?.id ?? null, work, sourceWork,
    evidence: [reference(receive), ...(send ? [reference(send)] : []), ...turns.map(reference)],
  }
}

export function newDelegationSnapshot(journal: CollectionStore, now: number): DelegationSnapshot {
  return { through: journal.waterline(), evidenceThrough: evidenceWaterline(journal), asOf: now + 1 }
}

export function readDelegations(journal: CollectionStore, context: DelegationPartition, roots: string[], superagent: boolean,
  query: DelegationQuery, snapshot: DelegationSnapshot) {
  const { through, evidenceThrough, asOf } = snapshot
  const window = [asOf - 7 * day, asOf] as const
  const seed = query.threadId ? [query.threadId] : query.workId && superagent ? dispatchSeeds(journal, query.workId, through) : []
  const near = evidenceRows(journal, context.partition, evidenceThrough, ...window, seed, true)
  const endpoints = new Set([...seed, ...near.flatMap(row => [row.owner, row.peer!])])
  const owned = evidenceRows(journal, context.partition, evidenceThrough, ...window, [...endpoints])
  // Include indexed child metadata only for parent activity. The child's rollout is never opened.
  const ids = new Set([...endpoints, ...owned.flatMap(row =>
    (row.kind === 'started' || row.kind === 'interacted' || row.kind === 'completed') && row.peer ? [row.peer] : [])])
  const { access, children } = currentAccess(journal, context, roots, ids, true)
  const usable = owned.filter(row => {
    const owner = access.get(row.owner)
    return owner?.native && row.workspace === owner.workspace && row.file === owner.file
  })
  const visibleEndpoints = [...endpoints].filter(thread => access.get(thread)?.native).sort()
  const dispatch = superagent ? dispatchCandidates(journal, visibleEndpoints, through) : { history: [], current: [] }
  const works = new Map<string, WorkLink | null>()
  const historical = groupBy(dispatch.history, row => key(row.thread, row.turn))
  const current = groupBy(dispatch.current.filter(row => row.workspace === access.get(row.thread)?.workspace), row => key(row.thread, row.turn))
  for (const pair of new Set([...historical.keys(), ...current.keys()])) {
    const history = historical.get(pair) ?? [], bound = current.get(pair) ?? []
    const ids = [...new Set([...history, ...bound].map(row => row.work))]
    if (ids.length !== 1 || typeof ids[0] !== 'string') continue
    const ticket = journal.store.tickets.get(ids[0])
    const row = history[0] ?? bound[0]!
    const scope = access.get(row.thread)?.workspace
    if (!ticket || ticket.executionTarget !== 'codex' || !scope || ticket.codexTarget?.workspace !== scope) continue
    works.set(pair, { id: ticket.id, historical: !!history.length, current: !!bound.length,
      acceptanceChecked: bound.some(binding => binding.acceptanceTurn === row.turn && binding.checked === 1) ? true : null })
  }

  const allSends = usable.filter(row => row.kind === 'send')
  const receipts = usable.filter(row => row.kind === 'receive')
  const conflicting = new Set([...groupBy(usable, row => key(row.owner, row.identity)).values()]
    .filter(rows => rows.length > 1).flatMap(rows => rows.map(row => row.seq)))
  const byTarget = groupBy(receipts, row => key(row.owner, row.turn))
  const byRoute = groupBy(receipts, row => key(row.peer!, row.owner, row.operation!))
  const routes = groupBy(allSends, row => key(row.owner, row.peer!, row.operation!))
  const turns = groupBy(usable.filter(row => row.kind === 'turn'), row => key(row.owner, row.turn))
  const reads = groupBy(usable.filter(row => row.kind === 'read' && !conflicting.has(row.seq)), row => key(row.peer!, row.peerTurn!))
  const workAt = (thread: string, turn?: string) => turn ? works.get(key(thread, turn)) ?? null : null
  const mayLink = (peer: string) => context.verified && access.get(peer)?.native
  const incoming = query.direction !== 'outgoing'
  const outgoing = query.direction !== 'incoming'
  const matches = (end: Endpoint | null, work: WorkLink | null) => end && (query.threadId
    ? end.threadId === query.threadId && (!query.turnId || end.turnId === query.turnId)
    : work?.id === query.workId)
  const page: (Position & ({ group: 'items' | 'pending'; relation: Relation } | { group: 'agentActivity'; activity: AgentActivity }))[] = []
  const reconciled = new Set<number>()
  const ambiguousSends = new Set<number>()
  const shownReceipts = new Set<string>()
  for (const receive of receipts) {
    const routesForReceipt = mayLink(receive.peer!) ? routes.get(key(receive.peer!, receive.owner, receive.operation!)) ?? [] : []
    const candidates = routesForReceipt.filter(send => receive.operation === 'create' ? !send.peerTurn || send.peerTurn === receive.turn :
      send.peerTurn === receive.turn)
    const reverse = candidates.length === 1 ? (byRoute.get(key(receive.peer!, receive.owner, receive.operation!)) ?? [])
      .filter(row => !candidates[0]!.peerTurn || candidates[0]!.peerTurn === row.turn) : []
    const pair = key(receive.owner, receive.turn)
    const related = byTarget.get(pair)!
    const turnFacts = turns.get(pair) ?? []
    const createConflict = receive.operation === 'create' && related.some(row => row.operation === 'create' && row.identity !== receive.identity)
    const conflict = conflicting.has(receive.seq) || createConflict || candidates.length > 1 ||
      candidates.some(row => conflicting.has(row.seq)) || reverse.length > 1
    const send = !conflict && candidates.length === 1 ? candidates[0] : undefined
    if (send) reconciled.add(send.seq)
    else if (conflict) for (const row of candidates) ambiguousSends.add(row.seq)
    const sameTurn = receive.operation === 'followup' && (receive.appended || turnFacts.some(fact => fact.state === 'started' && fact.operation !== 'followup') ||
      related.some(row => row.identity !== receive.identity && !conflicting.has(row.seq) && row.at < receive.at))
    const value = relation(receive, send, conflict, sameTurn, turnFacts, reads.get(pair) ?? [],
      workAt(receive.owner, receive.turn), send ? workAt(send.owner, send.turn) : null)
    const stable = key(context.partition, receive.owner, receive.turn, receive.identity)
    if (!shownReceipts.has(stable) && (incoming && matches(value.target, value.work) || outgoing && matches(value.source, value.sourceWork))) {
      shownReceipts.add(stable)
      page.push({ group: 'items', relation: { ...value, id: stable }, time: receive.at, seq: receive.seq })
    }
  }
  for (const send of allSends) {
    if (!outgoing || reconciled.has(send.seq) || conflicting.has(send.seq) || !mayLink(send.peer!)) continue
    const work = workAt(send.owner, send.turn)
    const source = endpoint(send.owner, send.turn)
    if (!matches(source, work)) continue
    page.push({ group: 'pending', time: send.at, seq: send.seq, relation: {
      id: reference(send), at: send.at, kind: send.operation!, source, target: endpoint(send.peer!, send.peerTurn), sameTurn: false,
      link: ambiguousSends.has(send.seq) ? 'conflict' : 'pending',
      execution: 'unknown', resultReadBySource: null, firstResultRead: null, latestObservation: null, observationConflict: false,
      workId: null, work: null, sourceWork: work, evidence: [reference(send)],
    } })
  }

  const startsByPath = groupBy(usable.filter(row => row.kind === 'started' && row.path && row.peer &&
    !conflicting.has(row.seq)), row => key(row.owner, row.path!))
  for (const row of usable) {
    const { kind } = row
    if (kind !== 'started' && kind !== 'interacted' && kind !== 'completed' && kind !== 'communication') continue
    const parent = endpoint(row.owner, row.turn)
    if (!matches(parent, workAt(row.owner, row.turn)) || conflicting.has(row.seq)) continue
    const candidates = [...new Set((startsByPath.get(key(row.owner, row.path!)) ?? []).map(start => start.peer!))]
    const peer = kind === 'started' ? row.peer : candidates.length === 1 && (!row.peer || row.peer === candidates[0]) ? candidates[0] : undefined
    const agentThreadId = context.verified && peer && children.has(key(row.owner, peer)) ? peer : null
    // A revoked child is indistinguishable from an unverified activity.
    page.push({ group: 'agentActivity', time: row.at, seq: row.seq, activity: {
      id: reference(row), at: row.at, kind, parent, agentThreadId, category: row.category, triggersTurn: row.triggersTurn,
      evidence: reference(row),
    } })
  }

  // Hold the visible snapshot, including permission-dependent relationships and current binding projections.
  page.sort((a, b) => b.time - a.time || b.seq - a.seq)
  const accessKey = key(JSON.stringify(page))
  const position = snapshot.position
  const sorted = page.filter(row => !position || row.time < position.time || row.time === position.time && row.seq < position.seq)
  const output = empty()
  output.executionTurns = new Set(page.flatMap(row => row.group === 'items'
    ? [key(row.relation.target.threadId, row.relation.target.turnId!)] : [])).size
  for (const row of sorted.slice(0, query.limit)) {
    if (row.group === 'agentActivity') output.agentActivity.push(row.activity)
    else output[row.group].push(row.relation)
  }
  const last = sorted[query.limit - 1]
  return { ...output, more: sorted.length > query.limit, accessKey, position: last && { time: last.time, seq: last.seq } }
}
