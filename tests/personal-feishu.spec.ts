import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { configSchema, readConfig } from '../src/app/personal-feishu/config.ts'
import { PersonalBot } from '../src/app/personal-feishu/bot.ts'
import { query, render } from '../src/app/personal-feishu/query.ts'
import { authorizedWorks, type Work } from '../src/app/personal-feishu/works.ts'
import { transport } from '../src/app/personal-feishu/index.ts'
import { Store } from '../src/app/store.ts'
import { MatterMemory } from '../src/app/matter-memory.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import type { HttpHost } from '../src/app/http.ts'

const cfg = configSchema.parse({
  appId: 'cli_test',
  appSecret: 'fake-only',
  ownerOpenId: 'ou_owner',
  chatId: 'oc_private',
})
const at = new Date().toISOString()
const one: Work = {
  id: 'a',
  name: '下载',
  at,
  status: '执行中',
  done: false,
  title: 'iOS 官网下载页',
  next: '核对签名',
}
const two: Work = { ...one, id: 'b', name: '审批', title: '审批流程', next: '等待反馈' }
const header = (id: string) => ({ app_id: cfg.appId, event_id: id, create_time: String(Date.now()) })
const msg = (id: string, text = '跟进中', parent_id = '') => ({
  ...header(id),
  sender: { sender_type: 'user', sender_id: { open_id: cfg.ownerOpenId } },
  message: {
    message_type: 'text',
    message_id: id,
    chat_type: 'p2p',
    chat_id: cfg.chatId,
    content: JSON.stringify({ text }),
    parent_id,
  },
})
const menu = (event_key: string) => ({
  ...header(event_key),
  operator: { operator_id: { open_id: cfg.ownerOpenId } },
  event_key,
})
const dbs: DatabaseSync[] = []
afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
function fixture() {
  const db = new DatabaseSync(':memory:')
  dbs.push(db)
  const works = [{ ...one }, { ...two }]
  const sent: { content: string; mid: string; patch?: string }[] = []
  const warn = vi.fn()
  const make = (config = cfg) =>
    new PersonalBot(
      config,
      db,
      () => works,
      async (content, _uuid, _signal, patch) => {
        const mid = patch ?? 'om_' + sent.length
        sent.push({ content, mid, patch })
        return mid
      },
      warn,
      'master',
    )
  const bot = make()
  return { bot, works, sent, warn, make }
}
it('requires explicit app, human, owner, private chat and fresh event before binding; persists dedup only in scope', async () => {
  const { bot, sent, make } = fixture()
  const good = msg('m')
  for (const bad of [
    { app_id: 'other' },
    { create_time: '1' },
    { sender: { ...good.sender, sender_type: 'app' } },
    { sender: { ...good.sender, sender_id: { open_id: 'ou_other' } } },
    { message: { ...good.message, chat_type: 'group' } },
    { message: { ...good.message, chat_id: 'oc_else' } },
  ])
    bot.receive('message', { ...good, ...bad })
  bot.receive('menu', menu('mate_you'))
  await bot.idle()
  expect(sent).toHaveLength(0)
  bot.receive('message', good)
  bot.receive('message', { ...good, event_id: 'retry' })
  await bot.idle()
  bot.stop()
  const again = make()
  again.receive('message', good)
  await again.idle()
  expect(sent).toHaveLength(1)
  const other = make({ ...cfg, chatId: 'oc_else' })
  other.receive('menu', menu('mate_tracking'))
  await other.idle()
  expect(sent).toHaveLength(1)
})
it('acks before I/O, binds clicks to stored versions, handles multi and single quotes and rechecks access', async () => {
  const { bot, sent, works } = fixture()
  bot.receive('message', msg('m'))
  await bot.idle()
  const value = JSON.parse(sent[0]!.content).elements[1].actions[0].value
  const click = {
    ...header('c'),
    operator: { open_id: cfg.ownerOpenId },
    context: { open_chat_id: cfg.chatId, open_message_id: 'om_0' },
    action: { value },
  }
  expect(bot.receive('click', { ...click, context: { ...click.context, open_chat_id: 'oc_else' } })).toBeUndefined()
  expect(bot.receive('click', { ...click, action: { value: { ...value, version: 'old' } } })).toBeUndefined()
  expect(bot.receive('click', click)).toHaveProperty('toast')
  expect(bot.receive('click', click)).toBeUndefined()
  expect(sent).toHaveLength(1)
  await bot.idle()
  expect(sent[1]?.content).toContain('核对签名')
  bot.receive('message', msg('q', '还差什么？', 'om_1'))
  bot.receive('message', msg('multi', '怎么样', 'om_0'))
  await bot.idle()
  expect(sent[2]?.content).not.toContain('审批流程')
  expect(sent[3]?.content).toContain('请选择')
  works.shift()
  bot.receive('message', msg('r', '还差什么？', 'om_1'))
  await bot.idle()
  expect(sent[4]?.content).toContain('不可见')
  expect(sent[4]?.content).not.toContain('签名')
})
it('only patches existing projections on changes and completion', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { bot, sent, works, warn } = fixture()
  const sync = async () => {
    bot.hint()
    bot.hint()
    vi.advanceTimersByTime(600)
    await bot.idle()
  }
  works[1]!.attention = 'blocked'
  bot.receive('message', msg('m','下载'))
  await bot.idle()
  await sync()
  expect(sent).toHaveLength(1)
  works[0]!.attention = 'review'
  await sync()
  await sync()
  expect(sent.filter((s) => !s.patch)).toHaveLength(1)
  works[0]!.attention = 'failed'
  await sync()
  expect(sent.filter((s) => !s.patch)).toHaveLength(1)
  Object.assign(works[0]!, { attention: undefined, status: '已归档', done: true })
  await sync()
  expect(sent.filter((s) => !s.patch)).toHaveLength(1)
  expect(sent.some((s) => s.patch && s.content.includes('已归档'))).toBe(true)
  expect(warn).not.toHaveBeenCalled()
  bot.stop()
  bot.receive('message', msg('stopped'))
  await sync()
  expect(sent.filter((s) => !s.patch)).toHaveLength(1)
})
it('limits ambiguous requests to authorized local views',async()=>{
  expect(await query('那个页面呢',[one,two])).toEqual({view:'help'})
  expect(await query('iOS 官网下载页怎么样了？', [one, two])).toEqual({ view: 'detail', id: 'a' })
  expect(render({ view: 'mate_tracking' }, Array(6).fill(one), 'v').actions).toContainEqual({
    view: 'mate_tracking',
    page: 1,
  })
})
it('filters real matter snapshots by access and summary opt-in, without source text or credential fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'personal-test-'))
  const store = new Store(join(dir, 'test.db'), undefined, true)
  try {
    const id = new MatterMemory(store).applyFollowup(
      undefined,
      { title: '下载页', progress: 'token private', next: '核对签名', action: 'wait' },
      [{ evidenceId: 'seed', source: 'DingTalk', group: 'chat', reference: 'm', at, content: '仅来源可读' }],
    )!
    const host = {
      store,
      sources: new SourceRegistry(() => store.settings()),
      links: () => ({}),
      machine: { collectionEnabled: true },
      collection: { canReadDingTalkConversation: () => true },
    } as unknown as HttpHost
    expect(authorizedWorks(host, {}, false)).toEqual([])
    expect(authorizedWorks(host, {}, true)[0]?.title).toBeUndefined()
    const works = authorizedWorks(host, { [id]: '测试' }, false, true)
    expect(works[0]).toMatchObject({ title: '下载页', next: '核对签名' })
    expect(JSON.stringify(works)).not.toMatch(/token|仅来源可读/)
    host.collection = undefined
    expect(authorizedWorks(host, {}, true, true)).toEqual([])
    const path = join(dir, 'test.json')
    writeFileSync(path, JSON.stringify(cfg), { mode: 0o600 })
    expect(readConfig(path)).toEqual(cfg)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
it('posts only to bound chat and revalidates after token acquisition', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ code: 0, tenant_access_token: 'fake', expire: 7200 }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { message_id: 'om_reply' } }))
    .mockResolvedValueOnce(Response.json({ code: 0 }))
  vi.stubGlobal('fetch', fetch)
  const send = transport(cfg)
  const signal = new AbortController().signal
  await expect(send('{}', 'id', signal, undefined, () => false)).rejects.toThrow()
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(await send('{}', 'id', signal)).toBe('om_reply')
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toMatchObject({ receive_id: cfg.chatId, uuid: 'id' })
  await send('{}', 'patch', signal, 'om_reply')
  expect(fetch.mock.calls[2]![1].method).toBe('PATCH')
})
it('never autonomously sends across restart and records only scoped IDs', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const db = new DatabaseSync(':memory:')
  dbs.push(db)
  const w = { ...one }
  const attempts: string[] = []
  const make = () =>
    new PersonalBot(
      cfg,
      db,
      () => [w],
      async (_body, uuid, _signal, patch) => {
        if (patch) return patch
        attempts.push(uuid)
        if (attempts.length === 2 || attempts.length === 4) throw Error('timeout')
        return 'om_' + attempts.length
      },
      vi.fn(),
      'master-A',
    )
  let bot = make()
  bot.receive('message', msg('inbound'))
  await bot.idle()
  const snapshot = String(db.prepare('SELECT state FROM personal').get()!.state)
  expect(JSON.parse(snapshot).answers[0]).toMatchObject({
    input: 'inbound',
    output: 'om_1',
    masterId: 'master-A',
    requestId: attempts[0],
  })
  expect(snapshot).not.toContain('核对签名')
  const tick = async (ms: number) => {
    bot.hint()
    vi.advanceTimersByTime(ms)
    await bot.idle()
  }
  w.attention = 'review'
  await tick(600)
  bot.stop()
  bot = make()
  await tick(6000)
  expect(attempts).toHaveLength(1)
  w.attention = 'blocked'
  await tick(600)
  w.attention = undefined
  await tick(6000)
  expect(attempts).toHaveLength(1)
  bot.stop()
})

it('routes all three menus only after binding, discards stale events, and keeps working after a deleted card', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const db = new DatabaseSync(':memory:')
  dbs.push(db)
  const works = [{ ...one }, { ...two }]
  const sent: string[] = [],
    patched: string[] = []
  const bot = new PersonalBot(
    cfg,
    db,
    () => works,
    async (content, _uuid, _signal, patch) => {
      if (patch) {
        patched.push(patch)
        if (patched.length === 1) throw Error('deleted')
        return patch
      }
      sent.push(content)
      return 'om_' + sent.length
    },
    vi.fn(),
    'master',
  )
  bot.receive('message', msg('me', '下载'))
  for (const name of ['mate_you', 'mate_today', 'mate_tracking']) bot.receive('menu', menu(name))
  await bot.idle()
  expect(sent).toHaveLength(4)
  expect(sent[1]).toContain('需要我')
  expect(sent[2]).toContain('今日简报')
  expect(sent[3]).toContain('跟进中')
  works[0]!.status = '等变化'
  bot.hint()
  vi.advanceTimersByTime(600)
  await bot.idle()
  expect(patched.length).toBeGreaterThan(1)
  bot.stop()
})

it('opens only when configured, dispatches SDK envelopes over a simulated socket and disposes cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'personal-socket-'))
  const path = join(dir, 'config.json')
  writeFileSync(path, JSON.stringify(cfg), { mode: 0o600 })
  const close = vi.fn(),
    unsubscribe = vi.fn(),
    warn = vi.fn()
  const start = vi.fn()
  const controller = new AbortController()
  const host = {
    store: { matterMode: true, onWorkChange: () => unsubscribe, settings: () => ({ paused: true }) },
    machine: { stateDir: dir },
    masterId: 'master',
  } as unknown as HttpHost
  const ctx = { logger: { warn } } as unknown as Parameters<
    typeof import('../src/app/personal-feishu/index.ts').startPersonal
  >[0]
  vi.doMock('@larksuiteoapi/node-sdk', async (original) => ({
    ...(await original<typeof import('@larksuiteoapi/node-sdk')>()),
    WSClient: class {
      start = start
      close = close
    },
  }))
  try {
    const { startPersonal } = await import('../src/app/personal-feishu/index.ts')
    vi.stubEnv('DSH_PERSONAL_FEISHU_CONFIG', '')
    await startPersonal(ctx, host, controller.signal)
    expect(start).not.toHaveBeenCalled()
    vi.stubEnv('DSH_PERSONAL_FEISHU_CONFIG', path)
    await startPersonal(ctx, host, controller.signal)
    expect(start).toHaveBeenCalledTimes(1)
    const dispatcher = start.mock.calls[0]![0].eventDispatcher
    const event = msg('fake')
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await dispatcher.invoke(
      {
        schema: '2.0',
        header: { ...header('fake'), event_type: 'im.message.receive_v1' },
        event: { sender: event.sender, message: event.message },
      },
      { needCheck: false },
    )
    controller.abort()
    await new Promise((resolve) => setImmediate(resolve))
    expect(close).toHaveBeenCalledOnce()
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(fetch).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  } finally {
    controller.abort()
    vi.doUnmock('@larksuiteoapi/node-sdk')
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('allows a first menu after local owner proof without trusting a changed DM or another operator', async () => {
  const { key } = await import('../src/core/ids.ts')
  const { make, sent } = fixture()
  const verifiedBinding = key(cfg.appId, cfg.ownerOpenId, cfg.chatId)
  const bot = make({ ...cfg, verifiedBinding })
  const other = make({ ...cfg, verifiedBinding, chatId: 'oc_other' })
  other.receive('menu', menu('mate_you'))
  bot.receive('menu', { ...menu('mate_you'), operator: { operator_id: { open_id: 'ou_wrong' } } })
  await Promise.all([bot.idle(), other.idle()])
  expect(sent).toHaveLength(0)
  bot.receive('menu', menu('mate_today'))
  await bot.idle()
  expect(sent).toHaveLength(1)
  expect(sent[0]?.content).toContain('今日简报')
  bot.stop()
  other.stop()
})

it('only delivers an explicit owner projection while bound, current and open',async()=>{
 const {bot,sent,works}=fixture()
 expect(bot.ownerNotice('a','核对签名')).toBeUndefined()
 bot.receive('message',msg('bind'))
 await bot.idle()
 await expect(bot.notify('a','private detail','one',()=>true)).rejects.toThrow()
 await expect(bot.notify('a','核对签名','two',()=>false)).rejects.toThrow()
 await bot.notify('a','核对签名','three',()=>true)
 expect(sent).toHaveLength(2)
 works[0]!.done=true
 await expect(bot.notify('a','核对签名','four',()=>true)).rejects.toThrow()
 expect(sent).toHaveLength(2)
 bot.stop()
})
