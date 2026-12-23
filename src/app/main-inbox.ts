import type { ThreadTurn } from '../executor/codex-thread-log.ts'
import { turnVersion } from './matter-return.ts'
import { filterIndependentCodex, recheckRoutes, resolveRoute, subscription, reconcileCopies } from './codex-routing.ts'
import { acceptanceEvidence } from '../executor/codex-acceptance.ts'
import { WorkerInbox, type WorkerStep, type Batch } from './worker-inbox.ts'
import { onMatterFact, enqueueFact, directExecution, ticketExecution, executionVersion } from '../core/matter-decisions.ts'
import { scopeCurrent, holdDispatch } from './delivery-commands.ts'
import { Action } from '../core/scope.ts'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { MainDelivery, type Wake, type Ref } from './main-delivery.ts'
import { candidateCard, messageFacts } from './links.ts'
import { preview, ticketCard } from './cards.ts'
import { KV, family } from '../kv.ts'
import { key, type Ticket } from '../core/index.ts'
import { tool, type Tool } from './tools/tool.ts'
import { workChats } from './work-keys.ts'
import type { Matter } from './matter-memory.ts'
import type { MessageAssessmentConsumer } from './message-assessment.ts'
import type { DeliveryCommands, Fact, PreparedTarget } from './delivery-commands.ts'
import type { Store } from './store.ts'

// Only the controller's plain text prompt shape can participate in a live inbox claim.
const nativePrompt = z
  .object({
    role: z.literal('user'),
    id: z.uuid(),
    source: z.object({ kind: z.literal('user'), rpcId: z.uuid(), clientTimeZone: z.string().optional() }).strict(),
    content: z.array(
      z.union([
        z.object({ type: z.literal('text'), text: z.string() }).strict(),
        z.object({ type: z.literal('image') }).passthrough(),
      ]),
    ),
  })
  .strict()

/** A fixed execution fact can be reconsidered when new evidence arrives. */
class AwaitEvidence extends Error {}
const hash = (v: unknown) =>
  createHash('sha256')
    .update(
      JSON.stringify(v, (_, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((k) => [k, value[k]]),
            )
          : value,
      ),
    )
    .digest('hex')
const item = family<Matter>('matter:')
const text = z.string().trim().min(1).max(1000),
  time = z.string().datetime({ offset: true })
const matter = { matter: text },
  event = { event: text },
  range = { ...event, start: z.number().int().nonnegative().optional(), end: z.number().int().positive().optional() }
const ticket = { ...matter, ticket: text, assignment: text }
const evidence = z
  .array(
    z.union([
      z
        .object({
          event: text,
          fragment: text.optional().describe('可选的已归属片段 ID，不是原文。省略时使用该事件已归入此事项的所有片段。'),
        })
        .strict(),
      z.object({ report: text }).strict(),
      z.object({ commitment: text }).strict(),
    ]),
  )
  .min(1)
  .max(32)
const deliveryPlan = {
  goal: text,
  doneWhen: z.array(text).min(1),
  targetRef: text,
  evidence,
}
const command = z
  .object({
    commandId: text,
    reason: text,
    expected: z
      .object({
        policy: text,
        events: z.record(z.string(), text).optional(),
        matters: z.record(z.string(), text).optional(),
      })
      .strict(),
    changes: z
      .array(
        z.discriminatedUnion('op', [
          z.object({ op: z.literal('ignore').describe('片段无关，不能用作确认'), ...range }).strict(),
          z
            .object({
              op: z.literal('defer').describe('主会话可直接澄清，外部需 until 或同组 watch.related'),
              ...range,
              missing: text,
              until: time.optional(),
            })
            .strict(),
          z
            .object({
              op: z.literal('attach').describe('归属片段，交给事项 Worker'),
              ...range,
              ...matter,
            })
            .strict(),
          z.object({ op: z.literal('correct'), ...range, ...matter, supersedes: text }).strict(),
          z.object({ op: z.literal('create'), local: text, title: text }).strict(),
          z
            .object({
              op: z.literal('update'),
              ...matter,
              title: text.optional(),
              progress: text.optional(),
              background: text.optional(),
              next: text.optional(),
              owner: text.optional(),
              action: z.enum(['act', 'none', 'wait']).optional(),
              commitments: z.array(text).optional(),
              allowed: z.array(Action).optional(),
              workspaces: z.array(text).optional(),
              blocker: text.optional(),
              clear: z.array(z.enum(['owner', 'next', 'commitments', 'blocker'])).optional(),
            })
            .strict(),
          z
            .object({
              op: z.literal('note').describe('仅引用，不处理事件或建立会话关联'),
              ...matter,
              ...event,
              type: z.enum(['fact', 'hypothesis', 'decision']),
              text,
            })
            .strict(),
          z.object({ op: z.enum(['pause', 'resume', 'close', 'reopen']), ...matter }).strict(),
          z.object({ op: z.literal('open'), ...matter, ...deliveryPlan }).strict(),
          z.object({ op: z.literal('revise'), stopScope:z.literal('wholeTask').optional(), ...ticket, ...deliveryPlan }).strict(),
          z.object({ op: z.enum(['supply', 'continue']), ...ticket, evidence }).strict(),
          z
            .object({
              op: z.enum(['stop', 'accept', 'reject']),
              ...ticket,
              resultRef: text.optional().describe('仅验收接管成果时复制 operator_result 返回的 resultRef。省略即核验本次原派工。'),
            })
            .strict(),
          z
            .object({
              op: z.literal('watch'),
              conversationRef: text.optional(),
              role: z.enum(['reference', 'waiting', 'execution']).default('waiting'),
              reason: text.optional(),
              matter: text.optional(),
              until: time.optional(),
              related: z.array(text),
            })
            .strict(),
          z
            .object({
              op: z.enum(['ask', 'remind']),
              ...matter,
              text,
              at: time,
              channel: z.enum(['dingtalk', 'feishu']).default('dingtalk'),
            })
            .strict(),
          z.object({ op: z.literal('cancel'), operation: text }).strict(),
          z.object({ op: z.literal('handback'), ...matter, ...event, fragment: text }).strict(),
          z.object({ op: z.literal('confirm'), ...matter, ...event, fragment: text }).strict(),
        ]),
      )
      .min(1)
      .max(32),
  })
  .strict()
// A shared transaction does not imply a shared tool surface.
const [
  ignore,
  defer,
  attach,
  correct,
  create,
  update,
  note,
  lifecycle,
  open,
  revise,
  supplement,
  resolveTicket,
  watch,
  notify,
  cancel,
  handback,
  confirm,
] = command.shape.changes.element.options
const route = command.extend({
  changes: z
    .array(z.union([ignore, defer, attach, correct, create, watch.omit({ matter: true, role: true }), confirm]))
    .min(1)
    .max(32),
})
const advance = z.object({
  reason:text,
  changes:z.array(z.union([
    update.omit({matter:true}),note.omit({matter:true}),lifecycle.omit({matter:true}),
    open.omit({matter:true}),revise.omit({matter:true}),supplement.omit({matter:true}),
    resolveTicket.omit({matter:true}),watch.omit({matter:true}),notify.omit({matter:true}),
    cancel,handback.omit({matter:true}),confirm.omit({matter:true}),
  ])).min(1).max(32),
}).strict()
type Command = z.infer<typeof command>
type Input = NonNullable<Awaited<ReturnType<MessageAssessmentConsumer['read']>>>
type Row = {
  seq: number
  id: string
  source: string
  matter: string | null
  version: string
  conversation: string
  status: string
}
type Options = {
  rotate?: (id: string) => Promise<void>
  fingerprint?: () => Promise<string>
  turns?: (workspace: string, thread: string, ticket: string) => Promise<readonly ThreadTurn[] | undefined>
  deliveryEvidence?: (ticket: Ticket, turn: string) => Promise<unknown>
  inspect?: (ref: string, matter?: string) => Promise<unknown>
  denied?: () => Set<string>
  now?: () => number
  stop?: (ticket: Ticket, reason: string) => void
  ownerNotice?: (matter: string, text: string) => string | undefined
  feishu?: (matter: string, text: string, id: string, current: () => boolean) => Promise<string>
  notify?: (id: string, text: string, matter: string) => void
  quiet?: () => boolean
}
// Bump for incompatible Main history. This is independent of authorization and Worker visibility.
const routingContext = (session: string) => key('routing-v2', session)

/** Durable single-writer change feed and restricted Main commands. */
export class MainInbox {
  readonly ledger: MainDelivery
  readonly workers: WorkerInbox
  private shown = new Map<string, number>()
  private known = new Set<string>()
  private verified = true
  private recovered = false
  sessionReady(created: boolean) {
    const db = this.store.db
    if (created) {
      db.prepare('INSERT INTO main_generation(session,created,scope) VALUES(?,?,?)').run(
        this.master,
        this.now(),
        this.currentScope(),
      )
    }
    this.healthy = this.recovered && !created
  }
  async restore(master?: string) {
    await this.refresh()
    this.scope = this.currentScope()
    const db = this.store.db
    if (!this.active()) throw Error('expired lease')
    return this.store.atomic(() => {
      const previous = db.prepare('SELECT scope,session FROM main_identity WHERE id=1').get()
      const same = !!previous && previous.scope === this.scope && previous.session === master
      const reuse = same && !!master && this.store.get(KV.runtime.routingContext) === routingContext(master)
      this.recovered = reuse
      if (reuse) this.master = master!
      else if (previous || !this.master) this.master = 'orchestrator-' + randomUUID()
      if (previous && !same) this.isolate()
      const cut = db.prepare('SELECT scope,session FROM worker_previous').get()
      const cutover = !previous && cut && cut.scope === this.scope && cut.session === master
      if (same && !reuse) {
        db.prepare(
          "UPDATE main_delivery SET ended=?,outcome='rotated' WHERE session=? AND scope=? AND ended IS NULL",
        ).run(this.now(), master!, this.scope!)
      }
      if (
        ((same && !reuse) || cutover) &&
        db.prepare("SELECT 1 FROM sqlite_master WHERE name='assessment_input'").get()
      ) {
        // A persisted native message can outlive its turn. Restore evidence visibility, never live authority.
        db.prepare(
          `UPDATE assessment_input SET scope=?,status=CASE WHEN status='live' THEN 'pending' ELSE status END
          WHERE source='superagent' AND scope=?`,
        ).run(this.nativeScope(), key('native', String(master), this.scope!))
        db.prepare(
          `UPDATE change_event SET status='pending' WHERE status='live' AND id IN
          (SELECT id FROM assessment_input WHERE source='superagent' AND scope=? AND status='pending')`,
        ).run(this.nativeScope())
        if (cutover) db.exec('DELETE FROM worker_previous')
      }
      this.remember()
      return this.master
    })
  }
  private remember() {
    this.store.db.prepare('INSERT OR REPLACE INTO main_identity VALUES(1,?,?)').run(this.currentScope(), this.master)
    this.store.set(KV.runtime.masterId, this.master)
    this.store.set(KV.runtime.routingContext, routingContext(this.master))
  }
  private isolate() {
    this.workers.rotate()
    this.recovered = false
    this.known.clear()
    this.shown.clear()
    this.store.db.exec(`DELETE FROM effect WHERE kind IN ('relay','notice','main-card');
      UPDATE main_watch SET state='cancelled' WHERE state IN ('active','submitted');
      UPDATE matter_dispatch SET state='held',reason='Main visibility changed' WHERE state IN ('pending','queued');
      UPDATE change_event SET status='superseded' WHERE source IN ('timer','review','recovery') AND status='pending'`)
  }
  current() {
    return this.active() && this.verified && !this.rotating && this.scope === this.currentScope()
  }
  async reconcile(position: (request: string) => Promise<'queued' | 'seen' | 'missing'>) {
    const db = this.store.db
    for (const row of db
      .prepare('SELECT request FROM main_delivery WHERE session=? AND scope=? AND ended IS NULL')
      .all(this.master, this.scope!)) {
      const request = String(row.request)
      const refs = JSON.parse(
        String(db.prepare('SELECT refs FROM main_delivery WHERE request=?').get(request)?.refs),
      ) as Ref[]
      const remaining = refs.filter((ref) => {
        const event = db.prepare("SELECT * FROM visible_change WHERE id=? AND status='pending'").get(ref.id) as
          | Row
          | undefined
        return event && ref.version === this.stamp(event)
      })
      if (!remaining.length) {
        this.ledger.endOne(request, 'settled')
        continue
      }
      const where = await position(request)
      if (!this.active()) return
      if (where === 'missing') {
        if (remaining.length !== refs.length) {
          this.ledger.endOne(request, 'partial')
          continue
        }
        db.prepare("UPDATE main_delivery SET persisted=NULL,started=NULL,retry=0,error='missing' WHERE request=?").run(
          request,
        )
      } else {
        this.ledger.mark(request, 'accepted')
        this.ledger.mark(request, 'persisted')
        if (where === 'seen') this.ledger.endOne(request, 'recovered')
        for (const r of remaining) {
          const length = db
            .prepare('SELECT shown FROM main_member WHERE event=? AND request=?')
            .get(r.id, request)?.shown
          if (length) this.shown.set(r.id, Number(length))
        }
      }
    }
  }
  async authorizeNotice() {
    await this.refresh()
    if (!this.current()) throw Error('Main scope changed')
  }
  async authorize() {
    await this.refresh()
    this.check()
  }
  newTurn() {
    this.known.clear()
    this.started = Date.now()
    this.calls = this.bytes = 0
    this.reads.clear()
  }
  recovery() {
    const db = this.store.db
    return {
      kind: 'recovery',
      pending: this.pending(),
      water: db.prepare('SELECT max(seq) n FROM visible_change').get()?.n,
    }
  }
  private epoch = randomUUID()
  private scope?: string
  private fingerprint = ''
  private rotating = false
  private actionPolicy() {
    const a = this.store.settings().executor.autonomy
    return a ? hash([this.scope, a]) : this.scope
  }
  private currentScope() {
    return this.fingerprint ? hash([this.version(), this.fingerprint]) : this.version()
  }
  private async refresh() {
    if (!this.options.fingerprint) return
    let current: string
    try {
      current = await this.options.fingerprint()
    } catch (e) {
      this.verified = false
      this.healthy = false
      throw e
    }
    if (!this.active()) return
    this.verified = true
    this.fingerprint = current
  }
  private async rotate() {
    if (!this.options.rotate || this.rotating) return
    this.rotating = true
    this.healthy = false
    const previous = this.epoch
    this.epoch = randomUUID()
    this.master = 'orchestrator-' + randomUUID()
    const db = this.store.db
    try {
      if (!db.prepare('UPDATE main_owner SET epoch=? WHERE epoch=?').run(this.epoch, previous).changes) return
      this.isolate()
      const intended = this.currentScope()
      await this.options.rotate(this.master)
      if (!this.active() || intended !== this.currentScope()) return
      this.remember()
      this.scope = this.currentScope()
      this.running = undefined
    } finally {
      this.rotating = false
    }
  }
  canNotify(id: string) {
    const w = this.store.db.prepare('SELECT * FROM main_watch WHERE id=?').get(id)
    if (!w) return true
    const mid = JSON.parse(String(w.body)).matter,
      m = this.store.get(item(mid))
    return (
      this.current() &&
      !this.paused() &&
      !this.options.quiet?.() &&
      w.scope === this.scope &&
      ['submitted', 'unknown'].includes(String(w.state)) &&
      !!m &&
      !m.closed &&
      !m.paused &&
      !m.planState &&
      this.visible(mid) &&
      w.revision === this.revision(mid)
    )
  }
  private running?: Promise<void>
  private source!: MessageAssessmentConsumer
  private delivery!: DeliveryCommands
  private options: Options = {}
  // Live DSH inbox notifications are not replayed by Session restoration. The
  // controller stamps user/rpcId before followup or steer. Never infer either
  // provenance or intent from transcript text.
  private turn?: number
  private inputs = new Map<
    string,
    {
      digest: string
      message: string
      request: string
      scope: string
      settings?: number
      at: number
      claimed?: number
      live?: boolean
      moving?: boolean
    }
  >()
  inserted(message: unknown) {
    const parsed = nativePrompt.safeParse(message)
    if (!parsed.success || !this.current() || !this.scope) return
    const m = parsed.data,
      at = this.now()
    const previous = this.inputs.get(m.id)
    if (previous?.moving) {
      if (previous.digest === hash(m) && previous.scope === this.scope && !this.paused()) {
        previous.moving = false
      } else this.inputs.delete(m.id)
      return
    }
    // Only authored text carries instructions. Bind attachments to the message digest.
    const request = m.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
    if (!request.trim()) return
    if (
      !this.store.db
        .prepare('INSERT OR IGNORE INTO main_native_input VALUES(?,?,?,?)')
        .run(m.id, m.source.rpcId, this.master, at).changes ||
      this.paused()
    )
      return
    this.inputs.set(m.id, {
      digest: hash(m),
      message: m.id,
      request,
      scope: this.scope,
      settings: this.store.get(KV.settings.revision),
      at,
    })
  }
  claimed(message: unknown, turn: number) {
    const parsed = nativePrompt.safeParse(message)
    if (!parsed.success) return
    const i = this.inputs.get(parsed.data.id)
    if (i && !i.moving && this.turn === turn && hash(message) === i.digest && !i.live) i.claimed = turn
    else this.inputs.delete(parsed.data.id)
  }
  discarded(id: string) {
    // DSH moves a queued prompt to steer by removing and reinserting it synchronously.
    // Never reopen a claimed message or reset persistent RPC deduplication.
    const pending = this.inputs.get(id)
    if (!pending || pending.live || pending.claimed !== undefined) {
      this.inputs.delete(id)
      return
    }
    pending.moving = true
    queueMicrotask(() => {
      if (pending.moving && this.inputs.get(id) === pending) this.inputs.delete(id)
    })
  }
  private nativeScope() {
    return key('native', this.master, this.scope ?? '')
  }
  private workerCalls = new Map<string, Set<string>>()
  observeWorker(session: string, event: SessionEvent) {
    if (!this.active() || !this.workers.binding(session)) return
    if (event.type === 'user/message') this.workers.entered(session, event.data.id)
    if (event.type === 'tool/call' && event.data.name === 'matter_commit') {
      const calls = this.workerCalls.get(session) ?? new Set<string>()
      calls.add(event.data.callId)
      this.workerCalls.set(session, calls)
    }
    if (
      event.type === 'tool/result' &&
      this.workerCalls.get(session)?.delete(event.data.message.toolCallId) &&
      event.data.message.isError
    )
      this.workers.failed(session, '提交工具调用未成功')
    if (event.type === 'turn/end') this.workerCalls.delete(session)
    if (event.type === 'turn/end') {
      const reason = event.data.reason
      this.workers.end(session, reason.kind, reason.kind === 'error' ? reason.error.code : undefined)
    }
    this.measure(session, event)
  }
  observe(session: string, event: SessionEvent) {
    if (session !== this.master || !this.active()) return
    if (event.type === 'turn/start') {
      for (const [id, i] of this.inputs) if (i.claimed !== undefined) this.inputs.delete(id)
      this.turn = event.data.turn
      this.newTurn()
    }
    if (event.type === 'turn/end') {
      this.turn = undefined
      for (const [id, i] of this.inputs) if (i.claimed !== undefined) this.inputs.delete(id)
    }
    if (
      event.type === 'user/message' &&
      this.inputs.has(event.data.id) &&
      !(
        String(event.data.source.kind) === 'time-context' &&
        'form' in event.data.source &&
        event.data.source.form === 'snapshot'
      )
    ) {
      const i = this.inputs.get(event.data.id)!
      if (
        !i.live &&
        this.turn !== undefined &&
        i.claimed === this.turn &&
        event.surfaceOp === 'append' &&
        event.time >= i.at &&
        event.time <= this.now() &&
        hash(event.data) === i.digest
      ) {
        i.live = true
        if (
          this.current() &&
          !this.paused() &&
          i.scope === this.scope &&
          i.settings === this.store.get(KV.settings.revision)
        ) {
          const db = this.store.db,
            id = key('main', i.message),
            scope = this.nativeScope()
          this.store.atomic(() => {
            const seq = Number(db.prepare('SELECT rowid n FROM main_native_input WHERE message=?').get(i.message)!.n)
            const m = {
              seq,
              kind: 'message',
              ref: { source: 'superagent', connection: scope, id },
              nativeId: i.message,
              conversationId: this.master,
              occurredAt: i.at,
              observedAt: i.at,
              partial: false,
              deleted: null,
              sender: { type: 'person' },
              self: true,
              role: 'user',
              parts: [{ type: 'text', text: i.request }],
            }
            db.prepare('INSERT INTO main_message VALUES(?,?,?,?)').run(id, i.digest, i.request, JSON.stringify(m))
            db.prepare(
              "INSERT INTO assessment_input(id,source,scope,seq,ref,version,conversation,added,status,due) VALUES(?,'superagent',?,?,?,?,?,?,'live',0)",
            ).run(id, scope, seq, id, i.digest, this.master, i.at)
            db.prepare(
              "INSERT INTO change_event(id,source,version,conversation,status) VALUES(?,'superagent',?,?,'live')",
            ).run(id, i.digest, key('superagent', scope, this.master))
          })
        }
      } else this.inputs.delete(i.message)
    }
    if (event.type === 'user/message') this.ledger.entered(session, event.data.id)
    if (event.type === 'turn/end') {
      this.ledger.end(session, event.data.reason.kind)
      if (this.source)
        this.store.atomic(() => {
          this.store.db
            .prepare(
              "UPDATE assessment_input SET status='pending' WHERE source='superagent' AND status='live' AND scope=?",
            )
            .run(this.nativeScope())
          this.store.db.exec(
            "UPDATE change_event SET status='pending' WHERE status='live' AND id IN (SELECT id FROM assessment_input WHERE status='pending')",
          )
        })
    }
    this.measure(session, event)
  }
  private measure(session: string, event: SessionEvent) {
    if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
      const u = event.type === 'assistant/message' ? event.data.usage : undefined
      const calls = this.diagnostics.requests
      calls.push({
        role: session === this.master ? 'main' : 'worker',
        session,
        turn: event.data.turn,
        step: event.data.step,
        at: event.time,
        failed: event.type === 'assistant/attempt',
        input: u?.inputTokens,
        output: u?.outputTokens,
        cacheRead: u?.cacheReadTokens,
        cacheWrite: u?.cacheWriteTokens,
      })
      if (calls.length > 500) calls.shift()
    }
  }
  readonly diagnostics = {
    requests: [] as {
      role?: string
      session?: string
      turn: number
      step: number
      at: number
      failed: boolean
      input?: number
      output?: number
      cacheRead?: number
      cacheWrite?: number
    }[],
    tools: {} as Record<string, number>,
    returnedChars: 0,
    wakeAttempts: 0,
    failures: [] as string[],
    noProgress: 0,
  }
  private healthy = false
  private reads = new Map<string, number>()
  private calls = 0
  private bytes = 0
  private started = Date.now()
  private now() {
    return this.options.now?.() ?? Date.now()
  }
  constructor(
    private store: Store,
    private master: string,
    private wake: (notice: string, delivery: Wake) => Promise<void>,
    private signal: AbortSignal,
    private version: () => string,
    private paused: () => boolean,
    private targets: () => Promise<object[]>,
  ) {
    const db = store.db
    db.exec(`CREATE TABLE IF NOT EXISTS main_owner(id INTEGER PRIMARY KEY,epoch TEXT);
 CREATE TABLE IF NOT EXISTS main_native_input(message TEXT PRIMARY KEY,rpc TEXT UNIQUE,session TEXT,at INTEGER);
 CREATE TABLE IF NOT EXISTS main_message(id TEXT PRIMARY KEY,version TEXT,text TEXT,value TEXT);
 CREATE TABLE IF NOT EXISTS change_event(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE,source TEXT,matter TEXT,version TEXT,conversation TEXT,status TEXT DEFAULT 'pending');
 CREATE TABLE IF NOT EXISTS command_receipt(id TEXT PRIMARY KEY,digest TEXT,proposal TEXT,result TEXT,scope TEXT);
 CREATE TABLE IF NOT EXISTS main_watch(id TEXT PRIMARY KEY,scope TEXT,body TEXT,state TEXT,revision TEXT,after_seq INTEGER);
 CREATE TABLE IF NOT EXISTS main_review(id TEXT PRIMARY KEY,ticket TEXT,revision TEXT,state TEXT,body TEXT);
 CREATE TABLE IF NOT EXISTS watch_match(event TEXT,watch TEXT,PRIMARY KEY(event,watch));`)
    db.exec(
      'CREATE TABLE IF NOT EXISTS main_generation(generation INTEGER PRIMARY KEY,session TEXT,created INTEGER,scope TEXT)',
    )
    db.exec('CREATE TABLE IF NOT EXISTS main_identity(id INTEGER PRIMARY KEY,scope TEXT,session TEXT)')
    db.function('scope_visible', (scope) =>
      Number(!this.options.fingerprint || this.source.permitsScope(String(scope))),
    )
    db.exec(`CREATE TEMP VIEW IF NOT EXISTS visible_change AS SELECT e.* FROM change_event e
      WHERE (e.source NOT IN ('codex','dingtalk','superagent') OR EXISTS(SELECT 1 FROM assessment_input i WHERE i.id=e.id AND scope_visible(i.scope)))
      AND e.status!='superseded'`)
    this.workers = new WorkerInbox(
      store,
      () => this.now(),
      (mid) => this.current() && !this.paused() && this.visible(mid),
      () => this.kick(),
    )
    this.ledger = new MainDelivery(db, () => this.now())
    db.function('topic_ref', { deterministic: true }, (source, scope, conversation) =>
      key(String(source), String(scope), String(conversation)),
    )
    db.prepare('INSERT INTO main_owner(id,epoch) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET epoch=excluded.epoch').run(
      this.epoch,
    )
  }
  bind(source: MessageAssessmentConsumer, delivery: DeliveryCommands, options: Options = {}) {
    let scheduled = false
    onMatterFact(this.store.db, () =>
      this.store.afterCommit(() => {
        if (scheduled || !this.workers.send) return
        scheduled = true
        queueMicrotask(() => {
          scheduled = false
          if (this.store.db.isOpen && this.active()) this.kick()
        })
      }),
    )
    this.source = source
    source.nativeScope = () => this.nativeScope()
    this.delivery = delivery
    this.options = options
    source.publish = () => this.publish()
  }
  active() {
    return !this.signal.aborted && !!this.store.db.prepare('SELECT 1 FROM main_owner WHERE epoch=?').get(this.epoch)
  }
  available() {
    return this.active() && this.verified && this.healthy && !this.paused() && this.scope === this.currentScope()
  }
  private check() {
    if (
      !this.active() ||
      !this.verified ||
      this.rotating ||
      this.paused() ||
      !this.source ||
      this.scope !== this.currentScope()
    )
      throw Error('Main lease or visibility changed')
  }
  private visible(id: string) {
    return !this.options.denied?.().has(id)
  }
  private revision(id: string) {
    const db = this.store.db
    return hash([
      db.prepare('SELECT max(revision) r FROM matter_change WHERE matter=?').get(id),
      db.prepare('SELECT value FROM ticket WHERE matter=? ORDER BY id').all(id),
      db
        .prepare(
          "SELECT ticket,value->>'$.threadId' thread,value->>'$.workspace' workspace,value->>'$.turnId' turn FROM codex_ticket_binding WHERE ticket IN (SELECT id FROM ticket WHERE matter=?) ORDER BY ticket",
        )
        .all(id),
      db
        .prepare(
          'SELECT id,ticket,assignment,state,turn,decision,target,parent_dispatch,reason FROM matter_dispatch WHERE matter=? ORDER BY id',
        )
        .all(id),
      executionVersion(db, id),
    ])
  }
  private dispositions(id: string) {
    return this.store.db
      .prepare("SELECT id,value FROM assessment_result WHERE input=? AND effective=1 ORDER BY value->>'$.start'")
      .all(id)
      .map((r) => ({ id: r.id, ...JSON.parse(String(r.value)) }))
  }
  private holdFragment(matter: string, fragment: string, reason: string) {
    this.store.db
      .prepare(`UPDATE matter_dispatch SET state='held',reason=?
      WHERE matter=? AND state IN ('pending','queued') AND (
        ticket IN (SELECT t.id FROM ticket t,json_each(t.value,'$.brief.evidence') f WHERE f.value=?)
        OR decision IN (SELECT m.id FROM matter_decision m,json_each(m.value,'$.plan.evidence') f WHERE f.value=?)
      )`)
      .run(reason, matter, fragment, fragment)
  }
  private disputes(event: string) {
    return this.store.db
      .prepare('SELECT fragment,matter,reason FROM route_dispute WHERE event=? AND resolved IS NULL ORDER BY fragment')
      .all(event)
  }
  private stamp(r: Row) {
    // A second dispute can arrive while the event is already pending.
    return hash([r.version, r.status, this.dispositions(r.id), ...this.disputes(r.id)])
  }
  private pending() {
    const db = this.store.db
    const { water, count, first } = db
      .prepare(
        "SELECT (SELECT max(seq) FROM visible_change) water,count(*) count,min(seq) first FROM visible_change WHERE status='pending'",
      )
      .get()!
    return { water: Number(water), count: Number(count), first: Number(first) }
  }
  async publish(wait = false) {
    if (!this.active()) return
    const db = this.store.db
    this.ledger.pause(this.paused())
    await this.refresh()
    if (!this.active() || this.rotating) return
    this.scope ??= this.currentScope()
    if (this.scope !== this.currentScope()) {
      await this.rotate()
      if (this.scope !== this.currentScope()) return
    }
    if (!this.active() || this.scope !== this.currentScope()) return
    this.store.atomic(() => {
      reconcileCopies(db, this.now())
      recheckRoutes(db)
      if (this.store.get(KV.subscription.codexLinkedOnly)) filterIndependentCodex(db, this.scope!, this.now())
      db.exec(`INSERT OR IGNORE INTO change_event(id,source,version,conversation)
 SELECT id,source,version,topic_ref(source,scope,conversation) FROM assessment_input WHERE status='pending' ORDER BY rowid;
 UPDATE change_event SET status='superseded' WHERE id IN (SELECT id FROM assessment_input WHERE status='superseded');
 UPDATE matter_event SET handled='withdrawn' WHERE handled IS NULL AND value->>'$.event' IN (SELECT id FROM change_event WHERE status='superseded');
 `)
      db.prepare(
        `INSERT OR IGNORE INTO watch_match SELECT e.id,w.id FROM main_watch w JOIN change_event e
        ON e.conversation=w.body->>'$.conversationRef' AND e.seq>w.after_seq WHERE w.state='active' AND w.scope=?
        AND e.status='pending' AND (w.body->>'$.until' IS NULL OR julianday(w.body->>'$.until')>julianday(?))`,
      ).run(this.scope!, new Date(this.now()).toISOString())
      for (const w of db.prepare("SELECT * FROM main_watch WHERE state='active'").all()) {
        const c = JSON.parse(String(w.body))
        if (Date.parse(c.at ?? c.until) > this.now() || !(c.at || c.until)) continue
        if (c.at && (!this.current() || this.paused() || this.options.quiet?.())) continue
        const m = c.matter && this.store.get(item(c.matter))
        const personal = c.channel === 'feishu'
        const valid =
          w.scope === this.scope &&
          (!c.matter ||
            (m &&
              !m.paused &&
              !m.planState &&
              !m.closed &&
              !m.dismissed &&
              this.visible(m.id) &&
              this.revision(m.id) === w.revision)) &&
          (!personal || (c.owner && this.options.ownerNotice?.(c.matter, c.text) === c.owner))
        if (c.at && valid && !(personal ? this.options.feishu : this.options.notify)) {
          db.prepare("UPDATE main_watch SET state='unavailable' WHERE id=?").run(w.id!)
          continue
        }
        db.prepare('UPDATE main_watch SET state=? WHERE id=?').run(
          !valid ? 'cancelled' : personal ? 'unknown' : c.at ? 'submitted' : 'due',
          w.id!,
        )
        if (valid && personal) {
          const id = String(w.id)
          this.store.afterCommit(() => {
            const current = () => this.canNotify(id) && this.options.ownerNotice?.(c.matter, c.text) === c.owner
            void this.options.feishu!(c.matter, c.text, id, current)
              .then((native) => {
                if (this.active())
                  db.prepare(
                    "UPDATE main_watch SET state='sent',body=json_set(body,'$.native',?) WHERE id=? AND state='unknown'",
                  ).run(native, id)
              })
              .catch(() => {
                /* No conclusive receipt. Never resubmit. */
              })
          })
        } else if (valid && c.at) this.options.notify!(String(w.id), c.text, c.matter)
        if (valid && !c.at && m) enqueueFact(db, m.id, String(w.id), { kind: 'timer', watch: c }, this.now())
        else if (valid && !c.at)
          db.prepare("INSERT OR IGNORE INTO change_event(id,source,version) VALUES(?,'timer',?)").run(w.id!, w.id!)
      }
    })
    if (this.paused() || this.scope !== this.currentScope()) return
    if (wait) await this.drainWorkers()
    else this.kick()
    if (wait && this.diagnostics.failures.length) return
    if (this.running) {
      if (wait) await this.running
      return
    }
    const epoch = this.epoch
    const run = async () => {
      let request = ''
      try {
        const p = this.pending()
        if (!p.count) return
        const events: object[] = [],
          refs: Ref[] = []
        let attempt = 1,
          mode: Wake['mode'] = 'queue'
        let after = 0
        let retryRequest: string | undefined
        const shown = new Map<string, number>()
        const scope = this.scope!,
          session = this.master
        const envelope = () => ({
          kind: 'candidate',
          policy: this.actionPolicy(),
          water: p.water,
          count: p.count,
          events,
          coverage: { shown: events.length, morePending: p.count - events.length },
        })
        for (;;) {
          const rows = db
            .prepare("SELECT * FROM visible_change WHERE status='pending' AND seq>? ORDER BY seq LIMIT 32")
            .all(after) as Row[]
          if (!rows.length) break
          const due = rows.filter((r) =>
            this.ledger.due(this.ledger.latest(scope, session, { id: r.id, version: this.stamp(r) })),
          )
          after = rows.at(-1)!.seq
          const page = await this.source.page(due.slice(0, 8).map((r) => r.id))
          for (const r of due.slice(0, 8)) {
            if (r.matter && !this.visible(r.matter)) continue
            const ref = { id: r.id, version: this.stamp(r) }
            const last = this.ledger.latest(scope, session, ref)
            const retry = last && !last.persisted && !last.ended ? last.request : undefined
            if (refs.length && retry !== retryRequest) continue
            const n = last ? last.attempt + Number(!!last.persisted || !!last.ended) : 1
            if (refs.length && attempt !== n) continue
            const v = await this.read(r, false, page)
            if (!v) continue
            retryRequest = retry
            const card = await this.card(v, p.water)
            events.push(card)
            if (!refs.length && 'links' in card && JSON.stringify(envelope()).length > 5900) {
              // Keep the quoted target and dispute revisions even with long ticket histories.
              events[0] = {
                ...card,
                links: card.links.map(({ matter, revision, title, goal, origin }) => ({ matter, revision, title, goal, origin })),
                linksCompact: true,
              }
            }
            if (JSON.stringify(envelope()).length > 5900) {
              events.pop()
              if (refs.length) break
              events.push({ ...ref, source: r.source, seq: r.seq, conversationRef: r.conversation, truncated: true })
              shown.set(r.id, 0)
            } else if ('text' in v) shown.set(r.id, Math.min(400, v.text.length))
            if (('detail' in v && ['attention', 'handback', 'report'].includes(v.detail?.kind)) || r.source === 'timer')
              mode = 'steer'
            attempt = n
            refs.push(ref)
            if (refs.length === 8) break
          }
          if (refs.length || (rows.length < 32 && due.length <= 8)) break
          if (due.length > 8) after = due[7]!.seq
        }
        if (!refs.length) return
        await this.authorize()
        const authorize = () => {
          this.check()
          if (epoch !== this.epoch || session !== this.master) throw Error('expired lease')
          for (const ref of refs) {
            const r = db.prepare("SELECT * FROM change_event WHERE id=? AND status='pending'").get(ref.id) as
              | Row
              | undefined
            if (!r || this.stamp(r) !== ref.version || (r.matter && !this.visible(r.matter)))
              throw Error('stale delivery')
          }
        }
        authorize()
        request = this.store.atomic(() => this.ledger.record(scope, session, refs, attempt, shown))
        const expose = () => {
          for (const [id, length] of shown) this.shown.set(id, Math.max(length, this.shown.get(id) ?? 0))
        }
        if (wait) {
          this.newTurn()
          expose()
        }
        this.diagnostics.wakeAttempts++
        const accepted = () => {
          if (this.active() && epoch === this.epoch) {
            expose()
            this.ledger.mark(request, 'accepted')
          }
        }
        await this.wake(JSON.stringify({ ...envelope(), delivery: request }), {
          requestId: request,
          mode,
          authorize,
          accepted,
        })
        if (!this.active() || epoch !== this.epoch) return
        accepted()
        this.ledger.mark(request, 'persisted')
        if (wait) {
          this.ledger.endOne(request, 'returned')
          const remaining = refs.filter((ref) => {
            const row = db.prepare("SELECT * FROM change_event WHERE id=? AND status='pending'").get(ref.id) as
              | Row
              | undefined
            return row && this.stamp(row) === ref.version
          })
          if (remaining.length === refs.length) this.diagnostics.noProgress++
        }
      } catch {
        if (!this.active() || epoch !== this.epoch) return
        if (request) this.ledger.fail(request)
        this.healthy = false
        this.diagnostics.failures.push(request ? 'delivery_unknown' : 'candidate_unavailable')
        if (this.diagnostics.failures.length > 50) this.diagnostics.failures.shift()
      }
    }
    this.running = run().finally(() => {
      if (epoch === this.epoch) this.running = undefined
    })
    if (wait) {
      await this.running
      await this.drainWorkers()
    }
  }
  private async read(r: Row, image = false, page?: Map<string, Input>) {
    if (r.matter && !this.visible(r.matter)) return
    const base = {
      ...r,
      version: this.stamp(r),
      conversationRef: r.conversation,
      matches: this.store.db
        .prepare(
          `SELECT w.id,w.body FROM watch_match m JOIN main_watch w ON m.watch=w.id
        WHERE m.event=? AND w.scope=? AND w.state='active'`,
        )
        .all(r.id, this.scope!)
        .map((w) => ({ id: w.id, ...JSON.parse(String(w.body)) }))
        .filter((w) => (!w.until || Date.parse(w.until) > this.now()) && (!w.matter || this.visible(w.matter))),
    }
    if (r.source === 'review')
      return {
        ...base,
        detail: JSON.parse(String(this.store.db.prepare('SELECT body FROM main_review WHERE id=?').get(r.id)?.body)),
      }
    if (r.source === 'fact') {
      const detail = JSON.parse(
        String(this.store.db.prepare('SELECT value FROM matter_event WHERE id=?').get(r.id)?.value),
      )
      if (detail.dependency) return { ...base, detail, evidence: await this.source.evidence(r.id) }
      const answers = detail.question?.id
        ? this.store.db
            .prepare(
              `SELECT d.id,d.state,d.turn,m.value->>'$.answerInput' input,m.value->>'$.plan.evidence' evidence
        FROM matter_dispatch d JOIN matter_decision m ON m.id=d.decision WHERE d.ticket=? AND m.value->>'$.answerTo'=?`,
            )
            .all(detail.ticket, detail.question.id)
            .map((a) => {
              const answer = this.store.tickets.get(detail.ticket)?.inputs.find((i) => i.id === a.input)
              return {
                ...a,
                text: answer?.kind === 'trigger' ? this.store.triggers.get(answer.triggerId)?.text : undefined,
              }
            })
        : undefined
      return { ...base, detail: { ...detail, answers } }
    }
    if (r.source === 'timer')
      return {
        ...base,
        detail: JSON.parse(String(this.store.db.prepare('SELECT body FROM main_watch WHERE id=?').get(r.id)?.body)),
      }
    const input = page ? page.get(r.id) : await this.source.read(r.id, image)
    if (!input) return
    return {
      ...base,
      text: input.text,
      history: !!input.row.historical,
      disputes: this.disputes(r.id),
      dispositions: this.dispositions(r.id),
      message: input.m,
      image: input.reading,
    }
  }
  private summary(id: string) {
    if (!this.visible(id)) return
    const m = this.store.get(item(id))
    if (!m) return
    const db = this.store.db
    const revision = this.revision(id)
    return {
      matter: id,
      title: preview(m.title),
      goal: preview(m.background || m.title),
      commitments: m.commitments?.slice(0, 4).map(preview),
      progress: preview(m.progress),
      next: preview(m.next),
      owner: m.owner && preview(m.owner),
      blocker: m.blocker && preview(m.blocker),
      action: m.action,
      revision,
      watches: db
        .prepare(
          `SELECT id,body->>'$.conversationRef' conversationRef,body->>'$.until' until,revision FROM main_watch
          WHERE scope=? AND state='active' AND body->>'$.op'='watch' AND body->>'$.matter'=? ORDER BY rowid DESC LIMIT 4`,
        )
        .all(this.scope!, id)
        .map(({ revision: bound, ...w }) => ({ ...w, timerCurrent: !!w.until && bound === revision })),
      closed: !!m.closed,
      paused: !!m.paused,
      tickets: db
        .prepare('SELECT id FROM ticket WHERE matter=? ORDER BY rowid DESC LIMIT 4')
        .all(id)
        .map((r) => {
          const t = this.store.tickets.get(String(r.id))!
          return {
            ...ticketCard(t),
            assignment: t.assignments.at(-1)?.id,
            reportState: t.assignments.at(-1)?.report?.state,
            goal: t.brief?.goal,
            doneWhen: t.brief?.doneWhen,
            report: preview(t.assignments.at(-1)?.report?.summary ?? ''),
            questionId: t.attention?.id,
            delivery: ticketExecution(db, t.id, t.assignments.at(-1)?.id ?? '').primary,
          }
        }),
    }
  }
  private links(topic: string, water: number) {
    return this.store.db
      .prepare(
        `SELECT a.value->>'$.target' id FROM visible_change e JOIN assessment_result a ON a.input=e.id
      WHERE e.conversation=? AND e.seq<=? AND a.effective=1 AND a.value->>'$.target' IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM route_dispute WHERE fragment=a.id AND resolved IS NULL)
      GROUP BY a.value->>'$.target' ORDER BY max(e.seq) DESC LIMIT 5`,
      )
      .all(topic, water)
      .map((r) => String(r.id))
      .filter((id) => this.visible(id))
  }
  private async card(v: NonNullable<Awaited<ReturnType<MainInbox['read']>>>, water: number) {
    const { id, version, source, seq, conversationRef, matches, matter } = v
    const base = { id, version, source, seq, conversationRef, matches, matter }
    if (!('message' in v)) return { ...v, link: matter ? this.summary(matter) : undefined }
    const reply = v.message.replyTo?.id ?? null
    const rows = this.store.db
      .prepare(
        `SELECT e.*,i.ref FROM visible_change e JOIN assessment_input i ON e.id=i.id
      WHERE e.conversation=? AND (e.seq<? OR i.ref=?) AND e.seq<=? AND e.id!=?
      ORDER BY CASE WHEN i.ref=? THEN 0 WHEN i.turn_id=? THEN 1 ELSE 2 END,e.seq DESC LIMIT 2`,
      )
      .all(conversationRef, seq, reply, water, id, reply, v.message.turnId ?? null) as (Row & { ref: string })[]
    const priority = new Set(v.disputes.map((d) => String(d.matter)))
    const context = []
    const page = await this.source.page(rows.map((r) => r.id))
    for (const r of rows) {
      const x = await this.read(r, false, page)
      if (x && 'message' in x) {
        const quoted = r.ref === reply
        const owners = x.dispositions
          .filter((f) => f.target && this.visible(f.target) && !x.disputes.some((d) => d.fragment === f.id))
          .map(({ target, start, end }) => ({ matter: target, start, end }))
        if (quoted) for (const owner of owners) priority.add(owner.matter)
        context.push({
          quoted: quoted || undefined,
          owners,
          id: r.id,
          version: x.version,
          ...messageFacts(x.message),
          preview: preview(x.text),
          status: r.status,
          waitingFor: x.dispositions.map((f) => f.waitingFor).filter(Boolean),
        })
      }
    }
    const links = [...new Set([...priority, ...this.links(conversationRef, water)])].slice(0, 5).flatMap((mid) => {
      const summary = this.summary(mid)
      if (!summary) return []
      const first = this.store.db.prepare(
        `SELECT a.id FROM assessment_result a JOIN visible_change e ON e.id=a.input
         WHERE a.effective=1 AND a.value->>'$.target'=? AND e.seq<=? AND e.id!=?
           AND NOT EXISTS (SELECT 1 FROM route_dispute WHERE fragment=a.id AND resolved IS NULL)
         ORDER BY e.seq,a.rowid LIMIT 1`,
      ).get(mid, water, id)
      const origin = first && this.store.get(item(mid))!.sources.find((s) => s.evidence === first.id)
      return [{ ...summary, origin: origin && preview(origin.content) }]
    })
    return {
      ...base,
      ...candidateCard(v.message, v.text),
      history: v.history,
      context,
      disputes: v.disputes,
      dispositions: v.dispositions,
      links,
    }
  }
  private async directProof(mid: string, fragment: string, thread: string, turn: string, version: string) {
    const lookup = () =>
      directExecution(this.store.db, mid).find(
        (x) =>
          !x.candidate && x.fragment === fragment && x.thread === thread && x.turn === turn && x.version === version,
      )
    const ref = lookup()
    const evidence = ref && (await this.source.evidence(fragment))
    if (
      !ref ||
      !evidence ||
      evidence.matter !== mid ||
      evidence.version !== version ||
      hash(ref) !== hash(lookup() ?? null)
    )
      throw Error('片段版本或归属已变化')
    const final =
      ref.status === 'completed' &&
      ref.role === 'assistant' &&
      ref.final === key(evidence.text) &&
      !!this.store.db.prepare('SELECT 1 FROM codex_observation WHERE input=? AND digest=?').get(ref.event, ref.final)
    return {
      ...ref,
      text: evidence.text,
      final: final ? evidence.text : undefined,
      missing: final ? '仅有归属正文，工单验收需另核原生验证依据' : '缺少已归属的完整终态正文',
    }
  }
  private async takeover(mid: string, ticket: string, fragment: string) {
    const ref = directExecution(this.store.db, mid).find(x => x.fragment === fragment && !x.candidate)
    if (!ref) throw Error('接管片段未归属或已变化，请补读 matter_read')
    const proof = await this.externalProof(mid, ticket, ref)
    // This is a selector, never authority. Rebuild the proof at commit, including its native version.
    return { ...proof, resultRef: hash([mid, ticket, fragment, proof]) + '.' + fragment }
  }
  private async takeoverSummaries(t: Ticket, direct: ReturnType<typeof directExecution>, original: string) {
    const db = this.store.db
    const workspace = t.codexTarget?.workspace
    const thread = db.prepare("SELECT value->>'$.threadId' thread FROM codex_ticket_binding WHERE ticket=? AND value->>'$.turnId'=?")
      .get(t.id, original)?.thread
    if (!t.matterId || t.ended || !workspace || !thread || !this.options.turns) return []
    const candidates = direct.filter(x => !x.candidate && x.workspace === workspace && x.thread === thread &&
      x.turn !== original && x.role === 'assistant' && x.status === 'completed' && x.final)
    if (!candidates.length) return []
    const allowed = () => {
      const policy = this.delivery.host.policy()
      return policy.version === t.mandate.policyVersion && policy.revalidate(t.mandate) && scopeCurrent(this.store, t)
    }
    if (!allowed()) return []
    // Share one authorized native snapshot across previews. operator_result and commit always reread.
    const turns = await this.options.turns(workspace, String(thread), t.id).catch(() => undefined)
    if (!turns) return []
    const summaries = []
    for (const ref of new Map(candidates.map(x => [x.turn, x])).values()) {
      const proof = await this.externalProof(t.matterId, t.id, ref, turns).catch(() => undefined)
      if (proof && proof.original === original && proof.originalThread === thread)
        summaries.push({fragment: proof.fragment, turn: proof.turn, at: proof.at,
          summary: proof.final.length > 640 ? proof.final.slice(0, 420) + '\n[…]\n' + proof.final.slice(-200) : proof.final})
    }
    return allowed() ? summaries.sort((a,b) => a.at - b.at).slice(-3) : []
  }
  private async externalProof(mid: string, id: string, selected: { thread: string; turn: string }, snapshot?: readonly ThreadTurn[]) {
    const db = this.store.db,
      t = this.store.tickets.get(id)
    if (!t || t.ended || t.matterId !== mid || !t.codexTarget || !this.options.turns) throw Error('ticket unavailable')
    const assignment = t.assignments.at(-1)?.id
    const bound = db
      .prepare(
        `SELECT b.value->>'$.threadId' thread,d.turn FROM codex_ticket_binding b JOIN matter_dispatch d
      ON b.ticket=d.ticket AND b.value->>'$.turnId'=d.turn WHERE d.ticket=? AND d.assignment=? AND d.matter=?
      AND d.parent_dispatch IS NULL AND d.state='completed' AND b.value->>'$.current' IS NULL AND b.value->>'$.workspace'=? ORDER BY d.rowid DESC LIMIT 1`,
      )
      .get(id, assignment!, mid, t.codexTarget.workspace)
    if (!bound?.thread || !bound.turn || ticketExecution(db, id, assignment ?? '').primary?.turn !== bound.turn)
      throw Error('no bound dispatch')
    const thread = selected.thread
    const turns = snapshot ?? await this.options.turns(t.codexTarget.workspace, String(bound.thread), id)
    const original = turns?.find((x) => x.id === bound.turn)
    let evidenceTicket = id
    let last = turns?.find((x) => x.id === selected.turn)
    if (thread !== bound.thread) {
      const related = directExecution(db, mid).filter(
        (x) =>
          !x.candidate && x.thread === thread && x.workspace === t.codexTarget!.workspace && x.turn === selected.turn,
      )
      const other = db
        .prepare(
          `SELECT b.ticket FROM codex_ticket_binding b JOIN ticket t ON t.id=b.ticket
        WHERE t.matter=? AND b.value->>'$.workspace'=? AND b.value->>'$.threadId'=? AND t.value->>'$.ended' IS NULL`,
        )
        .get(mid, t.codexTarget.workspace, thread)
      if (!other || !related.some((x) => x.trusted)) throw Error('缺少跨会话已授权绑定或本人输入，只能作为事项进展')
      evidenceTicket = String(other.ticket)
      last = (await this.options.turns(t.codexTarget.workspace, thread, evidenceTicket))?.find(
        (x) => x.id === selected.turn,
      )
      if (
        !last?.final ||
        !acceptanceEvidence(last.items).length ||
        !related.some((x) => x.role === 'assistant' && x.final === key(last!.final!))
      )
        throw Error('跨会话缺少可核实的终态或验证依据')
    }
    if (
      !last ||
      !original?.endedAt ||
      original.status !== 'completed' ||
      original.by !== 'dsh' ||
      last.id === original.id ||
      last.startedAt < original.endedAt ||
      last.by !== 'operator' ||
      last.status !== 'completed' ||
      !last.endedAt ||
      !last.final?.trim() ||
      !(await this.source.ownsTurn(thread, last.id, mid))
    )
      throw Error('missing verified operator result')
    const checks = acceptanceEvidence(last.items)
    if (!checks.length) throw Error('缺少可核实的验证依据，只能记录进展')
    const associated = directExecution(db, mid).filter(
      (x) => !x.candidate && x.thread === thread && x.turn === last.id && x.workspace === t.codexTarget!.workspace,
    )
    const complete = associated.find(
      (x) =>
        x.role === 'assistant' &&
        x.status === 'completed' &&
        x.final === key(last!.final!) &&
        db
          .prepare(
            `SELECT 1 FROM assessment_result r JOIN codex_observation o ON o.input=r.input
        WHERE r.id=? AND r.effective=1 AND r.value->>'$.start'=0 AND r.value->>'$.end'=? AND o.digest=?`,
          )
          .get(x.fragment, last!.final!.length, x.final),
    )
    if (!complete) throw Error('终态正文尚未核实')
    const users = associated.filter(x => x.role === 'user')
    let opening
    if (!users.some(x => x.trusted && x.status === 'completed')) {
      const input = users.length === 1 && users[0]
      if (thread === bound.thread && input && !input.trusted && input.position === 0 && input.status === 'unknown' &&
          input.gaps?.length === 1 && input.gaps[0] === 'unverified-input' && input.final === key(last.final))
        opening = await this.source.takeoverOpening(input.fragment, mid, t.codexTarget.workspace, thread, last)
      if (!opening) throw Error('本人输入尚未核实，请核对该轮首条输入和完整归属')
    }
    return {
      opening,
      fragment: complete.fragment,
      thread,
      turn: last.id,
      version: turnVersion(last),
      assignment,
      original: bound.turn,
      originalThread: bound.thread,
      evidenceTicket,
      at: last.endedAt,
      final: last.final,
      checks,
    }
  }
  private kick() {
    void this.drainWorkers().catch((error) => this.diagnostics.failures.push(String(error)))
  }
  drainWorkers() {
    this.store.atomic(() => recheckRoutes(this.store.db))
    return this.workers.drain((b) => this.workerCard(b))
  }
  private unseen(mid: string, step: WorkerStep) {
    return this.store.db
      .prepare(
        `SELECT id,value->>'$.kind' kind,value->>'$.role' role,value->>'$.operatorAction' operatorAction FROM matter_event
      WHERE matter=? AND handled IS NULL AND due<=? AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY rowid`,
      )
      .all(mid, this.now(), JSON.stringify(step.events.map((e) => e.id)))
  }
  private workerFields(mid: string): Record<string, string> {
    const m = this.store.get(item(mid))!
    const db = this.store.db
    return {
      ...Object.fromEntries(Object.entries(m).map(([k, v]) => [k, hash(v)])),
      ...Object.fromEntries(
        db
          .prepare('SELECT id,value FROM ticket WHERE matter=?')
          .all(mid)
          .map((row) => {
            const ticket = String(row.id)
            const assignment = this.store.tickets.get(ticket)?.assignments.at(-1)?.id ?? ''
            return [
              'ticket:' + ticket,
              hash([
                row.value,
                ticketExecution(db, ticket, assignment),
                db.prepare('SELECT value FROM codex_ticket_binding WHERE ticket=?').get(ticket),
              ]),
            ]
          }),
      ),
      activeTickets: hash(
        db.prepare("SELECT id FROM ticket WHERE matter=? AND value->>'$.ended' IS NULL ORDER BY id").all(mid),
      ),
      operator: hash(
        directExecution(db, mid)
          .filter((x) => x.role !== 'assistant')
          .map(({ candidate, ...facts }) => facts),
      ),
      execution: hash([
        executionVersion(db, mid),
        db.prepare('SELECT value FROM ticket WHERE matter=? ORDER BY id').all(mid),
        db
          .prepare(
            'SELECT value FROM codex_ticket_binding WHERE ticket IN (SELECT id FROM ticket WHERE matter=?) ORDER BY ticket',
          )
          .all(mid),
        db
          .prepare('SELECT id,state,turn,target,assignment,reason FROM matter_dispatch WHERE matter=? ORDER BY id')
          .all(mid),
      ]),
    }
  }
  private workerCard(b: Batch, restore = false) {
    const db = this.store.db,
      mid = b.matter
    const m = this.store.get(item(mid))!
    const previous =
      !restore &&
      !b.recovery &&
      db
        .prepare(
          `SELECT snapshot FROM worker_delivery
      WHERE session=? AND generation=? AND snapshot IS NOT NULL AND (visible IS NOT NULL OR decision IS NOT NULL)
      ORDER BY rowid DESC LIMIT 1`,
        )
        .get(b.session, b.generation)
    const incremental = !!previous
    const fields = this.workerFields(mid)
    const prior: Record<string, string> = previous ? JSON.parse(String(previous.snapshot)).fields : {}
    const changed = (k: string) => !incremental || prior[k] !== fields[k]
    const delta = b.events.map((e) => ({ ...JSON.parse(e.value), id: e.id }))
    const ids = JSON.stringify(delta.map((e) => e.id))
    const pending = new Set(
      db
        .prepare(
          'SELECT id FROM matter_event WHERE matter=? AND handled IS NULL AND id NOT IN (SELECT value FROM json_each(?))',
        )
        .all(mid, ids)
        .map((r) => r.id),
    )
    const direct = directExecution(db, mid).filter((x) => !pending.has(x.fragment))
    const unread = Number(
      db
        .prepare('SELECT count(*) n FROM matter_event WHERE matter=? AND handled IS NULL AND lease IS NULL AND due<=?')
        .get(mid, this.now())?.n,
    )
    const evidence = db
      .prepare(
        `SELECT r.id fragment,r.input,r.value,e.*,coalesce(d.resolved,prior.resolved) reviewed
      FROM assessment_result r JOIN visible_change e ON e.id=r.input
      LEFT JOIN route_dispute d ON d.fragment=r.id
      LEFT JOIN route_dispute prior ON prior.fragment=r.supersedes
      WHERE r.effective=1 AND (d.fragment IS NULL OR d.resolved IS NOT NULL) AND r.value->>'$.target'=? AND NOT EXISTS (
        SELECT 1 FROM matter_event p WHERE p.id=r.id AND p.handled IS NULL AND p.id NOT IN (SELECT value FROM json_each(?)))
        ORDER BY r.id IN (SELECT value FROM json_each(?)) DESC,e.seq DESC LIMIT 24`,
      )
      .all(mid, ids, JSON.stringify(delta.map((e) => e.fragment ?? e.id)))
    const events: Record<string, string> = {}
    for (const entry of delta) {
      if (entry.kind !== 'candidate') continue
      const row = db.prepare("SELECT * FROM visible_change WHERE id=? AND status='worker'").get(entry.event) as
        | Row
        | undefined
      if (!row || subscription(db, entry.location) !== mid) throw Error('订阅已变化')
      events[row.id] = this.stamp(row)
    }
    const fragments = evidence
      .filter(
        (row, i) => (!incremental && i < 8) || delta.some((e) => e.id === row.fragment || e.fragment === row.fragment),
      )
      .map((row) => {
        const f = JSON.parse(String(row.value))
        events[String(row.input)] = this.stamp(row as Row)
        return {
          event: row.input,
          fragment: row.fragment,
          reviewed: row.reviewed || undefined,
          start: f.start,
          end: f.end,
          ...m.sources.find((s) => s.evidence === row.fragment),
        }
      })
    return {
      fields,
      candidates: delta.filter((e) => e.kind === 'candidate').map(({ event, fragment }) => ({ event, fragment })),
      ...(b.malformed
        ? {
            formatHint:
              '上轮响应格式错误。请重新判断，用自己的话概述变化，工具参数使用合法 JSON，字符串中的双引号必须转义。',
          }
        : {}),
      recovery: b.recovery
        ? {
            instruction: '仅继续未完成的增量，先核对已有回执。',
            receipts: db
              .prepare(
                'SELECT id,ticket,state,turn,reason FROM matter_dispatch WHERE matter=? ORDER BY rowid DESC LIMIT 16',
              )
              .all(mid),
          }
        : undefined,
      expected: { policy: this.actionPolicy()!, matters: { [mid]: this.revision(mid) }, events },
      ...(!incremental
        ? this.summary(mid)
        : {
            matter: mid,
            ...Object.fromEntries(
              (['title', 'owner', 'blocker', 'action', 'closed', 'paused'] as const)
                .filter(changed)
                .map((k) => [k, k === 'closed' ? !!m.closed : (m[k] ?? null)]),
            ),
          }),
      revision: undefined,
      goal: changed('background') || changed('title')
        ? m.background || m.title
        : delta.some((e) => e.kind === 'attach' || e.kind === 'correct')
          ? preview(m.background || m.title)
          : undefined,
      incremental,
      unread,
      direct: direct.filter(
        (x) =>
          !incremental ||
          !['completed', 'interrupted'].includes(x.status) ||
          delta.some((d) => d.fragment === x.fragment),
      ),
      entries: incremental ? undefined : m.entries?.slice(-10),
      progress: changed('progress') ? m.progress : undefined,
      commitments: changed('commitments') ? (m.commitments ?? []) : undefined,
      next: changed('next') ? m.next : undefined,
      tickets: !changed('execution')
        ? undefined
        : db
            .prepare("SELECT id FROM ticket WHERE matter=? AND value->>'$.ended' IS NULL")
            .all(mid)
            .map((row) => {
              const ticket = this.store.tickets.get(String(row.id))!,
                last = ticket.assignments.at(-1)
              const view = ticketExecution(db, ticket.id, last?.id ?? '')
              return {
                ticket: ticket.id,
                targetRef:
                  db
                    .prepare("SELECT value->>'$.threadId' thread FROM codex_ticket_binding WHERE ticket=?")
                    .get(ticket.id)?.thread ?? ticket.codexTarget?.threadId,
                goal: ticket.brief?.goal,
                doneWhen: ticket.brief?.doneWhen,
                assignment: last?.id,
                report: incremental && view.primary?.state !== 'completed' ? last?.report?.state : last?.report,
                attention: ticket.attention,
                delivery: view.primary,
                additions: view.additions,
              }
            }),
      delta,
      fragments,
    }
  }
  tools(id: string): Tool[] {
    const binding = this.workers.binding(id)
    const mid = binding ? String(binding.matter) : undefined
    if (!mid && id !== this.master) return []
    const db = this.store.db,
      epoch = this.epoch
    const water = () => Number(db.prepare('SELECT max(seq) n FROM visible_change').get()?.n)
    const topic = { conversationRef: text.optional() }
    const snapshot = {
      water: z.number().int().nonnegative().optional(),
      after: z.number().int().nonnegative().optional(),
    }
    const page = { offset: z.number().int().nonnegative().default(0) }
    const tools = [
      tool({
        name: 'changes_list',
        description: '变化与历史。version 用于 expected.events。',
        schema: z
          .object({
            ...page,
            status: z.enum(['live', 'pending', 'done', 'defer', 'all']).default('pending'),
            ...topic,
            ...snapshot,
          })
          .strict(),
        execute: async ({ offset, status, conversationRef: conversation, water: through = water(), after = 0 }) => {
          const rows = db
            .prepare(
              "SELECT * FROM visible_change WHERE seq>? AND seq<=? AND (?='all' OR status=?) AND (? IS NULL OR conversation=?) ORDER BY seq LIMIT 21 OFFSET ?",
            )
            .all(after, through, status, status, conversation ?? null, conversation ?? null, offset) as Row[]
          const items = []
          const batch = await this.source.page(rows.slice(0, 20).map((r) => r.id))
          for (const r of rows.slice(0, 20)) {
            const value = await this.read(r, false, batch)
            if (value)
              items.push(
                'message' in value
                  ? {
                      ...value,
                      message: undefined,
                      text: undefined,
                      remaining: this.remaining(r.id, value.text.length),
                      length: value.text.length,
                      ...messageFacts(value.message),
                    }
                  : value,
              )
          }
          return { ...this.pending(), items, offset, water: through, after: rows[19]?.seq, truncated: rows.length > 20 }
        },
      }),
      tool({
        name: 'evidence_read',
        description: '展开原文、图片或回执。',
        schema: z
          .object({
            ...event,
            ...snapshot,
            mode: z.enum(['window', 'original', 'image', 'receipt']).default('original'),
            knownVersion: text.optional(),
            image: z.boolean().optional(),
          })
          .strict(),
        execute: async (c) => {
          const row = db.prepare('SELECT * FROM visible_change WHERE id=?').get(c.event) as Row | undefined
          const through = Math.min(c.water ?? water(), water())
          const value = row && row.seq <= through && (await this.read(row, c.image || c.mode === 'image'))
          if (!row || !value) return { unavailable: true, ...(c.mode === 'window' ? { anchorFound: false } : {}) }
          if (c.mode === 'window') {
            if (!row.conversation) return { anchorFound: false, unavailable: true }
            const page = (condition: string, order: string, limit: number, n: number) =>
              db
                .prepare(
                  'SELECT * FROM visible_change WHERE conversation=? AND seq<=? AND seq ' +
                    condition +
                    " ? AND status!='superseded' ORDER BY seq " +
                    order +
                    ' LIMIT ' +
                    limit,
                )
                .all(row.conversation, through, n) as Row[]
            const near = [...page('<', 'DESC', 5, row.seq), row, ...page('>', 'ASC', 5, row.seq)]
            const tail = page('>', 'ASC', 21, c.after ?? 0)
            const selected =
              c.after === undefined ? [...page('>', 'ASC', 5, 0), ...near, ...tail.slice(0, 20)] : tail.slice(0, 20)
            const items = [],
              gaps = []
            const batch = await this.source.page(selected.map((r) => r.id))
            for (const r of [...new Map(selected.map((r) => [r.seq, r])).values()].sort((a, b) => a.seq - b.seq)) {
              const v = await this.read(r, false, batch)
              if (!v || !('message' in v)) {
                gaps.push(r.seq)
                continue
              }
              const size = near.some((n) => n.seq === r.seq) ? 1200 : items.length < 5 ? 400 : 50
              const part = candidateCard(v.message, v.text, size)
              this.shown.set(v.id, Math.max(this.shown.get(v.id) ?? 0, part.text.length))
              items.push({ id: v.id, seq: v.seq, version: v.version, ...part })
            }
            return {
              items,
              gaps,
              anchorFound: true,
              water: through,
              conversationRef: row.conversation,
              after: tail.length > 20 ? tail[19]?.seq : undefined,
              truncated: tail.length > 20,
            }
          }
          const cache = hash([this.scope, c.mode, !!c.image, row.id, value.version])
          if (c.knownVersion === value.version && this.known.has(cache))
            return { id: row.id, version: value.version, known: true }
          this.known.add(cache)
          if ('text' in value) this.shown.set(row.id, value.text.length)
          return value
        },
      }),
      tool({
        name: 'matters_search',
        description: '按 event 查引用、待澄清片段、关联和跨会话候选。指定 matter 展开，offset 翻页。',
        schema: z
          .object({
            ...page,
            ...topic,
            matter: text.optional(),
            event: text.optional(),
            query: text.optional(),
            field: z.enum(['title', 'background', 'progress', 'next']).optional(),
          })
          .strict(),
        execute: async (c) => {
          const anchor = c.event
            ? (db.prepare('SELECT * FROM visible_change WHERE id=?').get(c.event) as Row)
            : undefined
          if (c.event && !anchor) throw Error('event unavailable')
          const context = anchor && (await this.read(anchor, false))
          if (anchor && !context) throw Error('event unavailable')
          // The returned anchor includes its full text. No extra evidence_read is needed.
          if (anchor && context && 'text' in context) this.shown.set(anchor.id, context.text.length)
          const reply = context && 'message' in context ? context.message.replyTo?.id : undefined
          const links = anchor
            ? db
                .prepare(
                  `SELECT a.value->>'$.target' target,e.id,e.conversation,i.ref,a.value
            FROM visible_change e JOIN assessment_result a ON a.input=e.id JOIN assessment_input i ON i.id=e.id
            WHERE a.effective AND (e.conversation=? OR i.ref=? OR e.id=?)
              AND NOT EXISTS (SELECT 1 FROM route_dispute WHERE fragment=a.id AND resolved IS NULL)
            ORDER BY (i.ref=?) DESC,e.seq DESC`,
                )
                .all(anchor.conversation ?? null, reply ?? null, anchor.id, reply ?? null)
            : []
          const rows = db
            .prepare(
              `SELECT value FROM matter m WHERE ? IS NULL OR EXISTS(SELECT 1 FROM assessment_result a JOIN change_event e ON e.id=a.input
              WHERE a.effective=1 AND a.value->>'$.target'=m.id AND e.conversation=? AND e.status!='superseded') ORDER BY rowid DESC`,
            )
            .all(c.conversationRef ?? null, c.conversationRef ?? null)
            .map((r) => JSON.parse(String(r.value)) as Matter)
            .filter(
              (m) =>
                this.visible(m.id) &&
                (!c.matter || m.id === c.matter) &&
                (!c.query ||
                  (c.field ? [m[c.field]] : [m.title, m.background, m.progress, m.next]).some((v) =>
                    v?.includes(c.query!),
                  )),
            )
          return {
            guidance:
              anchor && rows.length
                ? 'items 包括跨会话候选。对照对象、共同目标和完成标准，同目标用 id 和 revision 继续，独立目标另找匹配项或 create。'
                : undefined,
            anchor: context,
            window: context && 'message' in context ? await this.card(context, water()) : undefined,
            unresolved: links
              .filter((l) => !l.target && JSON.parse(String(l.value)).outcome === 'defer')
              .slice(c.offset, c.offset + 20),
            items: rows
              .sort((a, b) => {
                const rank = (m: Matter) =>
                  m.id === anchor?.matter || m.id === c.matter
                    ? 0
                    : links.some((l) => l.target === m.id && l.ref === reply)
                      ? 1
                      : links.some((l) => l.target === m.id)
                        ? 2
                        : m.closed
                          ? 4
                          : 3
                return rank(a) - rank(b)
              })
              .slice(c.offset, c.offset + 20)
              .map((m) => ({
                linkedFragments: links.filter((l) => l.target === m.id).slice(0, 10),
                commitments: m.commitments,
                receipts: db
                  .prepare(
                    'SELECT id,ticket,state,turn,reason FROM matter_dispatch WHERE matter=? ORDER BY rowid DESC LIMIT 10',
                  )
                  .all(m.id),
                ...(c.matter
                  ? m
                  : {
                      id: m.id,
                      title: m.title,
                      background: m.background,
                      progress: m.progress,
                      next: m.next,
                      closed: m.closed,
                      paused: m.paused,
                      action: m.action,
                    }),
                via: c.matter
                  ? 'id'
                  : c.conversationRef
                    ? 'conversationRef'
                    : (c.field ?? (c.query ? 'text' : 'recent')),
                revision: this.revision(m.id),
                sources: c.matter ? m.sources : undefined,
                entries: c.matter ? m.entries : undefined,
                chats: this.store.get(workChats(m.id)),
                tickets: this.store.tickets
                  .list()
                  .filter((t) => t.matterId === m.id)
                  .map((t) => (c.matter ? t : { id: t.id, title: t.title, ended: t.ended })),
              })),
            truncated: rows.length > c.offset + 20,
          }
        },
      }),
      tool({
        name: 'messages_search',
        description: '按会话或原文检索可见消息和历史版本。offset 按扫描范围翻页。',
        schema: z
          .object({
            ...page,
            ...topic,
            ...snapshot,
            caseSensitive: z.boolean().default(false),
            mode: z.enum(['contains', 'exact']).default('contains'),
            query: text.optional(),
          })
          .strict(),
        execute: async (c) => {
          const through = c.water ?? water()
          const norm = (s: string) => (c.caseSensitive ? s : s.toLowerCase())
          const rows = db
            .prepare(
              "SELECT * FROM visible_change WHERE seq<=? AND seq<? AND status!='superseded' AND source IN ('dingtalk','codex','superagent') AND (? IS NULL OR conversation=?) ORDER BY seq DESC LIMIT 21 OFFSET ?",
            )
            .all(
              through,
              c.after ?? Number.MAX_SAFE_INTEGER,
              c.conversationRef ?? null,
              c.conversationRef ?? null,
              c.offset,
            ) as Row[]
          const items = []
          const batch = await this.source.page(rows.slice(0, 20).map((r) => r.id))
          for (const row of rows.slice(0, 20)) {
            const v = await this.read(row, false, batch)
            if (
              v &&
              'text' in v &&
              (!c.query || (c.mode === 'exact' ? norm(v.text) === norm(c.query) : norm(v.text).includes(norm(c.query))))
            )
              items.push({
                ...v,
                message: undefined,
                currentTurn: v.message.nativeId ? this.inputs.get(v.message.nativeId)?.live === true : false,
                text: v.text.slice(0, 500),
                length: v.text.length,
                ...messageFacts(v.message),
              })
          }
          return {
            items,
            mode: c.mode,
            caseSensitive: c.caseSensitive,
            scanned: Math.min(rows.length, 20),
            water: through,
            after: rows[19]?.seq,
            next: c.offset + 20,
            truncated: rows.length > 20,
          }
        },
      }),
      tool({
        name: 'targets_inspect',
        description: '检查工作区和 Codex 会话能力。dispatch 是当前 local 派工策略，未设置项目规则也可派工。',
        schema: z.object({ targetRef: text, matter: text.optional() }).strict(),
        execute: async (c) => {
          if (mid) c.matter = mid
          if (c.matter && !this.visible(c.matter)) return { unavailable: true }
          return (
            (await this.options.inspect?.(c.targetRef, c.matter)) ??
            (await this.targets()).find((t) => 'targetRef' in t && t.targetRef === c.targetRef) ?? { unavailable: true }
          )
        },
      }),
      tool({
        name: 'targets_list',
        description: '查 Codex 目标。可选项目工作区新建会话。多条关联会话可选其一，续用时 targetRef 填所选 threadId。',
        schema: z.object(page).strict(),
        execute: async (c) => {
          const rows = [
            ...(await this.targets()).map((t) => ({ ...t, kind: 'project' })),
            ...this.store.keys(workChats).flatMap((k) => {
              const matter = k.slice(workChats.prefix.length)
              if ((mid && mid !== matter) || !this.visible(matter)) return []
              return (this.store.get(k) ?? []).map((l) => ({
                kind: 'linked',
                matter,
                targetRef: l.threadId,
                workspace: l.workspace,
              }))
            }),
          ]
          return { items: rows.slice(c.offset, c.offset + 20), truncated: rows.length > c.offset + 20 }
        },
      }),
      tool({
        name: 'operations_get',
        description: '用 operations[].operation 查回执。assignment 为当前指派，operationAssignment 为本次投递的指派。',
        schema: z.object({ id: text }).strict(),
        execute: async ({ id }) => {
          const w = db.prepare('SELECT state,body FROM main_watch WHERE id=? AND scope=?').get(id, this.scope!)
          if (w) {
            const value = JSON.parse(String(w.body))
            if (value.matter && !this.visible(value.matter)) return { unavailable: true }
            const native = this.store.get(family<{ state: string; taskId?: string }>('dingtalk-notice-receipt:')(id))
            return {
              ...w,
              state: native?.state === 'sending' && !native.taskId ? 'unknown' : (native?.state ?? w.state),
              native,
            }
          }
          const row = db.prepare('SELECT * FROM matter_dispatch WHERE id=?').get(id)
          if (row && this.visible(String(row.matter))) {
            const t = this.store.tickets.get(String(row.ticket))
            const last = t?.assignments.at(-1)
            const matter = String(row.matter)
            const revision = this.revision(matter)
            const execution = ticketExecution(db, String(row.ticket), last?.id ?? '')
            const receipt = {
              matter,
              revision,
              assignment: last?.id,
              execution,
              direct: directExecution(db, matter),
              operationAssignment: row.assignment,
              parentOperation:
                row.parent_dispatch ?? (row.receipt ? JSON.parse(String(row.receipt)).parent : undefined),
              delivery: row.receipt ? JSON.parse(String(row.receipt)).delivery : undefined,
              operation: row.id,
              ticket: row.ticket,
              state: row.state,
              turn: row.turn,
              reason: row.reason,
            }
            if (
              row.state !== 'completed' ||
              !row.turn ||
              execution.primary?.id !== row.id ||
              !t ||
              !last ||
              last.id !== row.assignment ||
              !last.report
            )
              return receipt
            const evidence =
              !t.ended && this.options.deliveryEvidence
                ? await this.options.deliveryEvidence(t, String(row.turn)).catch(() => undefined)
                : undefined
            const takeovers = await this.takeoverSummaries(t, receipt.direct, String(row.turn))
            if (this.revision(matter) !== revision || !this.visible(matter))
              return { matter, operation: id, stale: true, remedy: '重新读取 operations_get' }
            return {
              goal: t.brief?.goal,
              doneWhen: t.brief?.doneWhen,
              takeovers,
              guidance: '先按 doneWhen 核对原报告与后续接管成果，达标用 accept，未达标再判断续办。接管用 ticket 和 fragment 查 operator_result 全文及 resultRef。新增范围单独判断。',
              ...receipt,
              direct: receipt.direct.map(({ fragment, thread, turn, role, status, candidate }) =>
                ({ fragment, thread, turn, role, status, candidate })),
              reportEvidence: { report: t.id },
              report: last.report.state,
              summary: last.report.summary,
              evidence,
            }
          }
          return (
            db.prepare('SELECT result FROM command_receipt WHERE id=? AND scope=?').get(id, this.scope!) ??
            db.prepare("SELECT state,body FROM main_review WHERE id=? AND body->>'$.scope'=?").get(id, this.scope!) ?? {
              unavailable: true,
            }
          )
        },
      }),
      tool({
        name: 'route_commit',
        description:
          '仅归属，原子提交。新建 create.local 同组 attach。expected 填 policy、events[id]=version、matters[id]=revision。UTF16 [start,end)，默认全文。外部 defer 填 until。',
        schema: route,
        execute: async (c, signal) => this.commit(command.parse(route.parse(c)), signal),
      }),
    ]
    if (mid) {
      const workerTools = tools.filter((t) => ['targets_inspect', 'targets_list', 'operations_get'].includes(t.name))
      workerTools.push(
        tool({
          name: 'operator_result',
          description:
            '原派工查 operations_get。接管传 ticket 和 direct 中的 fragment，验收复制 resultRef。无工单传 fragment、thread、turn、version。',
          schema: z.union([
            z.object({ ticket: text, fragment: text }).strict(),
            z.object({ fragment: text, thread: text, turn: text, version: text }).strict(),
          ]),
          execute: async (a) =>
            'ticket' in a
              ? this.takeover(mid, a.ticket, a.fragment)
              : this.directProof(mid, a.fragment, a.thread, a.turn, a.version),
        }),
        tool({
          name: 'fragment_read',
          description: '按本事项片段 ID 补读。省略 fragment 按 offset 列出历史片段。',
          schema: z.object({ ...page, fragment: text.optional(), image: z.boolean().optional() }).strict(),
          execute: async ({ fragment, offset, image }, _signal, callId) => {
            const rows = db
              .prepare(
                `SELECT a.id,a.input,a.value,e.version FROM assessment_result a JOIN visible_change e ON a.input=e.id
          WHERE a.effective=1 AND a.value->>'$.target'=? AND (? IS NULL OR a.id=?)
            AND NOT EXISTS (SELECT 1 FROM route_dispute WHERE fragment=a.id AND resolved IS NULL)
            AND NOT EXISTS (SELECT 1 FROM matter_event me WHERE me.id=a.id AND me.handled IS NULL AND me.id NOT IN (SELECT value FROM json_each(?))) ORDER BY e.seq DESC,a.rowid LIMIT 21 OFFSET ?`,
              )
              .all(
                mid,
                fragment ?? null,
                fragment ?? null,
                JSON.stringify(this.workers.step(id).events.map((e) => e.id)),
                offset,
              )
            if (!fragment)
              return {
                items: rows.slice(0, 20).map((r) => ({ fragment: r.id, event: r.input })),
                more: rows.length > 20,
              }
            const row = rows[0]
            if (!row) throw Error('fragment outside Worker matter')
            const { start, end } = JSON.parse(String(row.value))
            const raw = await this.source.read(String(row.input))
            if (!raw) throw Error('stale fragment')
            const full = start === 0 && end === Math.max(1, raw.text.length)
            if (image && !full) throw Error('image requires whole attributed message')
            const input = image ? await this.source.read(String(row.input), true) : raw
            if (
              !input ||
              input.row.version !== row.version ||
              this.disputes(String(row.input)).some((d) => d.fragment === fragment) ||
              !this.dispositions(String(row.input)).some((f) => f.id === fragment && f.target === mid)
            )
              throw Error('stale fragment')
            const event = db.prepare('SELECT * FROM visible_change WHERE id=?').get(row.input!) as Row
            if (callId) this.workers.read(id, callId, { [event.id]: this.stamp(event) })
            return {
              fragment,
              event: row.input,
              version: this.stamp(event),
              start,
              end,
              text: input.text.slice(start, end),
              reading: input.reading,
              attachments: full ? input.m.parts.filter((p) => p.type === 'image' || p.type === 'file') : undefined,
            }
          },
        }),
        tool({
          name: 'matter_commit',
          description:
            'accept 按 doneWhen 核验原派工，接管才传 resultRef。等待或补充问题由你判断，必须审批需等答复。失败先补读，不重复提交或用 stop 代验收。stop 仅表示明确终止。每次提交一组原子动作。同轮可以继续补读和提交。已记录不等于已送达，委托 Codex 需明确 open 或续办。证据使用 fragments 的 event。confirm 只接受 candidates 列表中的引用，空列表无需确认。订阅换题或已归属片段明确误归时，单独 handback，注明冲突和 event、fragment，等待 Main 重判。',
          schema: advance,
          execute: async (args, signal, callId) => {
            const proposal = advance.parse(args)
            const commandId = key(id, callId ?? randomUUID(), hash(proposal))
            const prior = db
              .prepare('SELECT result FROM command_receipt WHERE id=? AND scope=?')
              .get(commandId, this.scope!)
            if (prior) return JSON.parse(String(prior.result))
            const step = this.workers.step(id)
            const changes = proposal.changes.map((a) => (a.op === 'cancel' ? a : { ...a, matter: mid }))
            const result = await this.commit(
              command.parse({ commandId, reason: proposal.reason, expected: step.expected, changes }),
              signal,
              { session: id, mid, step },
            )
            // A cached receipt above is a replay, not a fresh retry of a failed action.
            for (const a of proposal.changes) {
              const refs =
                'event' in a
                  ? [a.event]
                  : 'ticket' in a
                    ? [a.ticket]
                    : 'evidence' in a
                      ? a.evidence.flatMap((e) => ('event' in e ? [e.event] : 'report' in e ? [e.report] : []))
                      : a.op === 'watch'
                        ? a.related
                        : []
              const action = hash([
                a.op,
                refs,
                'fragment' in a ? a.fragment : undefined,
                'goal' in a ? [a.targetRef, a.goal] : undefined,
                a.op === 'update' ? [Object.keys(a).sort(), a.clear] : undefined,
                a.op === 'cancel' ? a.operation : undefined,
              ])
              if (result.state === 'rejected') this.workers.failed(id, String(result.reason), action, refs, a.op === 'accept' && result.retry === 'on_change')
              if (result.state === 'applied') this.workers.resolved(id, action)
            }
            return result
          },
        }),
        tool({
          name: 'matter_read',
          description: '缺少上下文或冲突时恢复已送达的事项信息，不领取新输入。',
          schema: z.object({}).strict(),
          execute: async (_args, _signal, callId) => {
            const step = this.workers.step(id)
            this.workers.checkStep(id, step)
            if (this.unseen(mid, step).some((e) => e.kind !== 'candidate' && e.kind !== 'timer')) {
              // The live summary can already contain an undelivered supplement or report.
              // Restore the exact delivered projection without refreshing its versions.
              const cards = step.requests.map((request) =>
                JSON.parse(
                  String(
                    db.prepare('SELECT notice FROM worker_delivery WHERE session=? AND request=?').get(id, request)!
                      .notice,
                  ),
                ),
              )
              return {
                ...Object.assign({}, ...cards),
                delta: cards.flatMap((c) => c.delta).filter((d) => step.events.some((e) => e.id === d.id)),
                candidates: cards
                  .flatMap((c) => c.candidates ?? [])
                  .filter((d) => step.events.some((e) => e.id === d.fragment)),
                fragments: cards
                  .flatMap((c) => c.fragments)
                  .filter(
                    (f) =>
                      this.dispositions(f.event).some((d) => d.id === f.fragment && d.target === mid) &&
                      !this.disputes(f.event).some((d) => d.fragment === f.fragment),
                  ),
                pending: '还有未读增量，请等下一步核对。',
              }
            }
            const { fields, expected, ...card } = this.workerCard(
              {
                session: id,
                matter: mid,
                generation: Number(binding?.generation),
                request: step.requests.at(-1)!,
                events: step.events,
              },
              true,
            )
            if (callId) this.workers.read(id, callId, expected.events, { fields, expected })
            return card
          },
        }),
      )
      return workerTools.map((t) => ({
        ...t,
        execute: async (args: unknown, signal: AbortSignal, callId?: string) => {
          await this.authorize()
          if (!this.workers.binding(id) || !this.visible(mid) || epoch !== this.epoch)
            throw Error('expired Worker generation')
          this.workers.check(id)
          const parsed = t.schema.parse(args) as { id: string }
          if (
            t.name === 'operations_get' &&
            !db
              .prepare(
                "SELECT 1 FROM matter_dispatch WHERE id=? AND matter=? UNION SELECT 1 FROM main_watch WHERE id=? AND body->>'$.matter'=?",
              )
              .get(parsed.id, mid, parsed.id, mid)
          )
            throw Error('operation outside matter')
          this.diagnostics.tools[t.name] = (this.diagnostics.tools[t.name] ?? 0) + 1
          if (
            t.name === 'operator_result' &&
            'fragment' in parsed &&
            db.prepare('SELECT 1 FROM matter_event WHERE id=? AND handled IS NULL').get(String(parsed.fragment)) &&
            !this.workers.step(id).events.some((e) => e.id === parsed.fragment)
          )
            throw Error('尚未收到该片段')
          const result = await t.execute(parsed, signal, callId)
          // Match Main's wire format. DSH rejects nested undefined fields, even on optional evidence.
          const wire = JSON.stringify(result ?? { unavailable: true })
          this.diagnostics.returnedChars += wire.length
          await this.refresh()
          this.check()
          this.workers.check(id)
          return JSON.parse(wire)
        },
      }))
    }
    return tools
      .filter((t) => !['targets_inspect', 'targets_list', 'operations_get'].includes(t.name))
      .map((t) => ({
        ...t,
        execute: async (args: unknown, signal: AbortSignal) => {
          await this.refresh()
          this.scope ??= this.currentScope()
          if (epoch !== this.epoch || id !== this.master) throw Error('expired lease')
          this.check()
          signal.throwIfAborted()
          if (!this.running && Date.now() - this.started > 120000) {
            this.started = Date.now()
            this.calls = this.bytes = 0
            this.reads.clear()
          }
          const k = hash([t.name, args]),
            n = (this.reads.get(k) ?? 0) + 1
          this.reads.set(k, n)
          if (++this.calls > 80 || n > 6 || this.bytes > 400000) throw Error('Main budget exhausted')
          this.diagnostics.tools[t.name] = (this.diagnostics.tools[t.name] ?? 0) + 1
          const result = await t.execute(t.schema.parse(args), signal)
          await this.refresh()
          if (epoch !== this.epoch) throw Error('expired lease')
          this.check()
          this.bytes += JSON.stringify(result).length
          this.diagnostics.returnedChars += JSON.stringify(result).length
          const commandRefs = t.name === 'route_commit' ? Object.keys(command.parse(args).expected.events ?? {}) : []
          const since = Number(
            db
              .prepare('SELECT max(seq) seq FROM visible_change WHERE id IN (SELECT value FROM json_each(?))')
              .get(JSON.stringify(commandRefs))?.seq,
          )
          const observation =
            t.name === 'route_commit'
              ? {
                  ...this.pending(),
                  water: water(),
                  otherPending: Number(
                    db
                      .prepare(
                        "SELECT count(*) n FROM visible_change WHERE status='pending' AND id NOT IN (SELECT value FROM json_each(?))",
                      )
                      .get(JSON.stringify(commandRefs))?.n,
                  ),
                  pendingAfterLastReference: since
                    ? Number(
                        db.prepare("SELECT count(*) n FROM visible_change WHERE status='pending' AND seq>?").get(since)
                          ?.n,
                      )
                    : undefined,
                  pending: db
                    .prepare("SELECT id,seq FROM visible_change WHERE status='pending' ORDER BY seq LIMIT 9")
                    .all(),
                }
              : undefined
          return JSON.parse(JSON.stringify({ policy: this.actionPolicy(), result, observation }))
        },
      }))
  }
  private remaining(id: string, length?: number) {
    if (length === undefined) return
    let start = 0
    const ranges = []
    for (const part of this.dispositions(id)) {
      if (start < part.start) ranges.push([start, part.start])
      start = part.end
    }
    if (start < Math.max(1, length)) ranges.push([start, Math.max(1, length)])
    return ranges
  }
  private async commit(c: Command, signal: AbortSignal, worker?: { session: string; step: WorkerStep; mid: string }) {
    const epoch = this.epoch
    const { store } = this,
      db = store.db,
      digest = hash(c),
      scope = this.scope!
    const receipt = () => {
      const old = db.prepare('SELECT * FROM command_receipt WHERE id=?').get(c.commandId)
      if (!old) return
      if (old.digest !== digest || old.scope !== scope) throw Error('commandId conflict')
      return JSON.parse(String(old.result))
    }
    const save = (result: object) => {
      db.prepare('INSERT INTO command_receipt VALUES(?,?,?,?,?)').run(
        c.commandId,
        digest,
        JSON.stringify(c),
        JSON.stringify(result),
        scope,
      )
      return result
    }
    const inputs = new Map<string, Input>(),
      proofs = new Map<object, Awaited<ReturnType<MainInbox['externalProof']>>>(),
      targets = new Map<object, PreparedTarget>(),
      locals = new Map<string, string>()
    const candidates = new Map<string, { fragment: string; location: Parameters<typeof subscription>[1] }>()
    const resolve = (id: string) => locals.get(id) ?? id
    const current = (id: string) => {
      const row = db.prepare("SELECT * FROM change_event WHERE id=? AND status!='superseded'").get(id) as
        | Row
        | undefined
      if (!row || (row.matter && !this.visible(row.matter))) throw Error('event unavailable ' + id)
      const version = this.stamp(row)
      if (worker && version !== c.expected.events?.[id])
        throw Error('证据已变化或未读取 ' + id + '，请用 fragment_read 核对有效片段')
      if (version !== c.expected.events?.[id])
        throw Error(
          (c.expected.events?.[id] ? 'stale' : 'missing') +
            ' expected.events[' +
            JSON.stringify(id) +
            '] = ' +
            JSON.stringify(version) +
            ' (event.version). Recheck changes_list or evidence_read and use a new commandId.',
        )
      return row
    }
    const guard = (id: string) => {
      if (!this.visible(id) || !store.get(item(id))) throw Error('matter unavailable ' + id)
      if (worker) {
        const fields = this.workerFields(id)
        const touched = new Set(['paused', 'closed', 'dismissed', 'planState'])
        const unseen = this.unseen(id, worker.step)
        for (const a of c.changes) {
          if (a.op === 'update') {
            for (const k of [...Object.keys(a), ...(a.clear ?? [])]) touched.add(k)
          }
          if ('ticket' in a) touched.add('ticket:' + a.ticket)
          if ('evidence' in a) {
            for (const e of a.evidence) {
              if ('report' in e) touched.add('ticket:' + e.report)
              if ('commitment' in e) touched.add('commitments')
            }
            if (a.op === 'open') touched.add('activeTickets')
          }
          if (a.op === 'close') {
            for (const k of ['commitments', 'entries', 'execution']) touched.add(k)
            if (
              worker.step.events.some(
                (e) =>
                  JSON.parse(e.value).kind === 'candidate' &&
                  !c.changes.some((x) => x.op === 'confirm' && x.fragment === e.id),
              )
            )
              throw Error('请先核对未处置候选')
          }
          if ('evidence' in a || 'ticket' in a || ['close', 'ask', 'remind', 'resume'].includes(a.op)) {
            const pending = unseen.filter(
              (e) =>
                a.op === 'close' ||
                e.operatorAction ||
                ['correction', 'withdrawn', 'supplement', 'confirmed'].includes(String(e.kind)) ||
                (['candidate', 'attach', 'correct'].includes(String(e.kind)) && e.role !== 'assistant'),
            )
            if (pending.length) throw Error('有新输入，请先核对后续增量 ' + JSON.stringify(pending.slice(0, 16)))
            for (const k of ['title', 'background', 'allowed', 'workspaces', 'operator', 'tracking']) touched.add(k)
          }
        }
        const changed = [...touched].filter((k) => fields[k] !== worker.step.fields[k])
        if (changed.length)
          throw Error(
            '事项字段已变化 ' +
              JSON.stringify(
                Object.fromEntries(
                  changed.map((k) => [
                    k,
                    k === 'execution' || k.startsWith('ticket:') || k === 'activeTickets' || k === 'operator'
                      ? '工单、投递或执行目标变化'
                      : k === 'entries'
                        ? '事项记录变化'
                        : (this.store.get(item(id))![k as keyof Matter] ?? null),
                  ]),
                ),
              ) +
              '，请用 matter_read 核对',
          )
        return fields
      }
      const revision = this.revision(id)
      if (revision !== c.expected.matters?.[id])
        throw Error(
          (c.expected.matters?.[id] ? 'stale' : 'missing') +
            ' expected.matters[' +
            JSON.stringify(id) +
            '] = ' +
            JSON.stringify(revision) +
            ' (matter.revision). Recheck matters_search and use a new commandId.',
        )
    }
    try {
      const previous = receipt()
      if (previous) return previous
      if (worker) {
        if (c.changes.some((x) => x.op === 'handback') && c.changes.length !== 1)
          throw Error('handback must be independent')
        this.workers.checkStep(worker.session, worker.step)
        for (const a of c.changes) {
          if ('matter' in a && a.matter !== worker.mid) throw Error('outside Worker matter')
          if (
            a.op === 'cancel' &&
            !db.prepare("SELECT 1 FROM main_watch WHERE id=? AND body->>'$.matter'=?").get(a.operation, worker.mid)
          )
            throw Error('outside Worker matter')
        }
      } else
        for (const a of c.changes)
          if (
            a.op === 'create' &&
            !c.changes.some((x) => (x.op === 'attach' || x.op === 'correct') && x.matter === a.local)
          )
            throw Error('create requires attached evidence')
      if (c.expected.policy !== this.actionPolicy()) throw Error('policy changed')
      for (const a of c.changes)
        if (a.op === 'create') {
          if (locals.has(a.local) || store.get(item(a.local))) throw Error('duplicate local')
          locals.set(a.local, key(this.master, c.commandId, a.local))
        }
      const refs = new Set(
        c.changes.flatMap((a) =>
          'evidence' in a
            ? a.evidence.flatMap((e) => ('event' in e ? [e.event] : []))
            : 'event' in a
              ? [a.event]
              : a.op === 'watch'
                ? a.related
                : [],
        ),
      )
      if (worker) {
        for (const row of worker.step.events) {
          const entry = JSON.parse(row.value)
          if (entry.kind === 'candidate') candidates.set(entry.event, entry)
        }
        for (const a of c.changes)
          if (a.op === 'confirm' && candidates.get(a.event)?.fragment !== a.fragment)
            throw Error('只能确认当前候选，已归属证据请直接使用')
        for (const id of refs) {
          if (candidates.has(id)) {
            if (!c.changes.some((a) => (a.op === 'confirm' || a.op === 'handback') && a.event === id))
              throw Error('请先确认候选归属再引用')
            continue
          }
          const owned = this.dispositions(id).filter((f) => f.target === worker.mid)
          if (!owned.length) throw Error('outside Worker evidence')
          const pending = this.disputes(id)
          if (owned.every((f) => pending.some((d) => d.fragment === f.id)))
            throw Error('片段归属待 Main 核对，重判前不能引用')
        }
      }
      for (const id of refs) {
        const r = current(id)
        if (r.status === 'worker' && !candidates.has(id)) throw Error('消息已交事项 Worker')
        if (['codex', 'dingtalk', 'superagent'].includes(r.source)) {
          const input = await this.source.read(id)
          if (!input) throw Error('source unavailable')
          inputs.set(id, input)
        }
      }
      for (const a of c.changes)
        if (a.op === 'open' || a.op === 'revise') {
          targets.set(
            a,
            await this.delivery.prepare(
              resolve(a.matter),
              new Date(this.now()).toISOString(),
              a.targetRef,
              a.op === 'revise' ? a.ticket : undefined,
            ),
          )
        }
      await this.refresh()
      for (const [id, input] of inputs)
        if ((await this.source.read(id))?.row.version !== input.row.version) throw Error('evidence changed')
      for (const a of c.changes)
        if ('resultRef' in a && a.resultRef) {
          if (a.op !== 'accept') throw Error('仅验收可引用接管成果')
          if (store.tickets.get(a.ticket)?.ended) {
            // A replay may acknowledge only the exact proof already accepted, never create a new decision.
            const prior = db.prepare(`SELECT proof FROM external_result WHERE ticket=? AND assignment=?
              AND proof->>'$.resultRef'=?`).get(a.ticket, a.assignment, a.resultRef)
            if (!prior) throw Error('stale ticket')
            proofs.set(a, JSON.parse(String(prior.proof)))
            continue
          }
          const proof = await this.takeover(a.matter, a.ticket, a.resultRef.slice(a.resultRef.indexOf('.') + 1))
          if (proof.resultRef !== a.resultRef || proof.assignment !== a.assignment)
            throw Error('接管结果已变化，请重新核对 operator_result')
          proofs.set(a, proof)
        }
      return store.atomic(() => {
        signal.throwIfAborted()
        if (c.expected.policy !== this.actionPolicy()) throw Error('policy changed')
        if (epoch !== this.epoch) throw Error('expired lease')
        this.check()
        const prior = receipt()
        if (prior) return prior
        let before: Record<string, string> | undefined
        if (worker) {
          this.workers.checkStep(worker.session, worker.step)
          before = guard(worker.mid)
          for (const [event, entry] of candidates) {
            if (!refs.has(event)) continue
            if (
              subscription(db, entry.location) !== worker.mid ||
              current(event).status !== 'worker' ||
              !db
                .prepare('SELECT 1 FROM matter_event WHERE id=? AND handled IS NULL AND matter=?')
                .get(entry.fragment, worker.mid)
            )
              throw Error('候选归属或订阅已变化，交 Main 重新分流')
          }
        }
        for (const id of refs) current(id)
        for (const a of c.changes) {
          if (!worker && 'matter' in a && a.matter && !locals.has(a.matter)) guard(a.matter)
          if (a.op === 'correct') {
            const old = this.dispositions(a.event).find((f) => f.id === a.supersedes)
            if (!old) throw Error('stale disposition')
            if (old.target) guard(old.target)
          }
        }
        const operations: unknown[] = [],
          at = new Date(this.now()).toISOString()
        const decisionId = key(worker?.session ?? this.master, c.commandId)
        const routed = new Set<string>()
        for (const [i, change] of c.changes.entries()) {
          const direct = worker && change.op === 'confirm'
          const a: Command['changes'][number] = direct
            ? { op: 'attach', matter: change.matter, event: change.event }
            : change
          const id = direct ? change.fragment : key(decisionId, String(i))
          if (a.op === 'handback' || a.op === 'confirm') {
            const f = this.dispositions(a.event).find((x) => x.id === a.fragment && x.target === a.matter)
            if (!f && candidates.get(a.event)?.fragment !== a.fragment) throw Error('fragment changed')
            if (a.op === 'handback') {
              // A correction creates a fresh fragment ID for the same adjudicated range.
              if (f && db.prepare(
                `SELECT 1 FROM assessment_result r JOIN route_dispute d ON d.fragment=r.supersedes
                 WHERE r.id=? AND d.resolved IS NOT NULL`,
              ).get(a.fragment))
                throw Error('already disputed: Main 已订正该片段，请按重判结果处理')
              if (
                !db
                  .prepare('INSERT OR IGNORE INTO route_dispute VALUES(?,?,?,?,NULL)')
                  .run(a.fragment, a.event, a.matter, c.reason).changes
              )
                throw Error('already disputed')
              db.prepare("UPDATE change_event SET status='pending' WHERE id=?").run(a.event)
              this.holdFragment(a.matter, a.fragment, '归属待核对')
              db.prepare("UPDATE assessment_input SET status='pending',reason=? WHERE id=?").run(
                'Worker 退回 Main · ' + c.reason,
                a.event,
              )
            } else {
              if (
                !db
                  .prepare('UPDATE route_dispute SET resolved=? WHERE fragment=? AND resolved IS NULL')
                  .run(c.reason, a.fragment).changes
              )
                throw Error('no pending dispute')
              if (
                !this.remaining(a.event, inputs.get(a.event)?.text.length)?.length &&
                !db.prepare('SELECT 1 FROM route_dispute WHERE event=? AND resolved IS NULL').get(a.event)
              ) {
                const state = this.dispositions(a.event).some((x) => x.outcome === 'defer') ? 'defer' : 'done'
                for (const table of ['change_event', 'assessment_input'])
                  db.prepare('UPDATE ' + table + ' SET status=? WHERE id=?').run(state, a.event)
              }
              enqueueFact(db, a.matter, id, { kind: 'confirmed', fragment: a.fragment, reason: c.reason }, this.now())
            }
            continue
          }
          if (a.op === 'create') {
            const mid = resolve(a.local)
            if (store.get(item(mid))) throw Error('matter identity already exists')
            store.set(item(mid), {
              id: mid,
              title: a.title,
              background: a.title,
              progress: '',
              next: '',
              action: 'none',
              reason: c.reason,
              at,
              sources: [],
            })
            continue
          }
          if (a.op === 'cancel') {
            if (
              !db
                .prepare("UPDATE main_watch SET state='cancelled' WHERE id=? AND scope=? AND state='active'")
                .run(a.operation, scope).changes
            )
              throw Error('inactive operation')
            continue
          }
          if (a.op === 'watch' || a.op === 'ask' || a.op === 'remind') {
            if (a.op === 'watch') {
              if (!a.until && !a.conversationRef) throw Error('missing wake condition')
              if (
                a.conversationRef &&
                !a.related.some(
                  (e) =>
                    inputs.has(e) &&
                    db.prepare('SELECT conversation FROM change_event WHERE id=?').get(e)?.conversation ===
                      a.conversationRef,
                )
              )
                throw Error('conversationRef requires related visible event')
            }
            const mid = 'matter' in a && a.matter ? resolve(a.matter) : undefined
            const m = mid ? store.get(item(mid)) : undefined
            if (mid && (!m || m.paused || m.closed || m.dismissed || m.planState)) throw Error('inactive matter')
            const owner =
              a.op !== 'watch' && a.channel === 'feishu' ? this.options.ownerNotice?.(mid!, a.text) : undefined
            if (a.op !== 'watch' && !(a.channel === 'feishu' ? owner && this.options.feishu : this.options.notify))
              throw Error('owner channel unavailable or text outside authorized projection')
            db.prepare(
              "INSERT INTO main_watch VALUES(?,?,?,'active',?,(SELECT coalesce(max(seq),0) FROM change_event))",
            ).run(
              id,
              scope,
              JSON.stringify({ ...a, matter: mid, owner, by: worker ? 'Worker' : 'Main', reason: c.reason }),
              mid ? this.revision(mid) : null,
            )
            operations.push(id)
            continue
          }
          const mid = 'matter' in a ? resolve(a.matter) : '',
            m = mid ? store.get(item(mid)) : undefined
          if (
            mid &&
            (!m ||
              m.dismissed ||
              (m.closed && a.op !== 'attach' && a.op !== 'correct' && a.op !== 'reopen' && a.op !== 'note'))
          )
            throw Error('missing or closed matter')
          if (a.op === 'ignore' || a.op === 'attach' || a.op === 'correct' || a.op === 'defer') {
            const input = inputs.get(a.event),
              start = a.start ?? 0,
              end = a.end ?? Math.max(1, input?.text.length ?? 1)
            if (!input && (m || a.start !== undefined || a.end !== undefined)) throw Error('仅消息片段可以归属')
            const status = a.op === 'defer' ? 'defer' : 'done'
            if (!input) {
              const currentSource = current(a.event).source
              if (
                !db.prepare("UPDATE change_event SET status=? WHERE id=? AND status!='done'").run(status, a.event)
                  .changes
              )
                throw Error('already handled')
              if (currentSource !== 'timer') throw Error('only routing timers are available')
            } else {
              if (!direct && (this.shown.get(a.event) ?? 0) < end && input.text.length)
                throw Error('unread fragment: expand evidence_read before consumption')
              if (end <= start || end > Math.max(1, input.text.length)) throw Error('invalid fragment')
              let supersedes: string | undefined
              for (const f of this.dispositions(a.event)) {
                if (
                  a.op === 'correct' &&
                  a.supersedes !== f.id &&
                  f.start === start &&
                  f.end === end &&
                  f.target !== mid
                )
                  continue
                if (a.op === 'correct' && a.supersedes === f.id && f.target === mid)
                  throw Error('use confirm for unchanged attribution')
                if (
                  a.op === 'attach' &&
                  f.target &&
                  f.target !== mid &&
                  f.start === start &&
                  f.end === end &&
                  db.prepare('SELECT batch FROM assessment_result WHERE id=?').get(f.id)?.batch === decisionId
                )
                  continue
                if (f.end <= start || end <= f.start) continue
                if (
                  f.start !== start ||
                  f.end !== end ||
                  (a.op === 'correct' ? a.supersedes !== f.id : f.outcome !== 'defer')
                )
                  throw Error('fragment overlap')
                if (f.target && f.target !== mid) {
                  this.workers.rotate(f.target)
                  db.prepare("UPDATE matter_event SET handled='corrected' WHERE id=? AND handled IS NULL").run(f.id)
                  enqueueFact(db, f.target, key(id, 'correction'), { kind: 'correction', removed: f.id }, this.now())
                  this.holdFragment(f.target, f.id, '归属已订正')
                  const old = store.get(item(f.target))!
                  store.set(item(old.id), {
                    ...old,
                    sources: old.sources.filter((s) => s.evidence !== f.id),
                  })
                }
                db.prepare('UPDATE route_dispute SET resolved=? WHERE fragment=? AND resolved IS NULL').run(
                  c.reason,
                  f.id,
                )
                if (f.outcome === 'defer')
                  db.prepare(
                    "UPDATE main_watch SET state='cancelled' WHERE id=? AND state='active' AND body->>'$.op'='defer'",
                  ).run(f.id)
                supersedes = f.id
                db.prepare('UPDATE assessment_result SET effective=0 WHERE id=?').run(f.id)
              }
              if (a.op === 'correct' && !supersedes) throw Error('missing original disposition')
              const outcome = m ? ('matter' in a && locals.has(a.matter) ? 'new' : 'existing') : a.op
              const f = {
                input: a.event,
                references: [],
                waitingFor: a.op === 'defer' ? a.missing : undefined,
                outcome,
                target: mid || undefined,
                start,
                end,
                reason: a.op === 'defer' ? a.missing : c.reason,
              }
              db.prepare("INSERT INTO assessment_result VALUES(?,?,?,?,'main-v5',?,1,?)").run(
                id,
                a.event,
                decisionId,
                this.now(),
                JSON.stringify(f),
                supersedes ?? null,
              )
              const parts = this.dispositions(a.event)
              db.prepare('UPDATE assessment_input SET submitted=1 WHERE id=?').run(a.event)
              if (!worker) routed.add(a.event)
              const state =
                this.remaining(a.event, input.text.length)?.length ||
                db.prepare('SELECT 1 FROM route_dispute WHERE event=? AND resolved IS NULL').get(a.event)
                  ? 'pending'
                  : parts.some((f) => f.outcome === 'defer')
                    ? 'defer'
                    : 'done'
              for (const table of ['assessment_input', 'change_event'])
                db.prepare('UPDATE ' + table + ' SET status=? WHERE id=?').run(state, a.event)
              if (m) {
                const x = input.m,
                  when = new Date(x.occurredAt ?? x.observedAt).toISOString()
                const currentTopic = String(
                  db.prepare('SELECT conversation FROM change_event WHERE id=?').get(a.event)?.conversation,
                )
                m.sources.push({
                  source: x.ref.source === 'codex' ? 'Codex' : x.ref.source === 'superagent' ? 'Main' : 'DingTalk',
                  conversationRef: currentTopic,
                  role: m.closed ? 'ended' : 'reference',
                  evidence: id,
                  by: direct ? 'Worker' : 'Main',
                  group: x.conversationId,
                  reference: x.nativeId ?? x.ref.id,
                  at: when,
                  sender: x.sender.name ?? x.sender.id,
                  content: input.text.slice(start, end),
                  historical: !!input.row.historical,
                })
                store.set(item(mid), m)
                if (!input.row.historical && !direct) {
                  enqueueFact(
                    db,
                    mid,
                    id,
                    {
                      kind: a.op,
                      event: a.event,
                      version: input.row.version,
                      fragment: id,
                      start,
                      end,
                      ...messageFacts(x),
                      attachments: x.parts.filter((p) => p.type !== 'text').map((p) => ({ type: p.type, ref: p.ref })),
                    },
                    this.now(),
                  )
                  if (!db.prepare('SELECT 1 FROM matter_event WHERE id=? AND matter=?').get(id, mid))
                    throw Error('handoff failed')
                }
                if (!m.closed && !input.row.historical && x.ref.source === 'codex' && x.workspace) {
                  const links = store.get(workChats(mid)) ?? []
                  if (!links.some((l) => l.threadId === x.conversationId))
                    store.set(workChats(mid), [
                      ...links,
                      {
                        threadId: x.conversationId,
                        workspace: x.workspace,
                        at: when,
                        by: 'judgment',
                        conversationRef: currentTopic,
                        role: 'reference',
                        evidence: id,
                      },
                    ])
                }
              }
            }
            if (a.op === 'defer') {
              if (
                input?.row.source !== 'superagent' &&
                !a.until &&
                !c.changes.some((w) => w.op === 'watch' && w.related.includes(a.event))
              )
                throw Error('defer requires until or related watch')
              if (a.until) {
                db.prepare("INSERT INTO main_watch VALUES(?,?,?,'active',NULL,0)").run(id, scope, JSON.stringify(a))
                operations.push(id)
              }
            }
            continue
          }
          if (!m) throw Error('unknown matter')
          if (m.paused && a.op !== 'stop') throw Error('operator paused')
          if (a.op === 'update') {
            const { op, matter, clear, ...patch } = a
            if (
              (patch.allowed && m.allowed && patch.allowed.some((x) => !m.allowed!.includes(x))) ||
              (patch.workspaces && m.workspaces && patch.workspaces.some((x) => !m.workspaces!.includes(x)))
            )
              throw Error('事项只能收窄范围')
            Object.assign(m, patch)
            for (const field of clear ?? [])
              if (field === 'next') m.next = ''
              else delete m[field]
          } else if (a.op === 'note') {
            const x = inputs.get(a.event)?.m
            if (!x) throw Error('missing citation')
            db.prepare('INSERT OR IGNORE INTO matter_citation VALUES(?,?)').run(mid, a.event)
            ;(m.entries ??= []).push({
              id,
              type: a.type,
              versions: [
                {
                  id,
                  text: a.text,
                  at,
                  sources: [
                    {
                      source: x.ref.source === 'codex' ? 'Codex' : x.ref.source === 'superagent' ? 'Main' : 'DingTalk',
                      group: x.conversationId,
                      reference: x.nativeId ?? x.ref.id,
                      at,
                    },
                  ],
                },
              ],
            })
          } else if (a.op === 'reopen') delete m.closed
          else if (a.op === 'pause') m.planState = 'suspend'
          else if (a.op === 'resume') delete m.planState
          else if (a.op === 'close') {
            if (
              m.commitments?.length ||
              m.entries?.some((e) => e.type === 'question' && !e.versions[0].resolution) ||
              store.tickets.list().some((t) => t.matterId === mid && !t.ended) ||
              db
                .prepare(
                  "SELECT 1 FROM matter_dispatch WHERE matter=? AND state IN ('queued','pending','running','unknown')",
                )
                .get(mid)
            )
              throw Error('unresolved delivery or commitment')
            db.prepare(
              "UPDATE main_watch SET state='cancelled' WHERE body->>'$.matter'=? AND state IN ('active','submitted')",
            ).run(mid)
            for (const s of m.sources) s.role = 'ended'
            const chats = store.get(workChats(mid))
            if (chats)
              store.set(
                workChats(mid),
                chats.map((c) => ({ ...c, role: 'ended' as const })),
              )
            m.closed = { source: 'Mate', group: mid, reference: id, at }
          } else if ('evidence' in a) {
            if (a.op !== 'open' && store.tickets.get(a.ticket)?.assignments.at(-1)?.id !== a.assignment)
              throw Error('stale assignment')
            const facts = a.evidence.flatMap<Fact>((e) => {
              if ('commitment' in e) {
                if (!m.commitments?.includes(e.commitment)) throw Error('missing commitment')
                return {
                  id: key(mid, e.commitment),
                  source: 'matter',
                  commitment: e.commitment,
                  text: e.commitment,
                  version: hash(e.commitment),
                  matter: mid,
                }
              }
              if ('report' in e) {
                const t = store.tickets.get(e.report),
                  report = t?.assignments.at(-1)?.report
                if (!report || t?.matterId !== mid)
                  throw Error('missing report：report 填同一事项已回报的工单 ID，见 operations_get 的 reportEvidence。')
                return {
                  id: key(t.id, report.at),
                  source: 'report',
                  report: t.id,
                  text: report.summary,
                  version: JSON.stringify(report),
                  matter: mid,
                }
              }
              const input = inputs.get(e.event)
              const parts = this.dispositions(e.event).filter(
                (f) => f.target === mid && (!e.fragment || e.fragment === f.id),
              )
              if (this.disputes(e.event).some((d) => parts.some((f) => f.id === d.fragment)))
                throw Error('片段归属待 Main 核对，请仅引用其他有效片段或等重判后再提议')
              if (!input || !parts.length)
                throw Error('先 attach 到此事项。evidence 只需填 {event}，单独选取时 fragment 填已归属片段 ID。')
              return parts.map((part) => ({
                id: part.id,
                event: e.event,
                source: String(input.row.source),
                text: input.text.slice(part.start, part.end),
                version: String(input.row.version),
                matter: mid,
                historical: !!input.row.historical,
              }))
            })
            if (new Set(facts.map((f) => f.id)).size !== facts.length) throw Error('重复引用同一依据')
            if (facts.every((f) => f.historical)) throw Error('history alone cannot initiate dispatch')
            const issued = this.delivery.issue(
              mid,
              a.op === 'open' || a.op === 'revise'
                ? { ...a, kind: a.op, ticketId: a.op === 'revise' ? a.ticket : undefined }
                : { kind: a.op === 'continue' ? 'resume' : 'supply', ticketId: a.ticket },
              facts,
              targets.get(a),
              c.reason,
              id,
            )
            const operation = db.prepare('SELECT id FROM matter_dispatch WHERE decision=?').get(issued.id)?.id
            operations.push({ operation, ticket: issued.ticket, state: issued.deferred ? 'queued' : 'accepted' })
            continue
          } else if ('ticket' in a) {
            const t = store.tickets.get(a.ticket),
              last = t?.assignments.at(-1)
            if (!t || !last || t.matterId !== mid || last.id !== a.assignment) throw Error('stale ticket')
            if (a.op === 'stop') {
              if (t.ended || !this.options.stop) throw Error('stop unavailable')
              this.options.stop(t, c.reason)
              continue
            }
            if (
              db
                .prepare(
                  "SELECT 1 FROM matter_dispatch WHERE ticket=? AND state IN ('queued','pending','unknown','running')",
                )
                .get(t.id) ||
              t.undelivered.length
            )
              throw Error('unresolved delivery')
            const currentExecution = ticketExecution(db, t.id, last.id).primary
            const proof = proofs.get(a)
            const resultVersion = hash([
              last.id,
              t.brief,
              currentExecution?.id,
              currentExecution?.turn,
              currentExecution?.result,
              proof?.thread,
              proof?.turn,
              proof?.version,
            ])
            if (currentExecution?.conflict) throw new AwaitEvidence('结果版本冲突，请核对原会话')
            const existing = db
              .prepare('SELECT decision,outcome FROM result_decision WHERE ticket=? AND assignment=? AND version=?')
              .get(t.id, last.id, resultVersion)
            if (existing) {
              if (existing.outcome !== a.op) throw Error('该版本已有不同验收决定')
              operations.push({ ticket: t.id, priorDecision: existing.decision, state: 'already_decided' })
              continue
            }
            if (t.ended) throw Error('stale ticket')
            db.prepare('INSERT INTO result_decision VALUES(?,?,?,?,?,?,?)').run(
              t.id,
              last.id,
              resultVersion,
              decisionId,
              c.reason,
              a.op,
              at,
            )
            // Worker judges the result. The host only checks the current delivery and authority.
            if (a.op === 'accept') {
              const receipt = currentExecution
              const policy = this.delivery.host.policy()
              if (t.attention?.requiresApproval) throw new AwaitEvidence('仍需本人审批，等待明确答复后再核对')
              if (policy.version !== t.mandate.policyVersion || !policy.revalidate(t.mandate) || !scopeCurrent(store, t))
                throw Error('授权或范围已变化，请重新核对当前计划')
              if (receipt?.state !== 'completed' || !receipt.turn)
                throw new AwaitEvidence('当前指派缺少完成回执，请等待执行回流')
              if (!proof) {
                if (!last.report?.summary.trim()) throw new AwaitEvidence('缺少交付正文，请补读原执行')
                const verified = db.prepare(`SELECT 1 FROM codex_ticket_binding b JOIN codex_result r ON r.ticket=b.ticket
                  WHERE b.ticket=? AND r.matter=? AND r.assignment=? AND r.operation=? AND r.turn=? AND r.digest=?
                  AND b.value->>'$.workspace'=? AND b.value->>'$.current' IS NULL
                  AND b.value->>'$.threadId'=r.thread AND b.value->>'$.turnId'=r.turn`)
                  .get(t.id,mid,last.id,receipt.id!,receipt.turn,receipt.result ?? null,t.codexTarget?.workspace ?? null)
                if (!verified) throw new AwaitEvidence('原执行绑定或结果版本缺失，请核对原会话，不能用停止代替验收')
              }
              if (proof) {
                const binding = db.prepare('SELECT value FROM codex_ticket_binding WHERE ticket=?').get(t.id)
                const current = binding && JSON.parse(String(binding.value))
                if (
                  !current ||
                  current.current ||
                  current.threadId !== proof.originalThread ||
                  current.workspace !== t.codexTarget?.workspace ||
                  current.turnId !== proof.original
                )
                  throw Error('operator result binding changed')
                if (
                  !db
                    .prepare(
                      `SELECT 1 FROM codex_ticket_binding b JOIN ticket t ON t.id=b.ticket
                  WHERE t.matter=? AND b.ticket=? AND b.value->>'$.workspace'=? AND b.value->>'$.threadId'=? AND t.value->>'$.ended' IS NULL`,
                    )
                    .get(mid, proof.evidenceTicket, current.workspace, proof.thread)
                )
                  throw Error('验证来源绑定已变化')
                if (receipt?.turn !== proof.original) throw Error('operator result binding changed')
                db.prepare('INSERT INTO external_result VALUES(?,?,?,?,?,?,?)').run(
                  t.id,
                  last.id,
                  proof.thread,
                  proof.turn,
                  proof.version,
                  JSON.stringify(proof),
                  decisionId,
                )
                db.prepare("INSERT OR IGNORE INTO matter_turn VALUES(?,?,?,?,?,'completed')").run(
                  mid,
                  t.id,
                  proof.turn,
                  proof.version,
                  proof.at,
                )
              }
              t.ended = { at, by: 'executor', outcome: 'completed' }
              delete t.attention
              last.state = 'ended'
              last.endedAt = at
              db.prepare("UPDATE matter_dispatch SET state='held' WHERE ticket=? AND state='pending'").run(t.id)
            } else last.report = { state: 'failed', origin: 'acceptance', summary: c.reason, at }
            t.updatedAt = at
            const boundary = db.prepare('SELECT coalesce(max(rowid),0) n FROM matter_event').get()!.n!
            store.tickets.save(t)
            db.prepare(
              "UPDATE matter_event SET handled=? WHERE rowid>? AND matter=? AND value->>'$.ticket'=? AND value->>'$.kind'='report'",
            ).run(decisionId, boundary, mid, t.id)
            continue
          } else throw Error('unsupported command')
          store.set(item(mid), { ...m, at, reason: c.reason })
          if (a.op === 'pause' || a.op === 'update') {
            for (const row of db
              .prepare("SELECT id,ticket FROM matter_dispatch WHERE matter=? AND state IN ('queued','pending')")
              .all(mid)) {
              const t = store.tickets.get(String(row.ticket))
              if (!t || !scopeCurrent(store, t)) holdDispatch(store, String(row.id), '事项计划或范围已变化')
            }
          }
        }
        // One full range may be attached to multiple owners in this transaction.
        for (const event of routed) {
          if (
            this.remaining(event, inputs.get(event)?.text.length)?.length ||
            this.dispositions(event).some((f) => f.outcome === 'defer')
          )
            continue
          if (!resolveRoute(db, event, c.reason)) continue
          if (!db.prepare('SELECT 1 FROM route_dispute WHERE event=? AND resolved IS NULL').get(event))
            for (const table of ['assessment_input', 'change_event'])
              db.prepare('UPDATE ' + table + " SET status='done' WHERE id=?").run(event)
        }
        store.afterCommit(() => {
          if (this.active() && epoch === this.epoch) this.healthy = true
        })
        if (worker) {
          const handback = c.changes.find((a) => a.op === 'handback')
          this.workers.committed(
            worker.session,
            worker.step,
            decisionId,
            c.changes,
            before!,
            this.workerFields(worker.mid),
            Object.fromEntries(
              c.changes.flatMap((a) =>
                a.op === 'confirm' || a.op === 'handback'
                  ? [[a.event, this.stamp(db.prepare('SELECT * FROM change_event WHERE id=?').get(a.event) as Row)]]
                  : [],
              ),
            ),
            this.revision(worker.mid),
          )
          if (handback) {
            recheckRoutes(db)
            store.afterCommit(() => {
              void this.source.publish?.().catch((e) => this.diagnostics.failures.push(String(e)))
            })
          }
        } else {
          for (const event of refs) this.ledger.progress(event)
          this.store.afterCommit(() => this.kick())
        }
        const ids = new Set(
          c.changes.flatMap((a) =>
            'matter' in a && a.matter ? [resolve(a.matter)] : a.op === 'create' ? [resolve(a.local)] : [],
          ),
        )
        return save({
          revisions: Object.fromEntries([...ids].map((id) => [id, this.revision(id)])),
          state: 'applied',
          execution: operations.length ? (worker ? 'operations_recorded' : 'check_operation_receipts') : 'no_execution_started',
          decisionId,
          locals: Object.fromEntries(locals),
          operations,
          events: [...refs].map((id) => {
            const r = db.prepare('SELECT * FROM change_event WHERE id=?').get(id) as Row
            return {
              id,
              status: r.status,
              version: this.stamp(r),
              remaining: this.remaining(id, inputs.get(id)?.text.length),
            }
          }),
        })
      })
    } catch (error) {
      signal.throwIfAborted()
      if (epoch !== this.epoch) throw Error('expired lease')
      this.check()
      return receipt() ?? save({ state: 'rejected', reason: String(error), ...(error instanceof AwaitEvidence ? { retry: 'on_change' } : {}) })
    }
  }
}
