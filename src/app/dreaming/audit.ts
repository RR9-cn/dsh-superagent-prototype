import { setTimeout as wait } from 'node:timers/promises'
import { key } from '../../core/ids.ts'
import { pilotCommand, type PilotCommand } from '../../infra/pilot-cli.ts'
import { family } from '../../kv.ts'
import type { Store } from '../store.ts'
import type { DreamingEvidencePack } from './dreaming.ts'
import { memoryUri, openVikingEvidenceScope, type MemoryPort } from './memory.ts'
import { isEventMemory } from './events.ts'
import { collectOpenVikingEvidence, listOpenVikingDirectory, type ArchiveEvidenceCache, type CachedArchiveEvidence } from './openviking.ts'

const home = 'viking://~/'
const peerPath = /^viking:\/\/~\/peers\/([\w.@-]+)\//
const memoryLimit = 12_000
const evidenceLimit = 20
const archiveCitation = /(viking:\/\/(?:~|user\/[^/\s]+)\/sessions\/[\w.@-]+\/history\/archive_\d+)\/messages\.jsonl#L(\d+)\b/gu
const archiveEvidence = family<CachedArchiveEvidence, [string, string]>('dreaming-archive-evidence:')
type Evidence = DreamingEvidencePack['evidence'][number]
export type AuditSignal = { item: Evidence; fingerprint: string; modifiedAt: string | null }
export type IncrementalAudit = { scope: string; signals: Map<string, AuditSignal[]> }

export function auditEvidenceFingerprint(item: Evidence): string {
  return key(item.kind, item.text.replace(/\r\n/gu, '\n').trim())
}

const commonTerms = new Set('test tests check status issue build passed run project environment error result update code 测试 检查 验证 环境 结果 系统 问题 接口 处理 确认 完成 成功 运行 记忆 工单 修改 发布 验收'.split(' '))
const han = /^\p{Script=Han}/u
const genericHan = new RegExp([...commonTerms].filter(term => han.test(term)).join('|'), 'gu')

function relevanceTerms(text: string): Set<string> {
  return terms(text.replace(genericHan, ' '))
}

function hasIndependentTerms(shared: string[]): boolean {
  const terms = shared.filter(term => !commonTerms.has(term) && (han.test(term) || term.length >= 4))
  return terms.some((left, index) => terms.slice(index + 1).some(right => {
    if (left.includes(right) || right.includes(left)) return false
    return !han.test(left) || !han.test(right) || (left.at(-1) !== right[0] && right.at(-1) !== left[0])
  }))
}

function archiveCache(store: Pick<Store, 'get' | 'set' | 'delete'>, scope: string | undefined): ArchiveEvidenceCache | undefined {
  if (!scope) return undefined
  const entry = (uri: string) => archiveEvidence(scope, key(uri))
  return { get: uri => store.get(entry(uri)), set: (uri, value) => store.set(entry(uri), value), delete: uri => store.delete(entry(uri)) }
}

async function listMemories(cli: string, signal: AbortSignal, run: PilotCommand) {
  const pending = [`${home}memories`, `${home}peers`]
  const visited = new Set(pending)
  const files = new Set<string>()
  const unavailable: string[] = []
  const retry: string[] = []
  const failed = new Set<string>()
  while (pending.length || retry.length) {
    signal.throwIfAborted()
    if (!pending.length) {
      await wait(1000, undefined, { signal })
      pending.push(...retry.splice(0))
    }
    const group = pending.splice(0, 4)
    const pages = await Promise.allSettled(group.map(root => listOpenVikingDirectory(cli, root, signal, run,
      root === `${home}peers` || root.endsWith('/memories'))))
    for (const [index, page] of pages.entries()) {
      const root = group[index]!
      if (page.status === 'rejected') {
        if (failed.has(root)) unavailable.push(root)
        else {
          failed.add(root)
          retry.push(root)
        }
        continue
      }
      for (const row of page.value) {
        const uri = row.uri.replace(/^viking:\/\/user\/[^/]+\//, home).replace(/\/$/, '')
        if (!uri.startsWith(`${root}/`)) continue
        const name = uri.slice(root.length + 1)
        if (!name || /[/\\%?#\r\n]/u.test(name) || name.startsWith('.')) continue
        const next = root === `${home}peers` ? `${uri}/memories` : uri
        if (row.isDir && !visited.has(next)) {
          visited.add(next)
          pending.push(next)
        }
        if (root !== `${home}peers` && !row.isDir && memoryUri.safeParse(uri).success) files.add(uri)
      }
    }
  }
  signal.throwIfAborted()
  return { files: [...files].sort(), unavailable }
}

function terms(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z][a-z0-9_-]{2,}|\p{Script=Han}{2,}/gu) ?? []
  return new Set(words.flatMap(word => /^[a-z]/.test(word) ? [word] :
    Array.from({ length: word.length - 1 }, (_, index) => word.slice(index, index + 2))))
}

function identifiers(text: string): Set<string> {
  return new Set((text.match(/\b(?:[A-Za-z][A-Za-z0-9]*-\d+|[a-f0-9]{9,}|[A-Za-z][\w]*_[A-Za-z][\w]*|[a-z]+[A-Z][A-Za-z0-9]*)\b/gu) ?? [])
    .map(part => part.toLowerCase()))
}

function indexArchives(packs: DreamingEvidencePack[], dates: ReadonlyMap<string, string | null>, incremental: boolean) {
  return packs.flatMap(pack => {
    if (!pack.archiveUri) return []
    const prefix = key(pack.archiveUri).slice(0, 12)
    return [{ uri: pack.archiveUri, project: pack.project, modifiedAt: dates.get(pack.archiveUri) ?? null, excerpts: pack.evidence.map(item => ({
      item: { ...item, id: `${prefix}:${item.id}` }, line: Number(/^m(\d+)p/.exec(item.id)?.[1]), terms: terms(item.text),
      identifiers: incremental ? identifiers(item.text) : undefined,
      relevance: incremental ? relevanceTerms(item.text) : undefined,
      fingerprint: incremental ? auditEvidenceFingerprint(item) : '',
    })) }]
  })
}

function selectEvidence(target: NonNullable<DreamingEvidencePack['target']>, history: ReturnType<typeof indexArchives>,
  incremental: boolean) {
  const project = peerPath.exec(target.uri)?.[1]
  const query = terms(target.content)
  const names = incremental ? identifiers(target.content) : undefined
  const topics = incremental ? relevanceTerms(target.content) : undefined
  const citations = new Map<string, Set<number>>()
  for (const [, uri, line] of target.content.matchAll(archiveCitation)) {
    const homeUri = uri!.replace(/^viking:\/\/user\/[^/]+\//, home)
    const lines = citations.get(homeUri) ?? new Set<number>()
    lines.add(Number(line))
    citations.set(homeUri, lines)
  }
  const ranked = history.flatMap(({ uri, project: archivedProject, modifiedAt, excerpts }) => {
    if (project && archivedProject !== project) return []
    const cited = citations.get(uri)
    const items = excerpts.map(({ item, line, terms, identifiers, relevance, fingerprint }) => {
      const shared = [...terms].filter(term => query.has(term))
      const proximity = cited?.has(line) ? 2 : cited?.has(line - 1) || cited?.has(line + 1) ? 1 : 0
      const specific = names && identifiers && [...identifiers].some(name => names.has(name))
      const corroborates = topics && relevance && item.kind !== 'agent-report' &&
        hasIndependentTerms([...relevance].filter(term => topics.has(term)))
      const strong = proximity === 2 || (proximity === 1 && item.kind === 'tool-result') || specific || corroborates
      return { item, overlap: shared.length, proximity, strong, fingerprint, modifiedAt }
    })
    return items.filter(({ overlap, proximity }) => overlap > 0 || proximity > 0)
  })
  const ordered = ranked.toSorted((a, b) => b.proximity - a.proximity || b.overlap - a.overlap ||
    Number(b.item.kind === 'tool-result') - Number(a.item.kind === 'tool-result'))
  const selected = new Set(ordered.slice(0, evidenceLimit))
  const signals: AuditSignal[] = []
  if (incremental) for (const { item, strong, fingerprint, modifiedAt } of ordered) {
    if (strong) signals.push({ item, fingerprint, modifiedAt })
  }
  return { evidence: ranked.filter(item => selected.has(item)).map(({ item }) => item), signals }
}

/** Freezes existing memories and selects evidence across the visible archive catalog for each original URI. */
export async function collectOpenVikingMemories(cli: string, snapshot: MemoryPort['preview'], signal: AbortSignal,
  run: PilotCommand = pilotCommand) {
  const catalog = await listMemories(cli, signal, run)
  if (!catalog.files.length && catalog.unavailable.length) throw new Error('OpenViking memory directories could not be read')
  const targets: NonNullable<DreamingEvidencePack['target']>[] = []
  const skipped: string[] = []
  for (let index = 0; index < catalog.files.length; index += 4) {
    signal.throwIfAborted()
    const group = catalog.files.slice(index, index + 4)
    const results = await Promise.allSettled(group.map(uri => snapshot(uri)))
    for (const [position, result] of results.entries()) {
      const uri = group[position]!
      if (result.status === 'rejected' || result.value.uri !== uri ||
        !result.value.content.trim() || result.value.content.length > memoryLimit) {
        skipped.push(uri)
        continue
      }
      targets.push(result.value)
    }
  }
  signal.throwIfAborted()
  return { targets, skipped, unavailable: catalog.unavailable, total: catalog.files.length }
}

/** Combines each memory snapshot with bounded evidence from the visible archive catalog. */
export async function collectOpenVikingAudit(cli: string, snapshot: MemoryPort['preview'], signal: AbortSignal,
  run: PilotCommand = pilotCommand, store?: Pick<Store, 'get' | 'set' | 'delete'>, mode: 'full' | 'incremental' = 'full') {
  const nightly = mode === 'incremental'
  const { targets, skipped, unavailable, total } = await collectOpenVikingMemories(cli, snapshot, signal, run)
  const scope = nightly || store ? await openVikingEvidenceScope().catch(error => {
    if (nightly) throw error
    return undefined
  }) : undefined
  const archives = targets.some(target => !isEventMemory(target.uri))
    ? await collectOpenVikingEvidence(cli, signal, run, store ? archiveCache(store, scope) : undefined)
    : { packs: [], total: 0, unavailable: [], skipped: [], archives: [] }
  const history = indexArchives(archives.packs, new Map(archives.archives.map(archive => [archive.uri, archive.modifiedAt])), nightly)
  const signals = new Map<string, AuditSignal[]>()
  const packs = targets.map(target => {
    const project = peerPath.exec(target.uri)?.[1] ?? 'user'
    const selected = isEventMemory(target.uri) ? undefined : selectEvidence(target, history, nightly)
    if (nightly && selected) signals.set(target.uri, selected.signals)
    const evidence = selected?.evidence ?? []
    return { id: key(target.uri, target.digest, JSON.stringify(evidence)), project, target, evidence }
  })
  return { packs, total, skipped, unavailable: [...unavailable, ...archives.unavailable],
    archiveTotal: archives.total, archiveSkipped: archives.skipped,
    ...(nightly && scope ? { incremental: { scope, signals } } : {}) }
}
