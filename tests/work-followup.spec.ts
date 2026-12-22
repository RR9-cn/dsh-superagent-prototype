import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { workChats } from '../src/app/attribution.ts'
import { Effects } from '../src/app/effects.ts'
import { family } from '../src/kv.ts'
import { Store } from '../src/app/store.ts'
import { MatterMemory } from '../src/app/matter-memory.ts'
import type { Ticket, Trigger } from '../src/core/index.ts'
import { HealthBoard } from '../src/infra/health.ts'
const MINUTE = 60_000
/** 10:00 Beijing time. */
const at = '2026-12-09T02:00:00.000Z'
const later = (minutes: number) => new Date(Date.parse(at) + minutes * MINUTE).toISOString()
let directory: string
let store: Store
let clock: number
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'work-followup-'))
  store = new Store(join(directory, 'state.sqlite'), undefined, true)
  clock = Date.parse(later(-30))
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
function message(id: string, minutes: number, text: string, sender = 'zhang', conversationId = 'group'): Trigger {
  const trigger: Trigger = { id, source: 'dingtalk', actor: { source: 'dingtalk', id: sender }, threads: [{ source: 'dingtalk', id }],
    at: later(minutes), human: true, text, meta: { conversationId, messageId: `m-${id}`, senderId: sender, threadRootId: `m-${id}` } }
  store.triggers.save(trigger)
  store.triggers.saveDisposition(id, { fanout: [], at: trigger.at })
  return trigger
}
function ticket(): Ticket {
  message('origin', 0, '@王工 手动写口播后点换一条失败了，看下', 'li')
  const value: Ticket = {
    id: 'ticket-1', title: '分析换一条失败', decisionId: 'd', createdAt: at, updatedAt: at, inputs: [], undelivered: [],
    channels: [{ source: 'dingtalk', thread: 'dingtalk:origin', address: { conversationId: 'group', messageId: 'm-origin' } }],
    origin: { triggerId: 'origin', triggerIds: ['origin'] }, executionTarget: 'codex',
    mandate: { actor: { source: 'dingtalk', id: 'li' }, scope: '分析并修复换一条失败', strength: 'explicit', policyVersion: '1',
      basis: { via: 'addressed', addressed: 'mention' } },
    assignments: [{ id: 'a', state: 'running', createdAt: at, report: { state: 'review', at: later(1), summary: '已在测试环境改好，待复测。' } }],
  }
  value.matterId=matter(value.title,'origin').id
  store.db.prepare("INSERT INTO matter_decision VALUES(?,?,'v','open',?,?)").run(value.decisionId,value.matterId,JSON.stringify({ticket:value.id}),at)
  return value
}
/** A matter as the intake files it from one message. */
function matter(title: string, triggerId: string) {
  const memory = new MatterMemory(store)
  const trigger = store.triggers.get(triggerId)!
  const meta = trigger.meta as { conversationId: string; messageId: string }
  memory.observe(`matter-dingtalk-${triggerId}`, { source: 'DingTalk', at: trigger.at, group: meta.conversationId, reference: meta.messageId,
    content: trigger.text, triggerId, sender: trigger.actor.id })
  memory.save({ evidence_id: `matter-dingtalk-${triggerId}`, title, background: '', progress: trigger.text, next: '', action: 'wait', reason: '' })
  return memory.list().find(item => item.title === title)!
}
it.each(['ok','revised','switched','revoked','shared','paused','lost ownership'])(
  'rechecks the operator turn before first dispatch and never retries an uncertain send (%s)', async mode => {
  const {realpathSync}=await import('node:fs')
  const {CodexExecutor}=await import('../src/executor/codex-executor.ts')
  const workspace=realpathSync(directory)
  const t=ticket()
  const memory=new MatterMemory(store)
  const m=memory.list().find(row=>row.id===t.matterId)!
  t.codexTarget={workspace,threadId:'chat',operatorTurn:{id:'turn',version:'v1'}}
  t.assignments=[{id:'a',state:'pending',createdAt:at}]
  const {evaluateScope}=await import('../src/core/scope.ts')
  const config=store.saveSettings({executor:{autonomy:{version:1,ceiling:'direct',rules:[{workspace,environment:'local',action:'dispatch',level:'announce'}]}}}).executor.autonomy
  const req:import('../src/core/scope.ts').Request={workspace,environment:'local',actions:['dispatch'],capabilities:['dispatch']}
  t.mandate.authorization={...req,...evaluateScope(config,req),matter:m.id,facts:[{commitment:t.title,id:'fact',text:t.title,version:'1'}]}
  m.commitments=[t.title];store.set(family<typeof m>('matter:')(m.id),m)
  store.db.prepare('UPDATE matter_decision SET value=?').run(JSON.stringify({ticket:t.id,authorization:t.mandate.authorization}))
  if(mode==='revoked')store.saveSettings({})
  t.brief={goal:t.title,request:t.mandate.scope,doneWhen:['核实故障'],evidence:['origin']}
  t.mandate.grant={source:'origin',version:'1',workspace,dedicated:false}
  store.tickets.save(t)
  const {queueDispatch}=await import('../src/core/matter-decisions.ts')
  t.assignments[0]!.target={provider:'codex',...t.codexTarget}
  store.tickets.save(t)
  const operation=queueDispatch(store.db,t,t.decisionId,'open')
  const {workStep}=await import('../src/app/work-steps.ts')
  const visible=new Date(Date.now()-130000).toISOString()
  store.set(workStep(t.id),{id:operation,workId:t.id,title:t.title,kind:'ticket',step:t.title,reason:'请求',evidence:[],
    proposedAt:visible,visibleAt:visible,dueAt:new Date(Date.now()-1000).toISOString(),state:'announced'})
  const links=[{threadId:'chat',workspace,by:'judgment',at}]
  store.set(workChats(m.id),links)
  if(mode==='shared') store.set(workChats('other'),links)
  if(mode==='paused') store.set(family<typeof m>('matter:')(m.id),{...m,paused:true})
  let desktopTurn='turn'
  const send=vi.fn(async()=>{throw Error('lost receipt')})
  const bridge={send,create:vi.fn(),creationTurns:vi.fn(),projects:vi.fn(),read:async()=>({
    thread:{id:'chat',hostId:'local' as const,cwd:workspace,status:{type:'idle'}},
    turns:[{id:desktopTurn,items:[],status:'completed'}]})}
  const effects=new Effects(store,new HealthBoard(),()=>clock)
  const executor=new CodexExecutor(store,effects,{workspaces:[workspace],dingTalkCli:'fake',dingTalkProfile:'fake'},
    ()=>{throw Error('no report')},()=>true,()=>false,new AbortController().signal,()=>bridge)
  executor.useCollection({assessment:{guard:()=>mode!=='revoked',excludedTurn:async()=>false,ownsTurn:async()=>mode!=='lost ownership'},
    codexBusinessTurns:async()=>[{id:'turn',by:'operator',status:'completed',revision:mode==='revised'?'v2':'v1'}]
  } as unknown as import('../src/app/collection/index.ts').Collection)
  executor['readTurns']=async()=>[]
  if (mode==='switched') {
    const start=Date.now()
    const time=vi.spyOn(Date,'now').mockReturnValue(start)
    try {
      executor['readTurns']=async()=>[{id:desktopTurn,by:'operator',startedAt:start-60000,endedAt:start,status:'completed',items:[]}]
      await expect(executor['advance'](t.id)).rejects.toThrow('Waiting for the operator')
      desktopTurn='another'
      time.mockReturnValue(start+12*MINUTE)
      await expect(executor['advance'](t.id)).rejects.toThrow('目标会话轮次已变化')
    } finally {time.mockRestore()}
  } else if(mode==='paused'||mode==='revoked'){
    await executor['advance'](t.id)
    expect(store.db.prepare('SELECT state FROM matter_dispatch').get()?.state).toBe('held')
  } else await expect(executor['advance'](t.id)).rejects.toThrow(mode==='ok'?'lost receipt':'未派工')
  if(mode==='ok') await expect(executor['advance'](t.id)).rejects.toThrow('no resend')
  expect(send).toHaveBeenCalledTimes(mode==='ok'?1:0)
  expect(bridge.create).not.toHaveBeenCalled()
})

it.each([
  'twice',
  'rollover',
  'lost',
  'takeover',
  'stale',
  'revise',
  'soft',
  'ended',
  'race',
  'countdown',
  'revoked',
  'veto',
  'cursor',
  'hidden',
  'missing',
  'disconnected',
  'wrongTurn',
])('reconciles active ticket with isolated Desktop (%s)', async (mode) => {
  const { realpathSync } = await import('node:fs')
  const { CodexExecutor } = await import('../src/executor/codex-executor.ts')
  const { DeliveryCommands } = await import('../src/app/delivery-commands.ts')
  const workspace = realpathSync(directory)
  const t = ticket(),
    m = new MatterMemory(store).list().find((r) => r.id === t.matterId)!
  m.commitments = ['first', 'second', 'third']
  store.set(family<typeof m>('matter:')(m.id), m)
  store.saveSettings({ executor: { autonomy: { version: 1, ceiling: 'direct', rules: [] } } })
  const { initiative, workStep, holdStep } = await import('../src/app/work-steps.ts')
  if (mode === 'veto' || mode === 'missing') store.set(initiative, 'announce')
  const commands = new DeliveryCommands(store, {
    policy: () => ({ version: 'p', revalidate: () => true }) as any,
    paused: () => false,
    schedule: () => {},
    target: async () => undefined,
  })
  const fact = (id: string) => ({ id, source: 'test', matter: m.id, text: 'same material', version: '1', commitment: id })
  const issue = (action: any, id: string) =>
    store.atomic(() => commands.issue(m.id, action, [fact(id)], { workspace, threadId: 'T' }, 'check', id))
  const opened = issue({ kind: 'open', goal: 'investigate', doneWhen: ['tests'] }, 'first')
  const ticketId = opened.ticket
  let root = ''
  const turns: { id: string; items: any[]; status: string }[] = []
  const prompts: string[] = []
  const item = (text: string) => ({ type: 'userMessage', content: [{ text }] })
  const bridge: import('../src/executor/codex-bridge.ts').CodexTicketBridge = {
    create: vi.fn(),
    creationTurns: vi.fn(),
    projects: vi.fn(),
    read: async () => ({
      thread: {
        id: 'T',
        hostId: 'local',
        cwd: workspace,
        status: { type: turns.at(-1)?.status === 'inProgress' ? 'active' : 'idle' },
      },
      turns: structuredClone(turns),
    }),
    send: async (_, prompt, id) => {
      root = id!
      turns.push({ id: 'R1', items: [item(prompt)], status: 'inProgress' })
      return { threadId: 'T', deliveryId: id!, turnId: 'R1', deliveryStatus: 'accepted' }
    },
    append: async ({ prompt, operationId, guard }) => {
      guard(mode === 'hidden' ? 'source' : undefined, { status: 'available' })
      prompts.push(prompt)
      if (mode === 'lost') throw Error('network')
      if (mode === 'rollover') {
        turns[0]!.status = 'completed'
        turns.push({ id: 'R2', items: [], status: 'inProgress' })
      }
      if (mode !== 'hidden')
        turns
          .at(-1)!
          .items.push({
            type: 'toolOutput',
            output:
              '<codex_delegation>\n  <source_thread_id>agent</source_thread_id>\n  <input>' +
              prompt +
              '</input>\n</codex_delegation>',
          })
      return {
        threadId: 'T',
        deliveryId: operationId,
        turnId: mode === 'wrongTurn' ? 'R2' : turns.at(-1)!.id,
        deliveryStatus: 'accepted',
      }
    },
  }
  const seen: (string | undefined)[] = []
  if (mode === 'hidden') bridge.nativeReply=async()=>({status:'completed',text:'final'})
  if (mode === 'hidden')
    bridge.locate = async (args: any) => (args.executorThreadId === 'source' && prompts.includes(args.prompt) ? 220 : undefined)
  if (mode === 'cursor' || mode === 'disconnected')
    bridge.watch = async (targets) => {
      seen.push(targets[0]?.afterCursor)
      if (mode === 'disconnected' && seen.length === 2) throw Error('invalid cursor')
      return { polls: [{ thread: { id: 'T', hostId: 'local' }, cursor: 'C1', changed: seen.length === 1 }] }
    }
  const report = vi.fn()
  const make = () => {
    const executor = new CodexExecutor(
      store,
      new Effects(store, new HealthBoard(), () => clock),
      { workspaces: [workspace], inputQuietMs: 0, dingTalkCli: 'fake', dingTalkProfile: 'fake' },
      () => ({ assignmentStarted: vi.fn(), report }) as any,
      () => true,
      () => false,
      new AbortController().signal,
      () => bridge,
    )
    executor['readTurns'] = async () => []
    return executor
  }
  let executor = make()
  const run = () =>
    executor['advance'](ticketId).catch((e) => {
      if (e.constructor.name !== 'PollAgain' && e.message !== 'network') throw e
    })
  const states = () =>
    store.db
      .prepare('SELECT state FROM matter_dispatch WHERE ticket=? ORDER BY rowid')
      .all(ticketId)
      .map((r) => r.state)
  if (mode === 'veto' || mode === 'missing') {
    const step = store.get(workStep(ticketId))!
    const visibleAt = new Date(Date.now() - 10000).toISOString()
    store.set(workStep(ticketId), { ...step, proposedAt: visibleAt, visibleAt, dueAt: new Date(Date.now() - 1000).toISOString() })
  }
  await run()
  expect(states()).toEqual(['running'])
  if (mode === 'cursor' || mode === 'disconnected') {
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    await run()
    expect(store.db.prepare("SELECT receipt->>'$.cursor' cursor FROM matter_dispatch WHERE id=?").get(root)?.cursor).toBe('C1')
    await vi.waitFor(() => expect(seen).toHaveLength(2))
    if (mode === 'cursor') executor = make()
    await run()
    await vi.waitFor(() => expect(seen).toEqual([undefined, 'C1', mode === 'cursor' ? 'C1' : undefined]))
    return
  }
  const supply = { kind: 'supply', ticketId }
  issue(
    ['revise', 'soft'].includes(mode)
      ? { kind: 'revise', ticketId, goal: 'changed', doneWhen: ['new'], stopScope: mode === 'soft' ? 'wholeTask' : undefined }
      : supply,
    'second',
  )
  if (['twice', 'hidden'].includes(mode)) issue(supply, 'third')
  if (mode === 'takeover') turns[0]!.items.push(item('user'))
  if (mode === 'ended') turns[0]!.status = 'completed'
  if (mode === 'stale') store.set(family<typeof m>('matter:')(m.id), { ...m, commitments: ['first'] })
  if (mode === 'revoked') store.saveSettings({})
  if (mode === 'countdown') {
    const { initiative } = await import('../src/app/work-steps.ts')
    store.set(initiative, 'announce')
  }
  if (mode === 'race') await Promise.all([run(), run()])
  else await run()
  if (mode === 'veto' || mode === 'missing') {
    const step = store.get(workStep(ticketId))!
    expect(step.id).not.toBe(root)
    expect(states()).toEqual(['running', 'pending'])
    if (mode === 'veto') expect(holdStep(store, ticketId, step.id, 'operator')).toBeDefined()
    await run()
    expect(prompts).toHaveLength(0)
    expect(states()).toEqual(['running', mode === 'veto' ? 'held' : 'pending'])
    return
  }
  executor = make()
  await run()
  if (mode === 'wrongTurn') {
    expect(states()).toEqual(['running', 'unknown'])
    expect(prompts).toHaveLength(1)
    return
  }
  if (['takeover', 'stale', 'ended', 'countdown', 'revoked'].includes(mode)) {
    expect(prompts).toHaveLength(0)
    expect(states()[1]).toBe('held')
    return
  }
  if (mode === 'lost') {
    expect(states()).toEqual(['running', 'unknown'])
    turns[0]!.items.push(item(prompts[0]!))
    await run()
  }
  const twice = ['twice', 'hidden'].includes(mode)
  if (twice) {
    await run()
    await run()
  }
  if (mode === 'soft') expect(prompts[0]).toContain('Stop work on this entire ticket')
  if (mode === 'revise') expect(store.tickets.get(ticketId)?.brief?.doneWhen).toEqual(['new'])
  expect(prompts).toHaveLength(twice ? 2 : 1)
  expect(states()).toEqual(
    mode === 'rollover' ? ['completed', 'running'] : twice ? ['running', 'delivered', 'delivered'] : ['running', 'delivered'],
  )
  expect(report).not.toHaveBeenCalled()
  turns.at(-1)!.status = 'completed'
  turns.at(-1)!.items.push({ type: 'agentMessage', phase: 'final_answer', text: 'final' })
  await run()
  expect(report).toHaveBeenCalledWith(ticketId, expect.objectContaining({ summary: 'final' }))
  expect(store.db.prepare('SELECT turn FROM matter_dispatch WHERE id=?').get(root)?.turn).toBe('R1')
})
