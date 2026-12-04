import { expect, it } from 'vitest'
import { dingTalkOriginLabels } from '../src/app/dingtalk-origin.ts'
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
