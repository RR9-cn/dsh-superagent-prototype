import { z } from 'zod'
import { key } from '../../core/index.ts'
import { readPilotJson, type PilotCommand } from '../../infra/pilot-cli.ts'
import type { DingTalkCli } from '../../sources/dingtalk-listener.ts'
import { CollectionPermissionError } from './jenkins.ts'
import { minute, type CollectedRecord, type CollectionStore } from './store.ts'

const id = z.string().regex(/^[\w:@.+=/-]{1,160}$/)
const maxBody = 128_000
const object = z.record(z.string(), z.unknown())
const identity = z.object({ corp_id: id, user_id: id })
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
  private ownSender?: string
  private identityReconciled = false
  constructor(private journal: CollectionStore, private config: DingTalkCli, private command: PilotCommand,
    private signal: AbortSignal, private allowed: () => boolean, private conversation?: string) {
    this.account = key(config.profile, conversation ?? '*')
  }
  enabled() { return this.allowed() }
  permitsConversation(group: string) { return this.enabled() && (!this.conversation || this.conversation === group) }
  private async read(args: string[]) {
    this.signal.throwIfAborted()
    if (!this.enabled()) throw new Error('DingTalk collection is disabled')
    const output = await this.command(this.config.cli, [...args, '--profile', this.config.profile, '--format', 'json'],
      { signal: this.signal })
    this.signal.throwIfAborted()
    if (!this.enabled()) throw new Error('DingTalk collection is disabled')
    return readPilotJson(output, 'DWS collection')
  }
  async check() {
    this.verifiedAt = -Infinity
    const response = object.safeParse(await this.read(['event', 'status', '--event', 'user_im_message_receive_at'])).data
    const who = identity.safeParse(response?.identity).data
    if (!who || `${who.corp_id}:${who.user_id}` !== this.config.profile) throw new CollectionPermissionError('DWS collection profile could not be verified')
    const ownSender = this.resolveOwnSender()
    if (!this.identityReconciled || ownSender !== this.ownSender) {
      this.reconcileIdentity(ownSender)
      this.ownSender = ownSender
      this.identityReconciled = true
    }
    this.verifiedAt = Date.now()
    return 'DWS profile verified'
  }
  private resolveOwnSender() {
    // The notice and trigger tables are global. Only use them to corroborate a delivery
    // already recorded in this profile's partition, with the exact notice and conversation IDs.
    const candidates = this.journal.store.db.prepare(`
      WITH deliveries AS (
        SELECT DISTINCT r.value ->> '$.group' AS room, r.value ->> '$.detail.sender' AS sender
        FROM collection_record r JOIN kv n
          ON n.key='dingtalk-notice:' || (r.value ->> '$.detail.message')
          AND n.value ->> '$.conversationId'=r.value ->> '$.group'
        WHERE r.source='dingtalk' AND r.account=? AND r.value ->> '$.detail.direct'=1
          AND r.seq=(SELECT max(seq) FROM collection_record WHERE source=r.source AND account=r.account AND id=r.id)
          AND r.value ->> '$.detail.senderConflict' IS NOT 1
          AND EXISTS (SELECT 1 FROM json_each(r.value, '$.detail.channels') WHERE value='receipt')
      )
      SELECT DISTINCT d.sender FROM deliveries d
      WHERE (SELECT count(DISTINCT t.value ->> '$.actor.id') FROM trigger t
        WHERE t.value ->> '$.source'='dingtalk' AND t.value ->> '$.meta.conversationId'=d.room)=1
        AND EXISTS (SELECT 1 FROM trigger t WHERE t.value ->> '$.source'='dingtalk'
          AND t.value ->> '$.meta.conversationId'=d.room AND t.value ->> '$.actor.id'=d.sender)
      LIMIT 2`).all(this.account)
    return candidates.length === 1 ? id.safeParse(candidates[0]?.sender).data : undefined
  }
  private reconcileIdentity(ownSender: string | undefined) {
    const db = this.journal.store.db
    this.journal.store.atomic(() => {
      const rows = db.prepare(`SELECT r.value FROM collection_record r WHERE r.source='dingtalk' AND r.account=?
        AND r.seq=(SELECT max(seq) FROM collection_record WHERE source=r.source AND account=r.account AND id=r.id)`).all(this.account)
      const onset = db.prepare(`SELECT value,
        (SELECT p.value FROM collection_record p WHERE p.source=r.source AND p.account=r.account AND p.id=r.id AND p.seq<r.seq
          ORDER BY p.seq DESC LIMIT 1) AS prior
        FROM collection_record r WHERE source='dingtalk' AND account=? AND id=? AND value ->> '$.detail.identityConflict'=1
        ORDER BY seq LIMIT 1`)
      const exactNotice = db.prepare("SELECT 1 FROM kv WHERE key=? AND value ->> '$.conversationId'=?")
      for (const { value } of rows) {
        const record = JSON.parse(String(value)) as CollectedRecord
        const detail = record.detail
        if (record.kind !== 'message' || !detail || !Array.isArray(detail.channels)) continue
        const sender = id.safeParse(detail.sender).data
        const receipt = detail.channels.includes('receipt')
        let legacyConflict = !!detail.identityConflict && detail.senderConflict === undefined
        if (legacyConflict && ownSender && sender === ownSender && receipt && detail.direct === true) {
          const first = onset.get(this.account, record.id)
          const conflict = first && JSON.parse(String(first.value)) as CollectedRecord
          const prior = first?.prior ? JSON.parse(String(first.prior)) as CollectedRecord : undefined
          const channels = prior?.detail?.channels
          const flaggedChannels = conflict?.detail?.channels
          if (conflict?.detail?.sender === ownSender && Array.isArray(channels) && Array.isArray(flaggedChannels)) {
            const receiptFirst = channels.length === 1 && channels[0] === 'receipt' && prior?.detail?.sender === undefined
            const room = id.safeParse(record.group).data
            const message = id.safeParse(detail.message).data
            // A receipt adds no sender. If the flag first appeared when only the
            // receipt channel was added, that transition could not disagree on sender.
            const receiptLast = prior?.detail?.sender === ownSender && prior.direction === 'in' && conflict.direction === 'out' &&
              prior.detail.direct === true && conflict.detail.direct === true &&
              !channels.includes('receipt') && flaggedChannels.includes('receipt') &&
              flaggedChannels.length === channels.length + 1 && channels.every(channel => flaggedChannels.includes(channel)) &&
              room && message && record.id === key(room, message) && prior.group === room && conflict.group === room &&
              prior.detail.message === message && conflict.detail.message === message &&
              exactNotice.get(`dingtalk-notice:${message}`, room)
            if (receiptFirst || receiptLast) legacyConflict = false
          }
        }
        const { conflict, direction } = deliveryIdentity(ownSender, sender, receipt,
          legacyConflict || detail.senderConflict === true, !!detail.identityConflict)
        if (direction === record.direction && conflict === !!detail.identityConflict) continue
        const partial = conflict || (detail.identityConflict && !conflict
          ? !!(detail.conflict || detail.quoteConflict || detail.truncated || detail.partsTruncated || detail.unsupported ||
            !record.text && !(Array.isArray(detail.forward) && detail.forward.length) && !(Array.isArray(detail.attachments) && detail.attachments.length))
          : !!record.partial)
        this.journal.put('dingtalk', this.account, { ...record, direction, partial,
          detail: { ...detail, identityConflict: conflict || undefined, senderConflict: legacyConflict ? undefined : !!detail.senderConflict } })
      }
    })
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
    const ownId = this.ownSender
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
    const { conflict: identityConflict, direction } = deliveryIdentity(ownId, sender, receipt,
      legacyConflict || senderConflict, !!old?.detail?.identityConflict)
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
