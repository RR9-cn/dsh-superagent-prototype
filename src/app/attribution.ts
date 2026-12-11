/**
 * Attribution: which open piece of work a new DingTalk message belongs to, found from deterministic links before any model
 * judges it. A piece of work is an open Codex ticket or an open matter, with the conversations, messages and Codex chats
 * that already belong to it. The links, in order: the message quotes one of its messages; its conversation holds exactly
 * one open piece of work; the operator pasted a reply of one of its Codex chats; or a name, link or number in the message
 * also appears in its messages or its Codex chat. A message that no link places is left to the intake judgment.
 */
import { key, ticketStage, type Ticket, type Trigger } from '../core/index.ts'
import { family } from '../kv.ts'
import { dingTalkMeta } from '../sources/dingtalk.ts'
import type { ThreadTurn } from '../executor/codex-thread-log.ts'
import { conversationFollowup, plain } from './conversation-followup.ts'
import { operatorChat } from './dingtalk-notify.ts'
import { MatterMemory, type Matter } from './matter-memory.ts'
import type { Store } from './store.ts'

/** Matters not updated for this long no longer attract messages. */
const ACTIVE_MS = 3 * 24 * 3_600_000
const BOUND = "SELECT json_extract(value, '$.threadId') AS thread FROM codex_ticket_binding WHERE ticket = ?"

export type Via = 'quote' | 'conversation' | 'pasted' | 'token' | 'judgment'
export interface Work {
  kind: 'ticket' | 'matter'
  id: string
  title: string
  /** For a matter started as a ticket, and for a ticket, the ticket it is. */
  ticketId?: string
  conversations: string[]
  messages: string[]
  chats: string[]
  updatedAt: string
  next?: string
}
export interface Attribution { workId: string; kind: Work['kind']; ticketId?: string; via: Via; at: string; chat?: string; detail?: string }
/** A message's attribution, by its Trigger ID. */
export const attribution = family<Attribution>('attribution:')
/** Codex chats a piece of work picked up from attribution, by work ID. */
export const workChats = family<{ threadId: string; workspace: string; by: string; at: string }[]>('work-chats:')

/** Recent Codex chats in authorized workspaces, with their latest turns, as attribution reads them. */
export interface RecentChat { threadId: string; workspace: string; title: string; turns: readonly ThreadTurn[] }

/** Names, links and numbers that identify a thing on both sides: pipeline names, URL paths, IDs and long numbers. */
export function tokens(text: string): string[] {
  const found = new Set<string>()
  for (const match of text.matchAll(/https?:\/\/[^\s)>\]」"']+/g)) {
    const url = match[0].replace(/[.,;，。]+$/, '')
    found.add(url.replace(/^https?:\/\//, '').replace(/\?.*$/, ''))
  }
  for (const match of text.matchAll(/\b[a-z][a-z0-9]*(?:-[a-z0-9]+){1,}\b/gi)) if (match[0].length >= 8) found.add(match[0].toLowerCase())
  for (const match of text.matchAll(/\b[A-Z]{0,4}\d{6,}\b/g)) found.add(match[0])
  for (const match of text.matchAll(/\b[0-9a-f]{24,}\b/gi)) found.add(match[0].toLowerCase())
  return [...found]
}

/** Every open piece of work with what already belongs to it. */
export function openWorks(store: Store, now = Date.now()): Work[] {
  const memory = new MatterMemory(store)
  const since = new Date(now - ACTIVE_MS).toISOString()
  const bound = store.db.prepare(BOUND)
  const attributed = store.db.prepare(`SELECT substr(key, length('attribution:') + 1) AS trigger FROM kv
    WHERE key GLOB 'attribution:*' AND value ->> '$.workId' = ?`)
  const linked = (id: string) => (attributed.all(id) as { trigger: string }[]).flatMap(row => {
    const meta = dingTalkMeta(store.triggers.get(row.trigger)?.meta)
    return meta ? [meta] : []
  })
  const picked = (id: string) => (store.get(workChats(id)) ?? []).map(chat => chat.threadId)
  const tickets = store.tickets.open().filter(ticket => ticket.executionTarget === 'codex').map((ticket: Ticket): Work => {
    const own = [ticket.origin.triggerId, ...ticket.origin.triggerIds, ...ticket.inputs.flatMap(input => input.kind === 'trigger' ? [input.triggerId] : [])]
      .flatMap(id => (meta => meta ? [meta] : [])(dingTalkMeta(store.triggers.get(id)?.meta)))
    const metas = [...own, ...linked(ticket.id)]
    const thread = (bound.get(ticket.id) as { thread?: unknown } | undefined)?.thread
    return { kind: 'ticket', id: ticket.id, ticketId: ticket.id, title: ticket.title, updatedAt: ticket.updatedAt,
      conversations: [...new Set(metas.map(meta => meta.conversationId))], messages: [...new Set(metas.map(meta => meta.messageId))],
      chats: [...new Set([...typeof thread === 'string' ? [thread] : [], ...picked(ticket.id)])], next: ticketStage(ticket).stage }
  })
  const matters = memory.list().filter(matter => !matter.ticketId && !matter.dismissed && matter.action !== 'none' && matter.at >= since)
    .map((matter: Matter): Work => {
      const dingtalk = matter.sources.filter(source => source.source === 'DingTalk')
      const followed = [...new Set(dingtalk.map(source => source.group))].flatMap(group => (record => record?.chat ? [record.chat.threadId] : [])(store.get(conversationFollowup(group))))
      const extra = linked(matter.id)
      return { kind: 'matter', id: matter.id, title: matter.title, updatedAt: matter.at, next: matter.next,
        conversations: [...new Set([...dingtalk.map(source => source.group), ...extra.map(meta => meta.conversationId)])],
        messages: [...new Set([...dingtalk.map(source => source.reference), ...extra.map(meta => meta.messageId)])],
        chats: [...new Set([...followed, ...picked(matter.id)])] }
    })
  return [...tickets, ...matters].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export interface AttributionResult {
  /** The work the links place the message in, if they place it in exactly one. */
  work?: Work
  via?: Via
  detail?: string
  /** A Codex chat the message ties to that its work does not hold yet. */
  chat?: RecentChat
  /** Other open work the message could belong to, newest first, for the judgment to choose from. */
  candidates: Work[]
}

/** Finds a message's work from deterministic links. Nothing is recorded; see `recordAttribution`. */
export function attribute(store: Store, trigger: Trigger, chats: readonly RecentChat[], now = Date.now()): AttributionResult {
  const meta = dingTalkMeta(trigger.meta)
  if (!meta) return { candidates: [] }
  const { selfChat, operator } = operatorChat(store)
  const works = openWorks(store, now)
  const here = works.filter(work => work.conversations.includes(meta.conversationId))
  const done = (work: Work, via: Via, detail: string, chat?: RecentChat): AttributionResult =>
    ({ work, via, detail, ...(chat && !work.chats.includes(chat.threadId) ? { chat } : {}), candidates: works.filter(item => item !== work).slice(0, 5) })
  // A reply to one of its messages.
  const quoted = meta.quotedMessageId ?? meta.replyToMessageId
  const byQuote = quoted ? works.find(work => work.messages.includes(quoted) && work.conversations.includes(meta.conversationId)) : undefined
  if (byQuote) return done(byQuote, 'quote', '引用了这件事里的消息')
  // Text the operator carried over from a Codex chat.
  const body = plain(trigger.text)
  const pasted = trigger.actor.id === operator && body.length >= 24
    ? chats.find(chat => chat.turns.some(turn => turn.final && plain(turn.final).includes(body.slice(0, 40)))) : undefined
  if (pasted) {
    const holder = works.find(work => work.chats.includes(pasted.threadId)) ?? (here.length === 1 ? here[0] : undefined)
    if (holder) return done(holder, 'pasted', `贴的是 Codex 会话「${pasted.title}」的回复`, pasted)
  }
  // Exactly one open piece of work in this conversation; the operator's self-chat holds many unrelated requests.
  if (here.length === 1 && meta.conversationId !== selfChat) return done(here[0]!, 'conversation', '同一个会话里只有这一件开着的事')
  // A name, link or number it shares with a piece of work or its Codex chat.
  const own = tokens(trigger.text)
  if (own.length) {
    const textOf = (work: Work) => work.conversations.flatMap(conversation => work.messages
      .flatMap(id => (found => found ? [found.text] : [])(store.triggers.get(key('dingtalk', conversation, id))))).join('\n')
    for (const work of here.length ? here : works) {
      const shared = own.find(token => tokens(`${work.title}\n${textOf(work)}`).includes(token))
      if (shared) return done(work, 'token', `都提到 ${shared}`)
    }
    for (const chat of chats) {
      const text = chat.turns.slice(-12).flatMap(turn => [turn.text ?? '', turn.final ?? '']).join('\n')
      const shared = own.find(token => text.includes(token))
      if (!shared) continue
      const holder = works.find(work => work.chats.includes(chat.threadId))
      if (holder) return done(holder, 'token', `Codex 会话「${chat.title}」里也提到 ${shared}`, chat)
      return { chat, detail: `Codex 会话「${chat.title}」里也提到 ${shared}`, candidates: (here.length ? here : works).slice(0, 5) }
    }
  }
  return { candidates: (here.length ? here : works).slice(0, 5) }
}

/** Records that a message belongs to a piece of work, and the Codex chat it tied to that work, if any. */
export function recordAttribution(store: Pick<Store, 'get' | 'set'>, trigger: Trigger, result: AttributionResult, at: string): Attribution | undefined {
  const { work, via } = result
  if (!work || !via) return undefined
  const record: Attribution = { workId: work.id, kind: work.kind, ...(work.ticketId ? { ticketId: work.ticketId } : {}), via, at,
    ...(result.chat ? { chat: result.chat.threadId } : {}), ...(result.detail ? { detail: result.detail } : {}) }
  store.set(attribution(trigger.id), record)
  if (result.chat) {
    const chats = store.get(workChats(work.id)) ?? []
    if (!chats.some(chat => chat.threadId === result.chat!.threadId)) {
      store.set(workChats(work.id), [...chats, { threadId: result.chat.threadId, workspace: result.chat.workspace, by: via, at }])
    }
  }
  return record
}

/** What the intake card says about where a message belongs. */
export function attributionCard(result: AttributionResult, chats: readonly RecentChat[]) {
  const card = (work: Work) => ({ work_id: work.id, kind: work.kind, title: work.title, ...(work.ticketId ? { ticket_id: work.ticketId } : {}),
    updated_at: work.updatedAt, ...(work.next ? { next: work.next } : {}), codex_chats: work.chats })
  return {
    belongs_to: result.work ? { ...card(result.work), via: result.via, why: result.detail } : null,
    other_open_work: result.candidates.map(card),
    recent_codex_chats: chats.slice(0, 8).map(chat => ({ codex_thread_id: chat.threadId, title: chat.title, workspace: chat.workspace,
      last: (turn => turn ? { by: turn.by, at: new Date(turn.startedAt).toISOString(), status: turn.status,
        ...(turn.text ? { asked: turn.text.slice(0, 200) } : {}), ...(turn.final ? { replied: turn.final.slice(0, 300) } : {}) } : null)(chat.turns.at(-1)),
      ...(result.chat?.threadId === chat.threadId ? { tied_to_this_message: result.detail } : {}) })),
  }
}
