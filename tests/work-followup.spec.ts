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
