import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Effects } from '../src/app/effects.ts'
import { Store } from '../src/app/store.ts'
import { sentNotice } from '../src/app/dingtalk-notify.ts'
import { MatterMemory } from '../src/app/matter-memory.ts'
import { mateSnapshot } from '../src/app/mate.ts'
import {
  FOLLOWUP_QUIET_MS, FollowupDecision, chatStep, chatStepText, conversationFollowup, conversationMessages, currentChatStep,
  findOperatorChat, followConversations, followedConversations, holdChatStep, previewFollowup, type FollowupInput,
} from '../src/app/conversation-followup.ts'
import { STEP_COUNTDOWN_MS } from '../src/app/ticket-steps.ts'
import type { CodexActivity } from '../src/executor/codex-activity.ts'
import type { ThreadTurn } from '../src/executor/codex-thread-log.ts'
import { HealthBoard } from '../src/infra/health.ts'

const MINUTE = 60_000
/** 10:56 Beijing time. */
const at = '2026-12-11T02:56:00.000Z'
const later = (minutes: number) => new Date(Date.parse(at) + minutes * MINUTE).toISOString()
const CHAT = 'zhaoyang'
let directory: string
let store: Store
let clock: number
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'conversation-followup-'))
  store = new Store(join(directory, 'state.sqlite'))
  clock = Date.parse(later(30))
  // The operator's self-chat and its only writer.
  store.set(sentNotice('n'), { ticketId: 'none', conversationId: 'self' })
  message('self-1', -60, '自聊', 'me', 'self')
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

function message(id: string, minutes: number, text: string, sender = 'chaoyang', conversationId = CHAT) {
  store.triggers.save({ id, source: 'dingtalk', actor: { source: 'dingtalk', id: sender }, threads: [{ source: 'dingtalk', id }],
    at: later(minutes), human: true, addressed: 'direct', text,
    meta: { conversationId, messageId: `m-${id}`, senderId: sender, threadRootId: `m-${id}` } })
  store.triggers.saveDisposition(id, { fanout: [], at: later(minutes) })
}
/** A matter as the per-message intake files it. */
function matter(id: string, minutes: number, title: string, messageId: string) {
  const memory = new MatterMemory(store)
  const trigger = store.triggers.get(messageId)!
  const evidenceId = `matter-dingtalk-${messageId}`
  memory.observe(evidenceId, { source: 'DingTalk', at: later(minutes), group: CHAT, reference: `m-${messageId}`, content: trigger.text,
    triggerId: messageId, sender: trigger.actor.id })
  memory.save({ evidence_id: evidenceId, title, background: '', progress: trigger.text, next: '', action: 'wait', reason: '' })
  const saved = memory.list().find(item => item.title === title)!
  return { ...saved, given: id }
}
function conversation() {
  message('want', 0, '老孙，我想把公司那个中转站加到流水线里', 'me')
  message('perm', 4, '应该是权限问题，我处理下，稍等')
  message('try', 17, '试试')
  message('pasted', 23, '重试后，制品上传成功了，生成了 Artifacts_1001:2。但 Batch 还没发布。部署主机下载制品时返回 403，10.0.0.8 不在 IP 白名单里。', 'me')
  message('open', 27, '放开了')
  message('ok', 27.1, '好的')
  const first = matter('first', 0, '把公司中转站接入流水线', 'want')
  const second = matter('second', 17, '云效 IP 白名单放行后重试主机部署', 'try')
  return { first, second }
}
const activity: CodexActivity = { threadId: '00000000-0000-4000-8000-000000000001', workspace: '/work/relay', title: '中转站流水线',
  state: 'finished', at: later(23) }
const turns: ThreadTurn[] = [{ id: 't1', by: 'operator', startedAt: Date.parse(later(18)), endedAt: Date.parse(later(23)), status: 'completed',
  text: '再试试', final: '重试后，**制品上传成功了**，生成了 `Artifacts_1001:2`。但 Batch 还没发布。部署主机下载制品时返回 `403`，**`10.0.0.8` 不在 IP 白名单里**。', items: [] }]

it('follows conversations with an open matter and reads what was said since, without routine replies', () => {
  const { first } = conversation()
  const followed = followedConversations(store, clock)
  expect([...followed.keys()]).toEqual([CHAT])
  const messages = conversationMessages(store, CHAT, followed.get(CHAT)!, undefined, clock)
  expect(messages.map(item => [item.id, item.from])).toEqual([['want', 'operator'], ['perm', 'other'], ['try', 'other'],
    ['pasted', 'operator'], ['open', 'other']])
  expect(conversationMessages(store, CHAT, [first], { through: later(23), seen: ['pasted'], day: '', judged: 0, acted: 0, decisions: [] }, clock)
    .map(item => item.id)).toEqual(['open'])
})

it('finds the operator’s Codex chat from a reply they pasted into the conversation', async () => {
  conversation()
  const messages = conversationMessages(store, CHAT, followedConversations(store, clock).get(CHAT)!, undefined, clock)
  const other = { ...activity, threadId: 'other', title: '别的' }
  const read = vi.fn(async (chat: CodexActivity) => chat.threadId === activity.threadId ? turns : [])
  expect(await findOperatorChat(messages, [other, activity], read)).toMatchObject({ threadId: activity.threadId, workspace: '/work/relay' })
  expect(await findOperatorChat(messages.filter(item => item.id !== 'pasted'), [activity], read)).toBeUndefined()
})

it('drops a malformed field instead of failing the whole look', () => {
  expect(FollowupDecision.parse({ matter: { matter_id: 'a', action: 'later', progress: 5 }, step: { text: '' }, extra: 1 }))
    .toEqual({ matter: { matter_id: 'a' } })
})

function start(judge: (input: FollowupInput) => Promise<FollowupDecision>, options: { turns?: ThreadTurn[] } = {}) {
  const effects = new Effects(store, new HealthBoard(), () => clock)
  const send = vi.fn(async () => 'sent' as const)
  const say = vi.fn()
  followConversations({ store, effects, judge, paused: () => false, now: () => clock,
    activities: async () => [activity], turns: async () => options.turns ?? turns, send, say })
  effects.start()
  return { effects, send, say }
}

it('folds the duplicate matter, announces the unlocked step, and sends it to the operator’s chat after the countdown', async () => {
  const { first, second } = conversation()
  const inputs: FollowupInput[] = []
  const { effects, send, say } = start(async input => {
    inputs.push(input)
    return { matter: { matter_id: first.id, progress: '白名单已放开，待重试主机部署', next: '重试主机部署', action: 'act' },
      merge_ids: [second.id], step: { text: '重试第 #2 次运行的「主机部署」，复用已上传制品，确认 Batch 新进程', evidence_ids: ['open'], reason: '孙工说放开了' } }
  })
  await effects.idle()
  await vi.waitFor(() => expect(inputs).toHaveLength(1))
  await effects.idle()
  expect(inputs[0]).toMatchObject({ conversation: CHAT, operator_codex_chat: { title: '中转站流水线', running: false } })
  expect(inputs[0]!.matters.map(item => item.matter_id).sort()).toEqual([first.id, second.id].sort())
  const kept = new MatterMemory(store).list()
  expect(kept.map(item => item.id)).toEqual([first.id])
  expect(kept[0]).toMatchObject({ progress: '白名单已放开，待重试主机部署', next: '重试主机部署', action: 'act' })
  expect(kept[0]!.sources.map(source => source.reference)).toEqual(expect.arrayContaining(['m-want', 'm-try', 'm-open', 'm-pasted']))
  expect(store.get(conversationFollowup(CHAT))).toMatchObject({ through: later(27), judged: 1, acted: 1, chat: { threadId: activity.threadId } })
  const step = currentChatStep(store, CHAT)!
  expect(step).toMatchObject({ matterId: first.id, evidence: [{ id: 'open', text: '放开了' }] })
  expect(say).toHaveBeenCalledWith(step.id, expect.stringContaining('原会话里对方说「放开了」'), CHAT)
  expect(say.mock.calls[0]![1]).toContain('2 分钟后我在你的 Codex 会话「中转站流水线」里接着做')
  expect(mateSnapshot(store, clock).matters[0]).toMatchObject({ id: first.id, step: { id: step.id, conversationId: CHAT, chat: '中转站流水线' } })

  clock += STEP_COUNTDOWN_MS
  await effects.idle()
  // The operator's own turn there ended nine minutes ago: it waits until ten minutes have passed.
  expect(send).not.toHaveBeenCalled()
  clock += 2 * MINUTE
  await effects.idle()
  expect(send).toHaveBeenCalledTimes(1)
  expect(send.mock.calls[0]).toEqual([expect.objectContaining({ threadId: activity.threadId }), chatStepText(step)])
  expect(chatStepText(step)).toContain('- 12-11 11:23 对方：「放开了」')
  expect(store.get(chatStep(CHAT))).toMatchObject({ state: 'sent' })
  // Nothing new was said, so it does not look again.
  clock += 10 * MINUTE
  await effects.idle()
  expect(inputs).toHaveLength(1)
  await effects.drain()
})

it('keeps the messages with the newest matter when the review gives nothing usable, and sends no step without a chat', async () => {
  const { second } = conversation()
  const effects = new Effects(store, new HealthBoard(), () => clock)
  const send = vi.fn()
  followConversations({ store, effects, paused: () => false, now: () => clock, send,
    judge: async () => ({ step: { text: '重试主机部署', evidence_ids: ['open'] } }) })
  effects.start()
  await effects.idle()
  await vi.waitFor(() => expect(store.get(conversationFollowup(CHAT))).toBeDefined())
  expect(new MatterMemory(store).list().find(item => item.id === second.id)!.sources.map(source => source.reference))
    .toEqual(expect.arrayContaining(['m-open', 'm-pasted']))
  expect(currentChatStep(store, CHAT)).toBeUndefined()
  await effects.drain()
})

it('does not send a held step, and drops one the operator already did in the chat', async () => {
  conversation()
  const judge = vi.fn(async (input: FollowupInput) => ({ matter: { matter_id: input.matters[0]!.matter_id },
    step: { text: '重试主机部署', evidence_ids: ['open'] } }))
  const mine: ThreadTurn[] = [...turns]
  const { effects, send } = start(judge, { turns: mine })
  await effects.idle()
  await vi.waitFor(() => expect(currentChatStep(store, CHAT)).toBeDefined())
  const step = currentChatStep(store, CHAT)!
  expect(holdChatStep(store, CHAT, 'other', 'Mate')).toBeUndefined()
  expect(holdChatStep(store, CHAT, step.id, 'Mate')).toMatchObject({ state: 'held' })
  clock += STEP_COUNTDOWN_MS
  await effects.idle()
  expect(send).not.toHaveBeenCalled()

  message('again', 40, '再试一下呢')
  clock = Date.parse(later(40)) + FOLLOWUP_QUIET_MS
  await effects.idle()
  await vi.waitFor(() => expect(currentChatStep(store, CHAT)?.id).not.toBe(step.id))
  mine.push({ id: 't2', by: 'operator', startedAt: clock + 1000, status: 'completed', text: '在试一下', items: [] })
  clock += STEP_COUNTDOWN_MS
  await effects.idle()
  expect(send).not.toHaveBeenCalled()
  expect(store.get(chatStep(CHAT))).toMatchObject({ state: 'dropped', why: '你已经在这个 Codex 会话里接着做了' })
  await effects.drain()
})

it('leaves the self-chat, ticketed and stale matters alone', () => {
  message('self-2', 0, '自聊里记一下', 'me', 'self')
  const memory = new MatterMemory(store)
  memory.observe('e-self', { source: 'DingTalk', at: later(0), group: 'self', reference: 'm-self-2', content: '自聊里记一下' })
  memory.save({ evidence_id: 'e-self', title: '自聊事项', background: '', progress: '记一下', next: '', action: 'wait', reason: '' })
  expect(followedConversations(store, clock).size).toBe(0)
  conversation()
  expect(followedConversations(store, Date.parse(later(0)) + 4 * 24 * 3_600_000).size).toBe(0)
})

it('previews one look without saving, announcing or sending', async () => {
  conversation()
  const judge = vi.fn(async () => ({ step: { text: '重试主机部署', evidence_ids: ['open'] } }))
  const preview = await previewFollowup({ store, judge, activities: async () => [activity], turns: async () => turns }, CHAT, clock)
  expect(preview).toMatchObject({ matters: 2, messages: 5, chat: { threadId: activity.threadId }, decision: { step: { text: '重试主机部署' } } })
  expect(store.get(conversationFollowup(CHAT))).toBeUndefined()
  expect(currentChatStep(store, CHAT)).toBeUndefined()
  expect(new MatterMemory(store).list()).toHaveLength(2)
})
