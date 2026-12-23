import { needsApproval } from './matter-return.ts'
import { initiative, workStep } from './work-steps.ts'
import { createHash, randomUUID } from 'node:crypto'
import { family } from '../kv.ts'
import { key, type Policy, type Ticket, type Trigger } from '../core/index.ts'
import { evaluateScope, type Action, type Authorization } from '../core/scope.ts'
import { queueDispatch, enqueueFact, executionCurrent, dispatchInputVersion } from '../core/matter-decisions.ts'
import type { Matter } from './matter-memory.ts'
import type { Store } from './store.ts'

export function standaloneWorkspace(projects: readonly { label: string; path: string }[], ref?: string) {
  const matches = projects.filter((p) => p.path === ref)
  return matches.length === 1 ? matches[0]!.path : undefined
}

const item = family<Matter>('matter:')
export type Fact = {
  id: string
  source: string
  text: string
  version: string
  matter: string
  event?: string
  report?: string
  commitment?: string
  historical?: boolean
}
export type PreparedTarget = Ticket['codexTarget'] | { blocked: string }
type Host = {
  policy(): Policy
  paused(): boolean
  target(
    matter: Pick<Matter, 'id'>,
    trigger: Pick<Trigger, 'at'>,
    ref?: string,
    ownTicket?: string,
  ): Promise<PreparedTarget>
  schedule(ticket: Ticket): void
  now?(): number
  nextId?(): string
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export type Delivery =
  | {
      kind: 'open' | 'revise'
      stopScope?:'wholeTask'
      ticketId?: string
      goal: string
      doneWhen: string[]
    }
  | { kind: 'supply' | 'resume'; ticketId: string }

// Caller resolves the workspace against the Codex catalog or an existing verified thread.
export function dispatchScope(store: Store, workspace: string, matterId?: string) {
  const matter = matterId ? store.get(item(matterId)) : undefined
  const request = {
    preference: store.get(initiative),
    workspace,
    environment: 'local',
    actions: ['dispatch'] as Action[],
    capabilities: ['dispatch'] as Action[],
  }
  const result = evaluateScope(store.settings().executor.autonomy, request, {
    paused: !!(matter?.paused || matter?.closed || matter?.dismissed || matter?.planState || matter?.tracking === 'record'),
    allowed: matter?.allowed,
    workspaces: matter?.workspaces,
  })
  return { request, result }
}

export function scopeCurrent(store: Store, t: Ticket, a = t.mandate.authorization) {
  const m = t.matterId && store.get(item(t.matterId))
  if (!a || a.actions.length !== 1 || a.actions[0] !== 'dispatch') return false
  if (!m || a.matter !== m.id || m.paused || m.closed || m.dismissed || m.planState || m.tracking === 'record')
    return false
  const current = evaluateScope(
    store.settings().executor.autonomy,
    { ...a, preference: store.get(initiative) },
    { allowed: m.allowed, workspaces: m.workspaces },
  )
  return (
    current.version === a.version &&
    current.level === a.level &&
    current.level !== 'remind' &&
    a.facts.every((f) => {
      if (f.commitment) return m.commitments?.includes(f.commitment)
      if (f.report) {
        const source = store.tickets.get(f.report)
        return source?.matterId === m.id && source.assignments.some((x) => JSON.stringify(x.report) === f.version)
      }
      return !!store.db
        .prepare(
          `SELECT 1 FROM assessment_result r JOIN assessment_input i ON i.id=r.input
      WHERE r.id=? AND r.effective AND r.value->>'$.target'=? AND i.version=? AND i.status!='superseded'
      AND NOT EXISTS (SELECT 1 FROM route_dispute WHERE fragment=r.id AND resolved IS NULL)`,
        )
        .get(f.id, m.id, f.version)
    })
  )
}
export async function evidenceCurrent(
  store: Store,
  t: Ticket,
  reader?: { read: (id: string) => Promise<{ row: Record<string, unknown>; text: string } | undefined> },
) {
  if (!scopeCurrent(store, t)) return false
  for (const f of t.mandate.authorization!.facts) {
    if (!f.event) continue
    const input = await reader?.read(f.event)
    if (!input || input.row.version !== f.version || !input.text.includes(f.text)) return false
  }
  return scopeCurrent(store, t)
}
export function holdDispatch(store: Pick<Store, 'db'>, id: string, reason: string) {
  const row = store.db
    .prepare(
      "UPDATE matter_dispatch SET state='held',reason=? WHERE id=? AND state IN ('pending','queued') RETURNING matter",
    )
    .get(reason, id)
  if (row) {
    const ticket=store.db.prepare('SELECT ticket FROM matter_dispatch WHERE id=?').get(id)?.ticket
    enqueueFact(store.db, String(row.matter), key('held', id), { kind:'held',ticket,operation:id,reason }, 0)
  }
}
type Revision = Pick<Ticket, 'title' | 'mandate' | 'brief' | 'codexTarget'>
function revise(store: Store, t: Ticket, patch: Revision, at: string, id: string) {
  const last = t.assignments.at(-1)!
  last.state = 'ended'
  last.endedAt = at
  Object.assign(t, patch, { updatedAt: at, undelivered: [] })
  delete t.attention
  t.assignments.push({ id, createdAt: at, state: 'pending', target: { provider: 'codex', ...patch.codexTarget! } })
  if (store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='codex_ticket_binding'").get())
    store.db.prepare('DELETE FROM codex_ticket_binding WHERE ticket=?').run(t.id)
}
/** Validates Main delivery commands and writes the transactional outbox. */
export class DeliveryCommands {
  constructor(
    readonly store: Store,
    readonly host: Host,
  ) {}
  version() {
    return this.host.policy().version
  }
  prepare(id: string, at: string, ref?: string, ownTicket?: string) {
    return this.host.target({ id }, { at }, ref, ownTicket).catch(() => ({ blocked: '执行器查询失败，请重新核验目标' }))
  }

  issue(claim: string, action: Delivery, selected: Fact[], prepared: PreparedTarget, reason: string, snapshot: string) {
    const plan = { action, evidence: selected.map((f) => f.id), reason }
    const { store, host } = this,
      db = store.db,
      now = host.now ?? Date.now,
      nextId = host.nextId ?? randomUUID
    const target = prepared && 'workspace' in prepared ? prepared : undefined
    const matter = store.get(item(claim))
    if (!matter || matter.paused || host.paused()) throw Error('事项已变化')
    const frozen = matter.closed || matter.dismissed || matter.planState || matter.tracking === 'record'
    const policy = host.policy().version,
      tickets = store.tickets.list().filter((t) => t.matterId === claim)
    const id = nextId(),
      at = new Date(now()).toISOString()
    if (frozen || !selected.length || selected.some((f) => f.matter !== claim))
      throw Error('缺少当前事项证据或事项已暂停')
    const existing = tickets.find((t) => t.id === action.ticketId)
    if (action.kind !== 'open' && (!existing || existing.ended)) throw Error('工单已结束或归属变化')
    const busy = (states: string) =>
      existing &&
      db.prepare('SELECT 1 FROM matter_dispatch WHERE ticket=? AND state IN (' + states + ')').get(existing.id)
    let ticket = existing
    let deferred: Extract<Ticket['inputs'][number], { kind: 'note' | 'trigger' }> | undefined
    let revision: Revision | undefined
    const note = { kind: 'note' as const, id, at, text: JSON.stringify({ evidence: selected.map((f) => f.text) }) }
    if ('goal' in action) {
      if (!target) throw Error(prepared && 'blocked' in prepared ? prepared.blocked : '没有已核验的执行目标')
      if(action.stopScope && (action.kind!=='revise' || !existing || !target.threadId || !db.prepare(`SELECT 1 FROM codex_ticket_binding b JOIN matter_dispatch d ON b.value->>'$.current.id'=d.id
        WHERE b.ticket=? AND b.value->>'$.threadId'=? AND b.value->>'$.workspace'=? AND d.state='running'`).get(existing.id,target.threadId,target.workspace))) throw Error('只能向已核实的原执行请求停止')
      const { goal, doneWhen } = action
      const { request, result } = dispatchScope(store, target.workspace, claim)
      if (result.level === 'remind') throw Error(JSON.stringify(result))
      const authorization: Authorization = { ...request, ...result, matter: claim, facts: selected }
      const source = existing?.origin.triggerId ?? key('plan', claim, id)
      const actor = { source: 'matter', id: claim }
      const mandate: Ticket['mandate'] = {
        authorization,
        strength: 'explicit',
        policyVersion: policy,
        basis: { via: 'scope' },
        actor,
        scope: goal,
        grant: { workspace: target.workspace, dedicated: false, version: hash(authorization), source },
      }
      if (!host.policy().revalidate(mandate)) throw Error('授权已变化')
      revision = {
        title: goal,
        mandate,
        brief: { goal, doneWhen, evidence: plan.evidence, request: goal },
        codexTarget: target,
      }
      if (action.kind === 'open') {
        if (
          tickets.some(
            (t) =>
              !t.ended &&
              t.title === goal &&
              hash(t.codexTarget) === hash(target) &&
              hash(t.brief?.doneWhen) === hash(doneWhen) &&
              hash(t.brief?.evidence) === hash(plan.evidence),
          )
        )
          throw Error('同一计划已在途')
        store.triggers.save({
          id: source,
          source: 'matter',
          actor,
          threads: [],
          human: false,
          at,
          text: goal,
          meta: {},
        })
        ticket = {
          ...revision,
          id: key('ticket', id),
          matterId: claim,
          decisionId: id,
          channels: [],
          origin: { triggerId: source, triggerIds: [source] },
          executionTarget: 'codex',
          createdAt: at,
          updatedAt: at,
          inputs: [],
          undelivered: [],
          assignments: [{ id: nextId(), createdAt: at, state: 'pending', target: { provider: 'codex', ...target } }],
        }
      } else {
        db.prepare(
          "UPDATE matter_dispatch SET state='cancelled',reason='计划已取代' WHERE ticket=? AND state IN ('queued','pending')",
        ).run(existing!.id)
        if (busy("'unknown','running'")) deferred = note
        else revise(store, existing!, revision, at, nextId())
      }
    } else if (existing) {
      const last = existing.assignments.at(-1)!
      if (!scopeCurrent(store, existing) || !host.policy().revalidate(existing.mandate) || needsApproval(existing))
        throw Error('原计划或授权已变化，需重新核对')
      if (busy("'queued','pending','running','unknown'")) {
        if (
          action.kind === 'resume' ||
          db
            .prepare("SELECT 1 FROM matter_dispatch WHERE ticket=? AND kind='revise' AND state IN ('queued','pending','unknown')")
            .get(existing.id)
        )
          throw Error('计划仍在途')
        deferred = note
      } else {
        if (action.kind === 'resume') {
          if (!['waiting', 'blocked'].includes(last.report?.state ?? '') || existing.attention)
            throw Error('原单未等待')
          last.state = 'ended'
          last.endedAt = at
          existing.assignments.push({ id: nextId(), target: last.target, state: 'pending', createdAt: at })
        }
        existing.inputs.push(note)
        existing.undelivered.push(id)
        existing.updatedAt = at
      }
    }
    if (action.kind === 'supply' && ticket) {
      for (const fact of selected) {
        if (
          db
            .prepare(
              `SELECT 1 FROM matter_dispatch d JOIN matter_decision m ON m.id=d.decision
          JOIN json_each(m.value,'$.plan.evidence') e WHERE d.ticket=? AND d.kind='supply'
          AND d.state NOT IN ('cancelled','held') AND e.value=?`,
            )
            .get(ticket.id, fact.id)
        )
          throw Error('这份补充已受理，请查询原投递')
      }
    }
    if (!ticket) throw Error('无法派工')
    db.prepare('INSERT INTO matter_decision VALUES(?,?,?,?,?,?)').run(
      id,
      claim,
      snapshot,
      action.kind,
      JSON.stringify({
        plan,
        inputVersion: dispatchInputVersion(db,claim),
        policy,
        deferred,
        revision,
        authorization: revision?.mandate.authorization ?? ticket.mandate.authorization,
        facts: selected,
        ticket: ticket.id,
        answerTo: action.kind === 'supply' ? ticket.attention?.id : undefined,
      }),
      at,
    )
    if (!deferred) store.tickets.save(ticket)
    const dispatch = queueDispatch(db, ticket, id, action.kind, nextId(), deferred)
    if (!deferred) propose(store, ticket, dispatch, plan.reason, selected, at)
    const queued = ticket
    store.afterCommit(() => host.schedule(queued))
    return { id, hold: '', ticket: ticket.id, deferred: !!deferred }
  }
}

export function propose(
  store: Store,
  ticket: Ticket,
  dispatch: string,
  reason: string,
  selected: Pick<Fact, 'id' | 'text'>[],
  at: string,
) {
  const level = ticket.mandate.authorization?.level ?? 'remind'
  if (level === 'direct') return
  const seconds = store.settings().eval.stepCountdownSeconds ?? 6
  store.set(workStep(ticket.id), {
    id: dispatch,
    workId: ticket.id,
    kind: 'ticket',
    title: ticket.title,
    step: ticket.title,
    reason,
    level,
    evidence: selected.map((f) => ({ id: f.id, text: f.text, from: 'other' as const, at })),
    proposedAt: at,
    dueAt: new Date(Date.parse(at) + seconds * 1000).toISOString(),
    state: 'announced',
    preference: level === 'announce' ? undefined : level,
  })
}

/** Activate only the oldest follow-up after the previous turn has settled.
 * The normal executor still verifies the workspace, authorization and evidence. */
export function activateSupplement(store: Store, ticketId: string, now = Date.now()) {
  const db = store.db
  const next = db
    .prepare(
      `SELECT d.id,d.assignment,d.batch,m.value FROM matter_dispatch d
    JOIN matter_decision m ON m.id=d.decision WHERE d.ticket=? AND d.state='queued'
    ORDER BY d.rowid LIMIT 1`,
    )
    .get(ticketId)
  if (
    !next ||
    db
      .prepare("SELECT 1 FROM matter_dispatch WHERE ticket=? AND state IN ('pending','running','unknown')")
      .get(ticketId)
  )
    return
  const ticket = store.tickets.get(ticketId)
  if (!ticket || ticket.ended) return
  if(!executionCurrent(db,String(next.id))){
    for(const row of db.prepare("SELECT id FROM matter_dispatch WHERE ticket=? AND state='queued'").all(ticketId))
      if(!executionCurrent(db,String(row.id)))holdDispatch(store,String(row.id),'相关执行已变化，请核对接管和结果')
    return
  }
  const { deferred, plan, revision, authorization } = JSON.parse(String(next.value))
  if (!authorization || !scopeCurrent(store, ticket, authorization))
    return holdDispatch(store, String(next.id), '授权、计划或证据已变化')
  if(plan.action?.stopScope)return holdDispatch(store,String(next.id),'原执行已结束，请核对结果')
  if (revision && next.assignment === ticket.assignments.at(-1)?.id) {
    const at = new Date(now).toISOString(),
      assignment = randomUUID()
    revise(store, ticket, revision, at, assignment)
    store.tickets.save(ticket)
    db.prepare("UPDATE matter_dispatch SET assignment=?,target=?,batch='[]',state='pending' WHERE id=?").run(
      assignment,
      JSON.stringify(ticket.assignments.at(-1)!.target),
      next.id!,
    )
    return propose(store, ticket, String(next.id), plan.reason, authorization.facts, at)
  }
  if (needsApproval(ticket)) return holdDispatch(store, String(next.id), '执行器等待确认，补证不能批准')
  if (
    next.assignment !== ticket.assignments.at(-1)?.id ||
    !deferred ||
    JSON.stringify([deferred.id]) !== next.batch ||
    ticket.undelivered.length
  ) {
    holdDispatch(store, String(next.id), '指派或输入已变化，请重新核对')
    return
  }
  const at = new Date(now).toISOString()
  ticket.inputs.push(deferred)
  ticket.undelivered.push(deferred.id)
  ticket.updatedAt = at
  db.prepare("UPDATE matter_dispatch SET state='pending' WHERE id=?").run(next.id!)
  store.tickets.save(ticket)
  propose(
    store,
    ticket,
    String(next.id),
    plan.reason,
    [
      {
        id: plan.evidence[0],
        text: deferred.kind === 'trigger' ? (store.triggers.get(deferred.triggerId)?.text ?? '') : deferred.text,
      },
    ],
    at,
  )
}

/** Explicit local commands share the approval record and outbox with model proposals. */
export function approveCommand(store: Store, policy: Policy, ticket: Ticket, kind: string, answerTo?: string) {
  const matter = ticket.matterId && store.get(item(ticket.matterId))
  if (
    !matter ||
    matter.closed ||
    matter.paused ||
    matter.planState ||
    matter.dismissed ||
    policy.paused ||
    !scopeCurrent(store, ticket) ||
    !policy.revalidate(ticket.mandate) ||
    policy.version !== ticket.mandate.policyVersion ||
    ticket.ended
  )
    throw new Error('授权或事项已变化')
  const id = randomUUID()
  if (
    kind === 'note' &&
    store.db
      .prepare("SELECT 1 FROM matter_dispatch WHERE ticket=? AND state IN ('queued','pending','unknown','running')")
      .get(ticket.id)
  ) {
    const deferred = ticket.inputs.at(-1)
    if (deferred?.kind !== 'note' || ticket.undelivered.at(-1) !== deferred.id) throw Error('补充输入已变化')
    // Engine.note appends before invoking the command hook, in this same transaction.
    ticket.inputs.pop()
    ticket.undelivered.pop()
    store.tickets.save(ticket)
    const plan = { reason: '操作者明确补充', evidence: [deferred.id] }
    store.db
      .prepare('INSERT INTO matter_decision VALUES(?,?,?,?,?,?)')
      .run(
        id,
        matter.id,
        hash([kind, ticket, deferred]),
        kind,
        JSON.stringify({
          ticket: ticket.id,
          authorization: ticket.mandate.authorization,
          policy: policy.version,
          deferred,
          plan,
        }),
        ticket.updatedAt,
      )
    queueDispatch(store.db, ticket, id, kind, randomUUID(), deferred)
    return
  }
  store.db
    .prepare('INSERT INTO matter_decision VALUES(?,?,?,?,?,?)')
    .run(
      id,
      matter.id,
      hash([kind, ticket]),
      kind,
      JSON.stringify({
        ticket: ticket.id,
        authorization: ticket.mandate.authorization,
        answerTo,
        answerInput: answerTo ? ticket.inputs.at(-1)?.id : undefined,
        policy: policy.version,
        plan: { reason: '操作者明确选择' },
      }),
      ticket.updatedAt,
    )
  const dispatch = queueDispatch(store.db, ticket, id, kind)
  const level = ticket.mandate.authorization?.level ?? 'remind'
  if (level === 'direct') return
  const now = Date.now()
  store.set(workStep(ticket.id), {
    id: dispatch,
    workId: ticket.id,
    kind: 'ticket',
    title: ticket.title,
    step: ticket.title,
    level,
    reason: '操作者明确选择',
    evidence: [],
    proposedAt: new Date(now).toISOString(),
    dueAt: new Date(now + 1000 * (store.settings().eval.stepCountdownSeconds ?? 120)).toISOString(),
    state: 'announced',
    preference: level === 'announce' ? undefined : level,
  })
}

/** Host-only handoff after a confirmed stop. The previous operation remains immutable. */
export async function handoff(
  store: Store,
  ticketId: string,
  target: import('../core/model.ts').ExecutionTarget,
  previous: import('../core/ports.ts').AssignmentProvider,
  next: import('../core/ports.ts').AssignmentProvider,
  host: {
    policy(): Policy
    authorized(ticket: Ticket, target: import('../core/model.ts').ExecutionTarget): boolean
    schedule(ticket: Ticket): void
  },
) {
  const ticket = store.tickets.get(ticketId),
    old = ticket?.assignments.at(-1)
  if (
    !ticket?.matterId ||
    !old?.target ||
    old.target.provider !== previous.provider ||
    next.provider !== target.provider ||
    ticket.ended ||
    ticket.mandate.grant?.workspace !== target.workspace ||
    ticket.mandate.authorization?.actions[0] !== 'dispatch' ||
    !host.authorized(ticket, target)
  )
    throw Error('缺少目标授权')
  const snapshot = hash([ticket, target])
  const last = () =>
    store.db
      .prepare('SELECT id,state FROM matter_dispatch WHERE ticket=? AND assignment=? AND parent_dispatch IS NULL ORDER BY rowid DESC LIMIT 1')
      .get(ticketId, old.id)
  const op = last()
  if (!op || op.state !== 'stopped' || (await previous.reconcile(String(op.id))) !== 'stopped')
    throw Error('尚未确认停止原操作')
  const caps = await next.capabilities(target)
  if (!caps.canResume) throw Error('执行器无法按原范围续办')
  return store.atomic(() => {
    const current = store.tickets.get(ticketId)
    if (
      !current ||
      hash([current, target]) !== snapshot ||
      !host.authorized(current, target) ||
      hash(last()) !== hash(op) ||
      store.db
        .prepare("SELECT 1 FROM matter_dispatch WHERE matter=? AND state IN ('unknown','running','pending','queued')")
        .get(ticket.matterId!)
    )
      throw Error('执行状态或授权已变化')
    const at = new Date().toISOString()
    old.state = 'ended'
    old.endedAt = at
    ticket.assignments.push({ id: randomUUID(), state: 'pending', createdAt: at, target })
    ticket.updatedAt = at
    delete ticket.codexTarget
    delete ticket.executionTarget
    store.tickets.save(ticket)
    const routed = store.tickets.get(ticketId)!
    approveCommand(store, host.policy(), routed, 'resume')
    store.afterCommit(() => host.schedule(routed))
    return routed
  })
}
