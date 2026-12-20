import { Collection } from '../src/app/collection/index.ts'
import { key } from '../src/core/index.ts'
import { CollectionStore, day, minute } from '../src/app/collection/store.ts'
import { DingTalkCollection } from '../src/app/collection/dingtalk.ts'
import { JenkinsCollection } from '../src/app/collection/jenkins.ts'
import { CodexCollection } from '../src/app/collection/codex.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { workList, workDetail } from '../src/app/views/works.ts'
import { Store } from '../src/app/store.ts'
import { MatterMemory } from '../src/app/matter-memory.ts'
import { reconcileOperator, recordActivity, following, observeTurn, returnIndependent, related, operatorCandidates } from '../src/app/matter-return.ts'
import { reminderState } from '../src/app/ticket-reminders.ts'
import { mateSnapshot } from '../src/app/mate.ts'
import type { Ticket } from '../src/core/index.ts'
import type { ThreadTurn } from '../src/executor/codex-thread-log.ts'

let dir:string, store:Store, id:string
const at = (minute:number) => new Date(Date.UTC(2026,11,19,3,minute)).toISOString()
const title = '混剪上传后自动切片卡住'
const request = '排查混剪上传'
const make = (name:string):Ticket => ({
  id:name, title, matterId:id, createdAt:at(0),updatedAt:at(53),decisionId:'decision-'+name,
  executionTarget:'codex',origin:{triggerId:name,triggerIds:[name]},channels:[],inputs:[],undelivered:[],
  mandate:{actor:{source:'dingtalk',id:'requester'},scope:request,strength:'explicit',policyVersion:'1',basis:{via:'addressed',addressed:'mention'}},
  attention:{id:'question-'+name,question:'请提供商户编号'},
  assignments:[{id:'run-'+name,state:'running',createdAt:at(0),report:{state:'waiting',summary:'等待编号',at:at(53)}}]
})
const turn = (minute:number,text:string,final=''):ThreadTurn => ({
  id:'turn-'+minute,by:'operator',startedAt:Date.parse(at(minute)),status:'completed',text,final,items:[]
})
beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),'matter-flow-'))
  store=new Store(join(dir,'test.db'),undefined,true)
  id=new MatterMemory(store).applyFollowup(undefined,{title,progress:request,next:'核实手机型号',action:'wait'},
    [{evidenceId:'seed',source:'DingTalk',group:'chat',reference:'msg',at:at(0),content:request}])!
})
afterEach(()=>{store.close();rmSync(dir,{recursive:true,force:true})})

it('keeps a stable owner and rolls back a duplicate decision or mismatched action',()=>{
  expect(store.tickets.list()).toHaveLength(0)
  const a=make('a'), b=make('b')
  store.tickets.save(a)
  store.tickets.save(a)
  expect(()=>store.atomic(()=>{
    store.tickets.save(b)
    store.tickets.save({...a,id:'other'})
  })).toThrow()
  expect(store.tickets.list()).toHaveLength(1)
  expect(()=>store.db.prepare('INSERT INTO matter_action VALUES(?,?,?,?,?,?)').run('invalid','other','a','run-a','queued',at(0))).toThrow()
  store.tickets.save(b)
  expect(store.tickets.list().map(t=>t.matterId)).toEqual([id,id])
  expect(store.db.prepare('SELECT id FROM matter_action').all()).toHaveLength(2)
  expect(mateSnapshot(store).tickets).toHaveLength(1)
  expect(store.db.prepare('pragma foreign_key_check').all()).toEqual([])
})

it('requires task evidence after the current dispatch, even in the bound thread',()=>{
  const ticket=make('t-mix')
  const yes=turn(57,'继续检查混剪上传卡住的原因')
  for(const text of ['另外一个项目的头像上传有问题，先检查一下','可以先改一下商户列表颜色吗','上传有问题','商户列表颜色']) {
    expect(related(turn(58,text),ticket,request)).toBe(false)
  }
  expect(related(yes,ticket,request)).toBe(true)
  expect(operatorCandidates([{...yes,startedAt:1},yes],'dispatch',Date.parse(at(53)))).toEqual([yes])
})

it('keeps the question while following partial progress, ignores replays and raises renewed blockers',()=>{
  const ticket=make('t-mix')
  store.tickets.save(ticket)
  new MatterMemory(store).syncTicket(ticket)
  expect(reminderState(store,ticket)).toBeDefined()
  const partial=turn(58,'继续检查混剪上传卡住的原因','已定位异常，可以先等商户提供原片')
  observeTurn(store,ticket,'bound',partial)
  expect(following(store,ticket)).toBe(true)
  expect(reminderState(store,ticket)).toBeUndefined()
  expect(mateSnapshot(store).tickets[0]?.stage).toBe('idle')
  const host={store} as Parameters<typeof workList>[0]
  vi.useFakeTimers({toFake:['Date']})
  try {
    vi.setSystemTime(new Date(at(59)))
    const list=workList(host,'active',0,30,'',false,new Set(),'1',true)
    expect(list.items[0]).toMatchObject({group:'waiting',next:partial.final})
    expect(list.activity?.[0]).toMatchObject({text:partial.final,source:'Codex'})
    expect(list.activity?.filter(row=>row.text===request)).toHaveLength(1)
    expect(workDetail(host,id)?.aggregate?.next).toBe(partial.final)
    expect(mateSnapshot(store).tickets[0]?.next).toBe(partial.final)
    recordActivity(store,ticket,Date.parse(at(60)))
    expect(workList(host,'active',0,30,'',false,new Set(),'mine').items[0]).toMatchObject({mine:true})
    expect(mateSnapshot(store).tickets[0]).toMatchObject({mine:true})
    vi.setSystemTime(new Date(at(61)))
    expect(workDetail(host,id)?.aggregate?.mine).toBe(false)
  } finally { vi.useRealTimers() }
  expect(store.tickets.get(ticket.id)?.attention?.question).toBe('请提供商户编号')
  store.close()
  store=new Store(join(dir,'test.db'),undefined,true)
  observeTurn(store,ticket,'bound',partial)
  expect(store.db.prepare('SELECT turn FROM matter_turn').all()).toHaveLength(1)
  observeTurn(store,ticket,'bound',turn(70,'混剪上传原片无法取得','编号成为唯一阻塞'))
  observeTurn(store,ticket,'bound',turn(57,'混剪上传可以先等原片'))
  expect(reminderState(store,ticket)).toBeDefined()
  expect(new MatterMemory(store).list()[0]?.progress).toBe('编号成为唯一阻塞')
  expect(mateSnapshot(store).tickets[0]?.stage).toBe('person')
})

it('requires a verified tool result for an independent test goal and never backfills a ticket',()=>{
  const memory=new MatterMemory(store)
  const goal='运行 `pnpm test`'
  const testId=memory.applyFollowup(undefined,{title:goal,progress:'待验证',next:goal,action:'wait'},
    [{evidenceId:'check',source:'DingTalk',group:'chat',reference:'test',at:at(0),content:goal}])!
  const snapshot=memory.list().find(m=>m.id===testId)!
  const operator=turn(10,goal,'我跑完了')
  returnIndependent(store,snapshot,'bound',operator)
  expect(memory.list().some(m=>m.id===testId)).toBe(true)
  returnIndependent(store,snapshot,'bound',{...operator,items:[
    {type:'CommandExecution',id:'command',command:'pnpm test',status:'completed',exit_code:0,aggregated_output:'Tests passed'}
  ]})
  expect(memory.list(true).find(m=>m.id===testId)?.closed?.reference).toBe(operator.id)
  expect(store.tickets.list()).toEqual([])
})

it('keeps necessary approvals visible and refuses stale edits',()=>{
  const ticket=make('t-permission')
  ticket.attention={id:'approval',question:'是否批准发布？'}
  store.tickets.save(ticket)
  const memory=new MatterMemory(store)
  const revision=Number(store.db.prepare('SELECT max(revision) AS r FROM matter_change WHERE matter=?').get(id)?.r)
  expect(memory.change(id,revision,'supplement','怀疑上传超时','hypothesis')).toBe(true)
  expect(memory.change(id,revision,'pause','','fact')).toBe(false)
  expect(memory.change(id,revision+1,'complete','通过','fact')).toBe(false)
  observeTurn(store,ticket,'bound',turn(58,'混剪上传可以先等原片'))
  expect(following(store,ticket)).toBe(false)
  expect(mateSnapshot(store).tickets[0]?.stage).toBe('person')
})

it('shares one live source cursor through zero, overlapping and ended deliveries, restart and pause',async()=>{
  const {FollowConsumer}=await import('../src/app/follow-consumer.ts')
  const {openWorks,recordAttribution}=await import('../src/app/attribution.ts')
  const now=Date.parse(at(55)), signal=new AbortController().signal
  let denied=''
  const start=()=>{
    const journal=new CollectionStore(store)
    const ding=new DingTalkCollection(journal,{cli:'fake',profile:'corp:me'},vi.fn(),signal,()=>true)
    const collection=new Collection(journal,{dingtalk:ding,codex:new CodexCollection(journal,[],signal),
      jenkins:new JenkinsCollection(journal,undefined,signal)},signal,()=>({state:'unavailable'}))
    const follow=new FollowConsumer(journal,collection,()=>false,t=>t.id!==denied,true,()=>now,true)
    follow.start()
    return {follow,journal,account:ding.account}
  }
  let system=start()
  const work=(target:string)=>openWorks(store,now,true).find(w=>w.id===target)!
  const add=(messageId:string,target?:string)=>{
    const trigger={id:key('dingtalk','chat',messageId),source:'dingtalk',actor:{source:'dingtalk',id:'someone'},human:true,
      at:at(54),text:'混剪结果 '+messageId,threads:[],meta:{conversationId:'chat',messageId,senderId:'someone',threadRootId:messageId,quotedMessageId:'shared'}}
    store.triggers.save(trigger)
    store.triggers.saveDisposition(trigger.id,{fanout:[],at:trigger.at,recordedOnly:true})
    if(target) recordAttribution(store,trigger,{work:work(target),via:'judgment',candidates:[]},trigger.at)
    system.journal.put('dingtalk',system.account,{id:key('chat',messageId),group:'chat',kind:'message',at:Date.parse(trigger.at),
      text:trigger.text,detail:{message:messageId,sender:'someone',quote:'shared'}})
    return trigger.id
  }
  const batch=(target:string)=>system.follow.liveBatch(work(target))
  const confirm=async(target:string,trigger:string)=>{
    await vi.waitFor(()=>expect(batch(target)?.evidence.map(e=>e.id)).toEqual([trigger]))
    const current=batch(target)!
    expect(current.valid()).toBe(true)
    store.atomic(()=>current.confirm({kind:'record',constraints:[],unresolved:[]}))
    expect(current.valid()).toBe(false)
  }
  const change=(action:'pause'|'resume')=>{
    const rev=Number(store.db.prepare('SELECT max(revision) AS rev FROM matter_change WHERE matter=?').get(id)?.rev)
    expect(new MatterMemory(store).change(id,rev,action,'','fact')).toBe(true)
    system.follow.refresh()
  }
  try {
    await confirm(id,add('first',id))
    const binding=store.db.prepare('SELECT * FROM follow_binding').all()
    expect(binding).toMatchObject([{work_id:id,group_id:'chat'}])
    const shared=add('shared',id)
    const tickets=['a','b'].map(name=>({...make(name),origin:{triggerId:shared,triggerIds:[shared]}}))
    tickets.forEach(t=>store.tickets.save(t))
    system.follow.refresh()
    const ambiguous=add('overlap')
    const direct=add('only-b','b')
    await confirm(id,ambiguous)
    expect(batch('a')?.evidence).toEqual([])
    const pending=batch('b')!
    denied='b'
    expect(pending.valid()).toBe(false)
    expect(batch('b')).toBeUndefined()
    expect(system.follow.view().scopes).toEqual([])
    denied=''
    await confirm('b',direct)
    expect(system.follow.stepValid('b',pending.proof)).toBe(true)
    expect(system.follow.stepValid('a',pending.proof)).toBe(false)
    denied='b'
    expect(system.follow.stepValid('b',pending.proof)).toBe(false)
    denied=''
    system.follow.stop()
    store.close()
    store=new Store(join(dir,'test.db'),undefined,true)
    system=start()
    await vi.waitFor(()=>expect(batch('b')?.evidence).toEqual([]))
    tickets.forEach(t=>store.tickets.save({...t,ended:{at:at(55),by:'executor',outcome:'completed'}}))
    system.follow.refresh()
    const cursor = system.follow.view().scopes[0]!.lastSeq
    change('pause')
    const late=add('late')
    expect(batch(id)).toBeUndefined()
    change('resume')
    expect(system.follow.view().scopes[0]!.lastSeq).toBe(cursor)
    await confirm(id,late)
    expect(system.follow.view().scopes).toMatchObject([{work:id,confirmed:4,pending:0}])
    expect(store.db.prepare('SELECT * FROM follow_binding').all()).toEqual(binding)
    expect(store.db.prepare('SELECT work_id FROM follow_batch ORDER BY rowid').all().map(row=>row.work_id)).toEqual([id,id,'b',id])
  } finally {system.follow.stop()}
})

it('keeps record-only matters out of completed, stopped and active until explicitly closed', () => {
  const memory = new MatterMemory(store)
  const host = { store } as Parameters<typeof workList>[0]
  memory.observe('record', { source: 'Codex', group: 'chat', reference: 'decision', at: at(2), content: '手机只看主会话' })
  const note = memory.save({ evidence_id: 'record', title: '移动端', progress: '只看主会话', background: '',
    tracking: 'record', action: 'none', next: '', reason: '用户决定' })
  const list = (filter: string) => workList(host, 'active', 0, 30, '', false, new Set(), filter)
  expect(list('record')).toMatchObject({ record: 1, items: [{ id: note, recordOnly: true }] })
  expect(workDetail(host, note)?.aggregate?.recordOnly).toBe(true)
  for (const filter of ['completed', 'stopped', '1']) expect(list(filter).items.some(m => m.id === note)).toBe(false)
  expect(memory.cleanupBatch(10).some(m => m.id === note)).toBe(false)
  expect(memory.change(note, 1, 'complete', '已确认', 'fact')).toBe(true)
  expect(list('record')).toMatchObject({ record: 0, total: 0 })
  expect(list('completed').items.map(m => m.id)).toEqual([note])
})

it('searches evidence across groups, excludes denied matters and distinguishes closing from stopping',()=>{
  const memory=new MatterMemory(store)
  const host={store} as Parameters<typeof workList>[0]
  const list=(filter:string,q='',today=false,denied=new Set<string>())=>
    workList(host,'active',0,30,q,today,denied,filter,true)
  expect(list('1','钉钉').total).toBe(1)
  expect(list('rest','没有匹配').total).toBe(0)
  expect(list('all','',false,new Set([id]))).toMatchObject({items:[],activity:[],total:0})
  expect(memory.change(id,1,'complete','商户确认已恢复','fact')).toBe(true)
  expect(list('completed','',true)).toMatchObject({today:1,total:1,items:[{id,group:'done'}]})
  expect(list('stopped').total).toBe(0)
})

it('never dispatches a reminder or pending approval on timeout, and refuses release steps',async()=>{
  const {Effects}=await import('../src/app/effects.ts')
  const {HealthBoard}=await import('../src/infra/health.ts')
  const {initiative,workSteps,currentStep,holdStep,STEP_COUNTDOWN_MS}=await import('../src/app/work-steps.ts')
  let now=Date.parse(at(55))
  const effects=new Effects(store,new HealthBoard(),()=>now)
  const ticket=make('candidate')
  store.tickets.save(ticket)
  const note=vi.fn()
  const propose=workSteps({store,effects,engine:{note},authorized:()=>true,paused:()=>false,now:()=>now})
  const proposal={workId:ticket.id,kind:'ticket' as const,title,reason:'收到新证据',evidence:[]}
  try {
    expect(propose({...proposal,id:'release',step:'合并并发布'})).toBe(false)
    for(const level of ['remind','ask'] as const){
      store.set(initiative,level)
      expect(propose({...proposal,id:level,step:'核对上传进度'})).toBe(true)
      now+=STEP_COUNTDOWN_MS+1
      await effects.idle()
      expect(currentStep(store,ticket.id)?.preference).toBe(level)
      expect(note).not.toHaveBeenCalled()
      expect(holdStep(store,ticket.id,level,'Mate')?.state).toBe('held')
    }
  } finally { await effects.drain() }
})

it('unions only owned evidence and deduplicates Codex sessions shared by child tickets',async()=>{
  const {workChats}=await import('../src/app/attribution.ts')
  const {SourceRegistry}=await import('../src/sources/registry.ts')
  const host={store,sources:new SourceRegistry(()=>store.settings())} as Parameters<typeof workList>[0]
  for(const name of ['one','two']){
    store.tickets.save(make(name))
    store.set(workChats(name),[{threadId:'shared',workspace:'/demo',title:'检查下载',at:at(2),by:'judgment'}])
  }
  for(const group of ['private','separate']){
    const messageId='same'
    const trigger=key('dingtalk',group,messageId)
    store.triggers.save({id:trigger,source:'dingtalk',actor:{source:'dingtalk',id:'author'},human:true,at:at(3),
      addressed:'direct',threads:[],text:'[图片] mediaId=SECRET',meta:{conversationId:group,messageId,senderId:'author',threadRootId:messageId}})
    if(group==='private')store.db.prepare('INSERT INTO matter_evidence VALUES(?,?,?,?,?)').run(id,trigger,'1','record',at(3))
  }
  const detail=workDetail(host,id)!
  expect(detail.aggregate?.sources.map(s=>s.group)).toEqual(['chat','private','shared'])
  expect(detail.events.filter(e=>e.kind==='message')).toMatchObject([{direct:true,text:'[图片]',origin:{conversationId:'private'}}])
  expect(JSON.stringify(detail)).not.toMatch(/separate|SECRET/)
})

it('reviews short corrections against nearby attributed messages and follows once in original order',async()=>{
  const {DiscoveryConsumer}=await import('../src/app/discovery-consumer.ts')
  const {FollowConsumer}=await import('../src/app/follow-consumer.ts')
  const {openWorks,attribution}=await import('../src/app/attribution.ts')
  const {receiveDingTalk}=await import('../src/sources/dingtalk.ts')
  const signal=new AbortController().signal
  const journal=new CollectionStore(store)
  const ding=new DingTalkCollection(journal,{cli:'fake',profile:'corp:me'},vi.fn(),signal,()=>true)
  const collection=new Collection(journal,{dingtalk:ding,codex:new CodexCollection(journal,[],signal),
    jenkins:new JenkinsCollection(journal,undefined,signal)},signal,()=>({state:'listening'}))
  let now=Date.parse(at(1))
  const judge=vi.fn(async(input:object)=>({decisions:(input as {messages:{message_id:string}[]}).messages.map(({message_id})=>
    ({kind:'existing' as const,message_id,work_id:id,reason:'同一事项'}))}))
  const discovery=new DiscoveryConsumer(journal,collection,'live',{paused:()=>false,judge,
    receive:event=>receiveDingTalk({scope:{},getTrigger:key=>store.triggers.get(key),getReference:key=>store.triggers.get(key),
      confirmMention:()=>false,receive:trigger=>{
        store.triggers.save(trigger)
        store.triggers.saveDisposition(trigger.id,{fanout:[],at:trigger.at,recordedOnly:true})
        return 'stored'
      }},event)},true,()=>now,{matterEnabled:true})
  const follow=new FollowConsumer(journal,collection,()=>false,()=>true,true,()=>now,true)
  const send=(messageId:string,text:string,senderId='author')=>{
    const event={conversationId:'chat',messageId,senderId,text,at:new Date(now).toISOString(),human:true as const}
    ding.live({conversation_id:'chat',message_id:messageId,sender_open_dingtalk_id:senderId,create_time:now,content:text},'all-group')
    discovery.admit(event,false)
    return event
  }
  const batch=()=>follow.liveBatch(openWorks(store,now,true).find(w=>w.id===id)!)
  const wake=()=>journal.put('dingtalk',ding.account,{id:key('other','wake'),group:'other',kind:'message',at:now,text:'wake',detail:{message:'wake',sender:'someone'}})
  discovery.start()
  follow.start()
  try {
    send('msg','官网 iOS 下载需要调整')
    await vi.waitFor(()=>expect(store.triggers.get(key('dingtalk','chat','msg'))).toBeDefined())
    now+=1000
    send('first','1.1.3')
    now+=1000
    const last=send('second','1.1.13')
    send('unrelated','2.0.7','other')
    send('ack','收到')
    await vi.waitFor(()=>expect(discovery.view().counts).toContainEqual({state:'candidate',count:4}))
    now+=121000
    wake()
    const trigger=(m:string)=>key('dingtalk','chat',m)
    await vi.waitFor(()=>expect(store.get(attribution(trigger('second')))?.workId).toBe(id))
    expect(store.get(attribution(trigger('unrelated')))).toBeUndefined()
    expect(store.get(attribution(trigger('ack')))).toBeUndefined()
    follow.refresh()
    await vi.waitFor(()=>expect(batch()?.evidence.map(e=>e.id)).toEqual([trigger('first'),trigger('second')]))
    const current=batch()!
    store.atomic(()=>current.confirm({kind:'record',constraints:[],unresolved:[]}))
    discovery.admit(last,false)
    follow.refresh()
    await vi.waitFor(()=>expect(batch()?.evidence).toEqual([]))
    expect(judge).toHaveBeenCalledTimes(1)
    expect(store.tickets.list()).toEqual([])
  } finally {follow.stop();discovery.stop()}
})

it('offers all human replies after dispatch without classifying their subject',()=>{
  const dispatch = {...turn(54,'','等待核对'),by:'dsh' as const,endedAt:Date.parse(at(55))}
  const candidates = [turn(56,'好了'),turn(57,'换个话题'),turn(58,'再试一下','已生效'),turn(59,'','补充图片')]
  const turns = [turn(53,'早于派工'),dispatch,turn(55,'派工中'),...candidates,
    {...turn(60,'停止'),status:'aborted' as const}]
  expect(operatorCandidates(turns,dispatch.id,0)).toEqual(candidates)
})

it('does not treat a single scope match as acceptance of sibling work, even after both tickets ended',()=>{
  const first=make('first')
  const second=make('second')
  const done: Ticket = {...first,mandate:{...first.mandate,scope:title},attention:undefined,
    ended:{at:at(80),outcome:'completed',by:'executor'}}
  store.tickets.save(first)
  store.tickets.save(second)
  store.tickets.save(done)
  const memory=new MatterMemory(store)
  const attempt=()=>reconcileOperator(store,done,'thread','verified',{outcome:'pass',reason:'已验证',checks:[],
    reassessment:{kind:'goal_met',evidenceId:'check',quote:'处理成功',next:''}})
  attempt()
  expect(memory.list(true)[0]?.closed).toBeUndefined()
  store.tickets.save({...second,attention:undefined,ended:done.ended})
  attempt()
  expect(memory.list(true)[0]?.closed).toBeUndefined()
})
