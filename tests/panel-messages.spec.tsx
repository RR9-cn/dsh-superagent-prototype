// @vitest-environment jsdom
// The Messages page: what DSH did with each message, and the pages under it.
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, all, click, type, field, find, tab, text } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'
usePanel()
const actor = { source: 'dingtalk', id: 'zhao', name: { zh: '赵工', en: 'Zhao' } }
it('lists each message with what DSH did and the work it went to, keeps filtered ones apart, and opens the pages under it', async () => {
  server.messages = { since: '2026-09-22T00:00:00Z', next_offset: null,
    counts: { all: 3, new: 0, filed: 2, ignored: 1, failed: 0, judging: 0, filtered: 1 },
    items: [
      { id: 'a', at: '2026-09-23T00:00:00Z', source: 'dingtalk', actor, human: true, text: '放开了', thread: 'dingtalk:a', result: 'filed', via: 'conversation',
        work: { kind: 'ticket', id: 't1', title: '修复回归' }, decision: 'ignore' },
      { id: 'b', at: '2026-09-22T12:00:00Z', source: 'dingtalk', actor, human: true, text: '谢谢', result: 'ignored', decision: 'ignore',
        reason: [{ code: 'said', values: { text: '只是道谢' } }] },
      { id: 'd', at: '2026-09-22T11:30:00Z', source: 'mate', actor: { source: 'dingtalk', id: 'operator-me' }, human: true, text: '检查一下，可以验收通过了',
        operator: true, result: 'filed', work: { kind: 'ticket', id: 't1', title: '修复回归' } },
      { id: 'c', at: '2026-09-22T11:00:00Z', source: 'dingtalk', actor, human: true, text: '别的群', result: 'filtered', reason: { code: 'notListening' } },
    ] }
  await mount()
  await click(tab(zh['tab.messages']))
  expect(server.requests.some(request => request.path === 'messages?result=all&limit=50')).toBe(true)
  expect(text()).toContain('放开了')
  expect(text()).toContain(zh['messages.result.filed'])
  expect(text()).toContain('只是道谢')
  expect(text()).toContain('你 · Mate')
  expect(text()).not.toContain('operator-me')
  expect(text()).not.toContain('别的群')
  expect(text()).toContain('另有 1 条消息被来源过滤')
  expect(all('.dt-subtab').map(item => item.textContent)).toEqual([zh['messages.list'], zh['tab.source'], zh['tab.trigger'], zh['tab.eval']])
  await click(find(zh['messages.showFiltered']))
  expect(text()).toContain('别的群')
  await click(find(zh['tab.source'], '.dt-subtab'))
  expect(tab(zh['tab.messages']).getAttribute('aria-selected')).toBe('true')
  expect(find(zh['tab.source'], '.dt-subtab').getAttribute('aria-selected')).toBe('true')
  await click(find(zh['messages.list'], '.dt-subtab'))
  await click('修复回归')
  expect(tab(zh['tab.execution']).getAttribute('aria-selected')).toBe('true')
})

it('renders the list before sender lookup and refreshes names without waiting for the normal poll', async () => {
  const { act } = await import('react')
  server.messages = { ...server.messages, namesPending:true, items:[
    {id:'early',at:'2026-09-23T00:00:00Z',source:'dingtalk',actor,human:true,text:'先显示消息',result:'ignored'},
  ] }
  await mount()
  await click(tab(zh['tab.messages']))
  expect(text()).toContain('先显示消息')
  expect(text()).toContain('赵工')
  server.messages = {...server.messages,namesPending:false,items:[{...server.messages.items[0]!,senderName:'姓名已补齐'}]}
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,1200))})
  expect(text()).toContain('姓名已补齐')
})

it('uses one message center, drills down by target across sources and opens correction without posting', async () => {
  const at = Date.now()
  server.assessment = {
    metrics: { calls: 1, submissions: 1, corrected: 0, conflicts: 0, oldestDeferred: undefined, callsPerHundred: 100, meanDelayMs: 15000 },
    counts: { done: 1 }, outcomes: { new: 1 }, oldestPending: undefined, lastSuccess: at, next: undefined,
    matters: 1, items: [{
      id: 'input', destination:'事项 Worker', seq: 1, source: 'codex', scope: 'local',delivery:{request:'candidate-42',attempt:1,progress:at},operations:[{id:'dispatch-42',state:'unknown'}], conversation: 'thread', added: at,
      status: 'done', attempts: 0, due: at, text: '手机只看主会话',
      message: { kind: 'message', ref: { source: 'codex', connection: 'local', id: 'source' }, seq: 1, self: true,
        occurredAt: at, observedAt: at, partial: false, conversationId: 'thread', sender: { type: 'person' },
        parts: [{ type: 'text', text: '手机只看主会话' }], deleted: null },
      results: [{ worker:{id:'r',input:'新消息',entered:undefined,visible:undefined,decided:undefined,ticket:undefined,fragment:undefined,at:new Date(at).toISOString(),state:'已决定',reason:'等待复核材料',next:'明天检查',attempts:0,actions:['update']},id: 'r', batch: 'a', at, policy: 'test', effective: true, supersedes: undefined,
        fragment: { input: 'input', start: 0, end: 7, outcome: 'new', target: 'mobile', reason: '明确展示范围', references: [] } }],
    }],
  }
  server.assessmentMatters = [{ id: 'mobile', title: '移动端助手', action: 'none', tracking: 'record', closed: false, progress: '仅展示主会话' }]
  await mount()
  await click(tab('消息中心'))
  expect(all('.dt-message-pages .dt-subtab').map(el => el.textContent)).toEqual(['消息', '事项', '来源', '订阅', '评估', '执行'])
  expect(all('#dt-tab-collection')).toHaveLength(0)
  expect(text()).toContain('消费去向 · 事项 Worker')
  expect(text()).toContain('明确展示范围')
  expect(text()).toContain('事项处理 · 更新事项')
  expect(text()).toContain('投递 dispatch-42 · 待对账')
  expect(text()).toContain('等待复核材料')
  expect(text()).toContain('candidate-42')
  expect(text()).toContain('dispatch-42')
  expect(server.requests.filter(r => r.path.startsWith('messages?'))).toHaveLength(0)
  await click('订正归属')
  expect(all('[role=dialog]')).toHaveLength(1)
  await click('取消')
  expect(server.requests.some(r => r.path === 'assessment/correct')).toBe(false)
  await click('查看事项')
  expect(server.requests.some(r => r.path === 'assessment?target=mobile')).toBe(true)
  expect(text()).toContain('仅记录')
  await click(all('.dt-assessment-inspector .dt-assessment-row')[0]!)
  expect(text()).toContain('评估详情')
  await click(tab('订阅'))
  expect(text()).toContain('还没有忽略的群聊')
  await type(field<HTMLInputElement>('完整群名'), '  数据组  ')
  await click('添加')
  expect(server.ignoredGroups).toEqual(['数据组'])
  await click(tab('消息'))
  await click(tab('订阅'))
  await type(field<HTMLInputElement>('完整群名'), '数据组')
  expect(find('已添加').hasAttribute('disabled')).toBe(true)
  await click('移除')
  expect(text()).toContain('还没有忽略的群聊')
})
