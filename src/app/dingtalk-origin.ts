import { KV } from '../kv.ts'
import type { Store } from './store.ts'
import { z } from 'zod'
import { readPilotJson, type PilotCommand } from '../infra/pilot-cli.ts'
import type { DingTalkCli } from '../sources/dingtalk-listener.ts'

const id = z.string().min(1).max(160)
const conversations = z.object({ complete: z.literal(true), conversations: z.array(z.object({
  openConversationId: id, conversationName: z.string(),
})) })
const messages = z.object({ messages: z.array(z.object({
  conversationId: id, messageId: id, senderId: id, sender: z.string().nullish(),
})) })
export interface DingTalkOrigin { conversationId: string; messageId: string; senderId: string }
export interface DingTalkOriginLabels { conversationName?: string; senderName?: string }

export function dingTalkConversationNames(command: PilotCommand, config: DingTalkCli, signal = new AbortController().signal) {
  let conversationCache: { expires: number; names: Map<string, string> } | undefined
  let pendingConversations: Promise<Map<string, string>> | undefined
  return async () => {
    if (conversationCache && conversationCache.expires > Date.now()) return conversationCache.names
    pendingConversations ??= command(config.cli,
      ['chat', '+conversation-list', '--page-all', '--profile', config.profile, '--format', 'json'],
      { signal, timeoutMs: 8_000 }).then(result => {
      const rows = conversations.parse(readPilotJson(result, 'DWS conversations'))
      const names = new Map(rows.conversations.map(row => [row.openConversationId, row.conversationName.trim()]))
      conversationCache = { expires: Date.now() + 5 * 60_000, names }
      return names
    }).catch(() => {
      // An incomplete directory cannot establish a match. Back off even during catch-up.
      const names = new Map<string, string>()
      conversationCache = { expires: Date.now() + 60_000, names }
      return names
    }).finally(() => { pendingConversations = undefined })
    return pendingConversations
  }
}

// Only automatic consumers use this list. Callers must separately confirm group type.
export async function ignoredRooms(store: Store, lookup: ReturnType<typeof dingTalkConversationNames> | undefined, rooms: string[]) {
  if (!lookup || !rooms.length || !store.get(KV.subscription.ignoredDingTalkGroups)?.length) return new Set<string>()
  const names = await lookup()
  const excluded = new Set(store.get(KV.subscription.ignoredDingTalkGroups))
  return new Set(rooms.filter(room => excluded.has(names.get(room) ?? '')))
}

export function dingTalkOriginLabels(command: PilotCommand, config: DingTalkCli, names = dingTalkConversationNames(command, config)) {
  const senderCache = new Map<string, string>()
  const signal = new AbortController().signal
  const run = async (args: string[]) => readPilotJson(await command(config.cli,
    ['chat', ...args, '--profile', config.profile, '--format', 'json'], { signal, timeoutMs: 8_000 }), 'DWS ticket origin')
  return async (origin: DingTalkOrigin): Promise<DingTalkOriginLabels> => {
    if (!id.safeParse(origin.conversationId).success || !id.safeParse(origin.messageId).success
      || !id.safeParse(origin.senderId).success) return {}
    const senderKey = `${origin.conversationId}\u0000${origin.messageId}\u0000${origin.senderId}`
    const [conversation, sender] = await Promise.allSettled([
      names(),
      senderCache.has(senderKey) ? Promise.resolve(senderCache.get(senderKey))
        : run(['+messages-mget', '--msg-ids', origin.messageId, '--no-reactions']).then(value => {
          const row = messages.parse(value).messages.find(row => row.conversationId === origin.conversationId
            && row.messageId === origin.messageId && row.senderId === origin.senderId)
          if (row?.sender?.trim()) senderCache.set(senderKey, row.sender.trim())
          return row?.sender?.trim()
        }),
    ])
    return {
      ...(conversation.status === 'fulfilled' && conversation.value.get(origin.conversationId)
        ? { conversationName: conversation.value.get(origin.conversationId) } : {}),
      ...(sender.status === 'fulfilled' && sender.value ? { senderName: sender.value } : {}),
    }
  }
}

/** Per-profile sender labels for the message stream. Detail views still verify exact origins. */
export function messageSenders(command: PilotCommand, config: DingTalkCli, signal: AbortSignal) {
  const cache = new Map<string, { name?: string; expires: number }>()
  let busy = false
  async function fill(batch: DingTalkOrigin[]) {
    const found = new Map<string, string>()
    try {
      const ids = [...new Set(batch.map(o => o.messageId))]
      const result = await command(config.cli, ['chat', '+messages-mget', '--msg-ids', ids.join(','), '--no-reactions',
        '--profile', config.profile, '--format', 'json'], { signal, timeoutMs: 8000 })
      for (const row of messages.parse(readPilotJson(result, 'DWS message senders')).messages) {
        if (row.sender?.trim() && batch.some(o => o.senderId === row.senderId && o.messageId === row.messageId
          && o.conversationId === row.conversationId)) found.set(row.senderId, row.sender.trim())
      }
    } catch {
      // Names are optional. Back off on failures rather than retrying on every panel poll.
    } finally {
      for (const { senderId } of batch) {
        const name = found.get(senderId)
        const previous = cache.get(senderId)?.name
        cache.delete(senderId)
        cache.set(senderId, { name: name ?? previous, expires: Date.now() + (name ? 30 * 60_000 : 60_000) })
      }
      while (cache.size > 2000) cache.delete(cache.keys().next().value!)
      busy = false
    }
  }
  return (origins: DingTalkOrigin[]) => {
    const names = new Map<string, string>()
    const missing = new Map<string, DingTalkOrigin>()
    const now = Date.now()
    for (const origin of origins) {
      const entry = cache.get(origin.senderId)
      if (entry?.name) names.set(origin.senderId, entry.name)
      if (entry && entry.expires > now || missing.size >= 50 || missing.has(origin.senderId)) continue
      if (id.safeParse(origin.senderId).success && id.safeParse(origin.conversationId).success &&
          /^[\w:@.+=/-]{1,160}$/.test(origin.messageId)) missing.set(origin.senderId, origin)
    }
    if (!busy && missing.size && !signal.aborted) {
      busy = true
      void fill([...missing.values()])
    }
    return { names, pending: busy && missing.size > 0 }
  }
}
