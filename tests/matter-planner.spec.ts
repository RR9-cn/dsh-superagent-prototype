import {modelInput} from './worker-driver.ts'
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

it.each(['new-result','revoked','unchanged'])('rechecks the queued revision after reconciliation (%s)',async mode=>{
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
  store.db.exec(mode==='new-result'?"UPDATE matter_dispatch SET state='completed',turn='first' WHERE state='unknown'":
    "UPDATE matter_dispatch SET state='stopped' WHERE state='unknown'")
  if(mode==='revoked')store.saveSettings({})
  store.atomic(()=>activateSupplement(store,t.id,clock))
  if(mode==='new-result')expect(rows()[0]).toMatchObject({turn:'first',state:'completed'})
  if(mode==='unchanged')expect(rows()[2]?.state).toBe('pending')
  else expect(rows()[2]).toMatchObject({state:'held',reason:expect.stringContaining(mode==='revoked'?'授权':'相关执行')})
  expect(store.tickets.get(t.id)?.title).toBe(mode==='unchanged'?'最新计划':request)
  expect(store.tickets.get(t.id)?.assignments.length).toBe(mode==='unchanged'?2:1)
})

it.each([
  'supply',
  'revise',
  'soft',
  'before',
  'foreign',
  'foreign-alone',
  'unknown-source',
  'composer',
  'ended',
  'old-final',
  'missing-final',
  'twice',
  'stale-then-fresh',
  'unrelated',
  'lagging',
  'malformed',
  'collect-late',
  'takeover',
  'twice-stale','receipt-first','journal-first','receipt-timeout','subscription','confirm-accept',
])('collects the real in-flight rollout through the journal and executor (%s)', async (mode) => {
  const { mkdirSync, writeFileSync, appendFileSync } = await import('node:fs')
  const { DatabaseSync } = await import('node:sqlite')
  const { randomUUID } = await import('node:crypto')
  const { CollectionStore } = await import('../src/app/collection/store.ts')
  const { CodexCollection } = await import('../src/app/collection/codex.ts')
  const { JenkinsCollection } = await import('../src/app/collection/jenkins.ts')
  const { Collection } = await import('../src/app/collection/index.ts')
  const { codexDesktopCalls, loadVendor } = await import('../src/executor/codex-desktop-client.ts')
  const { builtinCodexBridge } = await import('../src/executor/codex-bridge.ts')
  const { SourceRegistry } = await import('../src/sources/registry.ts')
  const { settingsPolicy } = await import('../src/policy.ts')
  const { Engine } = await import('../src/core/index.ts')
  const home = join(root, 'codex'),
    sessions = join(home, 'sessions', '2026', '12', '22')
  mkdirSync(sessions, { recursive: true })
  writeFileSync(
    join(home, 'auth.json'),
    JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        account_id: 'synthetic',
        id_token: 'fake.' + Buffer.from(JSON.stringify({ sub: 'tester' })).toString('base64url') + '.fake',
      },
    }),
  )
  const controller = new AbortController(),
    signal = controller.signal
  vi.stubEnv('CODEX_HOME', home)
  try {
    const threadId = randomUUID(),
      turnId = randomUUID(),
      executorThreadId = randomUUID()
    const file = join(sessions, 'rollout-test-' + threadId + '.jsonl')
    const db = new DatabaseSync(join(home, 'state_5.sqlite'))
    db.exec(
      'CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT,rollout_path TEXT,title TEXT,updated_at INTEGER,archived INTEGER,source TEXT);CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT)',
    )
    db.prepare("INSERT INTO threads VALUES(?,?,?,'fixture',?,0,'vscode')").run(
      threadId,
      root,
      file,
      Math.floor(Date.now() / 1000),
    )
    db.close()
    const write = (type: string, payload: object) =>
      appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n')
    write('session_meta', { id: threadId, cwd: root, originator: 'Codex Desktop', source: 'vscode' })
    const journal = new CollectionStore(store),
      codex = new CodexCollection(journal, [root], signal, home, true)
    const collection = new Collection(
      journal,
      { codex, jenkins: new JenkinsCollection(journal, undefined, signal) },
      signal,
      () => ({ state: 'unavailable' }),
    )
    store.saveSettings({ executor: { autonomy: { version: 2, ceiling: 'direct', rules: [] } } })
    const scope = new SourceRegistry(() => store.settings()),
      policy = () => settingsPolicy(store.settings(), scope)
    const authorized = (ticket: Ticket) => policy().revalidate(ticket.mandate)
    collection.codexTicketAuthorized = authorized
    const commands = new DeliveryCommands(store, { ...host, policy, now: Date.now })
    const issue = (action: Parameters<typeof commands.issue>[1], id: string) =>
      store.atomic(() =>
        commands.issue(
          matter,
          action,
          [{ id, source: 'test', version: id, text: request, matter, commitment: request }],
          { workspace: root, threadId },
          'reason',
          id,
        ),
      )
    const {MessageAssessmentConsumer}=await import('../src/app/message-assessment.ts')
    const {MainInbox}=await import('../src/app/main-inbox.ts')
    const consumer=new MessageAssessmentConsumer(store,collection,()=>false)
    const wake=vi.fn(async()=>{})
    const inbox=new MainInbox(store,'main',wake,signal,()=> 'policy',()=>false,async()=>[])
    const collecting = ['receipt-first','journal-first','receipt-timeout','subscription','confirm-accept'].includes(mode)
    if(collecting){
      collection.assessment=consumer
      inbox.bind(consumer,commands,{})
      await codex.pull(Date.now())
      await consumer.tick()
    }
    const ticketId = issue({ kind: 'open', goal: request, doneWhen: ['check'] }, 'open').ticket
    let final = '',
      sends = 0
    const answer = (text: string) =>
      write('response_item', {
        type: 'message',
        role: 'assistant',
        phase: 'final_answer',
        id: mode === 'malformed' ? '' : randomUUID(),
        turn_id: turnId,
        content: [{ type: 'output_text', text }],
      })
    class Relay {
      async requestDesktop(operation: string, args: any) {
        if (operation === 'read_thread')
          return {
            executorThreadId,
            result: {
              thread: { id: threadId, hostId: 'local', cwd: root, status: { type: sends && !final ? 'active' : 'idle' } },
              turns: sends
                ? [
                    {
                      id: turnId,
                      status: final ? 'completed' : 'inProgress',
                      items: final ? [{ type: 'agentMessage', phase: 'final_answer', text: final }] : [],
                    },
                  ]
                : [],
            },
          }
        if (operation === 'wait_threads') return { result: { polls: [] } }
        if (operation !== 'send_message_to_thread') throw Error(operation)
        sends++
        if (sends === 1) {
          const turn_trigger = mode === 'composer' ? 'composer' : 'app_tool_send_message_to_thread'
          write('event_msg', { type: 'task_started', turn_trigger, turn_id: turnId })
          write('turn_context', { cwd: root, turn_trigger, turn_id: turnId })
        }
        if (['old-final', 'stale-then-fresh'].includes(mode) && sends === 2) answer('old')
        if (mode === 'twice-stale' && sends === 3) answer('old')
        const source = mode.startsWith('foreign') ? randomUUID() : executorThreadId
        write('response_item', {
          type: 'function_call_output',
          namespace: 'codex_app',
          name: operation,
          id: randomUUID(),
          internal_chat_message_metadata_passthrough: { turn_id: turnId },
          output: `<codex_delegation>\n  <source_thread_id>${source}</source_thread_id>\n  <input>${args.prompt}</input>\n</codex_delegation>`,
        })
        if (mode === 'unrelated')
          write('response_item', {
            type: 'function_call_output',
            namespace: 'codex_app',
            name: operation,
            internal_chat_message_metadata_passthrough: { turn_id: turnId },
            output: `<codex_delegation>\n  <source_thread_id>${randomUUID()}</source_thread_id>\n  <input>different</input>\n</codex_delegation>`,
          })
        if (mode === 'before' && sends === 1) {
          await codex.pull(Date.now())
          expect((await collection.codexBusinessTurns(root, threadId, 0, ticketId))?.[0]?.by).toBe('other')
        }
        return { executorThreadId, result: { threadId, turnId, status: 'accepted' } }
      }
    }
    const vendor = await loadVendor()
    const make = (workspace: string) =>
      builtinCodexBridge(workspace, signal, 45000, undefined, (roots) =>
        codexDesktopCalls(roots, async () => ({ ...vendor, NativeDesktopRelay: Relay })),
      )
    const makeExecutor = (effects = new Effects(store, new HealthBoard(), Date.now)): CodexExecutor => new CodexExecutor(
      store,
      effects,
      { workspaces: [root], dingTalkCli: 'none', dingTalkProfile: 'none', inputQuietMs: 0 },
      () => engine,
      authorized,
      () => false,
      signal,
      make,
    )
    let executor = makeExecutor()
    const engine: InstanceType<typeof Engine> = new Engine({
      repo: store,
      scope,
      policy,
      executor,
      command: () => {
        throw Error('unexpected command')
      },
      outbox: {
        send: () => {
          throw Error('unexpected send')
        },
        status: () => undefined,
        withdraw: () => {},
      },
    })
    executor.useCollection(collection)
    const advance = async () => {
      try {
        await executor['advance'](ticketId)
      } catch (e) {
        if (!(e instanceof Error && e.constructor.name === 'PollAgain')) throw e
      }
    }
    await advance()
    if (mode === 'unknown-source') store.db.exec("UPDATE matter_dispatch SET receipt=json_remove(receipt,'$.delivery.source')")
    if (mode === 'collect-late') {
      issue({ kind: 'supply', ticketId }, 'next')
      await advance()
      expect(sends).toBe(1)
      expect(rows()[1]?.state).toBe('pending')
    }
    await codex.pull(Date.now())
    const history = await collection.codexBusinessTurns(root, threadId, 0, ticketId)
    expect(history?.[0]?.id).toBe(turnId)
    expect(history?.[0]?.by).toBe(mode === 'composer' ? 'operator' : ['foreign', 'foreign-alone', 'unrelated'].includes(mode) ? 'other' : 'dsh')
    const complete = async () => {
      final = ['old-final', 'twice-stale'].includes(mode) ? 'old' : 'new'
      if (mode === 'lagging') {
        await advance()
        expect(rows()[0]?.state).toBe('running')
        expect(store.tickets.get(ticketId)?.assignments.at(-1)?.report).toBeUndefined()
      }
      if (!['old-final', 'twice-stale', 'missing-final'].includes(mode)) answer(final)
      write('event_msg', { type: 'task_complete', turn_id: turnId, last_agent_message: final })
      await codex.pull(Date.now())
      await advance()
    }
    const expectUnconfirmed = async () => {
      await complete()
      await advance()
      expect(sends).toBe(1)
      expect(store.tickets.get(ticketId)?.assignments.at(-1)?.report).toBeUndefined()
      expect(rows()[0]?.state).not.toBe('completed')
      expect(rows()[0]?.reason).toContain('来源不一致')
      expect(rows()[0]?.state).toBe('unknown')
      if (mode === 'foreign') expect(rows()[1]).toMatchObject({ state: 'held', parent_dispatch: rows()[0]?.id })
      const outcome = () => store.db.prepare(`SELECT id,handled,value FROM matter_event
        WHERE value->>'$.operation'=?`).all(rows()[0]!.id!)
      const [fact] = outcome()
      expect(JSON.parse(String(fact?.value)).reason).toContain('请核对原会话')
      store.db.prepare("UPDATE matter_event SET handled='reviewed' WHERE id=?").run(fact!.id!)
      const effects = new Effects(store, new HealthBoard(), Date.now)
      executor = makeExecutor(effects)
      executor.useCollection(collection)
      executor.resume()
      effects.start()
      await effects.idle()
      expect(effects.pending('codex-executor', ticketId)).toBe(false)
      executor.revoke()
      await effects.idle()
      expect(effects.pending('codex-executor', ticketId)).toBe(false)
      await effects.drain()
      expect(outcome()).toEqual([{ ...fact, handled: 'reviewed' }])
      expect(sends).toBe(1)
      expect(rows()[0]?.state).toBe('unknown')
      expect(store.tickets.get(ticketId)?.assignments.at(-1)?.report).toBeUndefined()
      expect(store.db.prepare('SELECT 1 FROM codex_result WHERE ticket=?').get(ticketId)).toBeUndefined()
    }
    if(collecting){
      const sql=store.db
      await consumer.tick()
      expect(rows()[0]?.state).toBe('running')
      expect(JSON.parse(String(rows()[0]?.receipt)).subscription.thread).toBe(threadId)
      final='new'
      answer(final)
      write('event_msg',{type:'task_complete',turn_id:turnId,last_agent_message:final})
      await codex.pull(Date.now())
      if(mode==='journal-first' || mode==='receipt-timeout'){
        await consumer.tick()
        expect(sql.prepare("SELECT status FROM assessment_input WHERE turn_id=?").get(turnId)?.status).toBe('receipt')
        if(mode==='receipt-timeout'){
          const {reconcileCopies}=await import('../src/app/codex-routing.ts')
          const input=sql.prepare('SELECT added FROM assessment_input WHERE turn_id=?').get(turnId)!
          store.atomic(()=>reconcileCopies(sql,Number(input.added)+60_001))
          expect(sql.prepare('SELECT status FROM assessment_input WHERE turn_id=?').get(turnId)?.status).toBe('pending')
          await consumer.tick()
        }
      }
      await advance()
      await consumer.tick()
      expect(sql.prepare("SELECT status,reason FROM assessment_input WHERE turn_id=?").all(turnId)).toMatchObject([{status:'ignore',reason:expect.stringContaining(ticketId)}])
      expect(wake).not.toHaveBeenCalled()
      expect(sql.prepare("SELECT id FROM matter_event WHERE value->>'$.kind'='report'").all()).toHaveLength(1)
      if(mode!=='subscription' && mode!=='confirm-accept')return
      const add=async(text:string)=>{
        const turn_id=randomUUID(),id=randomUUID(),turn_trigger='composer'
        write('event_msg',{type:'task_started',turn_id,turn_trigger})
        write('turn_context',{turn_id,turn_trigger,cwd:root})
        write('response_item',{type:'message',role:'user',id,content:[{text}]})
        write('event_msg',{type:'user_message',turn_id,item_id:id})
        await codex.pull(Date.now())
        await consumer.tick()
        return turn_id
      }
      const repair=await add('请继续修复')
      expect(sql.prepare("SELECT status FROM assessment_input WHERE turn_id=?").get(repair)?.status).toBe('worker')
      const decisions:any[]=[]
      let handback=false
      inbox.workers.send=async (b,n)=>{
        modelInput(inbox,b,n)
        const {delta}=JSON.parse(n)
        const candidate=delta.find((d:any)=>d.kind==='candidate')
        const changes=candidate?[{op:handback?'handback':'confirm',event:candidate.event,fragment:candidate.fragment}]:[]
        decisions.push(await inbox.tools(b.session).find(t=>t.name==='matter_commit')!.execute({
          changes,reason:'核对原文'},signal))
        if(mode==='confirm-accept'){
          const tools=inbox.tools(b.session)
          const commit=tools.find(t=>t.name==='matter_commit')!
          const report=()=>sql.prepare("SELECT handled FROM matter_event WHERE value->>'$.kind'='report'").get()
          expect(report()?.handled).toBeNull()
          const read=await tools.find(t=>t.name==='matter_read')!.execute({},signal,'read') as any
          expect(read.candidates).toEqual([])
          inbox.workers.model(b.session,new Map(),new Set(['read']))
          const assignment=store.tickets.get(ticketId)!.assignments.at(-1)!.id
          decisions.push(await commit.execute({reason:'核对交付',changes:[{op:'accept',ticket:ticketId,assignment}]},signal,'accept'))
          inbox.workers.model(b.session,new Map())
          decisions.push(await commit.execute({reason:'验收后记录',changes:[{op:'update',progress:'已核对'}]},signal,'update'))
          expect(report()?.handled).toBeNull()
        }
        inbox.workers.end(b.session,'completed')
      }
      await inbox.drainWorkers()
      if(mode==='confirm-accept'){
        expect(decisions,JSON.stringify(decisions)).toMatchObject([{state:'applied'},{state:'applied'},{state:'applied'}])
        expect(store.tickets.get(ticketId)?.ended?.outcome).toBe('completed')
        expect(sql.prepare("SELECT id FROM matter_event WHERE handled IS NULL").all()).toEqual([])
        expect(sends).toBe(1)
        return
      }
      expect(decisions).toMatchObject([{state:'applied'}])
      expect(sql.prepare(`SELECT r.value->>'$.target' owner,e.handled FROM assessment_input i
        JOIN assessment_result r ON r.input=i.id AND r.effective=1 JOIN matter_event e ON e.id=r.id WHERE i.turn_id=?`).all(repair))
        .toEqual([{owner:matter,handled:decisions[0].decisionId}])
      expect(wake).not.toHaveBeenCalled()
      expect(store.tickets.list()).toHaveLength(1)
      handback=true
      const next=await add('另一个登录问题')
      await inbox.drainWorkers()
      expect(decisions.at(-1)).toMatchObject({state:'applied'})
      expect(sql.prepare("SELECT status FROM assessment_input WHERE turn_id=?").get(next)?.status).toBe('pending')
      const later=await add('补充登录截图')
      expect(sql.prepare("SELECT status FROM assessment_input WHERE turn_id=?").get(later)?.status).toBe('pending')
      expect(sql.prepare('SELECT * FROM route_dispute').all()).toHaveLength(1)
      expect(sends).toBe(1)
      return
    }
    if (mode === 'foreign-alone') {
      await expectUnconfirmed()
      return
    }
    if (mode === 'unknown-source') {
      await complete()
      expect(store.tickets.get(ticketId)?.assignments.at(-1)?.report).toMatchObject({ state: 'review', summary: 'new' })
      return
    }
    if (mode !== 'collect-late')
      issue(
        mode === 'revise' || mode === 'soft'
          ? { kind: 'revise', ticketId, goal: 'revised', doneWhen: ['new'], stopScope: mode === 'soft' ? 'wholeTask' : undefined }
          : { kind: 'supply', ticketId },
        'next',
      )
    if (mode === 'ended') {
      await complete()
      expect(rows()[1]).toMatchObject({ state: 'held', parent_dispatch: rows()[0]!.id })
      expect(
        store.db.prepare("SELECT value->>'$.operation' op FROM matter_event WHERE value->>'$.kind'='report'").get()?.op,
      ).toBe(rows()[0]!.id)
      return
    }
    if (mode === 'takeover') {
      const turn_id = randomUUID(),
        turn_trigger = 'composer'
      write('event_msg', { type: 'task_started', turn_id, turn_trigger })
      write('turn_context', { turn_id, turn_trigger, cwd: root })
      await codex.pull(Date.now())
    }
    await advance()
    if (['foreign', 'composer', 'unrelated', 'takeover'].includes(mode)) {
      if (mode === 'takeover') expect(executor.operatorActive(ticketId)).toBe(true)
      expect(sends).toBe(1)
      if (mode === 'foreign') await expectUnconfirmed()
      if (mode === 'unrelated') {
        await complete()
        expect(store.tickets.get(ticketId)?.assignments.at(-1)?.report).toMatchObject({ state: 'review', summary: 'new' })
      }
      return
    }
    expect(sends).toBe(2)
    await codex.pull(Date.now())
    await advance()
    expect(rows()[1]).toMatchObject({ state: 'delivered', turn: turnId })
    if (mode === 'soft') expect(rows()[1]?.reason).toBe('已请求停止')
    if (mode === 'revise') expect(store.tickets.get(ticketId)?.brief?.goal).toBe('revised')
    if (mode === 'twice' || mode === 'twice-stale') {
      issue({ kind: 'supply', ticketId }, 'more')
      await advance()
      await codex.pull(Date.now())
      await advance()
      expect(rows()[2]?.state).toBe('delivered')
      expect(sends).toBe(3)
    }
    await complete()
    if (mode === 'malformed') {
      for (const checks of [1, 2]) {
        expect(JSON.parse(String(rows()[1]?.receipt)).replyChecks).toBe(checks)
        expect(store.tickets.get(ticketId)?.assignments.at(-1)?.report).toBeUndefined()
        executor = makeExecutor()
        executor.useCollection(collection)
        await advance()
      }
      const blocked = store.tickets.get(ticketId)?.assignments.at(-1)?.report
      expect(blocked).toMatchObject({ state: 'blocked', summary: expect.stringContaining('无法核实') })
      expect(rows()[0]?.reason).toBe(blocked?.summary)
      expect(store.db.prepare("SELECT 1 FROM matter_event WHERE value->>'$.kind'='report'").get()).toBeDefined()
      expect(store.db.prepare('SELECT 1 FROM codex_result WHERE ticket=?').get(ticketId)).toBeUndefined()
      await advance()
      expect(JSON.parse(String(rows()[1]?.receipt)).replyChecks).toBe(3)
      expect(sends).toBe(2)
      return
    }
    const report = store.tickets.get(ticketId)?.assignments.at(-1)?.report
    if (['old-final', 'twice-stale', 'missing-final'].includes(mode)) expect(report?.state).toBe('blocked')
    else {
      expect(report).toMatchObject({ state: 'review', summary: 'new' })
      expect((await collection.codexBusinessTurns(root, threadId, 0, ticketId))?.[0]?.by).toBe('dsh')
    }
  } finally {
    controller.abort()
    vi.unstubAllEnvs()
  }
})

it.each(['operator','supplement','goal'])('holds a new-thread operation once when %s changes during countdown',async mode=>{
  const {MessageAssessmentConsumer}=await import('../src/app/message-assessment.ts')
  const {workStep}=await import('../src/app/work-steps.ts')
  const {executionCurrent}=await import('../src/core/matter-decisions.ts')
  new MessageAssessmentConsumer(store,{} as Collection,()=>false)
  fact('a',request)
  host.target=async()=>({workspace:root})
  await tick()
  const id=String(rows()[0]!.id),t=store.tickets.list()[0]!
  const step=store.get(workStep(t.id))!
  store.set(workStep(t.id),{...step,visibleAt:step.proposedAt})
  clock=Date.parse(step.dueAt)+1
  vi.spyOn(Date,'now').mockImplementation(()=>clock)
  const input=(n:number,mid:string)=>{
    store.db.prepare(`INSERT INTO assessment_input(id,source,scope,seq,ref,version,conversation,turn_id,added,status,due)
      VALUES(?,'codex','s',?,?,'v',?,'turn',0,'done',0)`).run(String(n),n,String(n),'chat'+n)
    store.db.prepare("INSERT INTO assessment_result VALUES(?,?,'batch',0,'main-v5',?,1,NULL)").run('f'+n,String(n),JSON.stringify({target:mid}))
  }
  input(1,'another')
  expect(executionCurrent(store.db,id)).toBe(true)
  enqueueFact(store.db,matter,'timer',{kind:'timer'},0)
  expect(executionCurrent(store.db,id)).toBe(true)
  if(mode==='operator')input(2,matter)
  if(mode==='supplement')enqueueFact(store.db,matter,'stop',{operatorAction:'supplement',internal:'暂停'},0)
  if(mode==='goal')store.db.prepare("UPDATE matter SET value=json_set(value,'$.background','changed') WHERE id=?").run(matter)
  expect(executionCurrent(store.db,id)).toBe(false)
  const create=vi.fn()
  const executor=new CodexExecutor(store,new Effects(store,new HealthBoard(),()=>clock),
    {workspaces:[root],dingTalkCli:'none',dingTalkProfile:'none'},()=>{throw Error('unexpected')},()=>true,()=>false,
    new AbortController().signal,()=>({create,send:vi.fn(),read:vi.fn(),projects:vi.fn(),creationTurns:vi.fn()}))
  await executor['advance'](t.id)
  await executor['advance'](t.id)
  expect(create).not.toHaveBeenCalled()
  expect(rows()[0]).toMatchObject({state:'held',reason:expect.stringContaining('相关执行')})
  expect(store.db.prepare("SELECT * FROM matter_event WHERE value->>'$.operation'=?").all(id)).toHaveLength(1)
})

it.each(['pending','held','unknown','running'])('labels dispatch only after confirmed receipt (%s)',async state=>{
  const {workDetail}=await import('../src/app/views/works.ts')
  const {SourceRegistry}=await import('../src/sources/registry.ts')
  fact('a',request)
  await tick()
  store.db.prepare('UPDATE matter_dispatch SET state=?,turn=?').run(state,state==='pending'?null:'observed')
  const host={store,sources:new SourceRegistry(()=>store.settings())} as Parameters<typeof workDetail>[0]
  expect(workDetail(host,matter)?.aggregate?.execution[0]?.kind).toBe(state==='running'?'已委托 Codex':'派工请求')
})
