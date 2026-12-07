import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Effects } from '../src/app/effects.ts'
import { gmailDelivery, gmailFile, gmailReceipt, gmailRecipient, gmailResult, gmailResultId, readGmailCredentials } from '../src/app/gmail-delivery.ts'
import { gmailReplies } from '../src/app/gmail-replies.ts'
import { Store } from '../src/app/store.ts'
import { Engine, key, type Ticket, type Trigger } from '../src/core/index.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { receiveDingTalk } from '../src/sources/dingtalk.ts'

let directory: string
let store: Store
let clock: number
const at = '2026-12-06T21:00:00.000Z'
const email = 'operator@example.com'
const dingTalkOwner = 'operator-open-id'

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'gmail-delivery-'))
  store = new Store(join(directory, 'state.sqlite'))
  clock = Date.parse(at)
  writeFileSync(join(directory, 'gmail-delivery.json'), JSON.stringify({
    email, dingTalkOwner, clientId: 'fake-client', clientSecret: 'fake-secret', refreshToken: 'fake-token',
  }), { mode: 0o600 })
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

function completed({ sender = dingTalkOwner, addressed = 'direct', suffix = '1' }: {
  sender?: string; addressed?: 'direct' | 'mention'; suffix?: string
} = {}) {
  const origin = vi.fn<(trigger: Trigger) => 'stored'>(() => 'stored')
  receiveDingTalk({ scope: {}, getTrigger: () => undefined, getReference: () => undefined, receive: origin, confirmMention: () => false }, {
    senderId: sender, conversationId: 'chat', messageId: `msg-${suffix}`, text: '补导出测试', at, human: true, addressed,
  })
  const trigger = origin.mock.calls[0]![0]
  store.triggers.save(trigger)
  const ticket: Ticket = {
    id: `ticket-${suffix}`, title: '补导出测试\r\nBcc: outsider@example.com', decisionId: 'decision',
    mandate: { actor: trigger.actor, scope: 'chat', strength: 'explicit', policyVersion: '1', basis: { via: 'addressed', addressed } },
    origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, channels: [], assignments: [], inputs: [], undelivered: [],
    createdAt: at, updatedAt: at, executionTarget: 'codex', ended: { at, by: 'human', outcome: 'completed' },
  }
  store.tickets.save(ticket)
  return ticket
}

function runtime(request: typeof fetch, authorized = () => true) {
  const effects = new Effects(store, new HealthBoard(), () => clock)
  const deliver = gmailDelivery({ stateDir: directory, store, effects, authorized, paused: () => false,
    lifetime: new AbortController().signal, request })
  return { effects, deliver }
}

const oauth = () => Response.json({ access_token: 'stub' })

it('emails a completed ticket and ignores a rolled-back close', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(oauth()).mockResolvedValueOnce(Response.json({ id: 'gmail-result' }))
  const { effects, deliver } = runtime(request)
  const personal = completed()
  expect(() => store.atomic(() => { deliver(personal); throw new Error('rollback') })).toThrow('rollback')
  effects.start()
  await effects.idle()
  expect(request).not.toHaveBeenCalled()

  store.atomic(() => deliver(personal))
  await effects.idle()
  deliver(personal)
  await effects.idle()
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1]![0]).toBe('https://gmail.googleapis.com/gmail/v1/users/me/messages/send')
  const raw = JSON.parse(String(request.mock.calls[1]![1]?.body)).raw
  const mail = Buffer.from(raw, 'base64url').toString('utf8')
  expect(mail).toContain(`\r\nTo: ${email}\r\nSubject: [SuperAgent]\r\n =?UTF-8?B?`)
  expect(mail).not.toMatch(/\r\nBcc:/i)
  expect(store.get(store.keys('gmail-result:')[0]!)).toEqual({ state: 'accepted', gmailId: 'gmail-result' })
})

it('recovers queued mail after restart and never repeats a send whose response was lost', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(oauth()).mockRejectedValueOnce(new Error('response lost'))
  const ticket = completed()
  const first = runtime(request)
  first.deliver(ticket)
  await first.effects.drain()
  store.close()
  store = new Store(join(directory, 'state.sqlite'))
  const second = runtime(request)
  second.effects.start()
  await second.effects.idle()
  expect(request).toHaveBeenCalledTimes(2)
  await second.effects.drain()
  const restarted = runtime(request)
  restarted.effects.start()
  clock += 300_000
  await restarted.effects.idle()
  expect(request).toHaveBeenCalledTimes(2)
  expect(restarted.effects.pending('gmail-delivery')).toBe(true)
  expect(store.get(store.keys('gmail-result:')[0]!)).toMatchObject({ state: 'sending', messageId: expect.stringMatching(/^superagent\.[a-f0-9]{64}@example\.com$/) })
})

it('discards a queued delivery if the policy was withdrawn before sending', async () => {
  const request = vi.fn<typeof fetch>()
  let allowed = true
  const { effects, deliver } = runtime(request, () => allowed)
  deliver(completed())
  allowed = false
  effects.start()
  await effects.idle()
  expect(request).not.toHaveBeenCalled()
  expect(effects.pending('gmail-delivery')).toBe(false)
})

it('feeds only the authenticated, unquoted reply into the same manually completed ticket and deduplicates replays', async () => {
  const file = gmailFile(directory)
  const credentials = { ...readGmailCredentials(file)!, replies: true }
  writeFileSync(file, JSON.stringify(credentials))
  const personal = completed()
  store.set(gmailResult('result'), { gmailId: 'result', ticketId: personal.id, threadId: 'known', recipient: gmailRecipient(credentials) })
  const started = vi.fn()
  const assessor = vi.fn()
  const engine = new Engine({
    repo: store, scope: { scope: () => ({ listened: false, reason: 'no generic Gmail admission' }) },
    policy: () => ({ paused: false, version: '1', evalTimeoutMs: 60_000, revalidate: () => true,
      gate: () => ({ admissible: false, reason: 'no new Gmail tasks' }), admitsInferred: () => false }),
    assessor: { request: assessor }, executor: { start: started, deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), status: vi.fn(), withdraw: vi.fn() },
  })
  const header = (name: string, value: string) => ({ name, value })
  const meta = (id: string, parent: string, from = email, labels = ['SENT']) => ({
    id, threadId: 'known', internalDate: String(clock), labelIds: labels,
    payload: { headers: [header('Message-ID', `<${id}@example.com>`), header('In-Reply-To', parent),
      header('From', from), header('To', email)] },
  })
  const request = vi.fn<typeof fetch>(async url => {
    const path = new URL(String(url)).pathname
    if (path === '/token') return oauth()
    if (path.endsWith('/profile')) return Response.json({ historyId: '10' })
    if (path.endsWith('/history')) return Response.json({ historyId: '11', history: [{ messagesAdded: [
      { message: { threadId: 'known' } }, { message: { threadId: 'unrelated' } },
    ] }] })
    if (path.endsWith('/threads/known')) return Response.json({ id: 'known', messages: [
      meta('result', ''), meta('forged', '<result@example.com>', 'other@example.com'), meta('not-sent', '<result@example.com>', email, ['INBOX']),
      meta('unrelated-reply', '<unknown@example.com>'), {
        ...meta('automated', '<result@example.com>'),
        payload: { headers: [...meta('automated', '<result@example.com>').payload.headers, header('Auto-Submitted', 'auto-generated')] },
      }, meta('reply', '<result@example.com>'),
    ] })
    if (path.endsWith('/messages/reply')) return Response.json({ id: 'reply', threadId: 'known', payload: {
      mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/plain', body: {
        data: Buffer.from('再补一个边界测试。\r\n\r\nSuperAgent <operator@example.com> 于2026年12月7日周一 01:49写道：\r\n> I finished the export.').toString('base64url'),
      } }],
    } })
    throw new Error(`Unexpected Gmail lookup: ${path}`)
  })
  const effects = new Effects(store, new HealthBoard(), () => clock)
  gmailReplies({ stateDir: directory, store, effects, request, authorized: () => true, paused: () => false,
    lifetime: new AbortController().signal, continueTicket: (id, trigger) => engine.continueFromResult(id, trigger) })
  effects.start()
  await effects.idle()
  expect(assessor).not.toHaveBeenCalled()
  expect(started).toHaveBeenCalledTimes(1)
  const resumed = store.tickets.get(personal.id)!
  expect(resumed.ended).toBeUndefined()
  expect(resumed.mandate).toEqual(personal.mandate)
  const received = resumed.inputs.find(input => input.kind === 'trigger')
  expect(received).toMatchObject({ requesterFollowup: true })
  expect(received?.kind === 'trigger' && store.triggers.get(received.triggerId)).toMatchObject({
    source: 'gmail', text: '再补一个边界测试。', meta: { ticketId: personal.id, messageId: 'reply' },
  })
  clock += 30_000
  await effects.idle()
  expect(started).toHaveBeenCalledTimes(1)
  expect(request.mock.calls.filter(([url]) => String(url).includes('/messages/'))).toHaveLength(1)
  await effects.drain()
})

it('replies in the existing Gmail conversation with the original subject and verified message headers', async () => {
  const ticket = completed()
  const recipient = gmailRecipient(readGmailCredentials(gmailFile(directory))!)
  const triggerId = key('gmail-reply', recipient, 'operator-reply')
  store.triggers.save({
    id: triggerId, source: 'gmail', actor: { source: 'gmail', id: email }, human: true, addressed: 'direct',
    threads: [{ source: 'gmail', id: 'original-thread' }], at, text: '请重跑验证',
    meta: { ticketId: ticket.id, messageId: 'operator-reply', threadId: 'original-thread' },
  })
  ticket.inputs.push(
    { id: 'reply-input', kind: 'trigger', triggerId, at, human: true },
    { id: 'resume-input', kind: 'resumed', triggerId, at },
  )
  store.tickets.save(ticket)
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(oauth()).mockResolvedValueOnce(Response.json({
    id: 'operator-reply', threadId: 'original-thread', labelIds: ['SENT'], payload: { headers: [
      { name: 'Message-ID', value: '<operator@example.com>' },
      { name: 'References', value: '<root@example.com> <earlier@example.com>' },
      { name: 'Subject', value: 'Re: [SuperAgent] [成果] 原始标题' },
    ] },
  })).mockResolvedValueOnce(Response.json({ id: 'new-result', threadId: 'original-thread' }))
  const { effects, deliver } = runtime(request)
  store.atomic(() => deliver(ticket))
  effects.start()
  await effects.idle()
  expect(String(request.mock.calls[1]![0])).toContain('/messages/operator-reply?format=metadata')
  const payload = JSON.parse(String(request.mock.calls[2]![1]?.body))
  expect(payload.threadId).toBe('original-thread')
  const raw = Buffer.from(payload.raw, 'base64url').toString()
  expect(raw).toContain('\r\nIn-Reply-To: <operator@example.com>\r\n')
  expect(raw).toContain('\r\nReferences: <root@example.com>\r\n <earlier@example.com>\r\n <operator@example.com>\r\n')
  const encoded = /\r\nSubject: ([\s\S]+?)\r\nMessage-ID:/.exec(raw)?.[1] ?? ''
  const subject = [...encoded.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map(match => Buffer.from(match[1]!, 'base64').toString()).join('')
  expect(subject).toBe('Re: [SuperAgent] [成果] 原始标题')
  expect(store.get(gmailResult('new-result'))).toMatchObject({ ticketId: ticket.id, threadId: 'original-thread' })
  await effects.drain()
})

it.each([
  { scenario: 'a legacy receipt', cached: false, to: email, sends: true },
  { scenario: 'a cached creation anchor', cached: true, to: email, sends: true },
  { scenario: 'a different mailbox', cached: false, to: 'other@example.com', sends: false },
])('checks the Gmail-stored creation headers for $scenario', async ({ cached, to, sends }) => {
  const file = gmailFile(directory)
  const credentials = { ...readGmailCredentials(file)!, replies: true }
  writeFileSync(file, JSON.stringify(credentials))
  const ticket = completed()
  const receipt = gmailReceipt(gmailResultId(ticket.id, `created:${ticket.createdAt}`))
  const threadId = 'creation-thread'
  const parentId = '<actual-gmail-id@example.com>'
  store.set(receipt, { state: 'accepted', gmailId: 'created', ...(cached ? { creation: {
    threadId, parentId: '<local-id@example.com>', subject: 'Local subject', recipient: gmailRecipient(credentials),
  } } : {}) })

  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(oauth()).mockResolvedValueOnce(Response.json({
    id: 'created', threadId, labelIds: ['SENT'], payload: { headers: [
      { name: 'Message-Id', value: parentId },
      { name: 'Subject', value: 'Original subject' },
      { name: 'From', value: `SuperAgent <${email}>` },
      { name: 'To', value: to },
    ] },
  })).mockResolvedValueOnce(Response.json({ id: 'new-result', threadId }))
  const { effects, deliver } = runtime(request)
  deliver(ticket)
  effects.start()
  await effects.idle()
  expect(request).toHaveBeenCalledTimes(sends ? 3 : 2)
  expect(effects.pending('gmail-delivery')).toBe(!sends)
  if (sends) {
    const payload = JSON.parse(String(request.mock.calls[2]![1]?.body))
    expect(payload.threadId).toBe(threadId)
    const raw = Buffer.from(payload.raw, 'base64url').toString()
    expect(raw).toContain('\r\nSubject: Original subject\r\n')
    expect(raw).toContain(`\r\nIn-Reply-To: ${parentId}\r\nReferences: ${parentId}\r\n`)
  }
  await effects.drain()
})

it('emails both creation and completion in one conversation for a ticket without a DingTalk origin', async () => {
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(oauth()).mockResolvedValueOnce(Response.json({ id: 'created', threadId: 'created-thread' }))
    .mockResolvedValueOnce(oauth()).mockResolvedValueOnce(Response.json({ id: 'result', threadId: 'created-thread' }))
  const { effects, deliver } = runtime(request)
  const ticket = completed()
  delete ticket.ended
  ticket.mandate.actor = { source: 'another-source', id: 'another-actor' }
  ticket.origin = { triggerId: 'another-trigger', triggerIds: ['another-trigger'] }
  ticket.mandate.scope = '补导出验证，限当前模块'
  ticket.codexTarget = { workspace: '/local/private/project' }
  store.triggers.save({ id: 'another-trigger', source: 'another-source', actor: ticket.mandate.actor,
    threads: [{ source: 'another-source', id: 'thread' }], at, human: true, meta: {},
    text: '验证成员导出。\n覆盖空名单。\naccess_token=private-example-token' })
  store.tickets.save(ticket)
  expect(() => store.atomic(() => { deliver(ticket, 'created'); throw new Error('rollback') })).toThrow('rollback')
  effects.start()
  await effects.idle()
  expect(request).not.toHaveBeenCalled()
  store.atomic(() => deliver(ticket, 'created'))
  await effects.idle()
  deliver(ticket, 'created')
  await effects.idle()
  expect(request).toHaveBeenCalledTimes(2)
  expect(store.tickets.get(ticket.id)?.ended).toBeUndefined()

  ticket.ended = { at, by: 'executor', outcome: 'completed' }
  ticket.assignments.push({ id: 'assignment', state: 'ended', createdAt: at, endedAt: at,
    report: { state: 'ready', summary: '两项验证都已通过。成果 https://example.com/result', at } })
  store.atomic(() => { store.tickets.save(ticket); deliver(ticket, 'completed') })
  await effects.idle()
  expect(request).toHaveBeenCalledTimes(4)
  const payload = (call: number) => JSON.parse(String(request.mock.calls[call]![1]?.body))
  const rawMail = (call: number) => Buffer.from(payload(call).raw, 'base64url').toString()
  const subject = (call: number) => {
    const raw = rawMail(call)
    return /Subject: ([\s\S]+?)\r\nMessage-ID:/.exec(raw)?.[1]?.replace(/\r\n =\?UTF-8\?B\?([^?]+)\?=/g,
      (_, encoded: string) => Buffer.from(encoded, 'base64').toString())
  }
  expect(subject(1)).toContain('[SuperAgent][工单]')
  expect(subject(3)).toBe(subject(1))
  expect(payload(1).threadId).toBeUndefined()
  expect(payload(3).threadId).toBe('created-thread')
  const parent = /\r\nMessage-ID: ([^\r\n]+)/.exec(rawMail(1))?.[1]
  expect(parent).toBeTruthy()
  expect(rawMail(3)).toContain(`\r\nIn-Reply-To: ${parent}\r\nReferences: ${parent}\r\n`)
  const body = (call: number) => {
    const raw = rawMail(call)
    return Buffer.from(raw.split('\r\n\r\n')[1] ?? '', 'base64').toString()
  }
  expect(body(1)).toContain('工单描述\r\n验证成员导出。\r\n覆盖空名单。\r\n[redacted]')
  expect(body(1)).toContain('处理范围\r\n补导出验证，限当前模块')
  expect(body(1)).toContain('执行目标  Codex · project')
  expect(body(1)).not.toContain('private-example-token')
  expect(body(1)).not.toContain('/local/private')
  expect(body(3)).toContain('成果\r\n两项验证都已通过。成果 https://example.com/result')
  expect(body(1)).not.toContain('SuperAgent 工单成果回执')
  expect(body(3)).toContain('SuperAgent 工单成果回执')
  expect(body(3)).toContain('工单描述\r\n验证成员导出。')
  expect(store.keys('gmail-result:')).toHaveLength(2)
  expect(store.keys(gmailResult)).toHaveLength(0)
  await effects.drain()
})


it.each([
  { state: 'review', origin: undefined, heading: '待验收摘要', status: '本轮结果等你验收' },
  { state: 'failed', origin: 'acceptance', heading: '验收未通过的原因', status: '本轮验收未通过' },
] as const)('keeps $state acceptance and completion in the original Gmail conversation', async ({ state, origin, heading, status }) => {
  const threadId = 'ticket-thread'
  let sentCount = 0
  const request = vi.fn<typeof fetch>(async url => {
    if (new URL(String(url)).pathname === '/token') return oauth()
    return Response.json({ id: `sent-${++sentCount}`, threadId })
  })
  const { effects, deliver } = runtime(request)
  const ticket = completed()
  delete ticket.ended
  ticket.assignments.push({ id: 'assignment', state: 'running', createdAt: at,
    report: { state, origin, at, summary: '请核对两个导出样本。' } })
  store.tickets.save(ticket)
  deliver(ticket, 'created')
  deliver(ticket, 'review')
  effects.start()
  await effects.idle()

  deliver(ticket, 'review')
  ticket.ended = { at, by: 'human', outcome: 'completed' }
  store.tickets.save(ticket)
  deliver(ticket)
  await effects.idle()

  const sent = request.mock.calls.filter(([url]) => String(url).endsWith('/messages/send'))
    .map(([, options]) => {
      const { raw, threadId } = JSON.parse(String(options?.body))
      const [headers = '', body = ''] = Buffer.from(raw, 'base64url').toString().split('\r\n\r\n')
      return { headers, threadId, body: Buffer.from(body, 'base64').toString() }
    })
  expect(sent).toHaveLength(3)
  const [creation, review, result] = sent
  const parent = /Message-ID: ([^\r\n]+)/.exec(creation!.headers)?.[1]
  expect(parent).toBeTruthy()
  for (const reply of [review!, result!]) {
    expect(reply.threadId).toBe(threadId)
    expect(reply.headers).toContain(`In-Reply-To: ${parent}`)
    expect(reply.headers).toContain('Auto-Submitted: auto-generated')
  }
  expect(review!.body).toContain(status)
  expect(review!.body).toContain(`${heading}\r\n请核对两个导出样本。`)
  expect(review!.body).not.toContain('SuperAgent 工单成果回执')
  expect(result!.body).toContain('已人工确认完成。')
  expect(result!.body).toContain('SuperAgent 工单成果回执')
  await effects.drain()
})

it('skips a queued manual review once the ticket has been accepted', async () => {
  const request = vi.fn<typeof fetch>()
  const { effects, deliver } = runtime(request)
  const ticket = completed()
  const ended = ticket.ended
  delete ticket.ended
  ticket.assignments.push({ id: 'assignment', state: 'running', createdAt: at,
    report: { state: 'review', at, summary: '旧结果。' } })
  store.tickets.save(ticket)
  deliver(ticket, 'review')
  ticket.ended = ended
  store.tickets.save(ticket)
  effects.start()
  await effects.idle()
  expect(request).not.toHaveBeenCalled()
  expect(effects.pending('gmail-delivery')).toBe(false)
  await effects.drain()
})
