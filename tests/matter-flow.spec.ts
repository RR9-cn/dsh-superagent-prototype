import { key } from '../src/core/index.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { workList, workDetail } from '../src/app/views/works.ts'
import { Store } from '../src/app/store.ts'
import { MatterMemory } from '../src/app/matter-memory.ts'
import { recordActivity, following, observeTurn, returnEvidence, operatorCandidates } from '../src/app/matter-return.ts'
import { reminderState } from '../src/app/ticket-reminders.ts'
import { mateSnapshot } from '../src/app/mate.ts'
import type { Ticket } from '../src/core/index.ts'
import type { ThreadTurn } from '../src/executor/codex-thread-log.ts'

let dir:string, store:Store, id:string
const at = (minute:number) => new Date(Date.UTC(2026,11,19,3,minute)).toISOString()
const title = '混剪上传后自动切片卡住'
const request = '排查混剪上传'
const make = (name:string):Ticket => {
  store.db.prepare("INSERT OR IGNORE INTO matter_decision VALUES(?,?,?,'open',?,?)").run('decision-'+name,id,name,JSON.stringify({ticket:name}),at(0))
  return ({
  id:name, title, matterId:id, createdAt:at(0),updatedAt:at(53),decisionId:'decision-'+name,
  executionTarget:'codex',origin:{triggerId:name,triggerIds:[name]},channels:[],inputs:[],undelivered:[],
  brief:{goal:title,request,doneWhen:['复核上传'],evidence:[name]},
  mandate:{grant:{source:name,workspace:dir,version:'1',dedicated:false},actor:{source:'dingtalk',id:'requester'},scope:request,strength:'explicit',policyVersion:'1',basis:{via:'addressed',addressed:'mention'}},
  attention:{id:'question-'+name,question:'请提供商户编号'},
  assignments:[{id:'run-'+name,state:'running',createdAt:at(0),report:{state:'waiting',summary:'等待编号',at:at(53)}}]
})}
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
  // Identical wording and topic changes are both candidates. Only reviewed turns can mutate state.
  for(const text of [request,'另外一个项目的头像上传有问题','上传有问题']){
    const candidate=turn(58,text)
    expect(operatorCandidates([candidate],'dispatch',0)).toEqual([candidate])
    observeTurn(store,ticket,'bound',candidate)
    expect(store.db.prepare('SELECT * FROM matter_turn').all()).toEqual([])
  }
  expect(operatorCandidates([{...yes,startedAt:1},yes],'dispatch',Date.parse(at(53)))).toEqual([yes])
})

it('keeps the question while following partial progress, ignores replays and raises renewed blockers',()=>{
  const ticket=make('t-mix')
  store.tickets.save(ticket)
  expect(reminderState(store,ticket)).toBeDefined()
  const partial=turn(58,'继续检查混剪上传卡住的原因','已定位异常，可以先等商户提供原片')
  observeTurn(store,ticket,'bound',partial,true)
  expect(following(store,ticket)).toBe(false)
  returnEvidence(store,ticket,at(58),partial.final!,partial.final!,'Codex · bound · turn-58',true)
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
  observeTurn(store,ticket,'bound',partial,true)
  expect(store.db.prepare('SELECT turn FROM matter_turn').all()).toHaveLength(1)
  returnEvidence(store,ticket,at(70),'编号成为唯一阻塞','','问题仍有效',false)
  observeTurn(store,ticket,'bound',turn(57,'混剪上传可以先等原片'))
  expect(reminderState(store,ticket)).toBeDefined()
  expect(new MatterMemory(store).list()[0]?.progress).toBe('编号成为唯一阻塞')
  expect(mateSnapshot(store).tickets[0]?.stage).toBe('person')
})

it('keeps necessary approvals visible and refuses stale edits',()=>{
  const ticket=make('t-permission')
  ticket.attention={id:'approval',requiresApproval:true,question:'是否批准发布？'}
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

it('offers all human replies after dispatch without classifying their subject',()=>{
  const dispatch = {...turn(54,'','等待核对'),by:'dsh' as const,endedAt:Date.parse(at(55))}
  const candidates = [turn(56,'好了'),turn(57,'换个话题'),turn(58,'再试一下','已生效'),turn(59,'','补充图片')]
  const turns = [turn(53,'早于派工'),dispatch,turn(55,'派工中'),...candidates,
    {...turn(60,'停止'),status:'aborted' as const}]
  expect(operatorCandidates(turns,dispatch.id,0)).toEqual(candidates)
})

it('does not treat a single scope match as acceptance of sibling work, even after both tickets ended',()=>{
  const first=make('first')
  first.mandate.scope=title
  const second=make('second')
  const done: Ticket = {...first,mandate:{...first.mandate,scope:title},attention:undefined,
    ended:{at:at(80),outcome:'completed',by:'executor'}}
  store.tickets.save(first)
  store.tickets.save(second)
  store.tickets.save(done)
  const memory=new MatterMemory(store)
  expect(memory.list(true)[0]?.closed).toBeUndefined()
  store.tickets.save({...second,attention:undefined,ended:done.ended})
  expect(memory.list(true)[0]?.closed).toBeUndefined()
})
