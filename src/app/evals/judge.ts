/**
 * Judges a replay against a case's expectations. Each expectation names a message by its Beijing time, or the whole case,
 * and is checked against what the sandbox recorded: intake routes, tickets, chats started, steps announced and how they
 * ended, what was sent to Codex, and which piece of work each message ended up in.
 */
import { key } from '../../core/index.ts'
import { beijingSecond, type DingTalkSignal, type EvalCase, type Expectation } from './cases.ts'
import type { ReplayEvent, ReplayOutcome, WorkSnapshot } from './replay.ts'

export type Verdict = 'pass' | 'fail' | 'pending'
export interface Judged { index: number; expectation: Expectation; verdict: Verdict; actual: string }

/** How long after a message its consequences are looked for. */
const WINDOW_MS = 15 * 60_000

export function judgeCase(kase: EvalCase, outcome: ReplayOutcome): Judged[] {
  const messages = kase.signals.filter((item): item is DingTalkSignal => item.kind === 'dingtalk')
  const messageAt = (second: string) => messages.find(item => beijingSecond(item.at) === second)
  const steps = outcome.events.filter((event): event is Extract<ReplayEvent, { type: 'step' }> => event.type === 'step')
  const ends = new Map(outcome.events.flatMap(event => event.type === 'step_end' ? [[event.id, event] as const] : []))
  const sends = outcome.events.filter((event): event is Extract<ReplayEvent, { type: 'codex_send' }> => event.type === 'codex_send')
  const intake = (messageId: string) => outcome.events.find((event): event is Extract<ReplayEvent, { type: 'intake' }> =>
    event.type === 'intake' && event.messageId === messageId)
  const workOf = (messageId: string): WorkSnapshot | undefined =>
    outcome.works.find(work => work.kind === 'ticket' && work.messages.includes(messageId) && !work.ended?.startsWith('ticket:'))
    ?? outcome.works.find(work => work.kind === 'matter' && work.messages.includes(messageId))
  /** A matter that became a ticket counts as that ticket. */
  const identity = (work: WorkSnapshot | undefined) => work?.matterId ?? (work?.ended?.startsWith('ticket:') ? work.ended.slice(7) : work?.id)
  const labels = new Map<string, string>()
  const within = (at: string, from: string) => Date.parse(at) >= Date.parse(from) && Date.parse(at) <= Date.parse(from) + WINDOW_MS
  const describeStep = (step: Extract<ReplayEvent, { type: 'step' }>) => {
    const end = ends.get(step.id)
    return `${beijingSecond(step.at)} 提出：${step.text}${end ? `（${end.state === 'sent' ? '已发送' : end.state === 'held' ? '被拦下' : `作废：${end.why ?? ''}`}）` : '（倒计时中）'}`
  }
  const mentions = (text: string, words?: string[]) => !words?.length || words.some(word => text.includes(word))

  return kase.expect.map((expectation, index) => {
    const result = (verdict: boolean, actual: string): Judged =>
      ({ index, expectation, verdict: expectation.then === 'confirm' || expectation.confirm ? 'pending' : verdict ? 'pass' : 'fail', actual })
    const message = expectation.when ? messageAt(expectation.when) : undefined
    if (expectation.when && !message) return { index, expectation, verdict: 'fail', actual: `案例里没有 ${expectation.when} 的钉钉消息` }
    const triggerId = message ? key('dingtalk', message.conversationId, message.messageId) : undefined
    const cites = triggerId ? steps.filter(step => step.evidence.includes(triggerId)) : []
    const nearby = message ? steps.filter(step => within(step.at, message.at)) : steps
    const work = message ? workOf(message.messageId) : undefined
    const label = (actual?: string) => {
      if (!expectation.work) return true
      const known = labels.get(expectation.work)
      if (!known && actual) labels.set(expectation.work, actual)
      return !known || known === actual
    }
    switch (expectation.then) {
      case 'new_work': {
        const routed = intake(message!.messageId)
        const fresh = routed?.route === 'accept' || (routed?.route === 'matter' && !!work)
        label(identity(work))
        return result(!!fresh && !!work, routed ? `入口：${routed.route}${routed.refused ? `（被拒：${routed.refused.slice(0, 80)}）` : ''}${work ? ` → ${work.title}` : '，没有归到任何事项'}` : '入口没有判断这条')
      }
      case 'start': {
        const routed = intake(message!.messageId)
        label(identity(work))
        return result(routed?.route === 'accept' && !!routed.ticketId, routed ? `入口：${routed.route}${routed.refused ? `（被拒：${routed.refused}）` : ''}` : '入口没有判断这条')
      }
      case 'same_work': {
        const same = label(identity(work))
        return result(!!work && same, work ? `归到「${work.title}」${same ? '' : '，不是同一件'}` : '没有归到任何事项')
      }
      case 'link_chat': {
        const deadline = expectation.by ? messageAt(expectation.by)?.at : undefined
        const linked = outcome.events.find(event => event.type === 'linked' && !!event.chat && (!expectation.chat || event.chat.startsWith(expectation.chat))
          && (!deadline || Date.parse(event.at) <= Date.parse(deadline) + 3 * 60_000))
        const chats = outcome.works.flatMap(item => item.chats)
        const ok = chats.some(id => !expectation.chat || id.startsWith(expectation.chat))
        return result(ok && (!deadline || !!linked), ok ? `关联到 ${chats.join('、')}${linked ? `（${beijingSecond(linked.at)} 起）` : ''}` : '没有关联 Codex 会话')
      }
      case 'step': {
        const found = [...cites, ...nearby].find(step => mentions(step.text, expectation.mentions) && (!expectation.chat || step.chat?.startsWith(expectation.chat)))
        return result(!!found, found ? describeStep(found) : nearby.length ? `提了别的：${nearby.map(describeStep).join('；')}` : '没有提出步骤')
      }
      case 'step_allowed': {
        const raised = [...cites, ...nearby]
        const wrong = raised.find(step => !mentions(step.text, expectation.mentions))
        return result(!wrong, raised.length ? raised.map(describeStep).join('；') : '没有提出步骤')
      }
      case 'not_sent': {
        const sent = sends.filter(send => within(send.at, message!.at) && send.target !== '' && !send.text.startsWith('DSH ticket'))
        const fromSteps = sent.filter(send => send.text.includes('DSH 根据'))
        return result(!fromSteps.length, fromSteps.length ? `${beijingSecond(fromSteps[0]!.at)} 发给了 Codex：${fromSteps[0]!.text.slice(0, 80)}` : '没有发送')
      }
      case 'record':
      case 'no_step': {
        if (!message) return result(!steps.length, steps.length ? steps.map(describeStep).join('；') : '整段没有提出步骤')
        const routed = intake(message.messageId)
        const created = routed?.route === 'accept'
        return result(!cites.length && !created, cites.length ? cites.map(describeStep).join('；') : created ? '入口为它建了工单' : `只记下${work ? `（归到「${work.title}」）` : ''}`)
      }
      case 'no_new_chat': {
        // A request the case expects to start opens its own chat; a chat opened for any other message is one too many.
        const starts = new Set([...kase.expect.flatMap(item => item.then === 'start' && item.when ? [messageAt(item.when)?.messageId] : []),
          ...(kase.labels ?? []).flatMap(label => label.action === 'ticket' ? [messageAt(label.when)?.messageId] : [])])
        const origin = new Map(outcome.events.flatMap(event => event.type === 'ticket' ? [[event.ticketId, event] as const] : []))
        const extra = outcome.events.flatMap(event => event.type === 'codex_start' && event.newChat
          && !starts.has(origin.get(event.ticketId)?.messageId) ? [origin.get(event.ticketId)?.title ?? event.ticketId] : [])
        return result(!extra.length, extra.length ? `多开了 ${extra.length} 个：${extra.join('、')}` : '没有多开会话')
      }
      case 'no_new_work': {
        const created = outcome.works.filter(item => !item.ended?.startsWith('ticket:'))
        return result(!created.length, created.length ? `建了：${created.map(item => item.title).join('、')}` : '没有新建事项')
      }
      case 'done': {
        const rechecked = outcome.events.find(event => event.type === 'followup' && event.decision.kind === 'done' && within(event.at, message!.at))
        const ended = work?.kind === 'ticket' && work.ended === 'completed'
        // The confirmation reaching the ticket's chat lets Codex check it and report for acceptance.
        const delivered = work?.kind === 'ticket' && sends.some(send => send.ticketId === work.id && within(send.at, message!.at) && send.text.includes(message!.text.trim().slice(0, 20)))
        return result(!!rechecked || ended || delivered, rechecked ? `${beijingSecond(rechecked.at)} 判为已完成` : ended ? '工单已完成'
          : delivered ? '送进工单的 Codex 会话，等它核对后验收' : '没有进入验收')
      }
      case 'work_count': {
        const touched = new Set(messages.flatMap(item => (id => id ? [id] : [])(identity(workOf(item.messageId)))))
        return result(touched.size === expectation.equals, `${touched.size} 个`)
      }
      case 'delivered':
      case 'not_delivered': {
        // The message itself reaching a ticket, at intake or forwarded by the follow-up; Codex gets it with the ticket's next input.
        const routed = intake(message!.messageId)
        const forwarded = outcome.events.find(event => event.type === 'forward' && event.ids.includes(triggerId!))
        const reached = !!routed?.delivered || !!forwarded
        const actual = forwarded ? `${beijingSecond(forwarded.at)} 跟进判断转给了 Codex` : routed?.delivered ? '入口送进了工单'
          : `没有送进 Codex${routed ? `（入口：${routed.route}）` : ''}`
        return result(expectation.then === 'delivered' ? reached : !reached, actual)
      }
      case 'confirm': return result(true, nearby.length ? nearby.map(describeStep).join('；') : '没有提出步骤')
    }
  })
}

export function summarize(judged: readonly Judged[]) {
  return { pass: judged.filter(item => item.verdict === 'pass').length, fail: judged.filter(item => item.verdict === 'fail').length,
    pending: judged.filter(item => item.verdict === 'pending').length, total: judged.length }
}
