import { mkdtempSync, statSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { readConfig } from '../src/app/personal-feishu/config.ts'
// @ts-expect-error Local standalone entrypoint is JavaScript.
import { main, diagnostic } from '../scripts/authorize-feishu.mjs'

it('provisions a private owner-only Feishu bot, requiring explicit proof in the correct DM', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sa-owner-'))
  const out = vi.spyOn(console, 'log').mockImplementation(() => {})
  const patch = vi.fn(async (_: unknown) => ({ code: 0 }))
  const close = vi.fn()
  const registerApp = vi.fn(async (_: unknown) => ({
    client_id: 'cli_demo',
    client_secret: 'mock_secret',
    user_info: { open_id: 'ou_me' },
  }))
  const file = join(dir, 'personal.json')
  const sdk = {
    registerApp,
    Client: class {
      application = { v7: { applicationConfig: { patch }, applicationAbility: { patch } } }
    },
    WSClient: class {
      constructor(readonly options: { onReady: () => void }) {}
      close = close
      async start({
        eventDispatcher,
      }: {
        eventDispatcher: { invoke: (data: object, options: object) => Promise<unknown> }
      }) {
        this.options.onReady()
        const challenge = String(out.mock.calls.at(-1)?.[0]).split('\n').at(-1)
        expect(challenge).toMatch(/^绑定 [0-9a-f]{24}$/)
        const emit = (open_id: string, chat_type: string, text: string | undefined, chat_id = 'oc_bad') =>
          eventDispatcher.invoke(
            {
              schema: '2.0',
              header: { app_id: 'cli_demo', event_type: 'im.message.receive_v1' },
              event: {
                sender: { sender_type: 'user', sender_id: { open_id } },
                message: { message_type: 'text', chat_type, chat_id, content: JSON.stringify({ text }) },
              },
            },
            { needCheck: false },
          )
        await emit('ou_other', 'p2p', challenge)
        await emit('ou_me', 'group', challenge)
        await emit('ou_me', 'p2p', 'wrong')
        await emit('ou_me', 'p2p', challenge, 'oc_myDM')
      }
    },
  }
  try {
    await main('create', sdk, dir)
    expect(registerApp.mock.calls[0]?.[0]).toMatchObject({
      createOnly: true,
      addons: { preset: false, scopes: { tenant: ['im:message:send_as_bot', 'im:message.p2p_msg:readonly'] } },
    })
    await expect(main('create', sdk, dir)).rejects.toThrow()
    await main('configure', sdk, dir)
    expect(patch.mock.calls[0]?.[0]).toMatchObject({
      data: {
        visibility: { is_visible_to_all: false, visible_list: { user_ids: ['ou_me'] } },
        event: { subscription_type: 'websocket' },
        callback: { callback_type: 'websocket' },
      },
    })
    expect(patch).toHaveBeenCalledTimes(2)
    await main('bind', sdk, dir)
    expect(close).toHaveBeenCalled()
    expect(existsSync(join(dir, 'pending.json'))).toBe(false)
    expect(readConfig(file)).toMatchObject({
      chatId: 'oc_myDM',
      ownerOpenId: 'ou_me',
      allStatuses: false,
      summaries: false,
      useMainModel: false,
    })
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(JSON.stringify(out.mock.calls)).not.toContain('mock_secret')
    await expect(main('create', sdk, dir)).rejects.toThrow()
  } finally {
    out.mockRestore()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('routes v2 SDK envelopes from a private socket to the configured DM, never from other chats', async () => {
  const { WSClient, EventDispatcher } = await import('@larksuiteoapi/node-sdk')
  const { startPersonal } = await import('../src/app/personal-feishu/index.ts')
  const { writeFileSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'sa-fs-socket-'))
  const abort = new AbortController()
  const unsub = vi.fn()
  const close = vi.spyOn(WSClient.prototype, 'close').mockImplementation(() => {})
  let dispatcher: InstanceType<typeof EventDispatcher> | undefined
  const start = vi.spyOn(WSClient.prototype, 'start').mockImplementation(async ({ eventDispatcher }) => {
    dispatcher = eventDispatcher
  })
  const cfg = { appId: 'cli_demo', appSecret: 'fake_secret', ownerOpenId: 'ou_test', chatId: 'oc_p2p' }
  const config = join(dir, 'demo.json')
  writeFileSync(config, JSON.stringify(cfg), { mode: 0o600 })
  const warn = vi.fn()
  const messages: Record<string, string>[] = []
  const fetchMock = vi.fn(async (url: string, options: RequestInit) => {
    if (url.endsWith('/internal')) return Response.json({ code: 0, tenant_access_token: 'mock', expire: 3600 })
    messages.push(JSON.parse(String(options.body)))
    return Response.json({ code: 0, data: { message_id: 'om_' + messages.length } })
  })
  const emit = (name: string, id: string, event: object) =>
    dispatcher!.invoke(
      {
        schema: '2.0',
        header: {
          event_type: name,
          event_id: id,
          app_id: cfg.appId,
          create_time: String(Date.now()),
        },
        event,
      },
      { needCheck: false },
    )
  try {
    vi.stubGlobal('fetch', fetchMock)
    vi.stubEnv('DSH_PERSONAL_FEISHU_CONFIG', config)
    await startPersonal(
      { logger: { warn } } as never,
      {
        masterId: 'master',
        machine: { stateDir: dir },
        store: { matterMode: true, settings: () => ({ paused: true }), onWorkChange: () => unsub },
      } as never,
      abort.signal,
    )
    expect(start).toHaveBeenCalledOnce()
    const dm = {
      sender: { sender_type: 'user', sender_id: { open_id: cfg.ownerOpenId } },
      message: {
        chat_type: 'p2p',
        message_type: 'text',
        message_id: 'om_test',
        chat_id: cfg.chatId,
        content: '{"text":"跟进中"}',
      },
    }
    await emit('im.message.receive_v1', 'bad', { ...dm, message: { ...dm.message, chat_id: 'oc_oth' } })
    expect(fetchMock).not.toHaveBeenCalled()
    await emit('im.message.receive_v1', 'dm', dm)
    await vi.waitFor(() => expect(messages).toHaveLength(1))
    await emit('application.bot.menu_v6', 'menu', {
      operator: { operator_id: { open_id: cfg.ownerOpenId } },
      event_key: 'mate_you',
    })
    await vi.waitFor(() => expect(messages).toHaveLength(2))
    expect(messages[1]?.receive_id).toBe('oc_p2p')
    const card = JSON.parse(messages[1]!.content!)
    expect(card.header.title.content).toContain('需要我')
    const reply = await emit('card.action.trigger', 'click', {
      operator: { open_id: cfg.ownerOpenId },
      context: { open_chat_id: cfg.chatId, open_message_id: 'om_2' },
      action: { value: card.elements.at(-1).actions[0].value },
    })
    expect(reply).toHaveProperty('toast')
    await vi.waitFor(() => expect(messages).toHaveLength(3))
    expect(warn).not.toHaveBeenCalled()
    abort.abort()
    expect(close).toHaveBeenCalled()
    expect(unsub).toHaveBeenCalledOnce()
  } finally {
    abort.abort()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('reports safe provisioning diagnostics without echoing Feishu error payloads', () => {
  expect(diagnostic({ code: 'expired_token' })).toContain('过期')
  expect(diagnostic({ code: 'access_denied' })).toContain('未批准')
  expect(diagnostic({ response: { data: { code: 99991672, msg: 'secret' } } })).toBe('飞书 API 返回错误码 99991672')
  expect(diagnostic({ message: 'secret', code: 'unknown-secret' })).not.toContain('secret')
})

it('binds only the original owner card and saves a menu-ready DM', async () => {
  const { key } = await import('../src/core/ids.ts')
  const dir = mkdtempSync(join(tmpdir(), 'sa-bind-card-'))
  const file = join(dir, 'personal.json')
  const patch = vi.fn(async (_: unknown) => ({ code: 0 }))
  let challenge = ''
  const sdk = {
    registerApp: async () => ({ client_id: 'cli_demo', client_secret: 'mock_secret', user_info: { open_id: 'ou_me' } }),
    Client: class {
      im = {
        message: {
          patch,
          create: async ({ data }: { data: { content: string } }) => {
            challenge = JSON.parse(data.content).elements[1].actions[0].value.challenge
            return { code: 0, data: { message_id: 'om_card', chat_id: 'oc_dm' } }
          },
        },
      }
    },
    WSClient: class {
      constructor(readonly options: { onReady: () => void }) {}
      close() {}
      async start({
        eventDispatcher,
      }: {
        eventDispatcher: { invoke: (data: object, options: object) => Promise<unknown> }
      }) {
        this.options.onReady()
        await Promise.resolve()
        expect(challenge).toMatch(/^绑定 [a-f0-9]{24}$/)
        const click = (open_id = 'ou_me', open_chat_id = 'oc_dm', open_message_id = 'om_card', value = challenge) =>
          eventDispatcher.invoke(
            {
              schema: '2.0',
              header: { app_id: 'cli_demo', event_type: 'card.action.trigger' },
              event: {
                operator: { open_id },
                context: { open_chat_id, open_message_id },
                action: { value: { challenge: value } },
              },
            },
            { needCheck: false },
          )
        await click('ou_other')
        await click('ou_me', 'oc_other')
        await click('ou_me', 'oc_dm', 'om_other')
        await click('ou_me', 'oc_dm', 'om_card', 'wrong')
        expect(existsSync(file)).toBe(false)
        await click()
      }
    },
  }
  try {
    await main('create', sdk, dir)
    await main('bind-card', sdk, dir)
    expect(readConfig(file)?.verifiedBinding).toBe(key('cli_demo', 'ou_me', 'oc_dm'))
    expect(patch).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: 'om_card' } }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
