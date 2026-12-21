import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { key } from '../../core/ids.ts'
import type { Config } from './config.ts'
import { menus, query, render, type Query } from './query.ts'
import type { Work } from './works.ts'

const id = z.string().min(1).max(160)
const header = z.object({ event_id: id, app_id: id, create_time: z.coerce.number() })
const message = header.extend({
  sender: z.object({ sender_type: z.literal('user'), sender_id: z.object({ open_id: id }) }),
  message: z.object({
    chat_type: z.literal('p2p'),
    chat_id: id,
    message_id: id,
    message_type: z.literal('text'),
    content: z.string().max(4096),
    parent_id: z.string().optional(),
    root_id: z.string().optional(),
  }),
})
const menu = header.extend({
  operator: z.object({ operator_id: z.object({ open_id: id }) }),
  event_key: z.enum(Object.keys(menus) as (keyof typeof menus)[]),
})
const click = header.extend({
  operator: z.object({ open_id: id }),
  context: z.object({ open_chat_id: id, open_message_id: id }),
  action: z.object({ value: z.object({ version: id, index: z.number().int().nonnegative() }) }),
})
type Ref = { mid: string; version: string; actions: Query[]; ids: string[]; q: Query; stamp: string; at: number }
type Projection = { masterId: string; requestId: string; input: string; output: string; at: number }
type State = {
  disclosure?: string
  answers: Projection[]
  bound: boolean
  seen: Record<string, number>
  refs: Record<string, Ref>
}
type Send = (
  content: string,
  uuid: string,
  signal: AbortSignal,
  patch?: string,
  current?: () => boolean,
) => Promise<string>
const ttl = 14 * 86400000

/** Handles a single verified owner chat and persists its scoped read-only card state. */
export class PersonalBot {
  private state: State
  private controller = new AbortController()
  private pending = 0
  private syncing = false
  private queue = Promise.resolve()
  private timer?: NodeJS.Timeout
  private scope: string
  constructor(
    private cfg: Config,
    private db: DatabaseSync,
    private read: () => Work[],
    private send: Send,
    private warn: () => void,
    private masterId: string,
  ) {
    this.scope = key(cfg.appId, cfg.ownerOpenId, cfg.chatId, masterId)
    db.exec('CREATE TABLE IF NOT EXISTS personal(scope TEXT PRIMARY KEY,state TEXT NOT NULL)')
    const row = db.prepare('SELECT state FROM personal WHERE scope=?').get(this.scope)
    this.state = row
      ? JSON.parse(String(row.state))
      : { bound: false, seen: {}, refs: {}, answers: [] }
    // Only bootstrap the configured, verified DM. A different chat must prove ownership again.
    if (cfg.verifiedBinding === key(cfg.appId, cfg.ownerOpenId, cfg.chatId)) this.state.bound = true
  }
  ownerNotice(id:string,text:string){
    if(this.stopped||!this.state.bound)return
    const w=this.read().find(work=>work.id===id&&!work.done)
    if(!w||![w.name,w.title,w.next,w.progress,w.status].includes(text))return
    return key(this.cfg.appId,this.cfg.ownerOpenId,this.cfg.chatId,id,text)
  }
  async notify(id:string,text:string,operation:string,current:()=>boolean){
    const scope=this.ownerNotice(id,text)
    if(!scope||!current())throw Error('Feishu projection unavailable')
    const card={elements:[{tag:'div',text:{tag:'plain_text',content:text}}]}
    return this.send(JSON.stringify(card),operation,this.controller.signal,undefined,
      ()=>current()&&scope===this.ownerNotice(id,text))
  }
  private save() {
    this.db.prepare('INSERT OR REPLACE INTO personal VALUES (?,?)').run(this.scope, JSON.stringify(this.state))
  }
  private get stopped() {
    return this.controller.signal.aborted
  }
  stop() {
    clearTimeout(this.timer)
    this.controller.abort()
  }
  idle() {
    return this.queue
  }
  private enqueue(job: () => Promise<void>) {
    const at = Date.now()
    this.pending++
    this.queue = this.queue
      .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
      .then(async () => {
        if (!this.stopped && Date.now() - at < 60000) await job()
      })
      .catch(this.warn)
      .finally(() => {
        this.pending--
      })
  }
  private ref(mid: string) {
    const ref = this.state.refs[key(mid)]
    return ref && Date.now() - ref.at < ttl ? ref : undefined
  }
  // SDK dispatches flattened, authenticated WS envelopes. Never bind on a menu or a card.
  receive(kind: 'message' | 'menu' | 'click', raw: unknown) {
    try {
      const h = header.parse(raw)
      const now = Date.now()
      if (this.stopped || this.pending >= 12 || h.app_id !== this.cfg.appId || Math.abs(now - h.create_time) > 120000)
        return
      let input = h.event_id,
        dedup = key(h.event_id),
        text = '',
        parent = '',
        action: Query | undefined,
        patch: string | undefined
      if (kind === 'message') {
        const { sender, message: m } = message.parse(raw)
        if (sender.sender_id.open_id !== this.cfg.ownerOpenId || m.chat_id !== this.cfg.chatId) return
        text = z.string().trim().min(1).max(500).parse(JSON.parse(m.content).text)
        parent = m.parent_id || m.root_id || ''
        input = m.message_id
        dedup = key(kind, m.message_id)
      } else if (kind === 'menu') {
        const m = menu.parse(raw)
        if (!this.state.bound || m.operator.operator_id.open_id !== this.cfg.ownerOpenId) return
        action = { view: m.event_key }
      } else {
        const c = click.parse(raw)
        if (
          !this.state.bound ||
          c.operator.open_id !== this.cfg.ownerOpenId ||
          c.context.open_chat_id !== this.cfg.chatId
        )
          return
        const mid = c.context.open_message_id,
          ref = this.ref(mid)
        if (!ref || ref.version !== c.action.value.version) return
        action = ref.actions[c.action.value.index]
        if (!action) return
        if (action.view === ref.q.view) patch = mid
      }
      if (this.state.seen[dedup]) return
      for (const [k, t] of Object.entries(this.state.seen)) if (now - t > 300000) delete this.state.seen[k]
      this.state.seen[dedup] = now
      const first = !this.state.bound
      this.state.bound = true
      this.save()
      this.enqueue(async () => {
        if (first) await this.sync(true)
        if (this.stopped) return
        if (parent) {
          const ids = this.ref(parent)?.ids
          action = ids?.length === 1 ? { view: 'detail', id: ids[0] } : { view: 'choose' }
        }
        const requestId = randomUUID()
        const q = action ?? (await query(text, this.read()))
        if (patch && this.ref(patch)?.version !== click.parse(raw).action.value.version) return
        await this.publish(q, patch, requestId, input)
      })
      return kind === 'click' ? { toast: { type: 'info', content: '我在核对最新状态' } } : undefined
    } catch {
      return
    }
  }
  hint() {
    if (this.stopped || !this.state.bound || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.pending > 0 || this.syncing) return this.hint()
      this.enqueue(async () => {
        this.syncing = true
        try {
          await this.sync(false)
        } finally {
          this.syncing = false
        }
      })
    }, 500)
  }
  private async sync(baseline: boolean) {
    const works = this.read()
    const refs = Object.entries(this.state.refs)
    for (const [k, r] of refs) if (Date.now() - r.at >= ttl) delete this.state.refs[k]
    this.save()
    const updated = new Set<string>()
    const original = refs.slice(-8).reverse()
    for (const [, r] of original) {
      if (this.stopped) return
      if (!this.ref(r.mid) || !r.ids.length) continue
      const group = JSON.stringify(r.q)
      if (updated.has(group)) continue
      updated.add(group)
      if (r.stamp === this.stamp(r.ids, works)) continue
      try {
        await this.publish(r.q, r.mid)
      } catch {
        if (this.stopped) return
        // Failed patches are not retried on every subsequent database write.
        r.stamp = this.stamp(r.ids, works)
        this.save()
        this.warn()
      }
    }
  }
  private stamp(ids: string[], works: Work[]) {
    return key(JSON.stringify(ids.map((id) => works.find((w) => w.id === id))))
  }
  private async publish(q: Query, patch?: string, uuid: string = randomUUID(), input?: string) {
    if (this.stopped) return
    const works = this.read()
    const version = key(uuid, JSON.stringify(q), JSON.stringify(works.filter((w) => w.attention).map((w) => w.id)))
    const { actions, ids, card } = render(q, works, version)
    const at = patch ? this.ref(patch)?.at : Date.now()
    if (!at) return
    const stamp = this.stamp(ids, works)
    const current = () => !this.stopped && stamp === this.stamp(ids, this.read())
    const mid = await this.send(JSON.stringify(card), uuid, this.controller.signal, patch, current)
    if (this.stopped) return
    if (input) {
      this.state.answers.push({ masterId: this.masterId, requestId: uuid, input, output: mid, at: Date.now() })
      this.state.answers = this.state.answers.slice(-100)
    }
    const refs = this.state.refs
    refs[key(mid)] = { mid, version, ids, actions, q, stamp, at }
    while (Object.keys(refs).length > 100) delete refs[Object.keys(refs)[0]!]
    this.save()
  }
}
