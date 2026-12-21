import type { Context } from '@deepseek-ai/cordis'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { HttpHost } from '../http.ts'
import { PersonalBot } from './bot.ts'
import { readConfig, type Config } from './config.ts'

import { authorizedWorks } from './works.ts'

export function transport(cfg: Config) {
  let token = '',
    expires = 0
  return async (content: string, uuid: string, signal: AbortSignal, patch?: string, current?: () => boolean) => {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(10000)])
    async function post(path: string, body: object, auth = false) {
      const response = await fetch('https://open.feishu.cn/open-apis/' + path, {
        method: auth && patch ? 'PATCH' : 'POST',
        signal: timeout,
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify(body),
      })
      if (!response.ok) throw Error('Feishu transport failed')
      return response.json()
    }
    if (Date.now() >= expires) {
      const result = z
        .object({ code: z.literal(0), tenant_access_token: z.string().min(1), expire: z.number() })
        .parse(await post('auth/v3/tenant_access_token/internal', { app_id: cfg.appId, app_secret: cfg.appSecret }))
      token = result.tenant_access_token
      expires = Date.now() + (result.expire - 120) * 1000
    }
    if (signal.aborted || (current && !current())) throw Error('Stale snapshot')
    const result = await (patch
      ? post('im/v1/messages/' + encodeURIComponent(patch), { content }, true)
      : post(
          'im/v1/messages?receive_id_type=chat_id',
          { receive_id: cfg.chatId, msg_type: 'interactive', content, uuid },
          true,
        ))
    if (!z.object({ code: z.literal(0) }).safeParse(result).success) {
      expires = 0
      throw Error('Feishu API failed')
    }
    return patch ?? z.object({ data: z.object({ message_id: z.string().min(1) }) }).parse(result).data.message_id
  }
}

export async function startPersonal(ctx: Context, host: HttpHost, signal: AbortSignal) {
  const path = host.machine.personalFeishuConfig ?? process.env.DSH_PERSONAL_FEISHU_CONFIG
  if (!path || signal.aborted) return
  let db: DatabaseSync | undefined
  let dispose = () => db?.close()
  const warn = () => ctx.logger.warn('Personal Feishu operation failed. Check binding, scopes and network.')
  try {
    const cfg = readConfig(path)
    if (!host.store.matterMode) throw Error('Matter mode required')
    const sdk = await import('@larksuiteoapi/node-sdk')
    if (signal.aborted) return
    const file = join(host.machine.stateDir, 'personal-feishu.sqlite')
    db = new DatabaseSync(file)
    chmodSync(file, 0o600)
    const bot = new PersonalBot(
      cfg,
      db,
      () => authorizedWorks(host, cfg.aliases, cfg.allStatuses, cfg.summaries),
      transport(cfg),
      warn,

      host.masterId,
    )
    const loggerLevel = sdk.LoggerLevel.fatal
    const eventDispatcher = new sdk.EventDispatcher({ loggerLevel }).register({
      'im.message.receive_v1': (data) => bot.receive('message', data),
      'application.bot.menu_v6': (data) => bot.receive('menu', data),
      'card.action.trigger': (data: unknown) => bot.receive('click', data),
    })
    const socket = new sdk.WSClient({
      appId: cfg.appId,
      appSecret: cfg.appSecret,
      loggerLevel,
      onReady: () => bot.hint(),
      onReconnected: () => bot.hint(),
      onError: warn,
    })
    const unsubscribe = host.store.onWorkChange(() => bot.hint())
    dispose = () => {
      signal.removeEventListener('abort', dispose)
      unsubscribe()
      bot.stop()
      socket.close({ force: true })
      db?.close()
    }
    signal.addEventListener('abort', dispose, { once: true })
    await socket.start({ eventDispatcher })
    return bot
  } catch {
    if (!signal.aborted) {
      dispose()
      warn()
    }
  }
}
