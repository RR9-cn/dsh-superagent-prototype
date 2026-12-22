// Offline Cordis plugin for a disposable DSH profile. The actual Agent loop, both
// system prompts, tool schemas, messages and SQLite transactions run unmodified.
import { Store } from '../src/app/store.ts'
import { Sessions } from '../src/app/sessions.ts'
import { Prompts } from '../src/app/prompts.ts'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { MainInbox } from '../src/app/main-inbox.ts'
import { workerTransport } from '../src/app/worker-runtime.ts'
import { MessageAssessmentConsumer } from '../src/app/message-assessment.ts'
import { CollectionStore } from '../src/app/collection/store.ts'
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Collection } from '../src/app/collection/index.ts'
import type { DeliveryCommands } from '../src/app/delivery-commands.ts'
import type { SessionId } from '@deepseek-ai/dsh-session'

export const inject = ['sessionController', 'llm', 'agents', 'sessionPersistence', 'workspaceRegistry']
export function apply(ctx: Context) {
  if (process.env.DSH_HOME !== process.cwd() + '/.dsh' || process.env.WORKER_SMOKE !== 'offline')
    throw Error('Disposable profile required')
  const root = process.cwd(),
    store = new Store(root + '/smoke-' + randomUUID() + '.sqlite', undefined, true)
  new CollectionStore(store)
  const lifetime = new AbortController().signal
  const board = new HealthBoard(),
    effects = new Effects(store, board)
  const id = 'main-' + randomUUID()
  const queue: unknown[] = []
  const calls: string[][] = []
  const sessions = new Sessions({
    context: ctx,
    store,
    prompts: new Prompts(
      store,
      () => 100000,
      () => undefined,
    ),
    effects,
    health: board.claim('test'),
    masterId: id,
    lifetime,
    closing: () => false,
    worker: (s) => !!inbox.workers.binding(s),
    tools: (a) => inbox.tools(a.id),
  })
  const inbox: MainInbox = new MainInbox(
    store,
    id,
    async (n, d) => {
      const {
        policy,
        events: [e],
      } = JSON.parse(n)
      const m = store.db.prepare('SELECT id FROM matter').get()
      queue.push({
        name: 'route_commit',
        args: {
          commandId: e.id,
          reason: 'same request',
          expected: {
            policy,
            events: { [e.id]: e.version },
            matters: m ? { [String(m.id)]: e.links[0].revision } : {},
          },
          changes: [
            ...(m ? [] : [{ op: 'create', local: 'a', title: 'offline' }]),
            { op: 'attach', matter: m?.id ?? 'a', event: e.id },
          ],
        },
      })
      await sessions.prompt(id, d.requestId, n, d.mode, d.authorize, d.accepted)
      await ctx.agents.get(id as SessionId)!.whenIdle()
    },
    lifetime,
    () => 'test',
    () => false,
    async () => [],
  )
  const messages: any[] = []
  const assessment = new MessageAssessmentConsumer(
    store,
    {
      assessmentAccess: async (source: string) => ({
        source,
        connection: source,
        principal: source,
        generation: 'scope',
        waterline: messages.length,
      }),
      normalizedChanges: async (source: string, _: unknown, after: number, through: number) => ({
        next: through,
        items: source === 'dingtalk' ? messages.slice(after, through) : [],
      }),
      normalizedAt: async (_: string, __: unknown, seq: number) => messages[seq - 1],
    } as unknown as Collection,
    () => false,
  )
  inbox.bind(assessment, {} as DeliveryCommands)
  assessment.publish = () => inbox.publish(true)
  const send = workerTransport(ctx, sessions, root, () => id)
  inbox.workers.send = async (b, n, g, a) => {
    const { request, expected, matter, fragments } = JSON.parse(n)
    queue.push({ name: 'matter_read', args: {} })
    queue.push({ name: 'fragment_read', args: { fragment: fragments[0].fragment } })
    queue.push({
      name: 'matter_commit',
      args: {
        request,
        expected,
        commandId: request,
        reason: 'checked',
        changes: [{ op: 'update', matter, progress: 'recorded' }],
      },
    })
    return send(b, n, g, a)
  }
  ctx.on(
    'llm/stream',
    async function* (options: any): AsyncGenerator<any> {
      const names = options.tools?.map((t: any) => t.name) ?? []
      calls.push(names)
      const i = queue.findIndex((q: any) => names.includes(q.name))
      if (i < 0) {
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const q: any = queue.splice(i, 1)[0]
      const block = { type: 'tool-call', id: randomUUID(), name: q.name, arguments: JSON.stringify(q.args) }
      yield { type: 'block-start', index: 0, blockType: block.type }
      yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    },
    { prepend: true },
  )
  const toolErrors: string[] = []
  ctx.on('session/event', (s, e) => {
    if (e.type === 'tool/result' && e.data.error) toolErrors.push(JSON.stringify(e.data.error))
    if (s.id === id) inbox.observe(id, e)
    else inbox.observeWorker(s.id, e)
  })
  sessions.install()
  async function run() {
    await sessions.ensure(id, root, 'Offline Main')
    await assessment.tick()
    for (const text of ['核对导出报告', '补充导出样本']) {
      const seq = messages.length + 1
      messages.push({
        kind: 'message',
        ref: { source: 'dingtalk', connection: 'dingtalk', id: String(seq) },
        conversationId: 'room',
        self: true,
        sender: { type: 'person' },
        seq,
        occurredAt: Date.now(),
        observedAt: Date.now(),
        partial: false,
        parts: [{ type: 'text', text }],
        deleted: null,
      })
      await assessment.tick()
      await inbox.drainWorkers()
    }
    const rows = store.db
      .prepare(
        'SELECT session,entered,decision,error,entered-started AS queueMs,decided-started AS decisionMs,length(cast(notice AS blob)) AS bytes FROM worker_delivery',
      )
      .all()
    console.log('OFFLINE', JSON.stringify({ calls, rows, diagnostics: inbox.diagnostics }))
    assert.deepEqual(toolErrors, [])
    assert.equal(rows.length, 2)
    assert.equal(rows[0]!.session, rows[1]!.session)
    assert(rows.every((r) => r.entered && r.decision))
    assert(
      calls.every(
        (names) => !names.includes('bash') && !(names.includes('route_commit') && names.includes('matter_commit')),
      ),
    )
  }
  setTimeout(
    () =>
      run().then(
        () => process.exit(0),
        (e) => {
          console.error(e)
          process.exit(1)
        },
      ),
    1000,
  )
}
