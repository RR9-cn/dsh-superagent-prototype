// Offline Cordis plugin for a disposable DSH profile. The actual Agent loop, both
// system prompts, tool schemas, messages and SQLite transactions run unmodified.
import { key } from '../src/core/ids.ts'
import { messageId } from '../src/app/delivery.ts'
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import { enqueueFact } from '../src/core/matter-decisions.ts'
import { Store } from '../src/app/store.ts'
import { mainSessionModel, initializeRoleModel } from '../src/app/role-models.ts'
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
  const id = process.env.PROBE ? 'main-probe' : 'main-' + randomUUID()
  const probing = process.env.PROBE
  const trace: unknown[] = []
  const requests: string[][] = []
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
            ...(m ? [{op:'attach',matter:m.id,event:e.id}] : Array.from({length:5},(_,start)=>({
              op:'attach',matter:'a',event:e.id,start,end:start===4?undefined:start+1,
            }))),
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
  ctx.on(
    'llm/stream',
    async function* (options: any): AsyncGenerator<any> {
      const names = options.tools?.map((t: any) => t.name) ?? []
      if (probing) {
        const ids = options.messages.filter((m: any) => m.source?.kind === 'dsh-superagent').map((m: any) => m.id)
        trace.push(['request', options.sessionId, ids])
        requests.push(ids)
        if (probing === 'first' && requests.length === 2) await sessions.prompt(id, 'last', 'last', 'steer')
      }
      if (!probing && names.includes('matter_commit') && sent === 1) {
        const mid = String(store.db.prepare('SELECT id FROM matter').get()!.id)
        for(const id of ['append','append-again']) enqueueFact(store.db, mid, id, { kind: 'timer' }, 0)
        await inbox.drainWorkers()
        assert.equal(sent, 2)
      }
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
  const send = workerTransport(sessions, root, () => id, inbox.workers)
  let sent = 0
  inbox.workers.send = async (b, n, g, a) => {
    const card = JSON.parse(n)
    assert(!card.expected && !card.request)
    assert.equal(card.delta.length,[5,2,1][sent])
    if (!sent++)
      queue.push({
        name: 'matter_commit',
        args: { reason: 'checked', changes: [{ op: 'update', progress: 'recorded' }] },
      }, { name: 'matter_read', args: {} }, {
        name: 'matter_commit',
        args: { reason: 'continued', changes: [{ op: 'update', progress: 'continued' }] },
      })
    return send(b, n, g, a)
  }
  const toolErrors: string[] = []
  ctx.on('session/event', (s, e) => {
    if (probing) {
      trace.push([
        e.type,
        e.type === 'user/message' ? e.data.id : e.type === 'turn/end' ? e.data.reason.kind : undefined,
      ])
      if (e.type === 'tool/call') void sessions.prompt(id, 'tool', 'tool', 'steer')
    }
    if (e.type === 'tool/result' && e.data.error) toolErrors.push(JSON.stringify(e.data.error))
    if (s.id === id) inbox.observe(id, e)
    else inbox.observeWorker(s.id, e)
  })
  sessions.install()
  async function run() {
    const agent = await sessions.ensure(id, root, 'Offline Main')
    const titles = ctx.get('sessionTitle')!
    const projection = ctx.get('sessionProjections')!
    assert(projection.stateOf(agent.session, 'modelSelection'))
    if (probing) {
      if (probing === 'first') titles.rename(agent.session, 'Personal title')
      await sessions.ensure(id, root, 'Do not replace')
      assert.equal(titles.get(agent.session)?.title, 'Personal title')
      assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'session/title').length, 2)
      const positions = () => Promise.all(['idle', 'tool', 'last'].map((r) => sessions.position(agent, r)))
      if (probing === 'first') {
        queue.push({ name: 'changes_list', args: {} })
        await sessions.prompt(id, 'idle', 'idle', 'queue')
        await agent.whenIdle()
      }
      await ctx.sessionPersistence.flush()
      assert.deepEqual(await positions(), ['seen', 'seen', 'seen'])
      if (probing === 'first') {
        assert.deepEqual(
          requests.map((r) => r.length),
          [1, 2, 3],
        )
        assert.deepEqual(requests[1]!.slice(0, 1), requests[0])
        assert.deepEqual(requests[2]!.slice(0, 2), requests[1])
        agent.send(
          freezeMessage({
            id: messageId(key('parked')),
            role: 'user',
            source: { kind: 'dsh-superagent', form: 'relay' },
            content: [{ type: 'text', text: 'parked' }],
          }),
          'next-step',
          false,
        )
        await ctx.sessionPersistence.flush()
        assert.equal(await sessions.position(agent, 'parked'), 'queued')
      } else {
        const before = await sessions.position(agent, 'parked')
        trace.push(['restored', before])
        if (before === 'missing') await sessions.prompt(id, 'parked', 'parked', 'queue')
        else if (before === 'queued' && agent.status === 'idle') await sessions.prompt(id, 'wake', 'resume', 'steer')
        await agent.whenIdle()
        await ctx.sessionPersistence.flush()
        assert.equal(await sessions.position(agent, 'parked'), 'seen')
        assert(requests.some((r) => r.includes(messageId(key('parked')))))
        assert.equal(
          agent.session
            .snapshotEvents()
            .filter((e) => e.type === 'user/message' && e.data.id === messageId(key('parked'))).length,
          1,
        )
      }
      const selection = { provider: 'offline', model: 'manual' }
      const other = await sessions.ensure('manual-probe', root, 'Manual')
      if (probing === 'first') other.session.append('model/selection', selection)
      assert.deepEqual(mainSessionModel(ctx, other.id), selection)
      await initializeRoleModel(ctx, other, () => { throw Error('must not reseed') })
      assert.equal(other.session.snapshotEvents().filter(e => e.type === 'model/selection').length, 1)
      await ctx.sessionPersistence.flush()
      console.log(
        'OFFLINE probe',
        probing,
        JSON.stringify({
          trace,
          positions: await positions(),
          inbox: [agent.inbox.nextStep.length, agent.inbox.nextTurn.length],
        }),
      )
      return
    }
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
      await sessions.settleWorkers()
    }
    const rows = store.db
      .prepare(
        'SELECT session,json_array_length(events) inputs,entered,visible,decision,error,entered-started AS queueMs,decided-started AS decisionMs,length(cast(notice AS blob)) AS bytes FROM worker_delivery',
      )
      .all()
    console.log('OFFLINE', JSON.stringify({ calls, rows, diagnostics: inbox.diagnostics }))
    assert.deepEqual(toolErrors, [])
    assert.equal(inbox.diagnostics.tools.matter_commit, 2)
    assert.equal(rows.length, 3)
    assert.equal(rows[2]!.session, rows[0]!.session)
    assert.equal(store.db.prepare("SELECT value->>'$.progress' progress FROM matter").get()?.progress, 'continued')
    assert.equal(store.db.prepare("SELECT count(*) n FROM command_receipt WHERE result->>'$.state'='applied' AND proposal->>'$.reason' IN ('checked','continued')").get()?.n,2)
    assert.equal(store.db.prepare('SELECT count(*) n FROM matter_event WHERE handled IS NULL').get()!.n, 0)
    assert.equal(rows[0]!.session, rows[1]!.session)
    assert(rows.every((r) => r.entered && r.visible && r.decision))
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
