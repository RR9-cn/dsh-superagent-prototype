/** Local, opt-in orchestration memory. The Vault never owns ticket state or permissions. */
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { parse, stringify } from 'yaml'
import { z } from 'zod'
import { key, type Ticket, type Trigger } from '../core/index.ts'
import { dingTalkMeta } from '../sources/dingtalk.ts'
import type { Store } from './store.ts'
import type { ConversationEvidence } from './store-read.ts'
import { memorySignal, routineAcknowledgement, signalLabel } from './dingtalk-memory-signal.ts'
import type { Matter } from './matter-memory.ts'
import type { CodexActivity } from '../executor/codex-activity.ts'

const MaxBytes = 24_000
const ProgressLimit = 8
const progressStart = '<!-- superagent:progress -->'
const progressEnd = '<!-- /superagent:progress -->'
const sentence = z.string().trim().min(1).max(500)
const lines = z.array(sentence).max(5)
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/)
export const MemoryStage = z.enum(['routing', 'delegation', 'verification'])
export const TaskMemory = z.object({
  recent: lines,
  hypotheses: lines,
  pending: lines,
  next: z.string().trim().max(500),
}).strict()
export const OrchestrationLesson = z.object({
  stages: z.array(MemoryStage).min(1).max(3),
  trigger: sentence,
  conditions: lines,
  action: sentence,
  verify: sentence,
}).strict()
const ShortMetadata = z.object({ ticket_id: id, input_revision: id, lifecycle: id })
const LongMetadata = OrchestrationLesson.extend({
  id,
  evidence: z.string().regex(/^ticket\/[a-zA-Z0-9_-]{1,120}$/),
  revision: z.int().positive(),
  status: z.enum(['active', 'withdrawn']),
})
const ProjectMetadata = z.object({
  id,
  workspace: z.string().startsWith('/').max(500),
  summary: sentence,
  keywords: z.array(z.string().trim().min(2).max(80)).max(12),
  sources: z.array(z.string().trim().min(1).max(160)).min(1).max(5),
})
type TaskNote = z.infer<typeof TaskMemory>
type Lesson = z.infer<typeof OrchestrationLesson>
const fields = { recent: '最近上下文', hypotheses: '临时判断', pending: '待确认', next: '下一步' } as const

function directory(path: string) {
  if (realpathSync(path) !== path || !lstatSync(path).isDirectory()) throw new Error('Invalid SuperAgent Memory directory')
  return path
}
function missing(error: unknown) { return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' }

function read(path: string): string | undefined {
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > MaxBytes) throw new Error('Invalid SuperAgent Memory file')
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (!missing(error)) throw error
    return undefined
  }
}
function write(path: string, content: string) {
  if (Buffer.byteLength(content) > MaxBytes) throw new Error('Memory file is too large')
  const temporary = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    try { writeFileSync(fd, content, 'utf8') } finally { closeSync(fd) }
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}
function markdown(metadata: object, body: string) {
  return `---\n${stringify(metadata, { lineWidth: 0 })}---\n\n${body}\n`
}
function parseMarkdown(file: string | undefined) {
  if (!file) return undefined
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(file)
  if (!match) return undefined
  try {
    return { metadata: parse(match[1]!, { maxAliasCount: 0 }) as unknown, body: match[2]!.trim() }
  } catch {
    return undefined
  }
}
const inputRevision = (ticket: Ticket) => key(...ticket.inputs.map(input => input.id))
const lifecycle = (ticket: Ticket) => ticket.inputs.findLast(input => input.kind === 'resumed' || input.kind === 'reopen')?.id ?? ticket.id
const section = (heading: string, text: string) => `## ${heading}\n${text}`
const bullets = (items: readonly string[]) => items.map(item => `- ${item.replace(/\s+/g, ' ')}`).join('\n')
const normalize = (text: string) => text.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')
const literal = (value: string) => value.replace(/[&<>\[\]`*_~]/g, character => `&#${character.codePointAt(0)};`)

function evidenceLine(trigger: ConversationEvidence, label = ''): string {
  const text = Array.from(trigger.text.replace(/\s+/g, ' '))
  const excerpt = text.slice(0, 135).join('') + (text.length > 135 ? '…' : '')
  // Source text is evidence, including when it contains Obsidian links or markup.
  return `- ${trigger.at} · 消息 ${dingTalkMeta(trigger.meta)?.messageId ?? trigger.id}${label}: ${literal(excerpt)}`
}

/** Reads and writes bounded, local Markdown notes for the main Session. */
export class ObsidianMemory {
  private readonly short: string
  private readonly codex: string
  private readonly long: string

  constructor(path: string, private readonly store: Pick<Store, 'tickets' | 'triggers' | 'read' | 'rememberTicketProgress'>) {
    if (read(join(path, '.superagent-memory-v1'))?.trim() !== 'SuperAgent Memory v1') {
      throw new Error('Use a dedicated Obsidian vault initialized for SuperAgent Memory')
    }
    const root = directory(realpathSync(path))
    if (!lstatSync(join(root, '.obsidian')).isDirectory()) throw new Error('SuperAgent Memory needs an Obsidian vault')
    this.short = directory(join(root, 'short-term', 'tasks'))
    this.long = directory(join(root, 'long-term', 'entries'))
    this.codex = join(dirname(this.short), 'codex.md')
    this.retireConversationNotes(join(dirname(this.short), 'conversations'))
  }

  syncCodex(activities: readonly (CodexActivity & { ticketIds?: readonly string[] })[]): void {
    const entries: string[] = []
    for (const item of activities) {
      const entry = [
        `## ${literal(item.title)}`,
        `- ${item.state === 'running' ? '推进中' : '待确认'} · ${item.at} · [原会话](codex://threads/${item.threadId})`,
        `- 工作区 ${literal(item.workspace)}`,
        item.turnId && `- 原轮次 ${item.turnId}`,
        !!item.ticketIds?.length && `- 关联工单 ${item.ticketIds.map(literal).join('、')}`,
        item.goal && item.goal !== item.title && `- 当前目标 ${literal(item.goal)}`,
        item.progress && `- 最近进展 ${literal(item.progress)}`,
        item.pending && `- 待确认 ${literal(item.pending)}`,
      ].filter(Boolean).join('\n')
      // Bound the generated note even when workspaces or excerpts contain wide characters and escaped markup.
      if (Buffer.byteLength([...entries, entry].join('\n\n')) > MaxBytes - 500) break
      entries.push(entry)
    }
    const content = markdown({ source: 'codex-local-rollouts' }, `# Codex 当前任务\n\n${entries.join('\n\n') || '当前未发现推进中或待确认的任务。'}`)
    if (read(this.codex) !== content) write(this.codex, content)
  }

  syncMatters(matters: readonly Matter[]): void {
    const root = dirname(this.short)
    const folder = join(root, 'items')
    mkdirSync(folder, { mode: 0o700, recursive: true })
    directory(folder)
    const marker = '<!-- superagent:current-matter -->'
    const groups = { act: 'DSH 可以推进', wait: '等待变化', none: '用户或同事在推进' }
    const index = { act: [] as string[], wait: [] as string[], none: [] as string[] }
    const files = new Set<string>()
    for (const matter of matters) {
      const filename = `事项-${matter.id}.md`
      files.add(filename)
      const file = join(folder, filename)
      const previous = read(file)
      if (previous !== undefined && !previous.startsWith(marker)) continue
      const sources = matter.sources.map(ref => ref.source === 'Codex'
        ? `- ${ref.at} · [Codex 原会话](codex://threads/${ref.group}) · ${literal(ref.reference)} · ${literal(ref.content)}`
        : `- ${ref.at} · 钉钉会话 ${literal(ref.group)} · 消息 ${literal(ref.reference)} · ${literal(ref.content)}`)
      const body = [marker, `# ${literal(matter.title)}`, `**当前进展**　${literal(matter.progress)}  \n**DSH 判断**　${groups[matter.action]} · ${literal(matter.reason)}`,
        section('背景', literal(matter.background)), section('下一步', literal(matter.next)),
        section('来源', sources.join('\n'))].join('\n\n') + '\n'
      if (previous !== body) write(file, body)
      index[matter.action].push(`- [[items/${filename.slice(0, -3)}|${literal(matter.title.replace(/[|\r\n]/g, ' '))}]] · ${literal(matter.progress)}`)
    }
    const indexFile = join(root, '当前事项.md')
    const previous = read(indexFile)
    const parts = [marker, '# 当前事项']
    for (const action of ['act', 'wait', 'none'] as const) {
      if (index[action].length) parts.push(section(groups[action], index[action].join('\n')))
    }
    const body = parts.join('\n\n') + '\n'
    if ((previous === undefined || previous.startsWith(marker)) && previous !== body) write(indexFile, body)
    for (const file of readdirSync(folder, { withFileTypes: true })) {
      if (!file.isFile() || !/^事项-[a-f0-9]{32}\.md$/.test(file.name) || files.has(file.name)) continue
      const path = join(folder, file.name)
      if (read(path)?.startsWith(marker)) rmSync(path)
    }
  }

  readCodex() {
    const note = parseMarkdown(read(this.codex))
    return { note: note && (note.metadata as { source?: string } | undefined)?.source === 'codex-local-rollouts' ? note.body : null }
  }

  /** Removes the legacy generated projection, preserving other Vault files. */
  private retireConversationNotes(folder: string): void {
    if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return
    directory(folder)
    for (const file of readdirSync(folder, { withFileTypes: true })) {
      if (!file.isFile() || !/^[a-f0-9]{32}\.md$/.test(file.name)) continue
      const path = join(folder, file.name)
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.size > MaxBytes) continue
      const saved = parseMarkdown(read(path))
      const meta = saved?.metadata as { source?: string; conversation_id?: string } | undefined
      if (meta?.source === 'dingtalk' && typeof meta.conversation_id === 'string'
        && file.name === `${key('dingtalk-conversation-memory', meta.conversation_id)}.md`
        && saved?.body.startsWith('# 钉钉会话短期记忆\n')) rmSync(path, { force: true })
    }
    if (!readdirSync(folder).length) rmdirSync(folder)
  }

  matchPulledProgress(message: ConversationEvidence, authorized: (ticket: Ticket) => boolean): Ticket | undefined {
    const meta = dingTalkMeta(message.meta)
    if (!meta || !memorySignal(message.text) || this.store.triggers.get(message.id)) return
    const candidates = this.store.read.openDingTalkTickets(meta.conversationId, message.at)
    const parent = meta.quotedMessageId && this.store.triggers.get(key('dingtalk', meta.conversationId, meta.quotedMessageId))
    const parentDisposition = parent && this.store.triggers.disposition(parent.id)
    const byQuote = parent && parentDisposition && !parentDisposition.filtered ? candidates.filter(ticket =>
      ticket.origin.triggerId === parent.id || (parentDisposition.fanout.includes(ticket.id)
        && !parentDisposition.context?.includes(ticket.id))) : []
    const matches = byQuote.length ? byQuote : this.matchByText(candidates, message.text)
    const ticket = matches.length === 1 ? matches[0] : undefined
    return ticket?.executionTarget === 'codex' && authorized(ticket) ? ticket : undefined
  }

  rememberPulledProgress(ticketId: string, message: ConversationEvidence): void {
    this.store.rememberTicketProgress(ticketId, message, ProgressLimit)
  }

  private matchByText(candidates: readonly Ticket[], value: string): Ticket[] {
    const text = normalize(value)
    const tokens = new Set(text.match(/[a-z0-9_-]+/g))
    const byId = candidates.filter(ticket => tokens.has(ticket.id))
    return byId.length ? byId : candidates.filter(ticket => {
      const title = normalize(ticket.title)
      return (title.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 8 && text.includes(title)
    })
  }

  /** Links a unique same-conversation reference as evidence without creating a ticket input. */
  discoverProgress(trigger: Trigger, authorized: (ticket: Ticket) => boolean): string | undefined {
    const meta = dingTalkMeta(trigger.meta)
    if (!meta) return
    const disposition = this.store.triggers.disposition(trigger.id)
    if (disposition?.requesterCompletionFor || disposition?.fanout.some(ticketId => !disposition.context?.includes(ticketId))) return
    const candidates = this.store.read.openDingTalkTickets(meta.conversationId, trigger.at)
    const matches = this.matchByText(candidates, trigger.text)
    if (matches.length !== 1 || !authorized(matches[0]!)) return
    const ticket = matches[0]!
    this.store.rememberTicketProgress(ticket.id, trigger, ProgressLimit)
    return ticket.id
  }

  private shortPath(ticketId: string) {
    return join(directory(this.short), `${id.parse(ticketId)}.md`)
  }

  private requireTicket(ticketId: string) {
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket) throw new Error('Unknown ticket')
    return ticket
  }

  /** A durable effect always reconciles against the latest committed state, including reopened tickets. */
  sync(ticketId: string): void {
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket) return
    const path = this.shortPath(ticketId)
    const current = read(path)
    const metadata = ShortMetadata.safeParse(parseMarkdown(current)?.metadata).data
    if (ticket.ended) {
      if (metadata?.ticket_id === ticket.id) rmSync(path, { force: true })
    } else if (current === undefined || (metadata?.ticket_id === ticket.id && metadata.lifecycle !== lifecycle(ticket))) {
      this.writeTask(ticket, { recent: [ticket.title.slice(0, 500)], hypotheses: [], pending: [], next: '' })
    } else if (metadata?.ticket_id === ticket.id) {
      this.writeProgress(path, ticket.id, current)
    }
  }

  readTask(ticketId: string) {
    const ticket = this.requireTicket(ticketId)
    const revision = inputRevision(ticket)
    if (ticket.ended) return { ended: true, input_revision: revision }
    const current = read(this.shortPath(ticketId))
    const saved = parseMarkdown(current)
    const metadata = ShortMetadata.safeParse(saved?.metadata).data
    const note = metadata?.ticket_id === ticketId && metadata.lifecycle === lifecycle(ticket) ? saved?.body : undefined
    return { input_revision: revision, note_revision: current === undefined ? null : key(current),
      stale: !!note && metadata?.input_revision !== revision, note: note ?? null,
      polling_evidence: this.store.read.dingTalkPulledProgress(ticketId, ProgressLimit)
        .map(message => ({ ...message, signal: memorySignal(message.text) })) }
  }

  saveTask(ticketId: string, revision: string, noteRevision: string | null, note: TaskNote) {
    const ticket = this.requireTicket(ticketId)
    if (ticket.ended) throw new Error('Cannot write short-term memory for an ended ticket')
    if (inputRevision(ticket) !== revision) throw new Error('Ticket inputs changed; read current task memory before saving')
    const existing = read(this.shortPath(ticketId))
    if ((existing === undefined ? null : key(existing)) !== noteRevision) throw new Error('Task note changed; read it again before saving')
    if (existing !== undefined && ShortMetadata.safeParse(parseMarkdown(existing)?.metadata).data?.ticket_id !== ticketId) {
      throw new Error('Task note metadata is invalid; check the Obsidian file before saving')
    }
    this.writeTask(ticket, note)
    return { saved: true, ...this.readTask(ticketId) }
  }

  private writeTask(ticket: Ticket, note: TaskNote) {
    const body = [
      section(fields.recent, bullets(note.recent)), section(fields.hypotheses, bullets(note.hypotheses)),
      section(fields.pending, bullets(note.pending)), section(fields.next, note.next.replace(/\s+/g, ' ')),
    ].join('\n\n')
    this.writeProgress(this.shortPath(ticket.id), ticket.id,
      markdown({ ticket_id: ticket.id, input_revision: inputRevision(ticket), lifecycle: lifecycle(ticket) }, body), true)
  }

  private writeProgress(path: string, ticketId: string, current: string, force = false): void {
    const start = current.lastIndexOf(`\n\n${progressStart}\n`)
    const base = start >= 0 && current.trimEnd().endsWith(progressEnd) ? current.slice(0, start) : current
    const lines = [
      ...this.store.read.ticketMemoryProgress(ticketId, ProgressLimit).flatMap(({ trigger, assigned }) =>
        routineAcknowledgement(trigger.text) ? [] : [{ at: trigger.at, line: evidenceLine(trigger, assigned ? ' · 工单输入' : ' · 同会话线索') }]),
      ...this.store.read.dingTalkPulledProgress(ticketId, ProgressLimit).map(message => {
        const signal = memorySignal(message.text)
        return { at: message.at, line: evidenceLine(message, signal ? ` · 轮询 · ${signalLabel[signal]}` : ' · 轮询') }
      }),
    ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, ProgressLimit)
    let section = ''
    for (const { line } of lines) {
      const next = `${section}${line}\n`
      if (Buffer.byteLength(`${base}\n\n${progressStart}\n## 钉钉进展\n${next}${progressEnd}\n`) > MaxBytes) break
      section = next
    }
    const content = section ? `${base}\n\n${progressStart}\n## 钉钉进展\n${section}${progressEnd}\n` : base
    if (force || content !== current) write(path, content)
  }

  remember(ticketId: string, lesson: Lesson) {
    const ticket = this.requireTicket(ticketId)
    if (ticket.ended?.outcome !== 'completed') throw new Error('Long-term memory requires a completed ticket as evidence')
    const memoryId = key('orchestration-memory', lesson.trigger, lesson.action, ...lesson.conditions)
    const path = join(directory(this.long), `${memoryId}.md`)
    if (read(path) !== undefined) return { id: memoryId, created: false }
    write(path, markdown({ ...lesson, id: memoryId, evidence: `ticket/${ticket.id}`, revision: 1, status: 'active' },
      `# ${lesson.trigger.replace(/\s+/g, ' ')}`))
    return { id: memoryId, created: true }
  }

  recall(stage: z.infer<typeof MemoryStage>, query: string) {
    const dir = directory(this.long)
    const text = query.trim().toLowerCase()
    const terms = [...new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)]
      .filter(item => item.isWordLike).map(item => item.segment)
    const matches = []
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith('.md')) continue
      const stat = lstatSync(join(dir, file.name), { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.size > MaxBytes) continue
      const saved = LongMetadata.safeParse(parseMarkdown(read(join(dir, file.name)))?.metadata).data
      if (!saved || file.name !== `${saved.id}.md` || saved.status !== 'active' || !saved.stages.includes(stage)) continue
      const searchable = [saved.trigger, saved.action, ...saved.conditions].join(' ').toLowerCase()
      const score = searchable.includes(text) ? terms.length + 1 : terms.filter(term => searchable.includes(term)).length
      if (score) matches.push({ saved, score })
    }
    const entries = matches.sort((a, b) => b.score - a.score || a.saved.id.localeCompare(b.saved.id)).slice(0, 3).map(match => match.saved)
    const projects = stage === 'verification' ? [] : this.recallProjects(text)
    return { entries, ...(projects.length ? { projects } : {}) }
  }

  private recallProjects(query: string) {
    const dir = join(dirname(directory(this.long)), 'projects')
    if (!lstatSync(dir, { throwIfNoEntry: false })) return []
    const tokens: readonly string[] = query.match(/[a-z0-9_-]+/g) ?? []
    const matches = readdirSync(directory(dir), { withFileTypes: true }).flatMap(file => {
      if (!file.isFile() || !file.name.endsWith('.md')) return []
      const path = join(dir, file.name)
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.size > MaxBytes) return []
      const project = ProjectMetadata.safeParse(parseMarkdown(read(path))?.metadata).data
      if (!project || file.name !== `${project.id}.md`) return []
      const name = project.id.toLowerCase()
      const exact = query === name || query === project.workspace.toLowerCase()
      // A shorter repository name is not an exact hit inside a longer name with the same prefix.
      const alias = Math.max(0, ...project.keywords.map(term => {
        const word = term.toLowerCase()
        const matched = /^[a-z0-9_-]+$/.test(word) ? tokens.includes(word) : query.includes(word)
        return matched ? word.length : 0
      }))
      const score = exact ? 500 : tokens.includes(name) ? 200 : alias
      return score ? [{ project, score }] : []
    })
    return matches.sort((a, b) => b.score - a.score || a.project.id.localeCompare(b.project.id)).slice(0, 3).map(match => match.project)
  }
}
