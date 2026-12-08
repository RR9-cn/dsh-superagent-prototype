/** Delivers ticket creation, review and completion notifications to the operator's Gmail account. */
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { ProxyAgent } from 'undici'
import { key, latestReport, ticketStage, type Ticket, type Trigger } from '../core/index.ts'
import { family } from '../kv.ts'
import { redactSecrets } from '../infra/text.ts'
import { dingTalkMeta, pilotTrigger } from '../sources/dingtalk.ts'
import { Later, type Effects } from './effects.ts'
import type { Store } from './store.ts'
import { sourceTrigger } from './ticket-context.ts'
import { ticketReminder, waitingKey } from './ticket-reminders.ts'
import { currentWaiting, messagesSince, type Waiting } from './ticket-waiting.ts'

const credentialsSchema = z.object({
  email: z.email().regex(/^[\x21-\x7e]+$/),
  dingTalkOwner: z.string().regex(/^[\w:@.+=/-]{1,160}$/),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  refreshToken: z.string().min(1),
  replies: z.boolean().optional(),
  httpsProxy: z.url({ protocol: /^https?$/ }).optional(),
})
export type GmailCredentials = z.infer<typeof credentialsSchema>
interface GmailCreationAnchor {
  threadId: string
  parentId: string
  subject: string
  recipient: string
}
export const gmailReceipt = family<{ state: 'sending'; messageId: string } | { state: 'skipped' }
  | { state: 'accepted'; gmailId: string; creation?: GmailCreationAnchor }>('gmail-result:')
const accessToken = z.object({ access_token: z.string().min(1) })
const sentMessage = z.object({ id: z.string().min(1), threadId: z.string().min(1).optional() })
export const gmailResult = family<{ gmailId: string; ticketId: string; threadId?: string; recipient: string }>('gmail-result-binding:')
export const gmailRecipient = ({ email, dingTalkOwner }: GmailCredentials) => createHash('sha256').update(email).update('\0').update(dingTalkOwner).digest('hex')
export const gmailResultId = (ticketId: string, endedAt: string) => createHash('sha256').update(ticketId).update('\0').update(endedAt).digest('hex')
const creationId = (ticket: Ticket) => gmailResultId(ticket.id, `created:${ticket.createdAt}`)
type MailKind = 'created' | 'review' | 'reminder' | 'completed'
/** 「李想约定 12-09 18:00 前给导出样本」, in Beijing time. */
export function awaited(waiting: Pick<Waiting, 'for' | 'what' | 'until'>): string {
  const time = waiting.until && new Date(Date.parse(waiting.until) + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ')
  return `${waiting.for}${time ? `约定 ${time} 前` : ''}给${waiting.what}`
}
const WAITING_LABELS: Record<string, string> = { review: '待验收', acceptance_failed: '验收未通过', failed: '执行失败',
  answer: '待回答', delivery: '输入未送达', blocked: '受阻' }

function pendingReview(ticket: Ticket) {
  const stage = ticketStage(ticket)
  return stage.stage === 'person' && (stage.action === 'review' || stage.action === 'acceptance_failed')
    && !ticket.undelivered.length
    ? latestReport(ticket) : undefined
}
export const gmailFile = (stateDir: string) => join(stateDir, 'gmail-delivery.json')

/** The Gmail operator can continue their own explicitly admitted Codex tickets. */
export function gmailReplyOwner(ticket: Ticket, triggers: Store['triggers'], credentials: GmailCredentials): boolean {
  const origin = triggers.get(ticket.origin.triggerId)
  return ticket.executionTarget === 'codex' && ticket.mandate.strength === 'explicit'
    && ticket.mandate.actor.id === credentials.dingTalkOwner && ticket.mandate.actor.source === 'dingtalk'
    && origin?.addressed === 'direct' && pilotTrigger(origin, {})?.senderId === credentials.dingTalkOwner
}

export function readGmailCredentials(file: string): GmailCredentials | undefined {
  let fd: number
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error('Cannot open the local Gmail authorization file.')
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 16_384) {
      throw new Error('Gmail authorization must be an owner-only local file.')
    }
    try { return credentialsSchema.parse(JSON.parse(readFileSync(fd, 'utf8'))) }
    catch { throw new Error('The local Gmail authorization file is invalid.') }
  } finally { closeSync(fd) }
}

export async function withGmail<T>(credentials: GmailCredentials, lifetime: AbortSignal, request: typeof fetch,
  run: (google: typeof fetch, token: string) => Promise<T>): Promise<T> {
  const proxy = credentials.httpsProxy ? new ProxyAgent(credentials.httpsProxy) : undefined
  const google: typeof fetch = (url, options) => {
    const init: RequestInit = { ...options, redirect: 'error', signal: AbortSignal.any([lifetime, AbortSignal.timeout(15_000)]) }
    return request(url, { ...init, ...(proxy ? { dispatcher: proxy } : {}) })
  }
  try {
    const response = await google('https://oauth2.googleapis.com/token', {
      method: 'POST', body: new URLSearchParams({
        client_id: credentials.clientId, client_secret: credentials.clientSecret, refresh_token: credentials.refreshToken, grant_type: 'refresh_token',
      }),
    })
    if (!response.ok) throw new Error(`Google OAuth refresh returned HTTP ${response.status}.`)
    const token = accessToken.safeParse(await response.json()).data
    if (!token) throw new Error('Google OAuth did not return an access token.')
    return await run(google, token.access_token)
  } finally { await proxy?.destroy() }
}

const parentMetadata = z.object({
  id: z.string(), threadId: z.string(), labelIds: z.array(z.string()).default([]),
  payload: z.object({ headers: z.array(z.object({ name: z.string(), value: z.string() })) }),
})
interface GmailParent { messageId: string; threadId?: string; account?: string }
interface GmailThreadReply { threadId: string; parentId: string; subject: string; references: string[] }

export function gmailMailbox(value: string): string {
  const match = /^(?:[^<>]*<([^<>]+)>|([^\s<>]+))$/.exec(value)
  return (match?.[1] ?? match?.[2] ?? '').toLowerCase()
}

function resultParent(ticket: Ticket, triggers: Store['triggers'], recipient: string): GmailParent | undefined {
  const resumeIndex = ticket.inputs.findLastIndex(input => input.kind === 'resumed')
  const resume = ticket.inputs[resumeIndex]
  // The trigger that resumed the ticket precedes the resume marker in the stored input array.
  const current = ticket.inputs.findLast((input, index) => {
    if (input.kind !== 'trigger' || input.context || !(index > resumeIndex
      || (resume?.kind === 'resumed' && input.triggerId === resume.triggerId))) return false
    return triggers.get(input.triggerId)?.source === 'gmail'
  })
  if (current?.kind !== 'trigger') return
  const trigger = triggers.get(current.triggerId)!
  const { ticketId, messageId, threadId } = trigger.meta
  if (ticketId !== ticket.id || typeof messageId !== 'string' || typeof threadId !== 'string' || !messageId || !threadId
    || trigger.id !== key('gmail-reply', recipient, messageId)) {
    throw new Error('The Gmail reply no longer matches this ticket or the authorized Gmail account.')
  }
  return { messageId, threadId }
}

async function threadedReply(google: typeof fetch, token: string, parent: GmailParent): Promise<GmailThreadReply> {
  const params = new URLSearchParams({ format: 'metadata' })
  for (const name of ['Message-ID', 'Subject', 'References']) params.append('metadataHeaders', name)
  if (parent.account) for (const name of ['From', 'To']) params.append('metadataHeaders', name)
  const response = await google(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(parent.messageId)}?${params}`,
    { headers: { authorization: `Bearer ${token}` } })
  if (!response.ok) throw new Error(`Gmail reply reference lookup returned HTTP ${response.status}.`)
  const mail = parentMetadata.safeParse(await response.json()).data
  if (!mail || mail.id !== parent.messageId || (parent.threadId && mail.threadId !== parent.threadId) || !mail.labelIds.includes('SENT')) {
    throw new Error('Gmail could not verify the original sent reply and conversation.')
  }
  const header = (name: string) => {
    const matches = mail.payload.headers.filter(item => item.name.toLowerCase() === name)
    return matches.length === 1 ? matches[0]!.value.trim() : ''
  }
  if (parent.account && [header('from'), header('to')].some(value => gmailMailbox(value) !== parent.account)) {
    throw new Error('The original Gmail conversation belongs to a different account.')
  }
  const parentId = /^<[^<>\s\x00-\x1f\x7f]{1,300}>$/.exec(header('message-id'))?.[0]
  const subject = header('subject').replace(/\r?\n[ \t]+/g, ' ')
  if (!parentId || !subject || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(subject) || Buffer.byteLength(subject) > 900) {
    throw new Error('The original Gmail reply is missing a usable Message-ID or subject.')
  }
  const ancestors = (header('references').match(/<[^<>\s\x00-\x1f\x7f]{1,300}>/g) ?? []).filter(id => id !== parentId)
  const references = [...new Set([...ancestors.slice(0, 1), ...ancestors.slice(-12), parentId])]
  return { threadId: mail.threadId, parentId, subject, references }
}

const encodeWords = (text: string) => (text.match(/.{1,12}/gu) ?? []).map(part =>
  `=?UTF-8?B?${Buffer.from(part).toString('base64')}?=`)

function excerpt(value: string | undefined, limit: number): string {
  const text = redactSecrets(value ?? '').replace(/\r\n?/g, '\n').replace(/\0/g, '').trim()
  const characters = Array.from(text)
  return characters.length <= limit ? text : `${characters.slice(0, limit).join('')}…`
}

function ticketSubject(ticket: Ticket, title: string, kind: 'created' | 'completed'): string {
  return ['[SuperAgent]', ...encodeWords(`[${kind === 'created' ? '工单' : '成果'}] ${title} · ${ticket.id.slice(0, 12)}`)].join('\r\n ')
}

function message(ticket: Ticket, origin: Trigger | undefined, mail: { email: string; kind: MailKind; canReply: boolean; remindedAt?: string;
  waiting?: Waiting & { newMessages: number } },
  messageId: string, thread?: GmailThreadReply): { raw: string; subject: string } {
  const { email, kind, canReply } = mail
  const created = kind === 'created'
  const reviewing = kind === 'review'
  const reminding = kind === 'reminder'
  const sentAt = reminding && mail.remindedAt ? Date.parse(mail.remindedAt) : undefined
  const title = excerpt(ticket.title, 120).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
  const subject = thread
    ? (/[^\x20-\x7e\r\n]/.test(thread.subject) ? encodeWords(thread.subject).join('\r\n ') : thread.subject)
    : ticketSubject(ticket, title, created ? 'created' : 'completed')
  const report = latestReport(ticket)
  const failedReview = reviewing && report?.state === 'failed'
  const reviewStatus = failedReview ? '本轮验收未通过。请到桌面便签查看原因。' : '本轮结果等你验收。请到桌面便签核对。'
  const stage = ticketStage(ticket)
  const waited = Math.floor(((sentAt ?? 0) - Date.parse(ticket.updatedAt)) / 3_600_000)
  const status = created ? '我已接手这张工单。'
    : reminding && mail.waiting ? `${awaited(mail.waiting)}，到现在没动静。${mail.waiting.newMessages ? `原会话之后有 ${mail.waiting.newMessages} 条新消息，请看一眼是否已经给了。` : '原会话之后没有新消息。'}`
    : reminding ? `这张工单${stage.stage === 'person' ? WAITING_LABELS[stage.action] ?? '等你处理' : '等你处理'}，已经放了 ${waited} 小时，还没人处理。请到桌面便签处理。`
    : reviewing ? reviewStatus
      : ticket.ended?.by === 'human' ? '已人工确认完成。'
      : ticket.executionTarget === 'codex' ? '已通过自动验收。' : '工单已完成。'
  // A human override can retain a failed or incomplete report; its summary is not an accepted result.
  const summary = reminding ? excerpt(report?.summary, 900)
    : reviewing || (!created && report?.state === 'ready') ? excerpt(report?.summary, 1800) : ''
  const description = excerpt(origin?.text.trim() || ticket.execution?.assignment, 4000)
  const scope = excerpt(ticket.mandate.scope, 1200)
  const project = ticket.codexTarget?.workspace && basename(ticket.codexTarget.workspace)
  const target = project ? `Codex · ${project}` : ticket.execution?.name
  const details = [`DSH 工单 ${ticket.id}`, origin?.source && `来源  ${origin.source === 'dingtalk' ? '钉钉' : origin.source}`,
    target && `执行目标  ${excerpt(target, 160)}`].filter(Boolean).join('\n')
  const summaryHeading = reminding ? '最近一次报告' : failedReview ? '验收未通过的原因' : reviewing ? '待验收摘要' : '成果'
  const body = Buffer.from([title, kind === 'completed' ? 'SuperAgent 工单成果回执' : '', status, summary && `${summaryHeading}\n${summary}`, description && `工单描述\n${description}`,
    scope && scope !== description && `处理范围\n${scope}`, details, canReply ? '直接回复这封邮件，我会在原工单里接着处理。' : '']
    .filter(Boolean).join('\n\n').replace(/\n/g, '\r\n'))
    .toString('base64').match(/.{1,76}/g)?.join('\r\n')
  const raw = Buffer.from([
    `From: SuperAgent <${email}>`, `To: ${email}`, `Subject: ${subject}`,
    `Message-ID: <${messageId}>`, 'Auto-Submitted: auto-generated',
    ...(thread ? [`In-Reply-To: ${thread.parentId}`, `References: ${thread.references.join('\r\n ')}`] : []),
    `Date: ${new Date(sentAt ?? (created ? ticket.createdAt : reviewing ? report!.at : ticket.ended!.at)).toUTCString()}`, 'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', body, '',
  ].join('\r\n')).toString('base64url')
  return { raw, subject }
}

export function gmailDelivery(host: {
  stateDir: string
  store: Pick<Store, 'tickets' | 'triggers' | 'get' | 'set' | 'delete' | 'atomic' | 'db'>
  effects: Pick<Effects, 'handle' | 'enqueue' | 'pending'>
  authorized(ticket: Ticket): boolean
  paused(): boolean
  lifetime: AbortSignal
  request?: typeof fetch
}) {
  const { store, effects } = host
  const file = gmailFile(host.stateDir)
  const request = host.request ?? fetch
  effects.handle('gmail-delivery', async (event, id) => {
    const { ticketId, recipient } = event
    const kind = 'createdAt' in event ? 'created' : 'reviewAt' in event ? 'review' : 'reminderKey' in event ? 'reminder' : 'completed'
    const receiptKey = gmailReceipt(id)
    const previous = store.get(receiptKey)
    if (previous?.state === 'sending') throw new Error(`Gmail send is unconfirmed. Search Gmail for rfc822msgid:${previous.messageId}.`)
    if (previous) return
    const credentials = readGmailCredentials(file)
    if (!credentials) throw new Later('Gmail authorization is missing.')
    const currentTicket = () => {
      const ticket = store.tickets.get(ticketId)
      if (!ticket || gmailRecipient(credentials) !== recipient || !host.authorized(ticket)) return
      const sameEvent = 'createdAt' in event ? ticket.createdAt === event.createdAt
        : 'reviewAt' in event ? pendingReview(ticket)?.at === event.reviewAt
          : 'reminderKey' in event ? waitingKey(store, ticket) === event.reminderKey
              && store.get(ticketReminder(ticket.id))?.key === event.reminderKey
            : ticket.ended?.outcome === 'completed' && ticket.ended.at === event.endedAt
      return sameEvent ? ticket : undefined
    }
    if (!currentTicket()) { store.set(receiptKey, { state: 'skipped' }); return }
    await withGmail(credentials, host.lifetime, request, async (google, token) => {
      const original = currentTicket()
      if (!original) { store.set(receiptKey, { state: 'skipped' }); return }
      let thread: GmailThreadReply | undefined
      if (kind !== 'created') {
        const rootId = creationId(original)
        const root = store.get(gmailReceipt(rootId))
        if (root?.state === 'sending' || (!root && effects.pending('gmail-delivery', rootId))) {
          throw new Later('Waiting for the ticket creation email before replying in its conversation.')
        }
        if (root?.state === 'accepted') {
          if (root.creation && root.creation.recipient !== recipient) throw new Error('The original Gmail conversation belongs to a different account.')
          // With read access, use the headers Gmail stored for the accepted creation message.
          thread = root.creation && !credentials.replies ? { ...root.creation, references: [root.creation.parentId] }
            : await threadedReply(google, token, {
              messageId: root.gmailId, threadId: root.creation?.threadId, account: credentials.email.toLowerCase(),
            })
        }
        const parent = resultParent(original, store.triggers, recipient)
        if (parent && (!thread || parent.threadId === thread.threadId)) thread = await threadedReply(google, token, parent)
      }
      // A review update or reminder belongs to an existing ticket conversation.
      if ((kind === 'review' || kind === 'reminder') && !thread) { store.set(receiptKey, { state: 'skipped' }); return }
      const ticket = currentTicket()
      if (!ticket) { store.set(receiptKey, { state: 'skipped' }); return }
      if (host.paused() || host.lifetime.aborted) throw new Later('Gmail delivery is paused.')
      // A credential change during token refresh must take effect before the message is sent.
      const latest = readGmailCredentials(file)
      if (!latest || latest.refreshToken !== credentials.refreshToken || latest.httpsProxy !== credentials.httpsProxy || gmailRecipient(latest) !== recipient) {
        throw new Later('Gmail authorization changed.')
      }
      const messageId = `superagent.${id}@${credentials.email.split('@').at(-1)}`
      const canReply = gmailReplyOwner(ticket, store.triggers, credentials)
      const remindedAt = kind === 'reminder' ? store.get(ticketReminder(ticket.id))?.at : undefined
      const origin = sourceTrigger({ store }, ticket)
      const waiting = kind === 'reminder' ? currentWaiting(store, ticket) : undefined
      const conversation = waiting && dingTalkMeta(origin?.meta)?.conversationId
      const { raw, subject } = message(ticket, origin, { email: credentials.email, kind,
        canReply: canReply && credentials.replies === true, ...(remindedAt ? { remindedAt } : {}),
        ...(waiting ? { waiting: { ...waiting, newMessages: conversation ? messagesSince(store, conversation, waiting.since).count : 0 } } : {}) },
        messageId, thread)
      // Gmail has no send idempotency key. Preserve the intent before sending and never repeat an ambiguous POST.
      store.set(receiptKey, { state: 'sending', messageId })
      const response = await google('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ raw, ...(thread ? { threadId: thread.threadId } : {}) }),
      })
      if (response.status >= 400 && response.status < 500 && response.status !== 408) {
        // Gmail explicitly rejected the write. Retrying after a rate limit or a corrected credential can succeed.
        // Retain the receipt for ambiguous failures and clear it only on a definite rejection.
        store.delete(receiptKey)
        throw new Error(`Gmail rejected the send with HTTP ${response.status}.`)
      }
      if (!response.ok) throw new Error(`Gmail send is unconfirmed after HTTP ${response.status}.`)
      const sent = sentMessage.safeParse(await response.json()).data
      if (!sent) throw new Error('Gmail send is unconfirmed because its response contained no message ID.')
      if (thread && sent.threadId !== thread.threadId) throw new Error('Gmail did not confirm delivery in the original conversation.')
      store.atomic(() => {
        const creation = kind === 'created' && sent.threadId
          ? { threadId: sent.threadId, parentId: `<${messageId}>`, subject, recipient } : undefined
        store.set(receiptKey, { state: 'accepted', gmailId: sent.id, ...(creation ? { creation } : {}) })
        if (canReply) store.set(gmailResult(sent.id), { gmailId: sent.id, ticketId, recipient, ...(sent.threadId ? { threadId: sent.threadId } : {}) })
      })
    })
  }, { limit: () => host.paused() ? 0 : 1, retry: [5000, 300_000] })

  return (ticket: Ticket, kind: MailKind = 'completed') => {
    let credentials: GmailCredentials | undefined
    try { credentials = readGmailCredentials(file) }
    catch { return } // Invalid optional authorization cannot prevent a ticket from closing.
    if (!credentials || !host.authorized(ticket)) return
    const recipient = gmailRecipient(credentials)
    const enqueue = (id: string, timestamp: { createdAt: string } | { reviewAt: string } | { reminderKey: string } | { endedAt: string }) => {
      if (!store.get(gmailReceipt(id)) && !effects.pending('gmail-delivery', id)) {
        effects.enqueue('gmail-delivery', id, { ticketId: ticket.id, recipient, ...timestamp })
      }
    }
    if (kind === 'created') {
      enqueue(creationId(ticket), { createdAt: ticket.createdAt })
    } else if (kind === 'review') {
      const report = pendingReview(ticket)
      if (report) enqueue(gmailResultId(ticket.id, `review:${report.at}`), { reviewAt: report.at })
    } else if (kind === 'reminder') {
      const reminderKey = waitingKey(store, ticket)
      if (reminderKey) enqueue(gmailResultId(ticket.id, `reminder:${reminderKey}`), { reminderKey })
    } else if (ticket.ended?.outcome === 'completed') {
      enqueue(gmailResultId(ticket.id, ticket.ended.at), { endedAt: ticket.ended.at })
    }
  }
}
