/** Normalizes messages from the authenticated DingTalk pilot transport or its local replay. */
import { z } from 'zod'
import { key, type OutboundMessage, type ReceiveResult, type Trigger } from '../core/index.ts'
import type { SourceKind } from './kind.ts'

export const DINGTALK = 'dingtalk'
const nativeId = z.string().regex(/^[\w:@.+=/-]{1,160}$/)
const time = z.iso.datetime({ offset: true })
export const dingTalkPilotScope = z.object({ conversationId: nativeId.optional() })
export type DingTalkPilotScope = z.infer<typeof dingTalkPilotScope>

const messageSchema = z.object({
  conversationId: nativeId,
  messageId: nativeId,
  senderId: nativeId,
  human: z.literal(true),
  at: time,
  addressed: z.enum(['mention', 'direct']).optional(),
  text: z.string().trim().min(1).max(4000),
  replyToMessageId: nativeId.optional(),
})
export type DingTalkMessage = z.infer<typeof messageSchema>

const metaSchema = z.object({
  conversationId: nativeId,
  senderId: nativeId,
  messageId: nativeId,
  replyToMessageId: nativeId.optional(),
  threadRootId: nativeId,
  quotedMessageId: nativeId.optional(),
})
export type DingTalkMeta = z.infer<typeof metaSchema>

const messageKey = (conversation: string, message: string) => key(DINGTALK, conversation, message)
const issueKey = (meta: DingTalkMeta) => key(DINGTALK, 'conversation-thread-v2', meta.conversationId, meta.threadRootId)
function sameScope(pilot: DingTalkPilotScope, conversationId: string): boolean {
  return !pilot.conversationId || pilot.conversationId === conversationId
}

export function dingTalkMeta(meta: unknown): DingTalkMeta | undefined { return metaSchema.safeParse(meta).data }
export function pilotTrigger(trigger: Trigger, pilot: DingTalkPilotScope): DingTalkMeta | undefined {
  const meta = dingTalkMeta(trigger.meta)
  const channel = trigger.channel
  if (!meta || trigger.source !== DINGTALK || trigger.actor.source !== DINGTALK || !trigger.human || trigger.actor.id !== meta.senderId
    || !sameScope(pilot, meta.conversationId) || trigger.id !== messageKey(meta.conversationId, meta.messageId)
    || channel?.source !== DINGTALK || channel.address.conversationId !== meta.conversationId || channel.address.messageId !== meta.messageId
    || trigger.threads.length !== 1 || trigger.threads[0]?.source !== DINGTALK || trigger.threads[0]?.id !== issueKey(meta)) return undefined
  return meta
}

/** Recognize standalone, affirmative close commands from validated DingTalk messages. */
export function dingTalkRequesterConfirmation(trigger: Trigger): boolean {
  if (!pilotTrigger(trigger, {})) return false
  const message = trigger.text.normalize('NFKC').trim().replace(/[。.!]+$/u, '').trim()
  const chinese = message.replace(/\s/g, '')
  const explicit = /^(?:(?:我|本人)?(?:已经|已)?确认了?[,，:：]?)?(?:本工单|这单|该工单)?(?:正式成功|生产验收通过|线上验收通过|验收通过|可以算成功|可以结案|成功)(?:了)?(?:[,，](?:请|可以)?(?:直接)?结案)?$/
  return /^(?:请|麻烦)?(?:把|将)?(?:本|这个|该|这张)?工单(?:标记|改|设)(?:成|为)(?:成功|已完成|完成)了?$/.test(chinese)
    || /^(?:现在|这单|这个工单|本工单)?(?:请|可以|麻烦)?(?:直接)?(?:结案|完结)(?:吧|了)?$/.test(chinese)
    || /^(?:请|麻烦)(?:把|将)(?:本|这张|该|这个)?工单(?:结案|完结)$/.test(chinese)
    || /^(?:可以)(?:改成|算)(?:成功|完成)了?$/.test(chinese)
    || (explicit.test(chinese) && !/^成功了?$/.test(chinese))
    || /^(?:I confirm (?:this ticket is complete|the task succeeded)|(?:please )?close (?:this|the) ticket|(?:production )?acceptance passed)$/i.test(message)
}

export type DingTalkIntakeResult = ReceiveResult
  | { manual: 'invalid_message' | 'outside_pilot' | 'collection_unavailable' }
export interface DingTalkIntake {
  readonly scope: DingTalkPilotScope
  getTrigger(id: string): Trigger | undefined
  getReference(id: string): Trigger | undefined
  receive(trigger: Trigger): ReceiveResult
  confirmMention(id: string): boolean
}

/** A transport verifies DingTalk identity and reply metadata before calling this entry point. */
export function receiveDingTalk(host: DingTalkIntake, input: unknown): DingTalkIntakeResult {
  const event = messageSchema.safeParse(input).data
  if (!event) return { manual: 'invalid_message' }
  const { scope } = host
  if (!sameScope(scope, event.conversationId)) return { manual: 'outside_pilot' }
  const id = messageKey(event.conversationId, event.messageId)
  if (event.replyToMessageId === event.messageId) return { manual: 'invalid_message' }
  const existing = host.getTrigger(id)
  if (existing) {
    if (!host.getReference(id)) return 'filtered'
    // The all-group stream carries the message without a trustworthy mention marker.
    // The independent @ stream can establish that fact later, including after a restart.
    if (event.addressed === 'mention' && !existing.addressed && existing.actor.id === event.senderId
      && pilotTrigger(existing, scope) && host.confirmMention(id)) return 'stored'
    return 'duplicate'
  }
  const parent = event.replyToMessageId ? host.getReference(messageKey(event.conversationId, event.replyToMessageId)) : undefined
  const previous = parent && pilotTrigger(parent, scope)
  const meta: DingTalkMeta = {
    conversationId: event.conversationId, messageId: event.messageId, senderId: event.senderId,
    threadRootId: previous?.threadRootId ?? event.messageId,
    ...(event.replyToMessageId ? { quotedMessageId: event.replyToMessageId } : {}),
    ...(previous ? { replyToMessageId: previous.messageId } : {}),
  }
  const ref = { source: DINGTALK, id: issueKey(meta) }
  return host.receive({
    id, source: DINGTALK, actor: { source: DINGTALK, id: event.senderId }, human: true,
    ...(event.addressed ? { addressed: event.addressed } : {}), threads: [ref], at: event.at, text: event.text,
    channel: { source: DINGTALK, thread: `dingtalk:${ref.id}`, address: { conversationId: event.conversationId, messageId: event.messageId } },
    meta,
  })
}

export function dingTalkKind(pilot: DingTalkPilotScope,
  send: (message: OutboundMessage) => Promise<'sent' | 'gone'>): SourceKind {
  return {
    kind: DINGTALK, title: { zh: '钉钉', en: 'DingTalk' },
    description: { zh: '接收群聊、单聊和独立 @ 事件', en: 'Receives group messages, direct messages, and mentions' },
    schema: z.object({}), fields: [], health: [],
    acceptsAnyAddressedSender: true,
    policy: {
      schema: z.object({ allowed: z.array(z.object({id: nativeId, name: z.string().optional()})).default([]) }),
      fields: [],
      explicit: { zh: '任何发送者都可以通过群聊 @ 或单聊发起请求。普通群消息默认仅记录。',
        en: 'Any sender can make an explicit request in a group mention or direct message. Ordinary group messages are kept as context.' },
    },
    scope: ({ meta }) => {
      const message = dingTalkMeta(meta)
      return message && sameScope(pilot, message.conversationId)
        ? { listened: true, observed: true, observesAnySender: true, row: message.conversationId }
        : { listened: false, reason: 'outside_dingtalk_pilot' }
    },
    repliesTo: trigger => {
      const meta = dingTalkMeta(trigger.meta)
      return meta?.replyToMessageId ? messageKey(meta.conversationId, meta.replyToMessageId) : undefined
    },
    channel: {
      allowed: address => !!address.conversationId && nativeId.safeParse(address.conversationId).success
        && sameScope(pilot, address.conversationId) && nativeId.safeParse(address.messageId).success,
      send: (_, message) => send(message),
      link: () => ({ url: '', label: { zh: '钉钉会话', en: 'DingTalk conversation' } }),
    },
  }
}
