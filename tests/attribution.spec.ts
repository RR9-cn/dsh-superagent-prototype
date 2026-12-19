import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { sentNotice } from '../src/app/dingtalk-notify.ts'
import { MatterMemory } from '../src/app/matter-memory.ts'
import { attribute, attribution, attributionCard, openWorks, recordAttribution, tokens, workChats, type RecentChat } from '../src/app/attribution.ts'
import { key, type Trigger } from '../src/core/index.ts'
import type { ThreadTurn } from '../src/executor/codex-thread-log.ts'

const at = '2026-12-11T03:00:00.000Z'
let directory: string
let store: Store
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(at))
  directory = mkdtempSync(join(tmpdir(), 'attribution-'))
  store = new Store(join(directory, 'state.sqlite'))
  store.set(sentNotice('n'), { ticketId: '', conversationId: 'self' })
  store.triggers.save(trigger('self-1', 'self', '自聊', 'me'))
})
afterEach(() => { vi.restoreAllMocks(); store.close(); rmSync(directory, { recursive: true, force: true }) })

function trigger(messageId: string, conversationId: string, text: string, sender = 'zhao', quoted?: string): Trigger {
  return { id: key('dingtalk', conversationId, messageId), source: 'dingtalk', actor: { source: 'dingtalk', id: sender }, human: true, addressed: 'direct',
    threads: [{ source: 'dingtalk', id: messageId }], at, text,
    meta: { conversationId, messageId, senderId: sender, threadRootId: quoted ?? messageId, ...(quoted ? { quotedMessageId: quoted } : {}) } }
}
function matter(conversationId: string, messageId: string, title: string) {
  const saved = trigger(messageId, conversationId, title)
  store.triggers.save(saved)
  const memory = new MatterMemory(store)
  memory.observe(`e-${messageId}`, { source: 'DingTalk', at, group: conversationId, reference: messageId, content: title, triggerId: saved.id })
  const id = memory.save({ evidence_id: `e-${messageId}`, title, background: '', progress: title, next: '', action: 'wait', reason: '' })
  return memory.list().find(item => item.id === id)!
}
const chat = (threadId: string, final: string, text = '跑一下'): RecentChat => ({ threadId, workspace: '/work/relay', title: '中转站流水线',
  turns: [{ id: 't', by: 'operator', startedAt: Date.parse(at) - 60_000, endedAt: Date.parse(at), status: 'completed', text, final, items: [] } as ThreadTurn] })

it('picks out names, links and numbers both sides would mention', () => {
  expect(tokens('[relay-api-master] 第 #2 次运行 https://fshows.devops.aliyuncs.com/flow/pipelines/1460678/builds/2?x=1 失败')).toEqual(expect.arrayContaining([
    'relay-api-master', 'fshows.devops.aliyuncs.com/flow/pipelines/1460678/builds/2', '1460678']))
  expect(tokens('好的，试试')).toEqual([])
})

it('places a message by a quote, by the only open work in its conversation, and leaves several to the judgment', () => {
  const first = matter('chat', 'm1', '中转站接入流水线')
  expect(attribute(store, trigger('m2', 'chat', '试试', 'zhao', 'm1'), [])).toMatchObject({ work: { id: first.id }, via: 'quote' })
  expect(attribute(store, trigger('m3', 'chat', '放开了'), [])).toMatchObject({ work: { id: first.id }, via: 'conversation' })
  matter('chat', 'm4', '导出中心弹窗')
  const open = attribute(store, trigger('m5', 'chat', '好了'), [])
  expect(open.work).toBeUndefined()
  expect(open.candidates).toHaveLength(2)
  // The self-chat holds many unrelated requests, so being in it says nothing.
  matter('self', 's1', '自聊里的事')
  expect(attribute(store, trigger('s2', 'self', '这个呢', 'me'), []).work).toBeUndefined()
})

it('ties the operator’s pasted Codex reply to the chat, and a pipeline notice to the work through that chat', () => {
  const work = matter('chat', 'm1', '中转站接入流水线')
  const codex = chat('01a25ed9', '重试后，**制品上传成功了**，生成了 `Artifacts_1460629:2`。但 Batch 还没发布，部署主机下载制品时返回 `403`。')
  const pasted = trigger('m2', 'chat', '重试后，制品上传成功了，生成了 Artifacts_1460629:2。但 Batch 还没发布，部署主机下载制品时返回 403。', 'me')
  const placed = attribute(store, pasted, [codex])
  expect(placed).toMatchObject({ work: { id: work.id }, via: 'pasted', chat: { threadId: '01a25ed9' } })
  recordAttribution(store, pasted, placed, at)
  expect(store.get(workChats(work.id))).toEqual([expect.objectContaining({ threadId: '01a25ed9', by: 'pasted' })])
  expect(openWorks(store).find(item => item.id === work.id)?.chats).toEqual(['01a25ed9'])
  expect(store.get(attribution(pasted.id))).toMatchObject({ workId: work.id, via: 'pasted', chat: '01a25ed9' })

  const later = chat('01a25ed9', '已新建并保存 API 流水线 relay-api-master，没有发布。', '用 master 再建一个 API 流水线')
  const notice = trigger('c1', 'bot-chat', '[relay-api-master] 第 #2 次运行 主机部署任务结果为 [失败]', 'yunxiao')
  const found = attribute(store, notice, [later])
  expect(found).toMatchObject({ work: { id: work.id }, via: 'token' })
  expect(found.detail).toContain('relay-api-master')
  expect(attributionCard(found, [later])).toMatchObject({ belongs_to: { work_id: work.id, kind: 'matter', via: 'token' },
    recent_codex_chats: [{ codex_thread_id: '01a25ed9', last: { replied: expect.stringContaining('relay-api-master') } }] })
})

it('only matches a quote in the conversation where that native ID was filed',()=>{
  const first=matter('team','root','更新网站下载')
  const work=openWorks(store).find(w=>w.id===first.id)!
  const dm=trigger('private-id','dm','补充信息')
  store.triggers.save(dm)
  recordAttribution(store,dm,{work,via:'judgment',candidates:[]},at)
  expect(attribute(store,trigger('reply','team','1.1.13','zhao','private-id'),[]).via).not.toBe('quote')
  expect(attribute(store,trigger('reply','dm','1.1.13','zhao','private-id'),[]).via).toBe('quote')
})
