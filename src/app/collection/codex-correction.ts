import type { DatabaseSync } from 'node:sqlite'

/** Only for a confirmed deletion. The caller checks the access ledger and owns the transaction.
 * Old scans logged changes in fault counts, not every idle poll. A single continuous
 * access incident and a fully reconciled parser ledger can explain those idle polls.
 * Never assert that historical coverage was complete. */
export function correctDeletion(db: DatabaseSync, incident: string, since: number, until: number, at: number) {
  const rows = db.prepare(`SELECT seq,end FROM collection_coverage WHERE source='codex' AND account='local'
    AND state IN ('gap','unknown') AND end>=? AND end<? AND end-start=15000 ORDER BY end`).all(since, until)
  if (!rows.length) return 0
  const logs = db.prepare(`SELECT seq,at,detail FROM collection_log WHERE source='codex' AND account='local'
    AND kind IN ('pull','gap') AND at>=? AND at<? ORDER BY at`).all(since, until)
  const parser = db.prepare("SELECT count(*) AS n FROM collection_cursor WHERE key GLOB 'codex-gap:*'").get()
  const matches = new Map<number, number>()
  const protectedRows = new Set<number>()
  let invalid = 0, index = 0
  let accounted = Number(rows[0]!.end) === since && logs.length > 0
  for (const log of logs) {
    const time = Number(log.at)
    while (index < rows.length && Number(rows[index]!.end) < time - 14999) index++
    const row = rows[index]
    const detail = /^\d+ new Codex records · 1 inaccessible · (\d+) invalid · (\d+) pending$/.exec(String(log.detail))
    if (!row || Number(row.end) > time || Number(rows[index+1]?.end) <= time || !detail) {
      accounted = false
      for (let i = index; i < rows.length && Number(rows[i]!.end) <= time; i++) protectedRows.add(Number(rows[i]!.seq))
      continue
    }
    const seq = Number(row.seq)
    if (matches.has(seq)) { protectedRows.add(seq); accounted = false }
    matches.set(seq, Number(log.seq))
    invalid += Number(detail[1])
    if (Number(detail[1]) || Number(detail[2])) protectedRows.add(seq)
  }
  accounted &&= invalid === Number(parser?.n) && matches.has(Number(rows[0]!.seq))
  db.exec(`CREATE TABLE IF NOT EXISTS collection_coverage_correction (
    seq INTEGER PRIMARY KEY, log_seq INTEGER, incident TEXT NOT NULL, corrected_at INTEGER NOT NULL,
    original_state TEXT NOT NULL, basis TEXT NOT NULL)`)
  const save = db.prepare(`INSERT OR IGNORE INTO collection_coverage_correction
    SELECT seq,?,?,?,state,? FROM collection_coverage WHERE seq=? AND state='gap'`)
  const update = db.prepare("UPDATE collection_coverage SET state='unknown' WHERE seq=? AND state='gap'")
  let count = 0
  for (const row of rows) {
    const seq = Number(row.seq), log = matches.get(seq)
    if (protectedRows.has(seq) || (!log && !accounted)) continue
    if (save.run(log ?? null, incident, at, log ? 'pull' : 'single-access-incident', seq).changes) {
      update.run(seq)
      count++
    }
  }
  return count
}
