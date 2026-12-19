/** Keep source claims and questions separate from verified ticket outcomes. */
export const signalLabel = { progress: '新进展', hypothesis: '临时判断', pending: '待确认' } as const
export type MemorySignal = keyof typeof signalLabel

export function routineAcknowledgement(text: string): boolean {
  const value = text.normalize('NFKC').replace(/[，,。.!！\s]/gu, '')
  return /^(?:收到|好的?|明白|谢谢|辛苦了?|嗯|OK|了解|没问题)+$/iu.test(value)
}

export function memorySignal(text: string): MemorySignal | undefined {
  const value = text.normalize('NFKC').trim()
  if (routineAcknowledgement(value)) return
  if (/(?:请确认|待确认|待发布|待验收|等待|还缺|尚未|未通过|待核实|待验证|能否|是否|什么时候|卡在|blocked|pending|waiting for|needs? verification)/iu.test(value)) return 'pending'
  if (/(?:怀疑|可能|初步判断|猜测|推测|暂定|初步定位|suspect|possibly|hypothesis)/iu.test(value)) return 'hypothesis'
  if (/(?:上线|发布|回滚|恢复|故障|报错|复现|排查|修复|验证|验收|通过|成功|失败|完成|完结|结案|进展|推进|下一步|任务号|release|deployed|rolled back|verified|resolved|reproduced|completed|succeeded|failed|close (?:this|the) ticket)/iu.test(value)) return 'progress'
}
import { key, latestAssignment, type Ticket, type Trigger } from '../core/index.ts'
import { DINGTALK, dingTalkMeta } from '../sources/dingtalk.ts'
import type { Store } from './store.ts'


/** A result with a same-conversation quote or full DSH ticket ID may answer work that is actually waiting. */
export function waitingDingTalkResult(store: Pick<Store, 'read' | 'triggers'>, message: Pick<Trigger, 'text' | 'meta' | 'at'>): Ticket | undefined {
  const meta = dingTalkMeta(message.meta)
  const text = message.text.normalize('NFKC').trim()
  const failedCheck = /(?:测试|验证|验收|复测|联调)(?:未通过|不通过)/u.test(text)
  const reportsResult = /(?:已(?:复现|验证|验收|完成|修复|发布|回滚|恢复)|(?:测试|验证|验收|复测|联调)(?:已)?(?:通过|失败|完成)|复现了|结果(?:是|为|如下)|\b(?:verified|reproduced|passed|failed|completed|deployed|restored)\b)/iu.test(text)
  if (!meta || (!failedCheck && !reportsResult) || /[?？]$|如果|假如|是否|能否|可能|怀疑|待验证|待确认/iu.test(text)) return
  const tokens = new Set(text.toLowerCase().match(/[a-z0-9_-]+/g))
  const quoteId = meta.quotedMessageId && key(DINGTALK, meta.conversationId, meta.quotedMessageId)
  const quote = quoteId ? store.triggers.disposition(quoteId) : undefined
  const candidates = store.read.openDingTalkTickets(meta.conversationId, message.at).filter(ticket =>
    tokens.has(ticket.id) || (!!quote && !quote.filtered && (ticket.origin.triggerId === quoteId
      || (quote.fanout.includes(ticket.id) && !quote.context?.includes(ticket.id)))))
  if (candidates.length !== 1) return
  const ticket = candidates[0]!
  const state = latestAssignment(ticket)?.report?.state
  return ticket.attention || state === 'waiting' || state === 'review' || state === 'blocked' || state === 'ready' ? ticket : undefined
}

/** Fragments need a referent. They carry neither a request nor a result. */
export function shortAddition(text: string) {
  const value = text.normalize('NFKC').trim()
  if (/请|帮我|麻烦|安排|执行|发布|上线|部署|验收|完成|失败|成功|[?？]/u.test(value)) return false
  return value.length <= 40 && /^(?:(?:版本号?|更正|改成|纠正|应该是|不对|补充|写错了)[ ,:]*.{1,24}|v?\d+(?:\.\d+){1,4}(?:[-+]\w+)?|(?:iOS|安卓|Android|官网|测试环境|正式环境)(?:端|的)?)$/iu.test(value)
}
