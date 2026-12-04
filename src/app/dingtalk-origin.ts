/** Resolve human-readable DingTalk provenance for ticket details without changing stored triggers. */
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

export function dingTalkOriginLabels(command: PilotCommand, config: DingTalkCli) {
  let conversationCache: { expires: number; names: Map<string, string> } | undefined
  let pendingConversations: Promise<Map<string, string>> | undefined
  const senderCache = new Map<string, string>()
  const signal = new AbortController().signal
  const run = async (args: string[]) => readPilotJson(await command(config.cli,
    ['chat', ...args, '--profile', config.profile, '--format', 'json'], { signal, timeoutMs: 8_000 }), 'DWS ticket origin')
  const names = async () => {
    if (conversationCache && conversationCache.expires > Date.now()) return conversationCache.names
    pendingConversations ??= run(['+conversation-list', '--page-all']).then(value => {
      const rows = conversations.parse(value)
      const names = new Map(rows.conversations.map(row => [row.openConversationId, row.conversationName]))
      conversationCache = { expires: Date.now() + 5 * 60_000, names }
      return names
    }).finally(() => { pendingConversations = undefined })
    return pendingConversations
  }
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
