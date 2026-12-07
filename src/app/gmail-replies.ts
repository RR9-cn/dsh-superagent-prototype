/** Reads Gmail replies bound to DSH result messages, and delivers each to that ticket only. */
import { z } from 'zod'
import { key, type Engine, type Ticket, type Trigger } from '../core/index.ts'
import { family } from '../kv.ts'
import { Later, PollAgain, type Effects } from './effects.ts'
import { gmailFile, gmailMailbox, gmailReceipt, gmailRecipient, gmailReplyOwner, gmailResult, gmailResultId, readGmailCredentials, withGmail, type GmailCredentials } from './gmail-delivery.ts'
import type { Store } from './store.ts'

const api = 'https://gmail.googleapis.com/gmail/v1/users/me/'
const pollMs = 30_000
const cursor = family<string>('gmail-history:')
const imported = family<boolean>('gmail-result-indexed:')
const scanned = family<boolean, [string, string]>('gmail-result-scanned:')
const headerNames = ['Message-ID', 'In-Reply-To', 'From', 'To', 'Auto-Submitted', 'List-Id']
const historyId = z.string().regex(/^\d+$/)
const header = z.object({ name: z.string(), value: z.string() })
const metadata = z.object({
  id: z.string().min(1), threadId: z.string().min(1), internalDate: z.string().regex(/^\d+$/),
  labelIds: z.array(z.string()).default([]), payload: z.object({ headers: z.array(header).default([]) }),
})
type Metadata = z.infer<typeof metadata>
const history = z.object({
  historyId, nextPageToken: z.string().optional(),
  history: z.array(z.object({ messagesAdded: z.array(z.object({
    message: z.object({ threadId: z.string() }),
  })).default([]) })).default([]),
})
interface Part { mimeType?: string; filename?: string; headers?: { name: string; value: string }[]; body?: { data?: string }; parts?: Part[] }

function value(mail: Metadata, name: string): string {
  const values = mail.payload.headers.filter(header => header.name.toLowerCase() === name)
  return values.length === 1 ? values[0]!.value.trim() : ''
}

function messageId(header: string): string {
  return /^<([^\s<>]+)>$/.exec(header)?.[1] ?? ''
}

function plain(part?: Part): string {
  if (!part || part.filename || part.headers?.some(item => item.name.toLowerCase() === 'content-disposition' && /^attachment\b/i.test(item.value))) return ''
  if (part.mimeType === 'text/plain' && typeof part.body?.data === 'string') {
    return part.body.data.length <= 256_000 ? Buffer.from(part.body.data, 'base64url').toString('utf8') : ''
  }
  return part.mimeType?.startsWith('multipart/') && Array.isArray(part.parts)
    ? part.parts.map(plain).find(Boolean) ?? '' : ''
}

function replyText(payload?: Part): string {
  const text = plain(payload).replace(/\r\n?/g, '\n')
  // Gmail inserts a localized attribution immediately before a block of quoted lines.
  const boundary = text.search(/^\s*(?:>|-{2,}\s*(?:Original Message|Forwarded message|原始邮件|转发邮件)|(?:On\s|Le\s|Am\s)[\s\S]{0,500}?(?:wrote:|a écrit\s*:|schrieb:)(?=\s*\n\s*>)|[^\n]{0,240}(?:于|在)[^\n]{0,160}写道[:：](?=\s*\n\s*>))/im)
  return (boundary < 0 ? text : text.slice(0, boundary)).replace(/\0/g, '').split(/^-- $/m)[0]!.trim().slice(0, 4000)
}

export function gmailReplies(host: {
  stateDir: string
  store: Pick<Store, 'tickets' | 'triggers' | 'get' | 'set' | 'keys' | 'atomic'>
  effects: Pick<Effects, 'handle' | 'enqueue' | 'pending'>
  continueTicket: Engine['continueFromResult']
  authorized(ticket: Ticket): boolean
  paused(): boolean
  lifetime: AbortSignal
  request?: typeof fetch
}) {
  const { store, effects } = host
  const file = gmailFile(host.stateDir)
  const request = host.request ?? fetch

  function importLegacy(credentials: GmailCredentials, recipient: string) {
    if (store.get(imported(recipient))) return
    store.atomic(() => {
      for (const ticket of store.tickets.list()) {
        if (ticket.ended?.outcome !== 'completed' || !gmailReplyOwner(ticket, store.triggers, credentials)) continue
        const result = store.get(gmailReceipt(gmailResultId(ticket.id, ticket.ended.at)))
        if (result?.state === 'accepted' && !store.get(gmailResult(result.gmailId))) {
          store.set(gmailResult(result.gmailId), { gmailId: result.gmailId, ticketId: ticket.id, recipient })
        }
      }
      store.set(imported(recipient), true)
    })
  }

  effects.handle('gmail-replies', async () => {
    const config = readGmailCredentials(file)
    if (!config?.replies) throw new PollAgain('Gmail reply authorization is off.', pollMs)
    const credentials = config
    const recipient = gmailRecipient(credentials)
    importLegacy(credentials, recipient)
    let checkpoint = store.get(cursor(recipient))
    await withGmail(credentials, host.lifetime, request, async (google, token) => {
      const get = (path: string) => google(api + path, { headers: { authorization: `Bearer ${token}` } })
      const checked = async (path: string) => {
        const response = await get(path)
        if (!response.ok) throw new Error(`Gmail reply lookup returned HTTP ${response.status}.`)
        return response.json()
      }
      const verifyCurrent = () => {
        const latest = readGmailCredentials(file)
        if (host.paused() || host.lifetime.aborted || !latest?.replies || gmailRecipient(latest) !== recipient
          || latest.refreshToken !== credentials.refreshToken) throw new Later('Gmail reply processing paused or authorization changed.')
      }
      const bindings = store.keys(gmailResult).flatMap(name => {
        const binding = store.get(name)
        const ticket = binding && store.tickets.get(binding.ticketId)
        return binding?.recipient === recipient && ticket && gmailReplyOwner(ticket, store.triggers, credentials) ? [binding] : []
      })
      const byThread = new Map<string, Map<string, string>>()
      const metadataParams = new URLSearchParams({ format: 'metadata' })
      for (const name of headerNames) metadataParams.append('metadataHeaders', name)
      for (const binding of bindings) {
        if (!binding.threadId) {
          const response = await get(`messages/${encodeURIComponent(binding.gmailId)}?${metadataParams}`)
          if (response.status === 404) continue
          if (!response.ok) throw new Error(`Gmail result lookup returned HTTP ${response.status}.`)
          const result = metadata.parse(await response.json())
          if (result.id !== binding.gmailId) throw new Error('Gmail returned a different result message.')
          binding.threadId = result.threadId
          store.set(gmailResult(binding.gmailId), binding)
        }
        const roots = byThread.get(binding.threadId) ?? new Map<string, string>()
        roots.set(binding.gmailId, binding.ticketId)
        byThread.set(binding.threadId, roots)
      }

      async function readThread(threadId: string) {
        verifyCurrent()
        const response = await get(`threads/${encodeURIComponent(threadId)}?${metadataParams}`)
        if (response.status === 404) return
        if (!response.ok) throw new Error(`Gmail thread lookup returned HTTP ${response.status}.`)
        const thread = z.object({ id: z.string(), messages: z.array(metadata).default([]) }).parse(await response.json())
        if (thread.id !== threadId) throw new Error('Gmail returned a different thread.')
        const roots = byThread.get(threadId)!
        const references = new Map<string, string>()
        for (const mail of thread.messages.filter(mail => mail.threadId === threadId)
          .sort((a, b) => Number(a.internalDate) - Number(b.internalDate))) {
          const own = messageId(value(mail, 'message-id'))
          if (!own) continue
          const root = roots.get(mail.id)
          if (root) { references.set(own, root); continue }
          const ticketId = references.get(messageId(value(mail, 'in-reply-to')))
          const email = credentials.email.toLowerCase()
          if (!ticketId || !mail.labelIds.includes('SENT') || mail.labelIds.some(label => ['DRAFT', 'TRASH', 'SPAM'].includes(label))
            || gmailMailbox(value(mail, 'from')) !== email || gmailMailbox(value(mail, 'to')) !== email || value(mail, 'list-id')
            || (value(mail, 'auto-submitted') && value(mail, 'auto-submitted') !== 'no')) continue
          const stable = key('gmail-reply', recipient, mail.id)
          const existing = store.triggers.get(stable)
          if (existing) { if (existing.meta.ticketId === ticketId) references.set(own, ticketId); continue }
          const ticket = store.tickets.get(ticketId)
          if (!ticket || !gmailReplyOwner(ticket, store.triggers, credentials) || !host.authorized(ticket) || (ticket.ended && ticket.ended.outcome !== 'completed')) continue
          const full = z.object({ id: z.string(), threadId: z.string(), payload: z.unknown().optional() })
            .parse(await checked(`messages/${encodeURIComponent(mail.id)}?format=full`))
          if (full.id !== mail.id || full.threadId !== threadId) throw new Error('Gmail returned a different reply.')
          const text = replyText(full.payload as Part | undefined)
          const at = new Date(Number(mail.internalDate))
          if (!text || !Number.isFinite(at.getTime())) continue
          verifyCurrent()
          const trigger: Trigger = {
            id: stable, source: 'gmail', actor: { source: 'gmail', id: credentials.email }, human: true, addressed: 'direct',
            threads: [{ source: 'gmail', id: threadId }], at: at.toISOString(), text,
            url: `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(threadId)}`,
            meta: { ticketId, messageId: mail.id, threadId },
          }
          const outcome = host.continueTicket(ticketId, trigger)
          if (outcome === 'paused') throw new Later('DSH is paused.')
          if (outcome === 'continued' || outcome === 'duplicate') references.set(own, ticketId)
        }
      }

      const changed = new Set([...byThread].flatMap(([id, roots]) =>
        [...roots.keys()].some(root => !store.get(scanned(recipient, root))) ? [id] : []))
      if (checkpoint) {
        let page: string | undefined
        let latest = checkpoint
        do {
          const params = new URLSearchParams({ startHistoryId: checkpoint, historyTypes: 'messageAdded', labelId: 'SENT', ...(page ? { pageToken: page } : {}) })
          const response = await get(`history?${params}`)
          if (response.status === 404) { checkpoint = undefined; break }
          if (!response.ok) throw new Error(`Gmail history lookup returned HTTP ${response.status}.`)
          const current = history.parse(await response.json())
          latest = current.historyId
          for (const change of current.history) for (const { message } of change.messagesAdded) {
            if (byThread.has(message.threadId)) changed.add(message.threadId)
          }
          page = current.nextPageToken
        } while (page)
        if (checkpoint) checkpoint = latest
      }
      if (!checkpoint) {
        // Capture the head before replaying only known result threads. New messages during replay are deduplicated next poll.
        checkpoint = z.object({ historyId }).parse(await checked('profile')).historyId
        for (const id of byThread.keys()) changed.add(id)
      }
      for (const id of changed) {
        await readThread(id)
        for (const root of byThread.get(id)!.keys()) store.set(scanned(recipient, root), true)
      }
      verifyCurrent()
      store.set(cursor(recipient), checkpoint)
    })
    throw new PollAgain('Waiting for Gmail replies.', pollMs)
  }, { limit: () => host.paused() ? 0 : 1, retry: [5000, 300_000] })
  if (!effects.pending('gmail-replies', 'inbox')) effects.enqueue('gmail-replies', 'inbox', {})
}
