import { messageId } from '../src/app/delivery.ts'
import { key } from '../src/core/ids.ts'
import type { Batch } from '../src/app/worker-inbox.ts'
export function modelInput(inbox: MainInbox, b: Batch, notice: string) {
  inbox.workers.model(b.session, new Map([[messageId(key(b.request)), notice]]))
}
import type { MainInbox } from '../src/app/main-inbox.ts'
import { enqueueFact } from '../src/core/matter-decisions.ts'

// Deterministic transport for executor tests. Routing and progression still go through
// both role schemas, actual delivery ids and separate SQLite transactions.
export async function drive(inbox: MainInbox, name: string, args: any = {}, turn?: {
  followups?: object[][]
  interruptBeforeEnd?: boolean
}): Promise<any> {
  const store = inbox['store'],
    db = store.db,
    signal = new AbortController().signal
  inbox.workers.send = undefined
  const main = async (n: string, a: object) =>
    inbox
      .tools(inbox['master'])
      .find((t) => t.name === n)!
      .execute(a, signal) as Promise<any>
  const business = ['operations_get', 'targets_list', 'targets_inspect'].includes(name)
  if (name !== 'route_commit' && !business) return main(name, args)
  const changes: any[] = args.changes ?? []
  const route = changes.filter((c) => ['create', 'attach', 'correct', 'ignore', 'defer'].includes(c.op))
  const work = changes.filter((c) => !route.includes(c))
  const locals: Record<string, string> = {}
  // Pre-existing records in fixture scenarios are seeded without routing a fictitious message.
  if (route.length && route.every((c) => c.op === 'create')) {
    for (const c of route) {
      const id = (locals[c.local] = crypto.randomUUID())
      db.prepare('INSERT INTO matter(key,value) VALUES(?,?)').run(
        'matter:' + id,
        JSON.stringify({
          id,
          title: c.title,
          background: c.title,
          progress: '',
          next: '',
          reason: args.reason,
          action: 'none',
          sources: [],
          at: new Date().toISOString(),
        }),
      )
    }
    if (!work.length)
      return {
        result: {
          state: 'applied',
          execution: 'no_execution_started',
          locals,
          revisions: Object.fromEntries(Object.values(locals).map((id) => [id, inbox['revision'](id)])),
        },
      }
  } else if (route.length) {
    const routed = await main(name, { ...args, changes: route })
    if (!work.length || routed.result.state !== 'applied') return routed
    Object.assign(locals, routed.result.locals)
  }
  const target = work[0]?.matter ?? args.matter
  let mid =
    locals[target] ??
    target ??
    db.prepare('SELECT matter FROM matter_dispatch WHERE id=?').get(args.id ?? '')?.matter ??
    db.prepare('SELECT id FROM matter LIMIT 1').get()?.id
  if (!mid) {
    const seeded = await drive(inbox, 'route_commit', {
      reason: 'inspection',
      changes: [{ op: 'create', local: 's', title: 'inspection' }],
    })
    mid = seeded.result.locals.s
  }
  const event = crypto.randomUUID()
  enqueueFact(db, mid, event, { kind: 'timer' }, 0)
  let answer: any, err: unknown
  inbox.workers.send = async (b, notice, guard, accepted) => {
    if (answer) return
    guard()
    accepted()
    const history = db
      .prepare('SELECT native,notice FROM worker_delivery WHERE session=? AND ended IS NULL')
      .all(b.session)
    inbox.workers.model(b.session, new Map(history.map((r) => [String(r.native), String(r.notice)])))
    const expected = inbox.workers.step(b.session).expected
    if (b.matter !== mid || (!business && !work.length)) {
      inbox.workers.end(b.session, 'completed')
      return
    }
    const tool = inbox.tools(b.session).find((t) => t.name === (business && mid === b.matter ? name : 'matter_commit'))!
    try {
      const result = (await tool.execute(
        business && mid === b.matter
          ? args
          : {
              reason: args.reason ?? 'fixture',
              changes: mid === b.matter ? work.map(({ matter, ...c }) => c) : [],
            },
        signal,
        args.commandId ?? event,
      )) as any
      const followups = []
      for (const changes of turn?.followups ?? []) {
        inbox.workers.model(b.session, new Map())
        followups.push(await tool.execute({reason:args.reason ?? 'fixture',changes},signal,crypto.randomUUID()))
      }
      answer = { result: { ...result, locals }, policy: expected.policy, followups, session:b.session }
      if (!turn?.interruptBeforeEnd) inbox.workers.end(b.session, 'completed')
    } catch (error) {
      err = error
    }
  }
  await inbox.drainWorkers()
  inbox.workers.send = undefined
  if (err) throw err
  if (!answer) throw Error('No worker delivery')
  return answer
}
