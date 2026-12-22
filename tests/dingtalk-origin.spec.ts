import { expect, it } from 'vitest'
import { dingTalkConversationNames, dingTalkOriginLabels, messageSenders } from '../src/app/dingtalk-origin.ts'
import type { PilotCommand } from '../src/infra/pilot-cli.ts'

it('resolves a ticket origin only from the matching DingTalk conversation and message sender', async () => {
  const calls: string[][] = []
  const command: PilotCommand = async (_cli, args) => {
    calls.push(args)
    return { code: 0, stderr: '', stdout: JSON.stringify(args.includes('+conversation-list')
      ? { complete: true, conversations: [{ openConversationId: 'cid', conversationName: '数据组' }] }
      : { messages: [{ conversationId: 'cid', messageId: 'msg', senderId: 'person', sender: '陈俊杰' }] }) }
  }
  const lookup = dingTalkOriginLabels(command, { cli: 'dws', profile: 'profile' })
  expect(await lookup({ conversationId: 'cid', messageId: 'msg', senderId: 'person' }))
    .toEqual({ conversationName: '数据组', senderName: '陈俊杰' })
  expect(await lookup({ conversationId: 'cid', messageId: 'msg', senderId: 'other' }))
    .toEqual({ conversationName: '数据组' })
  expect(calls.filter(args => args.includes('+conversation-list'))).toHaveLength(1)
})

it('serves the local list while one sender-only batch is pending and reuses verified names across messages', async () => {
  const calls: string[][] = []
  const response = Promise.withResolvers<Awaited<ReturnType<PilotCommand>>>()
  const lookup = messageSenders(async (_cli,args) => { calls.push(args); return response.promise },
    {cli:'dws',profile:'p'},new AbortController().signal)
  const a = {conversationId:'c',messageId:'m1',senderId:'u1'}
  const b = {...a,messageId:'m2',senderId:'u2'}
  const c = {...a,messageId:'m3',senderId:'u3'}
  const later = {...a,messageId:'m4'}
  expect(lookup([a,b,c,later])).toEqual({pending:true,names:new Map()})
  expect(lookup([a,b])).toMatchObject({pending:true})
  expect(calls).toEqual([['chat','+messages-mget','--msg-ids','m1,m2,m3','--no-reactions','--profile','p','--format','json']])
  response.resolve({code:0,stderr:'',stdout:JSON.stringify({messages:[
    {...c,senderId:'different',sender:'错人'}, {...b,conversationId:'other',sender:'错群'}, {...a,sender:' 小李 '},
  ]})})
  await new Promise(resolve=>setImmediate(resolve))
  expect(lookup([later,b,c])).toEqual({pending:false,names:new Map([['u1','小李']])})
  expect(calls).toHaveLength(1)
})

it('caps batches at 50 senders, backs off after DWS failures and stops at shutdown', async () => {
  const calls:string[][]=[]
  const controller=new AbortController()
  const lookup=messageSenders(async (_cli,args)=>{calls.push(args); throw new Error('offline')},
    {cli:'dws',profile:'p'},controller.signal)
  const origins=Array.from({length:51},(_,i)=>({messageId:'m'+i,senderId:'s'+i,conversationId:'c'}))
  expect(lookup(origins).pending).toBe(true)
  await new Promise(resolve=>setImmediate(resolve))
  expect(calls[0]![3]!.split(',')).toHaveLength(50)
  expect(lookup(origins.slice(0,50)).pending).toBe(false)
  controller.abort()
  expect(lookup(origins).pending).toBe(false)
  expect(calls).toHaveLength(1)
})

it('shares one complete directory per profile and backs off on incomplete results', async () => {
  const calls: string[][] = []
  const command: PilotCommand = async (_, args) => {
    calls.push(args)
    return { code: 0, stderr: '', stdout: JSON.stringify({ complete: args.includes('first'),
      conversations: [{ openConversationId: 'room', conversationName: ' 数据组 ' }] }) }
  }
  const first = dingTalkConversationNames(command, { cli: 'dws', profile: 'first' })
  const second = dingTalkConversationNames(command, { cli: 'dws', profile: 'second' })
  await Promise.all([first(), first(), second()])
  expect((await first()).get('room')).toBe('数据组')
  expect((await second()).size).toBe(0)
  expect(calls).toEqual(['first', 'second'].map(profile =>
    ['chat', '+conversation-list', '--page-all', '--profile', profile, '--format', 'json']))
})
