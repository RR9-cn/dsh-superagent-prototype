// Run locally only. Never print SDK exceptions (they can include request headers).
import {
  constants,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { pathToFileURL } from 'node:url'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, createHash } from 'node:crypto'
import { Client, EventDispatcher, WSClient, registerApp } from '@larksuiteoapi/node-sdk'
import { z } from 'zod'

class SetupFailure extends Error {}

// Allowlist diagnostics only. SDK exceptions can contain credentials and whole HTTP requests.
export function diagnostic(err) {
  if (err instanceof SetupFailure) return err.message
  const messages = new Map([
    ['expired_token', '飞书授权链接已过期。重新连接已创建的应用。'],
    ['access_denied', '飞书未批准本次授权。请核实身份与授权范围。'],
    ['EACCES', '无法访问本机配置文件。请检查所属用户及权限。'],
    ['EEXIST', '已有本机配置，未覆盖。'],
    ['ENOENT', '缺少授权文件。请先完成飞书授权。'],
    ['ETIMEDOUT', '连接飞书超时，未能确认授权结果。'],
    ['ECONNRESET', '与飞书的连接中断，未能确认授权结果。'],
  ])
  if (messages.has(err?.code)) return messages.get(err.code)
  const code = err?.response?.data?.code
  if (Number.isSafeInteger(code)) return '飞书 API 返回错误码 ' + code
  if (err instanceof z.ZodError) return '授权数据字段不符合格式，请核对应用和本人身份。'
  return '操作未完成，请核对应用授权、网络与本地配置。'
}

export async function main(
  action,
  sdk = { registerApp, Client, WSClient },
  dir = join(homedir(), '.config', 'superagent-feishu'),
) {
  const pending = join(dir, 'pending.json')
  const output = join(dir, 'personal.json')
  const events = ['im.message.receive_v1', 'application.bot.menu_v6']
  const callbacks = ['card.action.trigger']
  const scopes = ['im:message:send_as_bot', 'im:message.p2p_msg:readonly']
  const menus = { mate_you: '需要我', mate_tracking: '跟进中', mate_today: '今日简报' }
  const credentials = z
    .object({
      appId: z.string().regex(/^cli_[a-zA-Z0-9]+$/),
      appSecret: z.string().trim().min(8),
      ownerOpenId: z
        .string()
        .regex(/^ou_[a-zA-Z0-9_-]+$/)
        .optional(),
    })
    .strict()
  const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {} }

  function save(path, value) {
    writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  }
  function read() {
    const fd = openSync(pending, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > 4096) throw Error()
      return credentials.parse(JSON.parse(readFileSync(fd, 'utf8')))
    } finally {
      closeSync(fd)
    }
  }

  async function create(register, appId) {
    if (existsSync(pending)) throw new SetupFailure('本机已有待绑定凭据，请继续 configure 或 bind。')
    const result = await register({
      ...(appId
        ? { appId }
        : { createOnly: true, appPreset: { name: 'SuperAgent', desc: '个人事项提醒和只读进展查询' } }),
      addons: {
        preset: false,
        scopes: { tenant: scopes },
        events: { items: { tenant: events } },
        callbacks: { items: callbacks },
      },
      onQRCodeReady({ url }) {
        const link = new URL(url)
        if (link.protocol !== 'https:' || !['open.feishu.cn', 'accounts.feishu.cn'].includes(link.hostname))
          throw Error()
        console.log('仅在个人身份下确认机器人和两项消息权限。不要转发链接。\n' + url)
      },
    })
    if (appId && result.client_id !== appId) throw new SetupFailure('返回的应用 ID 与指定应用不符，未保存。')
    if (result.user_info?.tenant_brand === 'lark') throw new SetupFailure('当前为 Lark 身份，请使用飞书个人身份。')
    save(
      pending,
      credentials.parse({
        appId: result.client_id,
        appSecret: result.client_secret,
        ownerOpenId: result.user_info?.open_id,
      }),
    )
    if (!result.user_info?.open_id) throw new SetupFailure('已保存应用凭据，但飞书没有返回授权人 open_id，暂不能绑定。')
    console.log('凭据已保存在本机。请核对个人应用的可用范围和菜单，再绑定。')
  }

  async function configure(config, Api) {
    if (!config.ownerOpenId) throw new SetupFailure('缺少授权人 open_id，未绑定。')
    const client = new Api({ appId: config.appId, appSecret: config.appSecret, logger })
    const path = { app_id: config.appId }
    const check = (res) => {
      if (res.code !== 0)
        throw new SetupFailure(
          Number.isSafeInteger(res.code) ? '飞书配置失败，错误码 ' + res.code : '无法确认飞书配置结果。',
        )
    }
    check(
      await client.application.v7.applicationConfig.patch({
        path,
        params: { user_id_type: 'open_id' },
        data: {
          visibility: { is_visible_to_all: false, visible_list: { user_ids: [config.ownerOpenId] } },
          event: { subscription_type: 'websocket', add_events: events },
          callback: { callback_type: 'websocket', add_callbacks: callbacks },
        },
      }),
    )
    check(
      await client.application.v7.applicationAbility.patch({
        path,
        data: {
          bot: {
            enable: true,
            bot_menu_enable: true,
            bot_menus: Object.entries(menus).map(([event_key, default_name], i) => ({
              event_key,
              default_name,
              sort: i + 1,
            })),
          },
        },
      }),
    )
    console.log('已提交开发配置。请在开发者后台核对菜单、可用范围与版本发布状态。')
  }

  async function bind(config, Socket) {
    if (!config.ownerOpenId) throw new SetupFailure('缺少授权人 open_id，未绑定。')
    const challenge = '绑定 ' + randomBytes(12).toString('hex')
    let ws
    const byCard = action === 'bind-card'
    const timeout = AbortSignal.timeout(byCard ? 1800000 : 300000)
    let sent
    let client
    let clicked = false
    const sendCard = async () => {
      client = new sdk.Client({ appId: config.appId, appSecret: config.appSecret, logger })
      const res = await client.im.message.create({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: config.ownerOpenId,
          msg_type: 'interactive',
          content: JSON.stringify({
            config: { enable_forward: false, update_multi: true },
            header: { title: { tag: 'plain_text', content: 'SuperAgent · 确认个人私聊' } },
            elements: [
              {
                tag: 'div',
                text: {
                  tag: 'plain_text',
                  content:
                    '仅绑定本人，不开启真实工作数据。30 分钟内点击按钮。如果点击无响应，请在本对话回复「确认绑定」。',
                },
              },
              {
                tag: 'action',
                actions: [
                  {
                    tag: 'button',
                    type: 'primary',
                    text: { tag: 'plain_text', content: '确认绑定' },
                    value: { challenge },
                  },
                ],
              },
            ],
          }),
        },
      })
      if (res.code !== 0 || !/^oc_[a-zA-Z0-9_-]+$/.test(res.data?.chat_id ?? '') || !res.data?.message_id)
        throw new SetupFailure('无法确认私聊卡片送达。')
      sent = res.data
      console.log('个人私聊绑定卡片已发送。')
    }
    try {
      const chatId = await new Promise((resolve, reject) => {
        const dispatcher = new EventDispatcher({ logger }).register({
          'card.action.trigger': (data) => {
            if (
              !sent ||
              timeout.aborted ||
              data.app_id !== config.appId ||
              data.operator?.open_id !== config.ownerOpenId ||
              data.context?.open_chat_id !== sent.chat_id ||
              data.context?.open_message_id !== sent.message_id ||
              data.action?.value?.challenge !== challenge
            )
              return
            clicked = true
            resolve(sent.chat_id)
            return { toast: { type: 'info', content: '正在校验个人私聊' } }
          },
          'im.message.receive_v1': (data) => {
            const { message, sender } = data
            if (
              timeout.aborted ||
              data.app_id !== config.appId ||
              sender?.sender_type !== 'user' ||
              sender.sender_id?.open_id !== config.ownerOpenId ||
              message?.chat_type !== 'p2p' ||
              message.message_type !== 'text' ||
              !/^oc_[a-zA-Z0-9_-]+$/.test(message.chat_id ?? '')
            )
              return
            let body
            try {
              body = JSON.parse(message.content)
            } catch {
              return
            }
            if (
              byCard
                ? sent &&
                  message.chat_id === sent.chat_id &&
                  body?.text?.trim() === '确认绑定' &&
                  Number(message.create_time) >= Number(sent.create_time)
                : body?.text === challenge
            )
              resolve(message.chat_id)
          },
        })
        timeout.addEventListener('abort', () => reject(new SetupFailure('私聊校验超时，请重新运行 bind。')), {
          once: true,
        })
        ws = new Socket({
          appId: config.appId,
          appSecret: config.appSecret,
          logger,
          onReady: () => {
            if (byCard) sendCard().catch(reject)
            else console.log('请用授权人账号私聊机器人发送以下一次性文本，5 分钟有效。\n' + challenge)
          },
          autoReconnect: false,
          onError: reject,
        })
        ws.start({ eventDispatcher: dispatcher }).catch(reject)
      })
      const verifiedBinding = createHash('sha256')
        .update(JSON.stringify([config.appId, config.ownerOpenId, chatId]))
        .digest('hex')
        .slice(0, 32)
      save(output, {
        ...config,
        chatId,
        verifiedBinding,
        aliases: {},
        allStatuses: false,
        summaries: false,
        useMainModel: false,
      })
      unlinkSync(pending)
      if (sent) {
        console.log(clicked ? '卡片回调验证通过' : '单聊消息验证通过')
        const result = await client.im.message
          .patch({
            path: { message_id: sent.message_id },
            data: {
              content: JSON.stringify({
                config: { enable_forward: false, update_multi: true },
                elements: [
                  {
                    tag: 'div',
                    text: { tag: 'plain_text', content: 'SuperAgent 已绑定本人私聊。真实工作数据仍关闭。' },
                  },
                ],
              }),
            },
          })
          .catch(() => null)
        console.log(result?.code === 0 ? '卡片原地更新通过' : '卡片更新待核对')
      }
      console.log('已绑定，真实事项外发仍关闭。配置文件 ' + output)
    } finally {
      ws?.close({ force: true })
    }
  }

  const existing = /^connect=(cli_[a-zA-Z0-9]+)$/.exec(action ?? '')?.[1]
  if (!existing && !['create', 'configure', 'bind', 'bind-card'].includes(action)) {
    console.log(
      'node scripts/authorize-feishu.mjs create | connect=cli_xxx | configure | bind | bind-card\n仅用于新的个人应用。configure 将更新机器人菜单、长连接和可用范围，不会自动发布。',
    )
    return
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077 || existsSync(output)) throw Error()
  if (action === 'create' || existing) return create(sdk.registerApp, existing)
  if (action === 'configure') return configure(read(), sdk.Client)
  return bind(read(), sdk.WSClient)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv[2]).catch((err) => {
    console.error(diagnostic(err))
    process.exitCode = 1
  })
