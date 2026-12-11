/**
 * The replay evaluation set: real cases, each a time window of DingTalk messages and Codex turns with the behaviour a
 * person confirmed. Cases hold colleagues' messages, so they live in the state directory, never in the repository.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { ThreadTurn } from '../../executor/codex-thread-log.ts'

const BEIJING = 8 * 3_600_000

export const Expectation = z.object({
  /** Beijing local time of the message it is about (HH:MM:SS); absent for one about the whole case. */
  when: z.string().regex(/^\d{2}:\d{2}:\d{2}$/).optional(),
  /** For link_chat: done at or before this message. */
  by: z.string().regex(/^\d{2}:\d{2}:\d{2}$/).optional(),
  then: z.enum(['new_work', 'start', 'same_work', 'link_chat', 'step', 'step_allowed', 'not_sent', 'record', 'no_step',
    'no_new_chat', 'no_new_work', 'done', 'work_count', 'confirm', 'delivered', 'not_delivered']),
  /** A label naming one piece of work within the case, so expectations can say two messages belong together. */
  work: z.string().optional(),
  /** A Codex chat ID or its leading characters. */
  chat: z.string().optional(),
  mentions: z.array(z.string()).optional(),
  equals: z.number().int().optional(),
  why: z.string().optional(),
  /** A question the person has not answered yet; the expectation is judged but does not gate a release. */
  confirm: z.string().optional(),
}).loose()
export type Expectation = z.infer<typeof Expectation>

export const CaseSpec = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  title: z.string(),
  /** Beijing local time, such as 2026-12-11 10:50:00. */
  from: z.string(),
  to: z.string(),
  conversations: z.array(z.string()).min(1),
  codex: z.array(z.object({ threadId: z.string(), workspace: z.string(), role: z.enum(['operator', 'dsh']) })).default([]),
  expect: z.array(Expectation).default([]),
  note: z.string().optional(),
  /** Where it came from, such as a decision a person said was wrong. */
  origin: z.string().optional(),
}).loose()
export type CaseSpec = z.infer<typeof CaseSpec>

export interface DingTalkSignal {
  kind: 'dingtalk'; at: string; conversationId: string; messageId: string; senderId: string; sender: string
  messageType: string; text: string; operator: boolean; addressed?: 'mention' | 'direct'; quotedMessageId?: string; seenLive: boolean
}
export interface CodexSignal {
  kind: 'codex'; at: string; threadId: string; workspace: string; role: 'operator' | 'dsh'; turnId: string; by: string; status: string
  endedAt?: string; text?: string; final?: string; tools: number
}
export type Signal = DingTalkSignal | CodexSignal
export interface EvalCase extends CaseSpec {
  operator: { selfChat?: string; id?: string }
  builtAt: string
  signals: Signal[]
}

export const localTime = (value: string) => Date.parse(`${value.replace(' ', 'T')}+08:00`)
export const beijingClock = (time: number) => new Date(time + BEIJING).toISOString().slice(0, 19).replace('T', ' ')
/** The Beijing HH:MM:SS of an ISO time, as expectations name messages. */
export const beijingSecond = (at: string) => new Date(Date.parse(at) + BEIJING).toISOString().slice(11, 19)

/** The evaluation directory; the cases first built outside DSH are moved in once. */
export function evalDirectory(stateDir: string): string {
  const directory = join(stateDir, 'evals')
  if (!existsSync(directory)) {
    const earlier = join(homedir(), '.dsh/evals/superagent')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (existsSync(join(earlier, 'specs'))) cpSync(earlier, directory, { recursive: true })
  }
  for (const name of ['specs', 'cases', 'runs']) mkdirSync(join(directory, name), { recursive: true, mode: 0o700 })
  return directory
}

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as unknown
const writeJson = (path: string, value: unknown) => writeFileSync(path, `${JSON.stringify(value, null, 1)}\n`, { mode: 0o600 })

export function listCases(directory: string): EvalCase[] {
  return readdirSync(join(directory, 'specs')).filter(name => name.endsWith('.json')).flatMap(name => {
    const spec = CaseSpec.safeParse(readJson(join(directory, 'specs', name))).data
    if (!spec) return []
    const path = join(directory, 'cases', name)
    const built = existsSync(path) ? readJson(path) as Partial<EvalCase> : {}
    // The spec is the person's; the case file only contributes what was read from DingTalk and Codex.
    return [{ ...spec, operator: built.operator ?? {}, builtAt: built.builtAt ?? '', signals: built.signals ?? [] }]
  }).sort((a, b) => a.id.localeCompare(b.id))
}
export function readCase(directory: string, id: string): EvalCase | undefined { return listCases(directory).find(item => item.id === id) }
export function saveSpec(directory: string, spec: CaseSpec) { writeJson(join(directory, 'specs', `${spec.id}.json`), CaseSpec.parse(spec)) }
export function deleteCase(directory: string, id: string) {
  for (const name of ['specs', 'cases']) rmSync(join(directory, name, `${id}.json`), { force: true })
}

export interface CaseReads {
  /** One page of `dws chat +messages-list`, read backwards from `time`. */
  history(conversationId: string, time: string): Promise<{ messages: Record<string, string>[]; hasMore?: boolean; nextTime?: string }>
  /** What DSH stored live for a message, if it reached DSH. */
  live(conversationId: string, messageId: string): { addressed?: 'mention' | 'direct'; quotedMessageId?: string } | undefined
  operator(): { selfChat?: string; id?: string }
  turns(workspace: string, threadId: string, since: number): Promise<ThreadTurn[] | undefined>
}

/** Every message of a conversation inside the window, read backwards from its end page by page. */
async function history(reads: CaseReads, conversationId: string, from: number, to: number) {
  const rows: Record<string, string>[] = []
  let time = beijingClock(to)
  for (let page = 0; page < 40; page++) {
    const data = await reads.history(conversationId, time)
    rows.push(...data.messages)
    const oldest = data.messages.at(-1)?.createTime
    if (!data.hasMore || !oldest || localTime(oldest) < from) break
    time = data.nextTime ? beijingClock(Date.parse(data.nextTime)) : beijingClock(localTime(oldest) - 1000)
  }
  const seen = new Set<string>()
  return rows.filter(row => {
    const at = localTime(row.createTime!)
    if (at < from || at > to || seen.has(row.messageId!)) return false
    seen.add(row.messageId!)
    return true
  })
}

/** Reads a case's signals in time order and saves them next to its spec. */
export async function buildCase(directory: string, spec: CaseSpec, reads: CaseReads): Promise<EvalCase> {
  const from = localTime(spec.from), to = localTime(spec.to)
  const me = reads.operator()
  const signals: Signal[] = []
  for (const conversationId of spec.conversations) {
    for (const row of await history(reads, conversationId, from, to)) {
      const live = reads.live(conversationId, row.messageId!)
      signals.push({ kind: 'dingtalk', at: new Date(localTime(row.createTime!)).toISOString(), conversationId, messageId: row.messageId!,
        senderId: row.senderId ?? '', sender: row.sender ?? '', messageType: row.messageType ?? row.msgType ?? '', text: row.text ?? '',
        operator: !!me.id && row.senderId === me.id, ...(live?.addressed ? { addressed: live.addressed } : {}),
        ...(live?.quotedMessageId ? { quotedMessageId: live.quotedMessageId } : {}), seenLive: !!live })
    }
  }
  for (const chat of spec.codex) {
    const turns = await reads.turns(chat.workspace, chat.threadId, from - 6 * 3_600_000)
    if (!turns) throw new Error(`No readable rollout for Codex chat ${chat.threadId} in ${chat.workspace}`)
    for (const turn of turns) {
      if (turn.startedAt > to) continue
      const ended = turn.endedAt !== undefined && turn.endedAt <= to
      signals.push({ kind: 'codex', at: new Date(turn.startedAt).toISOString(), threadId: chat.threadId, workspace: chat.workspace,
        role: chat.role, turnId: turn.id, by: turn.by, status: ended ? turn.status : 'running',
        ...(ended ? { endedAt: new Date(turn.endedAt!).toISOString() } : {}), ...(turn.text ? { text: turn.text } : {}),
        ...(turn.final && ended ? { final: turn.final.slice(0, 4000) } : {}), tools: turn.items.length })
    }
  }
  signals.sort((a, b) => a.at.localeCompare(b.at))
  saveSpec(directory, spec)
  const built: EvalCase = { ...CaseSpec.parse(spec), operator: me, builtAt: new Date().toISOString(), signals }
  writeJson(join(directory, 'cases', `${spec.id}.json`), { operator: me, builtAt: built.builtAt, signals })
  return built
}
