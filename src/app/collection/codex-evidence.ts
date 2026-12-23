import { key } from '../../core/index.ts'
import { evidenceKey, type Evidence } from './codex-delegation.ts'
import type { CollectionStore } from './store.ts'

export interface EvidenceRow extends Evidence {
  seq: number
  identity: string
  owner: string
  workspace: string
  file: string
}

export function createCodexEvidence(journal: CollectionStore) {
  journal.store.db.exec(`
    CREATE TABLE IF NOT EXISTS collection_codex_evidence (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      partition_key TEXT NOT NULL,
      event_key TEXT NOT NULL,
      version TEXT NOT NULL,
      owner_thread TEXT NOT NULL,
      owner_turn TEXT NOT NULL,
      owner_scope TEXT NOT NULL,
      file_identity TEXT NOT NULL,
      peer_thread TEXT,
      peer_turn TEXT,
      kind TEXT NOT NULL,
      operation TEXT,
      occurred_at INTEGER NOT NULL,
      observed_at INTEGER NOT NULL,
      detail TEXT NOT NULL,
      UNIQUE (partition_key, owner_thread, owner_scope, file_identity, event_key, version)
    );
    CREATE INDEX IF NOT EXISTS codex_evidence_owner
      ON collection_codex_evidence(partition_key, owner_thread, seq);
    CREATE INDEX IF NOT EXISTS codex_evidence_peer
      ON collection_codex_evidence(partition_key, peer_thread, seq);
    CREATE INDEX IF NOT EXISTS codex_evidence_time
      ON collection_codex_evidence(partition_key, occurred_at, seq);
    CREATE INDEX IF NOT EXISTS collection_dispatch_turn ON collection_record(
      (value ->> '$.group'), (value ->> '$.detail.turn'), seq)
      WHERE source='superagent' AND account='local' AND value ->> '$.kind'='codex-dispatch';
    CREATE INDEX IF NOT EXISTS collection_dispatch_work ON collection_record((value ->> '$.work'), seq)
      WHERE source='superagent' AND account='local' AND value ->> '$.kind'='codex-dispatch';
  `)
}
export function putEvidence(journal: CollectionStore, partition: string, owner: string, workspace: string, file: string,
  facts: Evidence[], now: number) {
  if (!facts.length) return
  const insert = journal.store.db.prepare(`INSERT INTO collection_codex_evidence
    (partition_key,event_key,version,owner_thread,owner_turn,owner_scope,file_identity,peer_thread,peer_turn,kind,operation,occurred_at,observed_at,detail)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
  const changed=new Set<string>()
  for (const fact of facts) {
    if (journal.beforeStart(fact.at)) continue
    const { at, ...detail } = fact
    const serialized = JSON.stringify(detail)
    const result=insert.run(partition, evidenceKey(fact), key(serialized), owner, fact.turn, workspace, file, fact.peer ?? null,
      fact.peerTurn ?? null, fact.kind, fact.operation ?? null, at, now, serialized)
    if (result.changes) {changed.add(owner);if(fact.peer)changed.add(fact.peer)}
  }
  if(changed.size)journal.notifyCodexEvidence([...changed])
}

export function evidenceWaterline(journal: CollectionStore) {
  return Number(journal.store.db.prepare('SELECT coalesce(max(seq),0) AS seq FROM collection_codex_evidence').get()?.seq)
}

export function evidenceRows(journal: CollectionStore, partition: string, through: number, from: number, to: number,
  threads: string[], references = false): EvidenceRow[] {
  if (!threads.length) return []
  return journal.store.db.prepare(`SELECT seq,event_key,owner_thread,owner_scope,file_identity,occurred_at,detail
    FROM collection_codex_evidence WHERE partition_key=?2 AND seq<=?3 AND occurred_at>=?4 AND occurred_at<?5
    AND (${references ? "kind IN ('send','receive') AND (owner_thread IN (SELECT value FROM json_each(?1)) OR peer_thread IN (SELECT value FROM json_each(?1)))" :
      'owner_thread IN (SELECT value FROM json_each(?1))'})`)
    .all({ '?1': JSON.stringify(threads), '?2': partition, '?3': through, '?4': from, '?5': to }).map(row => ({
      ...JSON.parse(String(row.detail)) as Omit<Evidence, 'at'>,
      at: Number(row.occurred_at), seq: Number(row.seq), identity: String(row.event_key), owner: String(row.owner_thread),
      workspace: String(row.owner_scope), file: String(row.file_identity),
    }))
}

const projection = `source='superagent' AND account='local' AND value ->> '$.kind'='codex-dispatch'`
const triple = (field: string) => ` ${field} ->> '$.group' AS thread, ${field} ->> '$.detail.turn' AS turn, ${field} ->> '$.work' AS work`
export interface Dispatch { thread: string; turn: string; work: string }
export function dispatchSeeds(journal: CollectionStore, work: string, through: number) {
  return journal.store.db.prepare(`SELECT DISTINCT value ->> '$.group' AS thread FROM collection_record INDEXED BY collection_dispatch_work
    WHERE ${projection} AND seq <= ? AND value ->> '$.work' = ?
    UNION SELECT value ->> '$.threadId' FROM codex_ticket_binding WHERE ticket = ?`).all(through, work, work)
    .flatMap(row => typeof row.thread === 'string' ? [row.thread] : [])
}

export function dispatchCandidates(journal: CollectionStore, threads: string[], through: number) {
  const args = JSON.stringify(threads)
  const history = journal.store.db.prepare(`SELECT DISTINCT ${triple('value')} FROM collection_record INDEXED BY collection_dispatch_turn
    WHERE ${projection} AND value ->> '$.group' IN (SELECT value FROM json_each(?))
    AND value ->> '$.detail.turn' IS NOT NULL AND seq <= ? ORDER BY 1, 2, 3`).all(args, through)
  const current = journal.store.db.prepare(`SELECT value ->> '$.threadId' AS thread, value ->> '$.turnId' AS turn, ticket AS work,
    value ->> '$.workspace' AS workspace, value ->> '$.acceptanceTurn' AS acceptanceTurn,
    value ->> '$.reviewChecked' AS checked FROM codex_ticket_binding WHERE value ->> '$.threadId' IN (SELECT value FROM json_each(?))
    AND value ->> '$.turnId' IS NOT NULL ORDER BY 1, 2, 3`).all(args)
  return { history: history as unknown as Dispatch[], current: current as unknown as (Dispatch & { workspace: string; acceptanceTurn?: string; checked?: 1 })[] }
}
