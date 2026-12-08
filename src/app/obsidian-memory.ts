/** Local, opt-in orchestration memory. The Vault never owns ticket state or permissions. */
import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { parse, stringify } from 'yaml'
import { z } from 'zod'
import { key, type Ticket } from '../core/index.ts'
import { dingTalkMeta } from '../sources/dingtalk.ts'
import type { Store } from './store.ts'
import type { ConversationEvidence } from './store-read.ts'
import { memorySignal } from './dingtalk-memory-signal.ts'
import type { ArchivedMatter, Matter, MatterReference } from './matter-memory.ts'

const MaxBytes = 24_000
const CurrentMatterMarker = '<!-- superagent:current-matter -->'
const ProgressLimit = 8
const sentence = z.string().trim().min(1).max(500)
const lines = z.array(sentence).max(5)
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/)
export const MemoryStage = z.enum(['routing', 'delegation', 'verification'])
export const OrchestrationLesson = z.object({
  stages: z.array(MemoryStage).min(1).max(3),
  trigger: sentence,
  conditions: lines,
  action: sentence,
  verify: sentence,
}).strict()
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
type Lesson = z.infer<typeof OrchestrationLesson>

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
const section = (heading: string, text: string) => `## ${heading}\n${text}`
const normalize = (text: string) => text.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')
const literal = (value: string) => value.replace(/[&<>\[\]`*_~]/g, character => `&#${character.codePointAt(0)};`)

function sourceLabel(ref: MatterReference): string {
  if (ref.source === 'Mate') return `在 Mate 上标为不用跟了 · ${literal(ref.at)}`
  return ref.source === 'Codex'
    ? `[Codex 原会话](codex://threads/${encodeURIComponent(ref.group)}) · 轮次 ${literal(ref.reference)} · ${literal(ref.at)}`
    : `钉钉会话 ${literal(ref.group)} · 消息 ${literal(ref.reference)} · ${literal(ref.at)}`
}

function matterSection(heading: string, rows: string[]): string {
  const preview = []
  let bytes = 0
  for (const row of rows) {
    bytes += Buffer.byteLength(row) + 1
    if (bytes > 3500) break
    preview.push(row)
  }
  if (preview.length < rows.length) preview.push(`- 另有 ${rows.length - preview.length} 条记录，可通过事项查询读取。`)
  return preview.length ? section(heading, preview.join('\n')) : ''
}

const oneLine = (value: string) => literal(value.replace(/\s+/g, ' ').trim())

function matterPage(matter: Matter): { sections: string[]; summary: string } {
  const entries = (matter.entries ?? []).map(entry => ({ entry, current: entry.versions[0] }))
    .sort((a, b) => b.current.at.localeCompare(a.current.at))
  const facts = entries.filter(({ entry }) => entry.type === 'fact')
  const decisions = entries.filter(({ entry }) => entry.type === 'decision')
  const pending = entries.filter(({ entry, current }) => entry.type === 'question' && current.resolution === undefined)
  const resolved = entries.filter(({ current }) => current.resolution !== undefined)
  const cite = (refs: MatterReference[]) => refs.slice(0, 4).map(sourceLabel).join('；')
  const line = ({ entry, current }: (typeof entries)[number]) => {
    const waiting = current.waitingFor && current.resolution === undefined ? `，等 ${oneLine(current.waitingFor)}` : ''
    const resolution = current.resolution ? ` → ${oneLine(current.resolution)}` : ''
    const original = entry.versions.length > 1 ? entry.versions.at(-1)?.sources[0] : undefined
    const opening = current.resolution && original ? `；提问依据 ${sourceLabel(original)}` : ''
    return `- ${oneLine(current.text)}${waiting}${resolution}  \n  ${cite(current.sources)}${opening}`
  }
  const history = entries.flatMap(({ entry }) => entry.versions.slice(1)).sort((a, b) => b.at.localeCompare(a.at))
  const summary = [matter.progress.slice(0, 90), matter.next && `下一步 ${matter.next.slice(0, 55)}`].filter(Boolean).join(' · ')
  return { summary, sections: [
    section('当前情况', oneLine(matter.progress)),
    matter.next && section('下一步', oneLine(matter.next)),
    matter.background && section('关注原因', oneLine(matter.background)),
    matterSection('事实', facts.map(line)),
    matterSection('决定', decisions.map(line)),
    matterSection('还在等什么', pending.map(line)),
    matterSection('已解决', resolved.map(line)),
    matterSection('变化记录', history.map(version => `- ${oneLine(version.text)}${version.resolution ? ` → ${oneLine(version.resolution)}` : ''}  \n  ${cite(version.sources)}`)),
    !entries.length && matterSection('来源', matter.sources.map(ref => `- ${sourceLabel(ref)} · ${oneLine(ref.content)}`)),
  ].filter((part): part is string => Boolean(part)) }
}

/** Reads and writes bounded, local Markdown notes for the main Session. */
export class ObsidianMemory {
  private readonly short: string
  private readonly long: string

  constructor(path: string, private readonly store: Pick<Store, 'tickets' | 'triggers' | 'read' | 'rememberTicketProgress'>) {
    if (read(join(path, '.superagent-memory-v1'))?.trim() !== 'SuperAgent Memory v1') {
      throw new Error('Use a dedicated Obsidian vault initialized for SuperAgent Memory')
    }
    const root = directory(realpathSync(path))
    if (!lstatSync(join(root, '.obsidian')).isDirectory()) throw new Error('SuperAgent Memory needs an Obsidian vault')
    this.short = directory(join(root, 'short-term'))
    this.long = directory(join(root, 'long-term', 'entries'))
    this.retireConversationNotes(join(this.short, 'conversations'))
    this.retireMatterNotes(this.short, /^当前事项(?:-\d+)?\.md$/)
    const items = join(this.short, 'items')
    if (lstatSync(items, { throwIfNoEntry: false })?.isDirectory()) {
      this.retireMatterNotes(directory(items), /^事项-[a-f0-9]{32}\.md$/)
      if (!readdirSync(items).length) rmdirSync(items)
    }
  }

  syncMatters(matters: readonly Matter[], archives: readonly ArchivedMatter[] = []): void {
    const root = directory(this.short)
    const folder = join(root, 'items')
    mkdirSync(folder, { mode: 0o700, recursive: true })
    directory(folder)
    const marker = CurrentMatterMarker
    this.syncMatterArchive(archives)
    const groups = { act: 'DSH 可以推进', wait: '等待变化', none: '用户或同事在推进' }
    const index: string[] = []
    const files = new Set<string>()
    for (const matter of matters) {
      const filename = `事项-${matter.id}.md`
      files.add(filename)
      const file = join(folder, filename)
      const previous = read(file)
      if (previous !== undefined && !previous.startsWith(marker)) continue
      const { sections, summary } = matterPage(matter)
      const status = matter.closed ? `**已结束** · ${sourceLabel(matter.closed)}` : `**状态** · ${groups[matter.action]}`
      const body = [marker, `# ${oneLine(matter.title)}`, status, ...sections].join('\n\n') + '\n'
      if (previous !== body) write(file, body)
      if (!matter.closed) index.push(`- [[items/${filename.slice(0, -3)}|${oneLine(matter.title.replace(/\|/g, ' '))}]] · ${oneLine(summary)}`)
    }
    const pages: string[][] = [[]]
    let bytes = 0
    for (const line of index) {
      const size = Buffer.byteLength(line) + 1
      if (bytes + size > MaxBytes - 1000) { pages.push([]); bytes = 0 }
      pages.at(-1)!.push(line)
      bytes += size
    }
    const pageName = (index: number) => index ? `当前事项-${index + 1}` : '当前事项'
    for (const [index, entries] of pages.entries()) {
      const name = pageName(index)
      const file = join(root, `${name}.md`)
      const previous = read(file)
      const links = [index > 0 && `[[${pageName(index - 1)}|上一页]]`,
        index + 1 < pages.length && `[[${pageName(index + 1)}|下一页]]`].filter(Boolean).join(' · ')
      const body = [marker, `# ${name}`, links, entries.join('\n')].filter(Boolean).join('\n\n') + '\n'
      if ((previous === undefined || previous.startsWith(marker)) && previous !== body) write(file, body)
    }
    const pageNames = new Set(pages.map((_, index) => `${pageName(index)}.md`))
    for (const file of readdirSync(root, { withFileTypes: true })) {
      if (!file.isFile() || !/^当前事项-\d+\.md$/.test(file.name) || pageNames.has(file.name)) continue
      const path = join(root, file.name)
      if (read(path)?.startsWith(marker)) rmSync(path)
    }
    for (const file of readdirSync(folder, { withFileTypes: true })) {
      if (!file.isFile() || !/^事项-[a-f0-9]{32}\.md$/.test(file.name) || files.has(file.name)) continue
      const path = join(folder, file.name)
      if (read(path)?.startsWith(marker)) rmSync(path)
    }
  }

  private syncMatterArchive(archives: readonly ArchivedMatter[]): void {
    if (!archives.length) return
    const folder = join(dirname(this.long), '事项结论')
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    directory(folder)
    const marker = '<!-- superagent:archived-matter -->'
    for (const item of archives) {
      const path = join(folder, `事项-${id.parse(item.id)}.md`)
      const previous = read(path)
      if (previous !== undefined && !previous.startsWith(marker)) throw new Error('Matter archive path is in use')
      const body = [marker, `# ${oneLine(item.title)}`, section('结论', oneLine(item.summary)),
        section('来源', item.sources.map(source => `- ${sourceLabel(source)}`).join('\n'))].join('\n\n') + '\n'
      if (body !== previous) write(path, body)
    }
  }

  /** Remove generated summaries while leaving hand-written notes and long-term memory in place. */
  private retireMatterNotes(folder: string, names: RegExp): void {
    const marker = Buffer.from(CurrentMatterMarker)
    for (const file of readdirSync(folder, { withFileTypes: true })) {
      if (!file.isFile() || !names.test(file.name)) continue
      const path = join(folder, file.name)
      const prefix = Buffer.alloc(marker.length)
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        if (readSync(fd, prefix) === marker.length && prefix.equals(marker)) rmSync(path)
      } finally { closeSync(fd) }
    }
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

  private requireTicket(ticketId: string) {
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket) throw new Error('Unknown ticket')
    return ticket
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
