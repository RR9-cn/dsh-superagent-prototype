/** Tells the operator about their Codex tickets in their own DingTalk self-chat, through their own DWS account. */
import { following,needsApproval,primaryTickets } from './matter-return.ts'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { z } from 'zod'
import { latestReport, ticketStage, type Ticket } from '../core/index.ts'
import { readPilotJson, type PilotCommand } from '../infra/pilot-cli.ts'
import { family } from '../kv.ts'
import { dingTalkMeta } from '../sources/dingtalk.ts'
import type { DingTalkCli } from '../sources/dingtalk-listener.ts'
import { Later, PollAgain, type Effects } from './effects.ts'
import type { Store } from './store.ts'
import { currentReminder, reminderState } from './ticket-reminders.ts'
import { currentWaiting, messagesSince } from './ticket-waiting.ts'
import { countdownMinutes, currentStep, stepQuote, workStep } from './work-steps.ts'
import { preview } from './views/text.ts'

/** Every notice starts with this mark, so the listener and the memory pull never take one for a request. */
export const NOTICE_MARK = '【SuperAgent】'
export type NoticeKind = 'created' | 'attention' | 'reminder' | 'completed' | 'stopped' | 'step' | 'held'
const SCAN_MS = 30_000
const native = z.string().regex(/^[\w:@.+=/-]{1,160}$/)
const sendResult = z.object({ result: z.object({ result: z.object({ openTaskId: native }) }) })
const replyResult = z.object({ conversationId: native, referencedMessage: z.object({ messageId: native }),
  result: z.object({ openTaskId: native }) })
const sendStatus = z.object({ messageRef: z.object({ openConversationId: native, openMessageId: native }) })
const receipt = family<{ state: 'sending'; taskId?: string } | { state: 'sent'; messageId: string; conversationId: string }
  | { state: 'skipped' }>('dingtalk-notice-receipt:')
/** A sent notice by its DingTalk message ID, so a reply that quotes it can reach its ticket. */
export const sentNotice = family<{ ticketId: string; conversationId: string; at?: string; workId?: string }>('dingtalk-notice:')
const STATUS: Record<string, string> = { answer: '需要你回答', review: '做完了，等你验收', acceptance_failed: '自动验收没通过',
  failed: '执行失败', blocked: '卡住了', delivery: '输入没送到 Codex' }

export const isOwnNotice = (text: string): boolean => text.trimStart().startsWith(NOTICE_MARK)
/** A short reply that only says to stop, such as 「不用做了」 or 「算了」; anything longer goes to the ticket as usual. */
export function stopRequest(text: string): boolean {
  const message = text.normalize('NFKC').replace(/\s/g, '').replace(/[。.!！~～]+$/u, '')
  return /^(?:那|这个|这单|这张)?(?:就)?(?:不用(?:再)?(?:做|弄|搞|跟|管)?了|不要(?:再)?(?:做|弄|搞)了|别(?:再)?(?:做|弄|搞)了|不做了|算了|取消(?:掉)?|停(?:下|掉)?)(?:吧|啊|了)?$/u.test(message)
}

/** The operator's self-chat, known once a notice was delivered there, and the operator's DingTalk ID, its only writer. */
export function operatorChat(store: Pick<Store, 'db'>): { selfChat?: string; operator?: string } {
  const chat = store.db.prepare("SELECT value ->> '$.conversationId' AS id FROM kv WHERE key GLOB 'dingtalk-notice:*' LIMIT 1").get()
  const selfChat = typeof chat?.id === 'string' ? chat.id : undefined
  if (!selfChat) return {}
  const writer = store.db.prepare(`SELECT value ->> '$.actor.id' AS id FROM trigger WHERE value ->> '$.source' = 'dingtalk'
    AND value ->> '$.meta.conversationId' = ? ORDER BY rowid LIMIT 1`).get(selfChat)
  return { selfChat, ...(typeof writer?.id === 'string' ? { operator: writer.id } : {}) }
}

const noticeId = (ticketId: string, kind: NoticeKind, key: string) =>
  createHash('sha256').update(ticketId).update('\0').update(kind).update('\0').update(key).digest('hex').slice(0, 32)

/** The person stage a notice belongs to; a new report or change asks for a new notice. */
export function attentionKey(ticket: Ticket): string | undefined {
  if (ticket.ended || ticket.executionTarget !== 'codex') return undefined
  const stage = ticketStage(ticket)
  return stage.stage === 'person' ? `${stage.action}:${latestReport(ticket)?.at ?? ticket.updatedAt}` : undefined
}

function keyOf(store: Pick<Store, 'get'>, ticket: Ticket, kind: NoticeKind): string | undefined {
  switch (kind) {
    case 'created': return ticket.createdAt
    case 'attention': return following(store,ticket) ? undefined : attentionKey(ticket)
    case 'reminder': return currentReminder(store, ticket)?.key
    case 'completed': return ticket.ended?.outcome === 'completed' ? ticket.ended.at : undefined
    case 'stopped': return ticket.ended?.outcome === 'stopped' && ticket.ended.by === 'human' ? ticket.ended.at : undefined
    case 'step': return currentStep(store, ticket.id)?.id
    case 'held': { const step = store.get(workStep(ticket.id)); return step?.state === 'held' ? step.id : undefined }
  }
}

/** The notice text: first person, the conclusion first, with what to do next. */
export function noticeText(store: Pick<Store, 'get' | 'db' | 'triggers'>, ticket: Ticket, kind: NoticeKind): string {
  const title = `「${preview(ticket.title, 60)}」`
  const report = latestReport(ticket)
  const summary = report?.summary ? preview(report.summary.replace(/^(自动验收未通过|待人工验收|自动验收通过)\n/, ''), 220) : ''
  const reply = '直接回复这条消息，我会转给这张工单。'
  const stage = ticketStage(ticket)
  switch (kind) {
    case 'created': {
      const project = ticket.codexTarget?.workspace ? basename(ticket.codexTarget.workspace) : undefined
      return `${NOTICE_MARK}我接了${title}${project ? `，在 ${project} 里做` : ''}。做完或卡住会告诉你。`
    }
    case 'attention': {
      if (stage.stage !== 'person') return ''
      if (stage.action === 'answer') {
        return `${NOTICE_MARK}${title}需要你回答：${ticket.attention?.question ?? summary}\n${reply}不做了就回「不用做了」。`
      }
      if (stage.action === 'delivery') return `${NOTICE_MARK}${title}输入没送到 Codex：${preview(ticket.delivery?.error ?? '', 160)}`
      const next = stage.action === 'review' ? '\n在 Mate 便签上点「完成验收」，或回复要改哪里。'
        : stage.action === 'acceptance_failed' ? '\n核对后可在 Mate 上人工确认完成，或回复要改哪里。' : `\n${reply}`
      return `${NOTICE_MARK}${title}${STATUS[stage.action] ?? '等你处理'}${summary ? `：\n${summary}` : '。'}${next}`
    }
    case 'reminder': {
      const waiting = currentWaiting(store, ticket)
      if (waiting && reminderState(store, ticket)?.overdue) {
        const conversation = dingTalkMeta(store.triggers.get(ticket.origin.triggerId)?.meta)?.conversationId
        const count = conversation ? messagesSince(store, conversation, waiting.since).count : 0
        const time = waiting.until && new Date(Date.parse(waiting.until) + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ')
        return `${NOTICE_MARK}${title}${waiting.for}${time ? `约定 ${time} 前` : ''}给${waiting.what}，到现在没动静。`
          + (count ? `原会话之后有 ${count} 条新消息，看一眼是不是已经给了。` : '原会话之后没有新消息。')
      }
      const hours = Math.floor((Date.now() - Date.parse(ticket.updatedAt)) / 3_600_000)
      return `${NOTICE_MARK}${title}${stage.stage === 'person' ? STATUS[stage.action] ?? '等你处理' : '等你处理'}，已经放了 ${hours} 小时，还没人处理。`
    }
    case 'completed': {
      const how = ticket.ended?.by === 'human' ? '你已确认完成' : '自动验收通过'
      return `${NOTICE_MARK}${title}完成了（${how}）。${summary && ticket.ended?.by !== 'human' ? `\n${summary}` : ''}`
    }
    case 'stopped': return `${NOTICE_MARK}好，${title}我停了，不再做。`
    case 'step': {
      const step = currentStep(store, ticket.id)
      if (!step) return ''
      return `${NOTICE_MARK}${title}${stepQuote(step)}。${countdownMinutes(step)} 分钟后我让 Codex 接着做：${preview(step.step, 200)}\n不用回我，要拦就回复「等等」。`
    }
    case 'held': {
      const step = store.get(workStep(ticket.id))
      return step?.state === 'held' ? `${NOTICE_MARK}好，${title}这一步先不做：${preview(step.step, 120)}` : ''
    }
  }
}

/**
 * The message a new notice should quote so a ticket's exchange stays in one chain: the latest of its notices, the person's
 * messages that reached it and its original request, all in the self-chat. A ticket's first notice about a request from
 * elsewhere is a plain message.
 */
export function replyTarget(store: Pick<Store, 'db' | 'triggers'>, ticket: Ticket, selfChat: string | undefined):
  { messageId: string; sender: string } | undefined {
  if (!selfChat) return undefined
  const origin = store.triggers.get(ticket.origin.triggerId)
  const meta = dingTalkMeta(origin?.meta)
  const own = origin && meta?.conversationId === selfChat ? meta : undefined
  const candidates: { messageId: string; sender: string; at: string }[] = own ? [{ messageId: own.messageId, sender: own.senderId, at: origin!.at }] : []
  for (const input of ticket.inputs) {
    if (input.kind !== 'trigger' || input.context) continue
    const trigger = store.triggers.get(input.triggerId)
    const seen = trigger?.human && dingTalkMeta(trigger.meta)
    if (trigger && seen && seen.conversationId === selfChat) candidates.push({ messageId: seen.messageId, sender: seen.senderId, at: trigger.at })
  }
  const rows = store.db.prepare(`SELECT substr(key, length('dingtalk-notice:') + 1) AS id, value ->> '$.at' AS at FROM kv
    WHERE key GLOB 'dingtalk-notice:*' AND value ->> '$.ticketId' = ? AND value ->> '$.conversationId' = ?`).all(ticket.id, selfChat)
  // Notices are sent as the operator, the only writer of their self-chat.
  const operator = own?.senderId ?? operatorChat(store).operator
  if (operator) for (const row of rows) candidates.push({ messageId: String(row.id), sender: operator, at: typeof row.at === 'string' ? row.at : '' })
  const latest = candidates.sort((a, b) => b.at.localeCompare(a.at))[0]
  if (!latest) return undefined
  return { messageId: latest.messageId, sender: latest.sender }
}

export function dingTalkNotices(host: {
  store: Pick<Store, 'tickets' | 'triggers' | 'get' | 'set' | 'atomic' | 'db'>
  effects: Pick<Effects, 'handle' | 'enqueue' | 'pending'>
  command: PilotCommand
  dws: DingTalkCli
  authorized(ticket: Ticket): boolean
  paused(): boolean
  lifetime: AbortSignal
  collected?(message: { conversationId: string; messageId: string; work: string; at: number; text?: string }): void
  /** Whether the operator is working in the ticket's Codex chat right now, where they already see what needs them. */
  operatorActive?(ticket: Ticket): boolean
}): ((ticket: Ticket, kind: NoticeKind) => void) & { say(id: string, text: string, workId: string): void } {
  const { store, effects, dws: config } = host
  const operator = config.profile.split(':')[1]
  const dws = async (args: string[], action: string) => readPilotJson(await host.command(config.cli,
    [...args, '--profile', config.profile, '--format', 'json'], { signal: host.lifetime }), action)
  /** The self-chat the notices land in, once the first one was delivered. */
  const selfChat = (): string | undefined => {
    const row = store.db.prepare("SELECT value ->> '$.conversationId' AS id FROM kv WHERE key GLOB 'dingtalk-notice:*' LIMIT 1").get()
    return typeof row?.id === 'string' ? row.id : undefined
  }
  const notify = (ticket: Ticket, kind: NoticeKind) => {
    const key = keyOf(store, ticket, kind)
    if (!operator || !key || !host.authorized(ticket)) return
    const id = noticeId(ticket.id, kind, key)
    if (!store.get(receipt(id)) && !effects.pending('dingtalk-notify', id)) {
      effects.enqueue('dingtalk-notify', id, { ticketId: ticket.id, kind, key })
    }
  }
  effects.handle('dingtalk-notify', async ({ ticketId, kind, key }, id) => {
    const previous = store.get(receipt(id))
    if (previous?.state === 'sent' || previous?.state === 'skipped') return
    const ticket = store.tickets.get(ticketId)
    if (!ticket || !host.authorized(ticket) || keyOf(store, ticket, kind) !== key) { store.set(receipt(id), { state: 'skipped' }); return }
    if (!operator) { store.set(receipt(id), { state: 'skipped' }); return }
    if (host.paused() || host.lifetime.aborted) throw new Later('DingTalk notices are paused.')
    if (!previous && kind === 'attention' && host.operatorActive?.(ticket) && !needsApproval(ticket)) {
      if (ticket.matterId) throw new Later('Recheck the question after operator activity',60_000)
      store.set(receipt(id), { state: 'skipped' })
      return
    }
    let taskId = previous?.state === 'sending' ? previous.taskId : undefined
    if (!taskId) {
      const self = selfChat()
      const text = noticeText(store, ticket, kind)
      if (!text) { store.set(receipt(id), { state: 'skipped' }); return }
      const target = replyTarget(store, ticket, self)
      store.set(receipt(id), { state: 'sending' })
      // The idempotency key makes a resend after a lost response deliver at most one message.
      if (target) {
        const replied = replyResult.safeParse(await dws(['chat', '+messages-reply', '--group', self!, '--message-id', target.messageId,
          '--ref-sender', target.sender, '--content', text, '--uuid', id, '--yes'], 'DWS notice reply')).data
        if (!replied || replied.conversationId !== self || replied.referencedMessage.messageId !== target.messageId) {
          throw new Error('DWS did not confirm the notice reply target.')
        }
        taskId = replied.result.openTaskId
      } else {
        const sent = sendResult.safeParse(await dws(['chat', '+messages-send', '--as', 'user', '--user', operator, '--text', text,
          '--idempotency-key', id, '--yes'], 'DWS notice send')).data
        if (!sent) throw new Error('DWS did not return a send task for the notice.')
        taskId = sent.result.result.openTaskId
      }
      store.set(receipt(id), { state: 'sending', taskId })
    }
    const status = sendStatus.safeParse(await dws(['chat', '+messages-query-send-status', '--open-task-id', taskId],
      'DWS notice status')).data
    if (!status) throw new Later('Waiting for DingTalk to deliver the notice.', 3000)
    const { openConversationId: conversationId, openMessageId: messageId } = status.messageRef
    store.atomic(() => {
      store.set(receipt(id), { state: 'sent', messageId, conversationId })
      store.set(sentNotice(messageId), { ticketId, conversationId, at: new Date().toISOString() })
    })
    host.collected?.({ conversationId, messageId, work: ticketId, at: Date.now() })
  }, { limit: () => host.paused() ? 0 : 1, retry: [5000, 300_000] })
  effects.handle('dingtalk-notify-scan', async () => {
    if (!host.paused()) store.atomic(() => { for (const ticket of primaryTickets(store,store.tickets.open())) notify(ticket, 'attention') })
    throw new PollAgain('Next check for tickets that need you', SCAN_MS)
  }, { limit: () => host.paused() ? 0 : 1 })
  if (!effects.pending('dingtalk-notify-scan', 'scan')) effects.enqueue('dingtalk-notify-scan', 'scan', {})
  // A message about a piece of work rather than a ticket's notice chain, such as a step it is about to take in a matter's chat.
  effects.handle('dingtalk-say', async ({ text, workId }, id) => {
    const previous = store.get(receipt(id))
    if (previous?.state === 'sent' || previous?.state === 'skipped') return
    if (!operator) { store.set(receipt(id), { state: 'skipped' }); return }
    if (host.paused() || host.lifetime.aborted) throw new Later('DingTalk notices are paused.')
    let taskId = previous?.state === 'sending' ? previous.taskId : undefined
    if (!taskId) {
      store.set(receipt(id), { state: 'sending' })
      const sent = sendResult.safeParse(await dws(['chat', '+messages-send', '--as', 'user', '--user', operator, '--text', text,
        '--idempotency-key', id, '--yes'], 'DWS notice send')).data
      if (!sent) throw new Error('DWS did not return a send task for the notice.')
      taskId = sent.result.result.openTaskId
      store.set(receipt(id), { state: 'sending', taskId })
    }
    const status = sendStatus.safeParse(await dws(['chat', '+messages-query-send-status', '--open-task-id', taskId],
      'DWS notice status')).data
    if (!status) throw new Later('Waiting for DingTalk to deliver the notice.', 3000)
    const { openConversationId: conversationId, openMessageId: messageId } = status.messageRef
    store.atomic(() => {
      store.set(receipt(id), { state: 'sent', messageId, conversationId })
      store.set(sentNotice(messageId), { ticketId: '', conversationId, at: new Date().toISOString(), workId })
    })
    host.collected?.({ conversationId, messageId, work: workId, at: Date.now(), text })
  }, { limit: () => host.paused() ? 0 : 1, retry: [5000, 300_000] })
  const say = (id: string, text: string, workId: string) => {
    if (!operator || store.get(receipt(id)) || effects.pending('dingtalk-say', id)) return
    effects.enqueue('dingtalk-say', id, { text, workId })
  }
  return Object.assign(notify, { say })
}
