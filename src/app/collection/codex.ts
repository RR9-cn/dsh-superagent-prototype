import { createHash } from 'node:crypto'
import { accessSync, constants, lstatSync, statSync } from 'node:fs'
import { open, realpath, stat as fileStat } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { codexIndexRows } from '../../executor/codex-activity.ts'
import { originalRollout, within } from '../../executor/codex-history.ts'
import { loadVendor } from '../../executor/codex-desktop-client.ts'
import { decodeDelegation, delegationVersion, previousDelegationVersion, ownsSession, type DelegationContext, type Evidence } from './codex-delegation.ts'
import { putEvidence } from './codex-evidence.ts'
import { acceptanceEvidence, type AcceptanceEvidence } from '../../executor/codex-acceptance.ts'
import { turnOrigin, localCodexThreadTurns, type ThreadTurn } from '../../executor/codex-thread-log.ts'
import { redactSecrets } from '../../infra/text.ts'
import { key } from '../../core/index.ts'
import { canonical, readableDirectory, CodexScopeConflict, day, type CollectedRecord, type CollectionStore } from './store.ts'

const chunkSize = 256 * 1024
const maxLine = 4 * 1024 * 1024
const readsPerScan = 32
const entryId = /^[\da-f-]{36}$/i
const starts = new Set(['task_started', 'turn_started'])
const ends = new Set(['task_complete', 'task_completed', 'turn_complete', 'turn_completed'])
const interrupted = new Set(['task_aborted', 'turn_aborted', 'task_failed', 'turn_failed'])
interface Cursor {
  offset: number
  file: string
  tail?: string
  skipping?: boolean
  skipTo?: number
  scope?: string
  ambiguous?: boolean
  ended?: boolean
  turn?: string
  origin?: string
  inputItems?: string[]
  delegation?: DelegationContext
  partition?: string
  upper?: number
  done?: boolean
  turnSchema?: number
}
export function codexCollectionRoots(paths: readonly string[]) {
  return [...new Set(paths.flatMap(path => {
    const root = canonical(path)
    return root && readableDirectory(root) ? [root] : []
  }))].sort()
}

/** Only a missing ordinary entry under a reachable configured root is outside the collection scope. */
function workspaceState(path: string, roots: readonly string[], configured: readonly string[]) {
  const workspace = canonical(path)
  if (workspace) {
    if (!roots.some(root => within(root, workspace))) return { state: 'outside' } as const
    return readableDirectory(workspace) ? { state: 'readable', workspace } as const : { state: 'fault' } as const
  }
  if (!isAbsolute(path)) return { state: 'fault' } as const
  const root = [...configured, ...roots].filter(root => within(root, path)).sort((a, b) => b.length - a.length)[0]
  if (!root) return { state: 'outside' } as const
  const resolvedRoot = canonical(root)
  if (!resolvedRoot || !roots.includes(resolvedRoot) || path === root) return { state: 'fault' } as const
  let parent = root
  for (const component of relative(root, path).split(sep)) {
    try {
      accessSync(parent, constants.R_OK | constants.X_OK)
      const entry = join(parent, component)
      try {
        const metadata = lstatSync(entry)
        if (metadata.isSymbolicLink() || !metadata.isDirectory()) return { state: 'fault' } as const
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' } as const
        return { state: 'fault' } as const
      }
      parent = entry
    } catch { return { state: 'fault' } as const }
  }
  return { state: 'fault' } as const
}

function visible(value: string) {
  const normalized = value.split(/(?:^|\n)# AGENTS\.md instructions/u)[0] ?? ''
  return normalized.replace(/<(environment_context|user_instructions|instructions|subagent_notification|image)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/giu, '').trim()
}

type Reason = 'invalid' | 'unknown' | 'oversized'
interface Gap { from: number; to: number; reason: Reason }
/** Only file and workspace errors may be isolated from the source scheduler. */
class LocalFailure extends Error {}
async function local<T>(operation: Promise<T>) {
  return operation.catch(() => { throw new LocalFailure() })
}

export const codexFileId = (stat: { dev: number; ino: number; birthtimeMs: number }) => `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`
type IndexThread = { id: string; cwd: string; rollout_path: string }
export interface DelegationPartition { home: string; principal: string; partition: string; verified: boolean }
const gapKey = (name: string, file: string, from: number, to: number) => 'codex-gap:' + key(name, file, String(from), String(to))

export interface CodexScan {
  added: number; issues: number; remaining: number; skipped: number; inaccessible: number
  affected: number; workspaces: number; files: number; gaps: number; reasons: Reason[]
  complete?: number
}

/** Reads visible records incrementally from original rollouts under configured roots. */
export class CodexCollection {
  readonly account = 'local'
  constructor(private journal: CollectionStore, private paths: readonly string[], private signal: AbortSignal,
    private home = process.env.CODEX_HOME || join(homedir(), '.codex'),
    private withDelegations = process.env.DSH_COLLECTION_CODEX_DELEGATIONS !== '0') {}
  delegationsEnabled() { return this.withDelegations && this.enabled() }
  async delegationPartition(home = canonical(this.home)): Promise<DelegationPartition | undefined> {
    if (!this.delegationsEnabled() || !home) return
    const account = await loadVendor().then(vendor => vendor.readCodexAccountContext({ root: home })).catch(() => undefined)
    const verified = account?.status === 'verified' && !!account.fingerprint
    let identity
    try { identity = statSync(home) } catch { return }
    if (canonical(this.home) !== home) return
    const principal = key('codex', home, codexFileId(identity), hostname(), verified ? account.fingerprint! : 'unverified')
    return { home, principal, verified, partition: key(principal, delegationVersion) }
  }
  async verifiedThread(workspace: string, threadId: string, principal: string) {
    const context = await this.delegationPartition()
    if (!context?.verified || context.principal !== principal) return
    const row = codexIndexRows(context.home, 0).find(row => row.id === threadId)
    return this.verifyIndexedThread(workspace, threadId, context, row)
  }
  /** A page shares a single index snapshot. Never retain an authorization decision across reads. */
  async verifiedFiles(requests: Map<string, { workspace: string; thread: string }>, principal: string) {
    const files = new Map<string, string>()
    if (!requests.size) return files
    const context = await this.delegationPartition()
    if (!context?.verified || context.principal !== principal) return files
    const index = new Map(codexIndexRows(context.home, 0).map(row => [row.id, row]))
    const batch = [...requests]
    for (let start = 0; start < batch.length; start += 12) {
      await Promise.all(batch.slice(start, start + 12).map(async ([id, { workspace, thread }]) => {
        const verified = await this.verifyIndexedThread(workspace, thread, context, index.get(thread))
        if (verified) files.set(id, verified.file)
      }))
    }
    return files
  }
  private async verifyIndexedThread(workspace: string, threadId: string, context: DelegationPartition,
    row: ReturnType<typeof codexIndexRows>[number] | undefined) {
    if (canonical(workspace) !== workspace || !readableDirectory(workspace) ||
      !this.roots().some(root => within(root, workspace))) return
    const cursor = this.journal.cursor<Cursor>(key('codex-rollout', context.home, threadId))
    if (!cursor || cursor.scope !== key(workspace) ||
      this.journal.cursor<string>(key('codex-evidence-account', context.home, threadId, cursor.file)) !== context.principal) return
    if (!row || typeof row.cwd !== 'string' || canonical(row.cwd) !== workspace || typeof row.rollout_path !== 'string') return
    const file = await originalRollout(context.home, { id: threadId, cwd: row.cwd, rollout_path: row.rollout_path })
    if (!file || !within(join(context.home, 'sessions'), file)) return
    const metadata = await fileStat(file).catch(() => undefined)
    if (!metadata?.isFile() || codexFileId(metadata) !== cursor.file) return
    return { ...context, file:cursor.file, size:metadata.size, mtime:metadata.mtimeMs }
  }
  private evidenceCache=new Map<string,{version:string;at:number;turns:(Omit<ThreadTurn,'items'> & { evidence:AcceptanceEvidence[] })[]|undefined}>()
  async evidenceTurns(workspace: string, threadId: string, principal: string) {
    const access=await this.verifiedThread(workspace,threadId,principal)
    if (!access) return
    const version=key(access.file,String(access.size),String(access.mtime))
    const id=key(principal,workspace,threadId)
    const cached=this.evidenceCache.get(id)
    if (cached?.version===version && Date.now()-cached.at<30_000) return cached.turns
    const native = await localCodexThreadTurns(workspace, threadId, this.signal, { codexHome: this.home })
    const turns=native?.map(({items,...turn})=>({...turn,text:turn.text&&redactSecrets(turn.text),
      final:turn.final&&redactSecrets(turn.final),evidence:acceptanceEvidence(items,200)}))
    const fresh=await this.verifiedThread(workspace,threadId,principal)
    if (!fresh || key(fresh.file,String(fresh.size),String(fresh.mtime))!==version) return
    if (this.evidenceCache.size>=16) this.evidenceCache.delete(this.evidenceCache.keys().next().value!)
    if (turns && JSON.stringify(turns).length<2*1024*1024) this.evidenceCache.set(id,{version,at:Date.now(),turns})
    return turns
  }
  roots() { return codexCollectionRoots(this.paths) }
  enabled() { return this.paths.length > 0 }
  private checkedRoots() {
    const roots = this.roots()
    if (!roots.length || this.paths.some(path => !roots.includes(canonical(path) ?? '')))
      throw new Error('Configured Codex workspace root unavailable')
    return roots
  }
  async check(now: number) {
    this.checkedRoots()
    const home = await realpath(this.home)
    const rows = codexIndexRows(home, now - day, undefined, 1)
    return { home, rows }
  }
  async pull(now: number, progress?: (scan: CodexScan) => void): Promise<CodexScan> {
    this.checkedRoots()
    const home = await realpath(this.home)
    const rows = codexIndexRows(home, now - 7 * day)
    const context = await this.delegationPartition(home)
    const queue = rows.flatMap(({ id, cwd, rollout_path }) =>
      typeof id === 'string' && entryId.test(id) && typeof cwd === 'string' && typeof rollout_path === 'string'
        ? [{ id, cwd, rollout_path }] : [])
    const scan: CodexScan = { added: 0, issues: 0, remaining: 0, skipped: 0, inaccessible: 0, affected: 0,
      workspaces: 0, files: 0, gaps: 0, reasons: [] }
    const affected = new Set<string>(), directories = new Set<string>()
    const unavailable = new Map<string, 'workspace' | 'file'>()
    const readable = new Set<string>(), absent = new Set<string>()
    const started = Date.now()
    let round = queue
    do {
      const next: typeof queue = []
      const roots = this.roots()
      if (!roots.length) throw new Error('No readable workspace')
      for (const row of round) {
        this.signal.throwIfAborted()
        const scope = workspaceState(row.cwd, roots, this.paths)
        if (scope.state === 'absent') {
          absent.add(key(row.id))
          continue
        }
        if (scope.state === 'fault') {
          unavailable.set(key(row.id), 'workspace')
          directories.add(row.cwd)
          affected.add(row.id)
          scan.inaccessible++
          continue
        }
        if (scope.state !== 'readable') continue
        const { workspace } = scope
        try {
          const file = await originalRollout(home, row)
          if (!file || !within(join(home, 'sessions'), file)) throw new LocalFailure()
          const result = await this.scan(home, row, workspace, file, now, context)
          if (!result.remaining) readable.add(key(row.id))
          scan.added += result.added
          scan.skipped += result.skipped
          scan.issues += result.issues
          if (result.issues) affected.add(row.id)
          if (result.remaining) next.push(row)
        } catch (error) {
          this.signal.throwIfAborted()
          if (!(error instanceof LocalFailure || error instanceof CodexScopeConflict)) throw error
          unavailable.set(key(row.id), 'file')
          scan.files++
          scan.inaccessible++
          affected.add(row.id)
        }
      }
      scan.affected = affected.size
      scan.workspaces = directories.size
      scan.remaining = next.length
      round = next
      if (round.length) {
        progress?.({ ...scan })
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      // Yield to fresh discovery even when a writer never stops appending.
    } while (round.length && Date.now() - started < 15_000)
    this.checkedRoots()
    this.signal.throwIfAborted()
    scan.issues += scan.inaccessible
    // Keep the last access incident per thread separate from irreversible parser gaps.
    const accessKey = key('codex-access', home)
    const previous = this.journal.cursor<Record<string, { reason: string; since: number; resolved?: number; resolution?: 'readable' | 'scope-exit' }>>(accessKey) ?? {}
    // A later ENOENT alone cannot establish the cause of a previous access error.
    const confirmationKey = key('codex-confirmed-deletion', home)
    const confirmed = this.journal.cursor<{ thread: string; since: number; applied?: number }>(confirmationKey)
    if (confirmed && !confirmed.applied && Object.keys(previous).length === 1) {
      const incident = previous[confirmed.thread]
      if (incident?.reason === 'workspace' && incident.since === confirmed.since && !incident.resolved) {
        this.journal.store.atomic(() => {
          this.journal.correctCodexDeletion(confirmed.thread, incident.since, now, now)
          this.journal.save(confirmationKey, { ...confirmed, applied: now })
        })
      }
    }
    let changed = false
    for (const [thread, reason] of unavailable) {
      if (previous[thread]?.reason === reason && !previous[thread]?.resolved) continue
      previous[thread] = { reason, since: now }
      changed = true
    }
    for (const [thread, incident] of Object.entries(previous)) {
      if (!incident.resolved && !unavailable.has(thread) && (readable.has(thread) || (incident.reason === 'workspace' && absent.has(thread)))) {
        incident.resolved = now
        incident.resolution = readable.has(thread) ? 'readable' : 'scope-exit'
        changed = true
      }
    }
    if (changed) this.journal.save(accessKey, previous)
    const history = this.journal.store.db.prepare(`SELECT value ->> '$.reason' AS reason, count(*) AS n
      FROM collection_cursor AS gap WHERE key GLOB 'codex-gap:*' AND (? IS NULL OR NOT EXISTS (
        SELECT 1 FROM collection_cursor explanation WHERE explanation.key = 'explained:' || gap.key
          AND explanation.value ->> '$.partition' IN (?,?))) GROUP BY reason`).all(context?.partition ?? null,
      context?.partition ?? null, context ? key(context.principal, previousDelegationVersion) : null)
    for (const row of history) {
      scan.gaps += Number(row.n)
      scan.reasons.push(row.reason as Reason)
    }
    return scan
  }
  private historyAfter = 0
  private historyQueue: IndexThread[] = []
  /** Idle work only. Each invocation reads at most one fragment and never changes a message cursor. */
  async backfill(now: number) {
    if (!this.historyQueue.length && now < this.historyAfter) return
    const context = await this.delegationPartition()
    if (!context) return
    this.checkedRoots()
    const { home, partition } = context
    if (!this.historyQueue.length && now >= this.historyAfter) {
      this.historyAfter = now + 15_000
      this.historyQueue = codexIndexRows(home, now - 7 * day).flatMap(({ id, cwd, rollout_path }) =>
        typeof id === 'string' && entryId.test(id) && typeof cwd === 'string' && typeof rollout_path === 'string'
          ? [{ id, cwd, rollout_path }] : [])
    }
    while (this.historyQueue.length) {
      this.signal.throwIfAborted()
      const row = this.historyQueue.shift()!
      const scope = workspaceState(row.cwd, this.checkedRoots(), this.paths)
      if (scope.state !== 'readable') continue
      const { workspace } = scope
      const file = await originalRollout(home, row)
      if (!file || !within(join(home, 'sessions'), file)) continue
      try {
        const current = await local(fileStat(file))
        const name = key('codex-delegation-backfill', partition, row.id, workspace)
        const previous = this.journal.cursor<Cursor>(name)
        if (previous?.done && previous.file === codexFileId(current) && current.size >= (previous.upper ?? 0)) continue
        const result = await this.scan(home, row, workspace, file, now, context, name)
        if (result.remaining) this.historyQueue.push(row)
        return
      } catch (error) {
        this.signal.throwIfAborted()
        if (!(error instanceof LocalFailure || error instanceof CodexScopeConflict)) throw error
      }
    }
  }
  private async scan(home: string, row: IndexThread, workspace: string, file: string, now: number,
    context?: DelegationPartition, backfill?: string) {
    const thread = row.id
    const authorized = () => canonical(row.cwd) === workspace && canonical(workspace) === workspace && readableDirectory(workspace) &&
      canonical(row.rollout_path) === file && canonical(file) === file && this.roots().some(root => within(root, workspace))
    if (!authorized()) throw new LocalFailure()
    const liveName = key('codex-rollout', home, thread)
    const name = backfill ?? liveName
    const handle = await local(open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK))
    try {
      const stat = await local(handle.stat())
      if (!stat.isFile()) throw new LocalFailure()
      const fileId = codexFileId(stat)
      const accountBinding = context && key('codex-evidence-account', home, thread, fileId)
      const bound = accountBinding && this.journal.cursor<string>(accountBinding)
      const partition = !bound || bound === context?.principal ? context?.partition : undefined
      const previous = this.journal.cursor<Cursor>(name)
      let cursor: Cursor = { offset: 0, file: fileId, scope: key(workspace) }
      const resume = previous?.skipTo ?? previous?.offset ?? 0
      if (previous?.file === fileId && (!previous.scope || previous.scope === key(workspace)) && stat.size >= resume) {
        const tail = Buffer.alloc(Math.min(resume, 128))
        await local(handle.read(tail, 0, tail.length, resume - tail.length))
        if (key(tail.toString('base64')) === previous.tail || tail.toString('base64') === (previous.tail ?? '')) cursor = previous
      }
      // Replay an existing, previously verified rollout once to materialize terminal text and account-tagged facts.
      // An unbound or differently bound historical file is never retrospectively assigned to the current account.
      const upgrading = !backfill && previous?.file === fileId && previous.turnSchema !== 1 &&
        context?.verified && bound === context.principal && previous.scope === key(workspace)
      if (upgrading) cursor = { offset: 0, file: fileId, scope: key(workspace) }
      if (!backfill && (upgrading || !previous || previous.turnSchema === 1)) cursor.turnSchema = 1
      const reset = !backfill && !upgrading && !!previous && previous !== cursor && previous.file === fileId &&
        (!previous.scope || previous.scope === key(workspace))
      const initial = cursor.skipTo ?? cursor.offset
      const limit = backfill ? cursor.upper ?? stat.size : stat.size
      if (backfill) cursor.upper = limit
      if (context && partition && cursor.partition !== partition) {
        const sameTurn = cursor.delegation?.turn === cursor.turn
        const fromPrevious = cursor.partition === key(context.principal, previousDelegationVersion) && cursor.delegation
        cursor.partition = partition
        // The v1 facts are rebuilt from the file head. Its validated live context can still accept new input immediately.
        cursor.delegation = fromPrevious && sameTurn
          ? { ...fromPrevious, ended: cursor.ended, receipts: undefined } : {}
        if (initial && !(fromPrevious && sameTurn)) {
          const head = Buffer.alloc(Math.min(chunkSize, initial))
          const { bytesRead } = await local(handle.read(head, 0, head.length, 0))
          const end = head.subarray(0, bytesRead).indexOf(10)
          if (end >= 0) {
            try { cursor.delegation.owns = ownsSession(JSON.parse(head.subarray(0, end).toString('utf8')), thread) } catch {}
          }
        }
      }
      const facts: Evidence[] = []
      const explanations: string[] = []
      let readAt = initial
      let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      let added = 0, skipped = 0
      const gaps: Gap[] = []
      const items = new Map<string, CollectedRecord>()
      const binding = this.journal.store.db.prepare(`SELECT ticket FROM codex_ticket_binding WHERE value ->> '$.threadId' = ?
        AND value ->> '$.turnId' = ? AND value ->> '$.workspace' = ? LIMIT 2`)
      const orphan = (marker: DelegationContext['marker']) => {
        if (marker && !backfill) gaps.push({ from: marker.from, to: marker.to, reason: 'unknown' })
      }
      for (let read = 0; read < readsPerScan && readAt < limit; read++) {
        this.signal.throwIfAborted()
        const bytes = Buffer.alloc(Math.min(chunkSize, limit - readAt))
        const { bytesRead } = await local(handle.read(bytes, 0, bytes.length, readAt))
        if (!bytesRead) throw new LocalFailure()
        readAt += bytesRead
        const data = Buffer.concat([pending, bytes.subarray(0, bytesRead)])
        let start = 0
        for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
          const line = data.subarray(start, end)
          start = end + 1
          const position = readAt - data.length + start
          const marker = cursor.delegation?.marker
          if (cursor.skipping || line.length > maxLine) {
            orphan(marker)
            if (cursor.delegation) delete cursor.delegation.marker
            if (!backfill) gaps.push({ from: cursor.offset, to: position, reason: 'oversized' })
            cursor.skipping = false
            cursor.skipTo = undefined
          } else if (line.length) {
            let entry: ReturnType<typeof decodeLine>
            try {
              const parsed = JSON.parse(line.toString('utf8'))
              if (partition && cursor.delegation) {
                try {
                  const result = decodeDelegation(parsed, cursor.delegation, thread, row.cwd, workspace, cursor.offset, position)
                  for (const fact of result.facts) if (fact.at >= now - 7 * day) facts.push(fact)
                  if (result.explained) explanations.push(gapKey(liveName, fileId, result.explained.from, result.explained.to))
                  else orphan(marker)
                } catch {
                  orphan(marker)
                  delete cursor.delegation.marker
                }
              }
              if (!backfill && !(partition && parsed?.type === 'inter_agent_communication_metadata' &&
                cursor.delegation?.marker?.from === cursor.offset)) {
                entry = decodeLine(parsed, line, cursor, thread)
                if (!entry) skipped++
              }
            } catch (error) {
              if (cursor.delegation?.marker === marker) orphan(marker)
              if (cursor.delegation) delete cursor.delegation.marker
              if (!backfill) gaps.push({ from: cursor.offset, to: position, reason: error instanceof SyntaxError ? 'invalid' : 'unknown' })
            }
            if (entry && 'inputItem' in entry) {
              const turn = cursor.turn!
              // A second candidate makes the turn-to-input link ambiguous, including earlier batches.
              for (const input of entry.revisit) {
                const id = key(thread, turn, 'user-message', input)
                const record = items.get(id) ?? this.journal.latest('codex', this.account, id, workspace)
                if (record && record.at >= now - 7 * day) items.set(id, attribute(record, cursor))
              }
            } else if (entry && entry.at >= now - 7 * day) {
              const { legacyId, messageOrigin, ...record } = entry
              if (legacyId && this.journal.latest('codex', this.account, legacyId, workspace)) record.id = legacyId
              const turn = typeof entry.detail?.turn === 'string' ? entry.detail.turn : ''
              const matches = turn ? binding.all(thread, turn, workspace) : []
              const work = matches.length === 1 ? String(matches[0]?.ticket) : undefined
              const active = turn === cursor.turn && !(cursor.ended && entry.kind.endsWith('-message'))
              const trigger = active ? cursor.origin ?? messageOrigin : messageOrigin
              const origin = work ? 'superagent' : trigger === 'dsh' ? 'tool' : trigger ?? 'unknown'
              const fact = { ...record, work, detail: { ...entry.detail, origin, initiatedBy: origin } }
              const matched = entry.kind === 'user-message' && turn === cursor.turn && typeof entry.detail?.nativeId === 'string' &&
                cursor.inputItems?.includes(entry.detail.nativeId)
              items.set(record.id, reconcile(items.get(record.id), matched ? attribute(fact, cursor) : fact))
            }
          } else {
            orphan(marker)
            if (cursor.delegation) delete cursor.delegation.marker
          }
          cursor.offset = position
        }
        pending = data.subarray(start)
        if (pending.length > maxLine || cursor.skipping) {
          cursor.skipping = true
          cursor.skipTo = readAt
          pending = Buffer.alloc(0)
        }
      }
      const boundary = cursor.skipTo ?? cursor.offset
      if (backfill && readAt >= limit) cursor.done = true
      if (boundary !== initial || (previous && previous !== cursor) || backfill) {
        const tail = Buffer.alloc(Math.min(boundary, 128))
        await local(handle.read(tail, 0, tail.length, boundary - tail.length))
        cursor.tail = key(tail.toString('base64'))
        this.signal.throwIfAborted()
        const current = await local(fileStat(file))
        this.signal.throwIfAborted()
        if (!authorized() || current.dev !== stat.dev || current.ino !== stat.ino || current.birthtimeMs !== stat.birthtimeMs ||
          current.size < stat.size) throw new LocalFailure()
        cursor.scope = key(workspace)
        this.journal.store.atomic(() => {
          for (const record of items.values()) {
            const priorRecord = this.journal.latest('codex', this.account, record.id, workspace)
            added += +this.journal.put('codex', this.account, reconcile(priorRecord, { ...record, detail: { ...record.detail, rolloutIdentity:fileId, principal: context?.verified && partition && cursor.delegation?.owns && (!bound ? !previous : bound === context.principal) && (!priorRecord?.detail?.principal || priorRecord.detail.principal === context.principal) ? context.principal : priorRecord?.detail?.principal } }), workspace, record.at < now - 15_000, now)
          }
          for (const gap of gaps) {
            const identity = gapKey(name, fileId, gap.from, gap.to)
            this.journal.save(identity, { thread: key(thread), ...gap })
            this.journal.store.db.prepare('DELETE FROM collection_cursor WHERE key=?').run('explained:' + identity)
          }
          if (context && partition && accountBinding) {
            const latest = this.journal.cursor<string>(accountBinding)
            if (!latest || latest === context.principal) {
              if (reset) {
                this.journal.store.db.prepare(`DELETE FROM collection_codex_evidence WHERE partition_key=?
                  AND owner_thread=? AND owner_scope=? AND file_identity=?`).run(partition, thread, workspace, fileId)
                this.journal.save(key('codex-delegation-backfill', partition, thread, workspace), null)
              }
              // Even when a rollout yields no evidence, its bytes keep their original account context.
              if (!latest && cursor.delegation?.owns && (!previous || backfill || previous.delegation?.owns)) this.journal.save(accountBinding, context.principal)
              putEvidence(this.journal, partition, thread, workspace, fileId, facts, now)
              for (const gap of explanations) {
                if (this.journal.cursor<Gap>(gap)?.reason === 'unknown') this.journal.save('explained:' + gap, { partition })
              }
            }
          }
          this.journal.save(name, cursor)
        })
      }
      return { added, skipped, issues: gaps.length, remaining: readAt < limit }
    } finally { await local(handle.close()) }
  }
}

function attribute(record: CollectedRecord, cursor: Cursor): CollectedRecord {
  // Ticket bindings identify turns, never individual messages.
  const sentBy = cursor.origin === 'operator' ? 'operator' : cursor.origin === 'dsh' ? 'tool' : undefined
  const conflict = record.detail?.identityConflict || cursor.ambiguous ||
    (record.detail?.sentBy && sentBy && record.detail.sentBy !== sentBy) ||
    (record.detail?.origin === 'tool' && sentBy === 'operator') ||
    (record.detail?.origin === 'operator' && sentBy === 'tool')
  return { ...record, partial: record.partial || (conflict ? true : undefined),
    detail: { ...record.detail, sentBy: conflict ? undefined : sentBy, identityConflict: conflict ? true : undefined } }
}

function reconcile(previous: CollectedRecord | undefined, record: CollectedRecord): CollectedRecord {
  if (!previous || !['user-message', 'assistant-message'].includes(record.kind)) return record
  const original = previous.detail?.sentBy
  const incoming = record.detail?.sentBy
  const differentBody = previous.text !== record.text
  const differentOrigin = (previous.detail?.origin === 'operator' && record.detail?.origin === 'tool') ||
    (previous.detail?.origin === 'tool' && record.detail?.origin === 'operator')
  const identityConflict = record.kind === 'user-message' && !!(differentBody || differentOrigin ||
    previous.detail?.identityConflict || record.detail?.identityConflict || original && incoming && original !== incoming)
  const conflict = !!(previous.detail?.conflict || differentBody)
  const hashes = previous.detail?.conflictHashes as string[] | undefined
  const conflictHashes = differentBody ? [...new Set([...(hashes ?? []), key(record.text ?? '')])].sort().slice(0, 8) : hashes
  return { ...record, at: previous.at, text: previous.text, work: previous.work ?? record.work,
    partial: previous.partial || record.partial || conflict || identityConflict || undefined,
    detail: { ...record.detail, parts: differentBody ? previous.detail?.parts : record.detail?.parts ?? previous.detail?.parts,
      sentBy: identityConflict ? undefined : original ?? incoming, identityConflict: identityConflict || undefined,
      conflict: conflict || undefined, conflictHashes } }
}

function decodeLine(row: any, line: Buffer, cursor: Cursor, thread: string): (CollectedRecord & { legacyId?: string; messageOrigin?: string }) | { inputItem: string; revisit: string[] } | undefined {
  if (row?.type === 'token_usage_record' || row?.type === 'world_state') return
  const payload = row?.payload
  if (!payload || typeof payload !== 'object' || typeof row.type !== 'string') throw new Error('Unknown Codex rollout record')
  // Metadata and turn context carry their type on the envelope only.
  if (row.type === 'session_meta' || row.type === 'compacted') return
  const at = Date.parse(row.timestamp)
  if (!Number.isFinite(at)) throw new Error('Unknown Codex rollout timestamp')
  if (row.type === 'turn_context') {
    if (typeof payload.turn_id === 'string' && payload.turn_id !== cursor.turn) {
      cursor.turn = payload.turn_id
      cursor.origin = undefined
      cursor.inputItems = undefined
      cursor.ambiguous = undefined
      cursor.ended = undefined
    }
    if (typeof payload.turn_trigger === 'string' && payload.turn_id === cursor.turn) {
      const origin = turnOrigin(payload.turn_trigger)
      if (cursor.origin && cursor.origin !== origin) cursor.ambiguous = true
      else cursor.origin = origin
    }
    return
  }
  if (typeof payload.type !== 'string') throw new Error('Unknown Codex rollout record')
  const metadata = payload.internal_chat_message_metadata_passthrough
  const turnIds = [payload.turn_id, metadata?.turn_id].filter((id): id is string => typeof id === 'string' && !!id)
  let identityConflict: boolean | undefined, messageOrigin: string | undefined
  let kind: string, text: string | undefined, direction: CollectedRecord['direction']
  let parts: { type: 'text' | 'unknown'; text?: string }[] | undefined
  let partial: boolean | undefined, unsupported: boolean | undefined, evidenceFingerprint: string | undefined
  if (row.type === 'event_msg' && starts.has(payload.type)) {
    kind = 'turn-started'
    cursor.ended = false
    const turn = payload.turn_attribution?.turn_id ?? turnIds[0]
    cursor.turn = typeof turn === 'string' ? turn : undefined
    const trigger = payload.turn_attribution?.turn_trigger ?? payload.turn_trigger ?? metadata?.turn_trigger
    cursor.origin = turnOrigin(trigger)
    cursor.ambiguous = turnIds.some(id => id !== turn) ||
      [payload.turn_trigger, metadata?.turn_trigger].some(value => typeof value === 'string' && value !== trigger)
    identityConflict=cursor.ambiguous || undefined
    partial=identityConflict
    cursor.inputItems = undefined
  } else if (row.type === 'event_msg' && (ends.has(payload.type) || interrupted.has(payload.type))) {
    kind = ends.has(payload.type) ? 'turn-completed' : 'turn-interrupted'
    if (typeof payload.last_agent_message === 'string') text = redactSecrets(payload.last_agent_message)
    if (!turnIds.length || (cursor.turn && turnIds.includes(cursor.turn))) {
      cursor.ended = true
      cursor.inputItems = undefined
    }
  } else if (row.type === 'response_item' && payload.type === 'message' && ['user', 'assistant'].includes(payload.role)) {
    if (!Array.isArray(payload.content)) throw new Error('Unknown Codex message format')
    const annotations = metadata?.content_item_metadata ?? payload.content_item_metadata
    const aligned = Array.isArray(annotations) && annotations.length === payload.content.length
    const user = payload.role === 'user'
    const trigger = metadata?.turn_trigger ?? payload.turn_trigger
    if (turnIds.length && typeof trigger === 'string') messageOrigin = turnOrigin(trigger)
    let uncertain = annotations != null && !aligned
    const content = payload.content.filter((part: { provenance?: { type?: string } } | null, index: number) => {
      if (!user) return true
      const direct = part?.provenance?.type
      const tagged = Array.isArray(annotations) ? annotations[index]?.provenance?.type : undefined
      if (direct && tagged && direct !== tagged) uncertain = true
      if ([direct, tagged].some(type => ['agents_md', 'harness', 'developer_instructions', 'skills'].includes(type))) return false
      if (annotations != null && !tagged || (direct ?? tagged) && (direct ?? tagged) !== 'user') uncertain = true
      return true
    })
    const mismatchedTurn = new Set([...turnIds, ...(cursor.turn && !cursor.ended ? [cursor.turn] : [])]).size > 1
    const mismatchedTrigger = typeof trigger === 'string' && !cursor.ended && !!cursor.origin && turnOrigin(trigger) !== cursor.origin
    identityConflict = user && (uncertain || cursor.ambiguous || mismatchedTurn || mismatchedTrigger) || undefined
    const raw = content.flatMap((part: { text?: unknown }) => typeof part?.text === 'string' ? [part.text] : []).join('\n')
    const sanitized = visible(raw)
    text = redactSecrets(sanitized) || undefined
    const media = (part: { type?: unknown } | null) => part?.type === 'input_image' || part?.type === 'output_image' || part?.type === 'input_file'
    unsupported = content.some(media) || undefined
    if (!text && !unsupported) return
    partial = !!(identityConflict || content.length !== payload.content.length || unsupported || text !== (sanitized || undefined) || sanitized !== raw.trim()) || undefined
    parts = sanitized === raw.trim() && text === sanitized ? content.flatMap((part: { text?: unknown; type?: unknown } | null) =>
      typeof part?.text === 'string' && part.text.trim() ? [{ type: 'text', text: part.text.trim() }] : media(part) ? [{ type: 'unknown' }] : [])
      : [...(text ? [{ type: 'text' as const, text }] : []), ...(unsupported ? [{ type: 'unknown' as const }] : [])]
    kind = payload.role === 'user' ? 'user-message' : 'assistant-message'
    direction = payload.role === 'user' ? 'in' : 'out'
  } else if (row.type === 'event_msg' && payload.type === 'item_completed' &&
    ['CommandExecution','McpToolCall'].includes(payload.item?.type)) {
    const evidence = acceptanceEvidence([payload.item])[0]
    if (!evidence) return
    kind = 'turn-evidence'
    evidenceFingerprint = key(JSON.stringify(evidence))
  } else if (row.type === 'event_msg' && (payload.type === 'user_message' ||
    (payload.type === 'item_completed' && payload.item?.type === 'UserMessage'))) {
    // item.id and client_id belong to other namespaces. Only an explicit response reference can bridge them.
    const inputItem = payload.type === 'user_message' ? payload.item_id : payload.item.response_item_id ?? payload.response_item_id
    if (cursor.ended || !cursor.turn || typeof inputItem !== 'string' || !inputItem || turnIds.some(id => id !== cursor.turn)) return
    const candidates = [...new Set([...(cursor.inputItems ?? []), inputItem])]
    const trigger = payload.turn_trigger ?? payload.turn_attribution?.turn_trigger
    const ambiguous = candidates.length > 1 || (trigger && turnOrigin(trigger) !== cursor.origin)
    const revisit = ambiguous && !cursor.ambiguous ? candidates : [inputItem]
    cursor.ambiguous ||= !!ambiguous
    cursor.inputItems = candidates.slice(-64)
    return { inputItem, revisit }
  } else if (row.type === 'response_item' && payload.type === 'function_call' && ['request_user_input', 'request_permissions'].includes(payload.name)) {
    kind = 'turn-waiting'
  } else if (['event_msg', 'response_item'].includes(row.type)) return
  else throw new Error('Unknown Codex rollout record')
  const turn = turnIds[0] ?? cursor.turn
  const nativeId = kind === 'turn-evidence' && typeof payload.item?.id === 'string' ? payload.item.id : typeof payload.id === 'string' ? payload.id : typeof payload.call_id === 'string' ? payload.call_id : undefined
  const identity = nativeId ?? createHash('sha256').update(line).digest('hex')
  const legacyTurn = typeof payload.turn_id === 'string' ? payload.turn_id : cursor.turn
  const legacyId = legacyTurn !== turn ? key(thread, legacyTurn ?? '', kind, identity) : undefined
  return { legacyId, messageOrigin, id: key(thread, turn ?? '', kind, identity), at, kind, direction, text, partial, group: thread,
    detail: { thread, turn, nativeId, parts, unsupported, identityConflict, evidenceFingerprint } }
}
