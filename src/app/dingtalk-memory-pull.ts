/** Scheduled readback of DingTalk messages for short-term memory. */
import { ignoredRooms } from './dingtalk-origin.ts'
import { isOwnNotice } from './dingtalk-notify.ts'
import { z } from 'zod'
import { key } from '../core/index.ts'
import { family } from '../kv.ts'
import { readPilotJson, type PilotCommand } from '../infra/pilot-cli.ts'
import type { DingTalkCli } from '../sources/dingtalk-listener.ts'
import { PollAgain, type Effects } from './effects.ts'
import type { Store } from './store.ts'
import { memorySignal } from './dingtalk-memory-signal.ts'

const memoryPull = 'dingtalk-memory-pull'
const minute = 60_000
const interval = 5 * minute
const catchupWindow = 30 * minute
const hour = 60 * minute
const day = 24 * hour

export function beijingPollingWindow(time: number) {
  const midnight = Math.floor((time + 8 * hour) / day) * day - 8 * hour
  const start = midnight + 9 * hour
  const end = midnight + 21 * hour
  return { start, end, next: time < start ? start : start + day }
}

const cursorForProfile = family<number>('dingtalk-memory-pull:')
const nativeId = z.string().regex(/^[\w:@.+=/-]{1,160}$/)
const message = z.object({
  openMessageId: nativeId,
  openConversationId: nativeId,
  senderOpenDingTalkId: nativeId,
  createTime: z.union([z.string(), z.number()]),
  content: z.string().trim().min(1),
  replyToMessageId: nativeId.optional().catch(undefined),
})
const response = z.object({
  success: z.literal(true),
  paging: z.object({ hasMore: z.boolean(), truncated: z.boolean() }),
  result: z.object({ conversationMessagesList: z.array(z.object({
    openConversationId: nativeId, singleChat: z.boolean(), messages: z.array(z.unknown()),
  })) }),
})

function dateOf(value: string | number): number {
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value
  // DWS also emits the organization's local timestamps without an offset.
  return Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? value.replace(' ', 'T') + '+08:00' : value)
}

export function dingTalkMemoryPull({ store, effects, config, command, signal, enabled, retain, observe, conversationNames, now = Date.now }: {
  store: Store; effects: Effects; config: DingTalkCli; command: PilotCommand; signal: AbortSignal
  enabled: () => boolean; now?: () => number
  conversationNames?: () => Promise<Map<string, string>>
  observe?: (value: unknown, from: number, to: number) => void
  retain?: (conversationId: string, direct: boolean, text: string) => boolean
}) {
  const cursorKey = cursorForProfile(key(config.profile))
  effects.handle(memoryPull, async () => {
    const deferOutsideHours = (time: number) => {
      const schedule = beijingPollingWindow(time)
      if (time < schedule.start || time >= schedule.end) {
        throw new PollAgain('DingTalk memory polling resumes at 09:00 Beijing time', schedule.next - time)
      }
      return schedule
    }
    const current = now()
    const schedule = deferOutsideHours(current)
    const through = Math.max(schedule.start, store.get(cursorKey) ?? current - interval)
    let start = Math.max(schedule.start, Math.min(through - 30_000, current - 1000))
    let end = Math.min(current, through + catchupWindow)
    if (end <= start) throw new PollAgain('Waiting for the next DingTalk memory window', 1000)
    const iso = (time: number) => new Date(time).toISOString()
    let batch
    for (;;) {
      deferOutsideHours(now())
      batch = response.parse(readPilotJson(await command(config.cli, [
        'chat', 'message', 'list-all', '--start', iso(start), '--end', iso(end),
        '--page-all', '--max-items', '120', '--profile', config.profile, '--format', 'json',
      ], { signal }), 'DWS memory readback'))
      if (!batch.paging.hasMore && !batch.paging.truncated) break
      if (end - start < 4000) throw new Error('DingTalk memory window is incomplete; retaining the previous cursor')
      const midpoint = start + Math.floor((end - start) / 2)
      if (midpoint <= through && start < through && end > through) start = through
      else end = midpoint
    }
    if (!enabled() || signal.aborted) throw new PollAgain('DingTalk memory pull is paused', interval)
    observe?.(batch, start, end)
    const ignored = await ignoredRooms(store, conversationNames,
      batch.result.conversationMessagesList.filter(c => !c.singleChat).map(c => c.openConversationId))
    if (!enabled() || signal.aborted) throw new PollAgain('DingTalk memory pull is paused', interval)
    store.atomic(() => {
      const insert = store.db.prepare('INSERT OR IGNORE INTO dingtalk_memory_pull (id, conversation, at, value) VALUES (?, ?, ?, ?)')
      const prune = store.db.prepare(`DELETE FROM dingtalk_memory_pull WHERE conversation = ? AND id NOT IN
        (SELECT id FROM dingtalk_memory_pull WHERE conversation = ? ORDER BY at DESC, id DESC LIMIT 20)`)
      for (const conversation of batch.result.conversationMessagesList) {
        const id = conversation.openConversationId
        if (!conversation.singleChat && ignored.has(id)) continue
        let changed = false
        for (const value of conversation.messages) {
          const item = message.safeParse(value).data
          // SuperAgent's own notices in the self-chat are never evidence of progress.
          if (!item || item.openConversationId !== id || isOwnNotice(item.content)
            || !(memorySignal(item.content) || retain?.(id, conversation.singleChat, item.content))) continue
          const timestamp = dateOf(item.createTime)
          if (!Number.isFinite(timestamp) || timestamp < start || timestamp >= end) continue
          const at = iso(timestamp)
          const messageId = key('dingtalk', id, item.openMessageId)
          const record = { id: messageId, at, text: item.content.slice(0, 600), truncated: item.content.length > 600,
            meta: { conversationId: id, messageId: item.openMessageId, senderId: item.senderOpenDingTalkId, threadRootId: item.openMessageId,
              ...(item.replyToMessageId && item.replyToMessageId !== item.openMessageId ? { quotedMessageId: item.replyToMessageId } : {}) },
            kind: conversation.singleChat ? 'direct' : 'group' }
          if (!insert.run(messageId, id, at, JSON.stringify(record)).changes) continue
          changed = true
        }
        if (changed) prune.run(id, id)
      }
      if (end > through || store.get(cursorKey) === undefined) store.set(cursorKey, end)
    })
    const completedAt = now()
    const close = deferOutsideHours(completedAt).end
    throw new PollAgain('DingTalk memory checked', Math.min(interval, close - completedAt))
  }, { limit: () => enabled() ? 1 : 0 })
  const time = now()
  const schedule = beijingPollingWindow(time)
  if (!effects.pending(memoryPull, memoryPull) || time < schedule.start || time >= schedule.end) {
    effects.enqueue(memoryPull, memoryPull, {})
  }
}
