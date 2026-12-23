import { z } from 'zod'
import { key } from '../../core/index.ts'
import { readPilotJson, type PilotCommand } from '../../infra/pilot-cli.ts'
import type { DingTalkCli } from '../../sources/dingtalk-listener.ts'
import { connectionId, normalize, type NormalizedMessage } from './normalize.ts'
import { CollectionPermissionError } from './jenkins.ts'
import { minute, type CollectedRecord, type CollectionStore } from './store.ts'

const id = z.string().regex(/^[\w:@.+=/-]{1,160}$/)
const maxBody = 128_000
const object = z.record(z.string(), z.unknown())
const identity = z.object({ corp_id: id, user_id: id })
// The event profile uses a corporate user ID. Chat authors use openDingTalkId.
const selfProfile = z.object({ success: z.literal(true), result: z.array(z.object({
  orgEmployeeModel: z.object({ corpId: id, userId: id, openDingTalkId: id, orgUserName: z.string().optional() }),
})) })
const batch = z.object({ success: z.literal(true), paging: z.object({ hasMore: z.boolean(), truncated: z.boolean() }),
  result: z.object({ conversationMessagesList: z.array(z.object({ openConversationId: id, singleChat: z.boolean(),
    messages: z.array(z.unknown()) })) }) })

function deliveryIdentity(own: string | undefined, sender: string | undefined, receipt: boolean, senderConflict: boolean,
  previousConflict: boolean) {
  const conflict = senderConflict || (own ? !!(receipt && sender && sender !== own) : previousConflict)
  const direction = receipt ? 'out' : !conflict && sender && own ? sender === own ? 'out' : 'in' : undefined
  return { conflict, direction } as const
}

function timestamp(value: unknown) {
  if (typeof value === 'number' || (typeof value === 'string' && /^\d{10}(?:\d{3})?$/.test(value))) {
    const epoch = Number(value)
    return epoch < 1e12 ? epoch * 1000 : epoch
  }
  if (typeof value !== 'string') return NaN
  return Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? value.replace(' ', 'T') + '+08:00' : value)
}

/** Share only identical, concurrent list-all calls. Other commands retain their original transport. */
export function sharedDingTalkHistory(command: PilotCommand): PilotCommand {
  const pending = new Map<string, ReturnType<PilotCommand>>()
  return (binary, args, options) => {
    if (args.slice(0,3).join(' ') !== 'chat message list-all') return command(binary, args, options)
    const request = JSON.stringify([binary, args])
    const existing = pending.get(request)
    if (existing) return existing
    const result = command(binary, args, options).finally(() => pending.delete(request))
    pending.set(request, result)
    return result
  }
}

/** Indexes messages from the authenticated DWS listener and complete history windows. */
export class DingTalkCollection {
  readonly account: string
  private verifiedAt = -Infinity
  private current?: { sender: string; name?: string }
  constructor(private journal: CollectionStore, private config: DingTalkCli, private command: PilotCommand,
    private signal: AbortSignal, private allowed: () => boolean, private conversation?: string) {
    this.account = key(config.profile, conversation ?? '*')
  }
  enabled() { return this.allowed() }
  permitsConversation(group: string) { return this.enabled() && (!this.conversation || this.conversation === group) }
  private async read(args: string[], timeoutMs?: number) {
    this.signal.throwIfAborted()
    if (!this.enabled()) throw new Error('DingTalk collection is disabled')
    const output = await this.command(this.config.cli, [...args, '--profile', this.config.profile, '--format', 'json'],
      { signal: this.signal, timeoutMs })
    this.signal.throwIfAborted()
    if (!this.enabled()) throw new Error('DingTalk collection is disabled')
    return readPilotJson(output, 'DWS collection')
  }
  async check() {
    this.verifiedAt = -Infinity
    this.current = undefined
    const response = object.safeParse(await this.read(['event', 'status', '--event', 'user_im_message_receive_at'])).data
    const who = identity.safeParse(response?.identity).data
    if (!who || `${who.corp_id}:${who.user_id}` !== this.config.profile) throw new CollectionPermissionError('DWS collection profile could not be verified')
    // Failure to enrich the sender must not disable an independently verified feed.
    try {
      const data = selfProfile.safeParse(await this.read(['contact', 'user', 'get-self'], 4000)).data
      const matches = data?.result.filter(({ orgEmployeeModel: m }) => m.corpId === who.corp_id && m.userId === who.user_id)
      if (matches?.length === 1) {
        const { openDingTalkId, orgUserName } = matches[0]!.orgEmployeeModel
        this.current = { sender: openDingTalkId, name: orgUserName?.trim().slice(0, 100) || undefined }
      }
    } catch {
      this.signal.throwIfAborted()
      if (!this.enabled()) throw new Error('DingTalk collection is disabled')
    }
    this.verifiedAt = Date.now()
    return this.current ? 'DWS profile verified' : 'DWS profile verified; sender mapping unavailable'
  }
  verifiedAccount() {
    return this.enabled() && this.current ? { id: this.current.sender, name: this.current.name } : {}
  }
  /** Evaluation reads the same partition and mention/quote semantics as the live feed. */
  liveFacts(group: string, message: string) {
    if (!this.permitsConversation(group)) return
    const record = this.journal.latest('dingtalk', this.account, key(group, message))
    const channels = record?.detail?.channels
    if (!record || !Array.isArray(channels) || !channels.some(c => ['at-me', 'all-direct', 'all-group'].includes(c))) return
    const item = normalize({ ...record, source: 'dingtalk', seq: 0, added: record.at }, this.account)
    if (item?.kind !== 'message') return
    return { addressed: item.addressed, quotedMessageId: item.replyTo ? String(record.detail?.quote) : undefined,
      self: this.accountFacts(item).self }
  }
  /** Enrich only the current connection, after evidence verification. Never rewrite the journal on login. */
  accountFacts(message: NormalizedMessage): NormalizedMessage {
    const profile = this.current
    if (!profile || message.ref.source !== 'dingtalk' || message.ref.connection !== connectionId('dingtalk', this.account)
      || !this.permitsConversation(message.conversationId)) return message
    const self = message.sender.id && !message.sentBy ? message.sender.id === profile.sender : message.self
    return { ...message, self, accountName: profile.name }
  }
  live(event: unknown, stream: string) {
    if (!this.enabled() || this.signal.aborted) return
    if (this.ingest(event, stream, false) === undefined) this.journal.log('dingtalk', this.account, 'gap', 'A live event lacked reliable message metadata')
  }
  drop() {
    if (this.enabled() && !this.signal.aborted)
      this.journal.log('dingtalk', this.account, 'gap', 'A live event was oversized or malformed and could not be attributed')
  }
  receipt(message: { conversationId: string; messageId: string; text?: string; work: string; at: number }) {
    if (!this.enabled() || (this.conversation && this.conversation !== message.conversationId)) return
    this.ingest({ conversation_id: message.conversationId, message_id: message.messageId, create_time: message.at,
      content: message.text }, 'receipt', false, message.conversationId, message.work)
  }
  private ingest(value: unknown, channel: string, recovered: boolean, room?: string, work?: string, direct?: boolean, range?: { from: number; to: number }) {
    const raw = object.safeParse(value).data
    if (!raw) return
    const group = id.safeParse(raw.conversation_id ?? raw.openConversationId ?? (channel === 'receipt' ? room : undefined)).data
    if (group && this.conversation && this.conversation !== group) return false
    const message = id.safeParse(raw.message_id ?? raw.openMessageId).data
    const createdAt = timestamp(raw.create_time ?? raw.createTime)
    const sourceTime = channel !== 'receipt' && Number.isFinite(createdAt)
    const at = Number.isFinite(createdAt) ? createdAt : timestamp(raw.event_time)
    if (!group || (room && room !== group) || !message || !Number.isFinite(at)) return
    if (range && (at < range.from || at >= range.to)) return false
    const stableId = key(group, message)
    const old = this.journal.latest('dingtalk', this.account, stableId)
    const ownId = this.current?.sender
    const previousSender = id.safeParse(old?.detail?.sender).data
    const incomingSender = channel === 'receipt' ? undefined : id.safeParse(raw.sender_open_dingtalk_id ?? raw.senderOpenDingTalkId).data
    const sender = previousSender ?? incomingSender
    const quote = object.safeParse(raw.quoted_message).data
    const quoteRoom = quote?.conversation_id ?? quote?.openConversationId
    const replyRoom = raw.replyToConversationId
    const sameRoom = (quoteRoom === undefined || quoteRoom === group) && (replyRoom === undefined || replyRoom === group)
    const quoteId = sameRoom ? id.safeParse(raw.replyToMessageId ?? (quoteRoom === group ? quote?.message_id : undefined)).data : undefined
    const previousQuote = id.safeParse(old?.detail?.quote).data
    const quoteConflict = !!(old?.detail?.quoteConflict || previousQuote && quoteId && previousQuote !== quoteId)
    const extract = (input: unknown) => typeof input === 'string' ? input.trim() : undefined
    const rich = object.safeParse(raw.content).data
    const card = object.safeParse(raw.card ?? raw.card_content).data
    const fragments = [extract(rich?.title ?? card?.title), extract(rich?.text ?? card?.text),
      extract(rich?.markdown ?? card?.markdown), extract(rich?.description ?? card?.description)].filter(Boolean)
    const text = extract(raw.content) || fragments.join('\n')
    const forwards = raw.forward_messages ?? raw.forwardMessages
    let partsTruncated = !!old?.detail?.partsTruncated || (Array.isArray(forwards) && forwards.length > 30) ||
      (Array.isArray(raw.attachments) && raw.attachments.length > 30)
    const forward = Array.isArray(forwards) && forwards.length ? forwards.slice(0, 30).flatMap(item => {
      const entry = object.safeParse(item).data
      const preview = extract(entry?.content)
      if (preview && preview.length > 4096) partsTruncated = true
      return entry ? [{ text: preview?.slice(0, 4096), message: id.safeParse(entry.message_id).data,
        sender: id.safeParse(entry.sender_open_dingtalk_id).data }] : []
    }) : old?.detail?.forward
    const attachments = Array.isArray(raw.attachments) && raw.attachments.length ? raw.attachments.slice(0,30).flatMap(value => {
      const item = object.safeParse(value).data
      const reference = id.safeParse(item?.file_id ?? item?.fileId ?? item?.id).data
      const type = item?.type === 'image' ? 'image' : item?.type === 'file' || item?.file_id || item?.fileId ? 'file' : undefined
      const name = extract(item?.name)
      if (name && name.length > 255) partsTruncated = true
      return reference ? [{ reference, type, name: name?.slice(0,255) }] : []
    }) : old?.detail?.attachments
    const channels = [...new Set([...(old?.detail?.channels as string[] ?? []), channel])].sort()
    const receipt = channels.includes('receipt')
    const legacyConflict = !!old?.detail?.identityConflict && old?.detail?.senderConflict === undefined
    const senderConflict = !!(old?.detail?.senderConflict || previousSender && incomingSender && previousSender !== incomingSender)
    const { conflict: identityConflict, direction: observedDirection } = deliveryIdentity(ownId, sender, receipt,
      legacyConflict || senderConflict, !!old?.detail?.identityConflict)
    // An overlapping history pull must not requeue an unchanged message just because
    // the profile became available (or unavailable) after it was first collected.
    const direction = old && !receipt && !identityConflict && previousSender === sender ? old.direction : observedDirection
    const previous = old?.text
    const incoming = text ? text.slice(0, maxBody) : undefined
    // An exact match to the locally clipped prefix corroborates the preview. Prefix similarity alone does not.
    const incomingHash = text ? key(text) : undefined
    const previousHash = old?.detail?.contentHash ?? (previous && !old?.detail?.truncated ? key(previous) : undefined)
    const corroboratedPrefix = !previousHash && old?.detail?.truncated && previous && text?.startsWith(previous)
    const conflict = !!(previous && incoming && (previousHash && previousHash !== incomingHash || previous !== incoming && !corroboratedPrefix))
    const acceptContent = !previous || corroboratedPrefix
    const content = acceptContent ? incoming ?? previous : previous
    const contentHash = acceptContent ? incomingHash : previousHash
    const previousHashes = z.array(z.string()).safeParse(old?.detail?.conflictHashes).data ?? []
    const conflictHashes = conflict ? [...new Set([...previousHashes, key(text)])].sort().slice(0, 8) : old?.detail?.conflictHashes
    const truncated = acceptContent ? !!text && text.length > maxBody : !!old?.detail?.truncated
    const hadSourceTime = old && old.detail?.timeBasis !== 'observed'
    const eventTime = sourceTime && !hadSourceTime ? at : old?.at ?? at
    const observed = !hadSourceTime && !sourceTime
    const bodyType = previous ? old?.detail?.bodyType : card ? 'card' : undefined
    const unsupported = !!(old?.detail?.unsupported || rich && !card || !sameRoom ||
      Array.isArray(forward) && forward.length && (content || Array.isArray(attachments) && attachments.length) ||
      content && Array.isArray(attachments) && attachments.length)
    const partial = !!(conflict || old?.detail?.conflict || identityConflict || quoteConflict || truncated || partsTruncated || unsupported ||
      !content && !(Array.isArray(forward) && forward.length) && !(Array.isArray(attachments) && attachments.length))
    return this.journal.put('dingtalk', this.account, { id: stableId, at: eventTime, group, kind: 'message',
      work: old?.work ?? work, direction, text: content, partial,
      detail: { message, sender, quote: previousQuote ?? quoteId, quoteConflict: quoteConflict || undefined,
        direct: direct ?? (channel === 'all-direct' ? true : channel === 'all-group' ? false : old?.detail?.direct),
        channels, timeBasis: observed ? 'observed' : undefined, mention: channels.includes('at-me'),
        conflict: conflict || old?.detail?.conflict || undefined, conflictHashes, contentHash, identityConflict: identityConflict || undefined,
        senderConflict: legacyConflict && !senderConflict ? undefined : senderConflict,
        truncated: truncated || undefined, partsTruncated: partsTruncated || undefined, bodyType, unsupported: unsupported || undefined, forward, attachments } },
      '', recovered)
  }
  /** Also index successful windows fetched by the existing memory consumer before its private filters. */
  memoryWindow(value: unknown, from: number, to: number) {
    if (!this.enabled() || Date.now() - this.verifiedAt > 5 * minute) return
    const result = batch.safeParse(value).data
    if (!result || result.paging.hasMore || result.paging.truncated) return
    this.commitBatch(result, from, to, Date.now())
  }
  private commitBatch(response: z.infer<typeof batch>, from: number, to: number, now: number) {
    const name = JSON.stringify(['dingtalk', this.account])
    let added = 0, duplicates = 0, invalid = 0
    this.journal.store.atomic(() => {
      for (const room of response.result.conversationMessagesList) {
        if (this.conversation && this.conversation !== room.openConversationId) continue
        for (const item of room.messages) {
          const result = this.ingest(item, 'history', true, room.openConversationId, undefined, room.singleChat, { from, to })
          if (result === undefined) invalid++
          else if (result) added++
          else duplicates++
        }
      }
      const through = this.journal.cursor<number>(name)
      this.journal.cover('dingtalk', this.account, from, to, invalid ? 'gap' : added || now - to > minute ? 'recovered' : 'checked')
      if (!invalid && (through === undefined || (from <= through && to > through))) this.journal.save(name, to)
      if (invalid) this.journal.log('dingtalk', this.account, 'gap', `${invalid} history records lacked reliable message metadata`)
    })
    return { added, duplicates, invalid }
  }
  async pull(now: number) {
    const name = JSON.stringify(['dingtalk', this.account])
    const saved = this.journal.cursor<number>(name)
    const through = saved ?? now - 5 * minute
    if (saved === undefined) this.journal.save(name, through)
    let from = through - 2 * minute
    let to = Math.min(through + 30 * minute, now)
    try {
      await this.check()
      if (through >= now) return 'DingTalk history is current'
      for (;;) {
        const response = batch.parse(await this.read(['chat', 'message', 'list-all',
          '--start', new Date(from).toISOString(), '--end', new Date(to).toISOString(), '--page-all', '--max-items', '120']))
        if (response.paging.hasMore || response.paging.truncated) {
          if (from < through) from = through
          else if (to - through < 4000) throw new Error('DingTalk history is incomplete at the minimum window')
          else to = through + Math.floor((to - through) / 2)
          continue
        }
        const { added, duplicates, invalid } = this.commitBatch(response, from, to, now)
        if (invalid) throw new Error(`DingTalk history contained ${invalid} records without reliable metadata`)
        if (to < now) this.journal.cover('dingtalk', this.account, to, now, 'gap')
        return `${added} new · ${duplicates} already indexed · ${new Date(from).toISOString()} → ${new Date(to).toISOString()}`
      }
    } catch (error) {
      if (!this.signal.aborted) this.journal.cover('dingtalk', this.account, through, now, 'gap')
      throw error
    }
  }
}
