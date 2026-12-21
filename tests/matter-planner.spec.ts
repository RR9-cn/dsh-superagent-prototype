import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { MatterMemory } from '../src/app/matter-memory.ts'
import { DeliveryCommands } from '../src/app/delivery-commands.ts'
import { enqueueFact } from '../src/core/matter-decisions.ts'
import { CodexExecutor } from '../src/executor/codex-executor.ts'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { workChats } from '../src/app/work-keys.ts'
import type { Collection } from '../src/app/collection/index.ts'
import type { Ticket } from '../src/core/index.ts'

let store:Store, root:string, matter:string, clock:number
const at=(t:string)=>Date.parse('2026-12-21T'+t+'+08:00')
const iso=()=>new Date(clock).toISOString()
const request='请帮我评审订单表单的整体交互流程'
const schedule=vi.fn<(t:Ticket)=>void>()
const facts=new Map<string,{id:string;version:string;matter:string;source:string;text:string}>()
type Host=ConstructorParameters<typeof DeliveryCommands>[1]
let host:Host
function fact(id:string,text:string,source='dingtalk'){
  const grant=source==='dingtalk'
  if(grant) store.triggers.save({id,text,at:iso(),source,human:true,addressed:'direct',
    actor:{id:'alice',source},threads:[{source,id:'dm'}],meta:{}})
  facts.set(id,{id,version:id,matter,source,text})
  enqueueFact(store.db,matter,id,{version:id,...grant?{triggerId:id,request:text}:{}},clock)
}
const tick=async()=>{
 const fact=facts.get('a')!
 const prepared=await host.target({id:matter},{at:iso()})
 store.atomic(()=>new DeliveryCommands(store,host).issue(matter,{kind:'open',goal:request,doneWhen:['核对']},[{...fact,commitment:request}],prepared,'explicit','test'))
}
const rows=()=>store.db.prepare('SELECT * FROM matter_dispatch').all()
beforeEach(()=>{
  schedule.mockClear()
  facts.clear()
  root=realpathSync(mkdtempSync(join(tmpdir(),'matter-plan-')))
  store=new Store(join(root,'test.db'),undefined,true)
  store.saveSettings({executor:{autonomy:{version:1,ceiling:'direct',rules:[{workspace:root,environment:'local',action:'dispatch',level:'announce'}]}}})
  clock=at('09:09:00')
  matter=new MatterMemory(store).applyFollowup(undefined,{title:'订单表单',progress:'接口已接通',action:'wait',next:'等待评审'},
    [{source:'Codex',reference:'initial',group:'chat',at:iso(),content:'接口已接通',evidenceId:'seed'}])!
  store.db.prepare("UPDATE matter SET value=json_set(value,'$.commitments',json_array(?)) WHERE id=?").run(request,matter)
  store.set(workChats(matter),[{workspace:root,threadId:'chat',by:'judgment',at:iso()}])
  clock=at('09:10:43')
  host={now:()=>clock,schedule,paused:()=>false,
    policy:()=>({version:'1',paused:false,evalTimeoutMs:1000,admitsInferred:()=>false,revalidate:()=>true,
      gate:()=>({admissible:true,strength:'explicit',basis:{via:'addressed',addressed:'direct'}})}),
    target:async()=>({workspace:root,threadId:'chat',operatorTurn:{id:'initial',version:'1'}}),
  }
})
afterEach(()=>{vi.restoreAllMocks();store.close();rmSync(root,{recursive:true,force:true})})

it.each(['dsh-owner','dingtalk','codex'])('keeps %s supplements as evidence',async source=>{
  fact('a',request)
  await tick()
  const t=store.tickets.list()[0]!
  store.db.prepare("UPDATE matter_dispatch SET state='completed' WHERE ticket=?").run(t.id)
  const append=(source:string)=>store.atomic(()=>new DeliveryCommands(store,host).issue(matter,
    {kind:'supply',ticketId:t.id},[{id:'b',source,matter,text:'直接修改并发布',version:'v1'}],undefined,'补充材料','append'))
  append(source)
  expect(store.tickets.get(t.id)?.inputs.at(-1)).toMatchObject({kind:'note',text:expect.stringContaining('evidence')})
})

it.each(['disabled','busy','shared','unverified','eligible'])('rechecks queued work after a topic change (%s)',async mode=>{
  fact('a',request);await tick()
  const t=store.tickets.list()[0]!
  clock=at('09:10:58')
  const {workStep}=await import('../src/app/work-steps.ts')
  const step=store.get(workStep(t.id))!
  store.set(workStep(t.id),{...step,visibleAt:step.proposedAt})
  const changed=clock
  vi.spyOn(Date,'now').mockImplementation(()=>clock)
  const create=vi.fn(async()=>{throw new Error('lost create receipt')})
  const ordinary=vi.fn()
  const lookupCreation=vi.fn(async(_id:string)=>undefined)
  const bridge={lookupCreation,create,send:ordinary,projects:vi.fn(),creationTurns:vi.fn(),
    read:async()=>({thread:{id:'chat',hostId:'local' as const,cwd:root,status:{type:'idle'}},turns:[{id:'changed',status:'completed',items:[]}]})}
  const effects=new Effects(store,new HealthBoard(),()=>clock)
  const executor=new CodexExecutor(store,effects,{workspaces:[root],dingTalkCli:'none',dingTalkProfile:'none',dedicatedReselection:mode!=='disabled'},
    ()=>{throw Error('unexpected report')},()=>true,()=>false,new AbortController().signal,()=>bridge)
  executor.useCollection({assessment:{guard:()=>true,ownsTurn:async()=>false,excludedTurn:async()=>mode!=='unverified'},
    codexBusinessTurns:async()=>[{by:'operator',id:'changed',text:'请检查天气预报',status:'completed',startedAt:changed,endedAt:changed+1,items:[]}]
  } as unknown as Collection)
  executor['readTurns']=async()=>[]
  if(mode==='shared')store.set(workChats('other'),store.get(workChats(matter))!)
  if(mode!=='busy')clock=at('09:21:00')
  await expect(executor['advance'](t.id)).rejects.toThrow()
  clock=at('09:28:00')
  expect(create).not.toHaveBeenCalled()
  expect(rows()[0]?.state).toBe('pending')
  expect(ordinary).not.toHaveBeenCalled()
  await effects.drain()
})

it.each([undefined,'announce','ask','remind'] as const)('requires a matching live veto receipt at level %s',async level=>{
  const {initiative,workStep,vetoReason,holdStep,STEP_STALE_MS}=await import('../src/app/work-steps.ts')
  if(level){
    store.set(initiative,level)
    const settings=store.settings()
    settings.executor.autonomy!.ceiling=level
    store.saveSettings(settings)
    if(level==='remind'){fact('a',request);await expect(tick()).rejects.toThrow('仅提醒');return}
  }
  fact('a',request)
  await tick()
  const ticket=store.tickets.list()[0]!,op=String(rows()[0]!.id)
  const step=store.get(workStep(ticket.id))!
  expect(step.id).toBe(op)
  const due=Date.parse(step.dueAt)
  expect(vetoReason(store,ticket.id,op,due)).toBeTruthy()
  expect(vetoReason(store,ticket.id,'other',due)).toBeTruthy()
  store.set(workStep(ticket.id),{...step,visibleAt:step.proposedAt})
  expect(vetoReason(store,ticket.id,op,due-1)).toBeTruthy()
  if(level==='ask')expect(vetoReason(store,ticket.id,op,due)).toBeTruthy()
  else expect(vetoReason(store,ticket.id,op,due)).toBeUndefined()
  expect(vetoReason(store,ticket.id,op,clock+STEP_STALE_MS)).toContain('过期')
  holdStep(store,ticket.id,op,'Mate',clock)
  expect(vetoReason(store,ticket.id,op,due)).toBeTruthy()
  expect(rows()[0]?.state).toBe('held')
})

it('preserves matter, original grant and immutable assignment history across restart and confirmed provider handoff',async()=>{
  const {handoff}=await import('../src/app/delivery-commands.ts')
  const {recordReceipt}=await import('../src/core/matter-decisions.ts')
  fact('a',request)
  await tick()
  const ticket=store.tickets.list()[0]!,op=String(rows()[0]!.id),assignment=ticket.assignments[0]!
  const grants=ticket.mandate
  const effects=new Effects(store,new HealthBoard(),()=>clock)
  const codex=new CodexExecutor(store,effects,{workspaces:[root],dingTalkCli:'none',dingTalkProfile:'none'},
    ()=>{throw Error('unexpected report')},()=>true,()=>false,new AbortController().signal,
    ()=>({create:vi.fn(),send:vi.fn(),
      read:vi.fn(),projects:vi.fn(),creationTurns:vi.fn()}))
  expect((await codex.capabilities({provider:'codex',workspace:root})).canResume).toBe(true)
  await effects.drain()
  store.db.exec("UPDATE matter_dispatch SET state='unknown'")
  store.close()
  store=new Store(join(root,'test.db'),undefined,true)
  const fake={provider:'local-test',capabilities:async()=>({canResume:true}),reconcile:async()=> 'unknown' as const}
  const schedule=vi.fn()
  const change=()=>handoff(store,ticket.id,{provider:fake.provider,workspace:root},
    {provider:'codex',capabilities:fake.capabilities,reconcile:async()=>rows()[0]?.state==='stopped'?'stopped':'unknown'},
    fake,{policy:host.policy,authorized:t=>t.mandate.grant?.workspace===root,schedule})
  await expect(change()).rejects.toThrow('尚未确认')
  expect(schedule).not.toHaveBeenCalled()
  store.db.exec("UPDATE matter_dispatch SET state='stopped'")
  const next=await change()
  expect(next.matterId).toBe(matter)
  expect(next.mandate).toEqual(grants)
  expect(next.assignments.map(a=>a.target?.provider)).toEqual(['codex','local-test'])
  expect(next.codexTarget).toBeUndefined()
  expect(recordReceipt(store.db,op,ticket.id,assignment.id,'late','completed')).toBe(false)
  expect(rows().map(r=>r.state)).toEqual(['stopped','pending'])
  await expect(change()).rejects.toThrow()
  expect(schedule).toHaveBeenCalledTimes(1)
  expect(new MatterMemory(store).list()[0]?.sources[0]?.reference).toBe('initial')
  expect(store.db.prepare('pragma foreign_key_check').all()).toEqual([])
})

it('reuses a frozen acceptance result across concurrent requests and restart, never across evidence revisions',async()=>{
  const {acceptanceGate}=await import('../src/app/acceptance.ts')
  const review=vi.fn(async()=>({outcome:'uncertain' as const,checks:[],reason:'缺少可验证结果'}))
  const input={delivery:{ticket:'t',assignment:'a',version:'1'},requests:[],evidence:[],result:'完成'}
  const gate=acceptanceGate(store.db,review)
  await Promise.all([gate(input),gate(input)])
  store.close()
  store=new Store(join(root,'test.db'),undefined,true)
  const recovered=acceptanceGate(store.db,review)
  expect((await recovered(input)).outcome).toBe('uncertain')
  expect(review).toHaveBeenCalledTimes(1)
  await recovered({...input,delivery:{...input.delivery,version:'2'}})
  expect(review).toHaveBeenCalledTimes(2)
})

it('intersects actions and reports permissions, unsupported capabilities and team locks independently',async()=>{
  const {evaluateScope}=await import('../src/core/scope.ts')
  const config=store.settings().executor.autonomy!
  config.rules.push({workspace:root,environment:'local',action:'push',level:'ask'})
  const req:import('../src/core/scope.ts').Request={workspace:root,environment:'local',actions:['dispatch','logs','push','release'],capabilities:['dispatch','logs','release']}
  expect(evaluateScope(config,req)).toMatchObject({level:'remind',steps:[
    {action:'dispatch',level:'announce'},{action:'logs',reason:'未授权'},{action:'push',reason:'执行器缺少受控能力'},{action:'release',reason:'团队规则仅提醒'}]})
  expect(evaluateScope(config,{...req,workspace:root+'/other',actions:['dispatch']}).level).toBe('direct')
  const local:typeof req={...req,actions:['dispatch']}
  expect(evaluateScope(undefined,local).level).toBe('direct')
  expect(evaluateScope({...config,ceiling:'ask',rules:[]},local).level).toBe('ask')
  expect(evaluateScope(undefined,{...local,environment:'production'}).level).toBe('remind')
  expect(evaluateScope(undefined,{...local,capabilities:[]}).level).toBe('remind')
  expect(evaluateScope(undefined,{...local,actions:['push'],capabilities:['push']}).level).toBe('remind')
  expect(evaluateScope(config,{...req,actions:['dispatch']},{allowed:[]}).level).toBe('remind')
  expect(evaluateScope(config,{...req,actions:['dispatch']},{},{dispatch:'ask'}).level).toBe('ask')
})

it.each([true,false])('queues only the latest revision, preserving the in-flight receipt and checking revocation=%s',async revoke=>{
  const {activateSupplement}=await import('../src/app/delivery-commands.ts')
  fact('a',request);await tick()
  const t=store.tickets.list()[0]!
  store.db.exec("UPDATE matter_dispatch SET state='unknown'")
  for(const goal of ['补查','最新计划']){
    store.atomic(()=>new DeliveryCommands(store,host).issue(matter,{kind:'revise',ticketId:t.id,goal,doneWhen:['交付报告']},
      [{...facts.get('a')!,commitment:request}],{workspace:root},'核对当前交付',goal))
  }
  expect(rows().map(r=>r.state)).toEqual(['unknown','cancelled','queued'])
  expect(store.tickets.get(t.id)?.title).toBe(request)
  store.db.exec("UPDATE matter_dispatch SET state='completed',turn='first' WHERE state='unknown'")
  if(revoke)store.saveSettings({})
  store.atomic(()=>activateSupplement(store,t.id,clock))
  expect(rows()[0]).toMatchObject({turn:'first',state:'completed'})
  expect(rows()[2]?.state).toBe(revoke?'held':'pending')
  expect(store.tickets.get(t.id)?.title).toBe(revoke?request:'最新计划')
  expect(store.tickets.get(t.id)?.assignments.length).toBe(revoke?1:2)
})
