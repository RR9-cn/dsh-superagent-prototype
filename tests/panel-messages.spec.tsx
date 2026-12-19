// @vitest-environment jsdom
// The Messages page: what DSH did with each message, and the pages under it.
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, all, click, find, tab, text } from './fixtures/panel.tsx'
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
