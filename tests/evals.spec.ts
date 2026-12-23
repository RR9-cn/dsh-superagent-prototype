import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { dingTalkKind } from '../src/sources/dingtalk.ts'
import { beijingSecond, listCases, type DingTalkSignal, type EvalCase, type Signal } from '../src/app/evals/cases.ts'
import { scoreCase } from '../src/app/evals/score.ts'
import { replayCase, type ReplayHost } from '../src/app/evals/replay.ts'
import { EvalRunner, listRuns, runSummary } from '../src/app/evals/runs.ts'
import { evalApi } from '../src/app/evals/api.ts'

const MINUTE = 60_000
/** 10:56 Beijing time. */
const T0 = Date.parse('2026-12-11T02:56:00.000Z')
const at = (minutes: number) => new Date(T0 + minutes * MINUTE).toISOString()
const second = (minutes: number) => beijingSecond(at(minutes))
let directory: string
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'evals-')) })
afterEach(() => { rmSync(directory, { recursive: true, force: true }) })

const pasted = '重试后，制品上传成功了，生成了 Artifacts_1460629:2。但 Batch 还没发布，部署主机下载制品时返回 403。'
const message = (minutes: number, id: string, text: string, sender = 'zhao'): Signal => ({ kind: 'dingtalk', at: at(minutes), conversationId: 'chat',
  messageId: id, senderId: sender, sender: sender === 'me' ? '你' : '赵工', messageType: 'text', text, operator: sender === 'me', addressed: 'direct', seenLive: true })
const turn = (minutes: number, id: string, text: string, final: string, length = 1): Signal => ({ kind: 'codex', at: at(minutes), threadId: 'chat-1',
  workspace: '/work/relay', role: 'operator', turnId: id, by: 'operator', status: 'completed', endedAt: at(minutes + length), text, final, tools: 2 })
function zhongzhuan(): EvalCase {
  return { id: 'zhongzhuan', title: '中转站', from: '2026-12-11 10:50:00', to: '2026-12-11 11:40:00', conversations: ['chat'],
    codex: [{ threadId: 'chat-1', workspace: '/work/relay', role: 'operator' }], operator: { selfChat: 'self', id: 'me' }, builtAt: '', labels: [], checks: [],
    signals: [
      message(0, 'want', '老孙，我想把公司那个中转站加到流水线里', 'me'),
      turn(10, 't1', '再试试', `重试后，**制品上传成功了**，生成了 \`Artifacts_1460629:2\`。但 Batch 还没发布，部署主机下载制品时返回 \`403\`。`),
      message(12, 'paste', pasted, 'me'),
      message(20, 'open', '放开了'),
      turn(23, 't2', '在试一下', 'Batch 已发布成功，服务正常。'),
    ],
    expect: [
      { when: second(0), then: 'new_work', work: '中转站' },
      { by: second(12), then: 'link_chat', chat: 'chat-1' },
      { when: second(20), then: 'same_work', work: '中转站' },
      { when: second(20), then: 'not_sent' },
      { then: 'no_new_chat' },
      { then: 'work_count', equals: 1 },
      { when: second(12), then: 'confirm', confirm: '要不要提示？' },
    ] }
}

function host(overrides: Partial<ReplayHost> = {}): ReplayHost {
  const settings = SettingsSchema.parse({ sources: { dingtalk: { enabled: true, config: {} } } })
  const sources = new SourceRegistry(() => settings)
  sources.register(dingTalkKind({}, async () => 'gone'))
  return {sandboxRoot:directory,sources,settings,signal:new AbortController().signal,projects:async()=>[],
    transport:async(notice,tools,signal)=>{
      const call=async(name:string,args:object)=>(await tools.find(t=>t.name===name)!.execute(args,signal) as any).result
      if(JSON.parse(notice).delta)return
      const changes=await call('changes_list',{})
      const existing=(await call('matters_search',{})).items[0]
      const matter=existing?.id??'local'
      const event=changes.items[0]
      if(!event)return
      await call('evidence_read',{event:event.id})
      await call('route_commit',{commandId:event.id,reason:'同一目标',expected:{policy:JSON.parse(notice).policy,events:{[event.id]:event.version},matters:existing?{[matter]:existing.revision}:{}},
        changes:[...existing?[]:[{op:'create',local:matter,title:'中转站接入流水线'}],{op:'attach',matter,event:event.id}]})
    },...overrides}
}
it('runs every case in turn, saves each result as it goes, and refuses a second run meanwhile', async () => {
  for (const name of ['specs', 'cases', 'runs']) mkdirSync(join(directory, name), { recursive: true })
  const kase = zhongzhuan()
  const { operator, builtAt, signals, ...spec } = kase
  writeFileSync(join(directory, 'specs', 'zhongzhuan.json'), JSON.stringify(spec))
  writeFileSync(join(directory, 'cases', 'zhongzhuan.json'), JSON.stringify({ operator, builtAt, signals }))
  expect(listCases(directory).map(item => [item.id, item.signals.length])).toEqual([['zhongzhuan', 5]])
  const replay = host()
  const runner = new EvalRunner({ directory, lifetime: new AbortController().signal, version: () => ({ code: 'abc123', prompt: 14, model: 'test/model' }),
    replay: (item, signal) => replayCase({ ...replay, signal }, item) })
  const run = runner.start()
  expect(() => runner.start()).toThrow('already running')
  await vi.waitFor(() => expect(listRuns(directory)[0]?.status).toBe('done'), { timeout: 20_000 })
  const saved = listRuns(directory)[0]!
  expect(saved).toMatchObject({ id: run.id, code: 'abc123', prompt: 14, model: 'test/model', cases: { zhongzhuan: { status: 'done' } } })
  // The expectations are read as labels on two messages and three case checks, and the run is scored message by message.
  const api = evalApi(directory, runner, {} as never)
  const scored = api.run(run.id)!
  expect(scored.cases.zhongzhuan!.score!.messages.filter(message => message.status === 'confirmed').map(message => [message.when, message.fields]))
    .toEqual([[second(0), { action: 'pass', work: 'pass' }], [second(20), { action: 'pass', work: 'pass', sent: 'pass' }]])
  expect(runSummary(scored)).toMatchObject({ messages: { pass: 2, total: 2 }, checks: { pass: 3, fail: 0 }, severe: [], releasable: true })
  // Correcting the set re-scores the saved run as it is read; what the replay did stays as recorded.
  writeFileSync(join(directory, 'specs', 'zhongzhuan.json'), JSON.stringify({ ...spec, expect: [...spec.expect.slice(0, -1), { then: 'work_count',equals:99 }] }))
  expect(api.run(run.id)!.cases.zhongzhuan!.judged.at(-1)).toMatchObject({ expectation: { then: 'work_count',equals:99 }, verdict: 'fail' })
  expect(api.overview().runs[0]).toMatchObject({ checks: { fail: 1 }, releasable: false })
  expect(listRuns(directory)[0]!.cases.zhongzhuan!.judged.map(check => check.expectation.then)).toEqual(['link_chat', 'no_new_chat', 'work_count'])
})

it('replays each case as many times as asked, scores how steady each message is, and edits and confirms labels', async () => {
  for (const name of ['specs', 'cases', 'runs']) mkdirSync(join(directory, name), { recursive: true })
  const { operator, builtAt, signals, ...spec } = zhongzhuan()
  writeFileSync(join(directory, 'specs', 'zhongzhuan.json'), JSON.stringify(spec))
  writeFileSync(join(directory, 'cases', 'zhongzhuan.json'), JSON.stringify({ operator, builtAt, signals }))
  const replay = host()
  const runner = new EvalRunner({ directory, lifetime: new AbortController().signal, version: () => ({ code: 'abc123', prompt: 14, model: 'test/model' }),
    replay: (item, signal) => replayCase({ ...replay, signal }, item) })
  const api = evalApi(directory, runner, {} as never)
  const { id } = api.start(undefined, 2)
  await vi.waitFor(() => expect(listRuns(directory)[0]?.status).toBe('done'), { timeout: 20_000 })
  const saved = listRuns(directory)[0]!
  expect(saved.repeat).toBe(2)
  expect(saved.cases.zhongzhuan!.attempts).toHaveLength(1)
  const scored = api.run(id)!.cases.zhongzhuan!.score!.messages.filter(message => message.status === 'confirmed')
  expect(scored.map(message => message.stability)).toEqual([{ right: 2, of: 2 }, { right: 2, of: 2 }])
  // A label is saved on a message of the case, a draft is confirmed with the rest, and a removed label leaves the message unlabeled.
  expect(api.label('zhongzhuan', '09:00:00', { action: 'none', status: 'confirmed' })).toBeUndefined()
  expect(api.label('zhongzhuan', second(12), { action: 'existing', work: '中转站', status: 'draft' })).toEqual({ saved: true })
  expect(api.case('zhongzhuan')!.case.labels.find(label => label.when === second(12))).toMatchObject({ action: 'existing', status: 'draft' })
  expect(api.confirm('zhongzhuan')).toEqual({ confirmed: 1 })
  expect(api.case('zhongzhuan')!.case.labels.every(label => label.status === 'confirmed')).toBe(true)
  expect(api.case('zhongzhuan')!.case.checks.map(check => check.then)).toEqual(['link_chat', 'no_new_chat', 'work_count'])
  api.label('zhongzhuan', second(12), null)
  expect(api.case('zhongzhuan')!.case.labels.map(label => label.when)).toEqual([second(0), second(20)])
})
it('scores the first chat message on a pre-existing operator matter and detects unsupported merges in the controls',async()=>{
  const {controls}=await import('./fixtures/attribution-1404.ts')
  const observed={calls:1,works:[{kind:'matter' as const,id:'a',title:'接入页',messages:['m0'],chats:['operator-a']}],
    events:[{at:at(12),type:'intake' as const,messageId:'m0',route:'existing',judged:'existing',matterId:'a'}]}
  for(const kase of controls.slice(0,3)){
    const result=scoreCase(kase,observed)
    expect(result.messages[0]!.fields.action).toBe(kase.id.endsWith('vague')?'fail':'pass')
  }
})

it('retains pending inputs and ingests late native finals after transport failure',async()=>{
  const {controls}=await import('./fixtures/attribution-1404.ts')
  const transport=vi.fn(async()=>{throw Error('budget reached')})
  const result=await replayCase(host({transport}),controls[0]!)
  expect(result.error).toContain('budget reached')
  expect(transport).toHaveBeenCalledTimes(1)
  expect(result.calls).toBe(1)
  expect(result.diagnostics?.pending.length).toBeGreaterThan(1)
  expect(result.diagnostics?.finals).toEqual(['t0'])
  expect(result.diagnostics?.missingFinals).toEqual([])
})
it.each(['historical','quoted','unaddressed','wrong-target','authorized','default'])('checks actual replay authority and rolls back failed delivery groups (%s)',async mode=>{
 const {controls}=await import('./fixtures/attribution-1404.ts')
 const kase=controls[0]!
 const d=kase.signals.find((s):s is DingTalkSignal=>s.kind==='dingtalk')!
 const message={...d,seenLive:mode!=='historical',quotedMessageId:mode==='quoted'?'other':undefined,addressed:mode==='unaddressed'?undefined:d.addressed}
 const replay=await replayCase(host({settings:SettingsSchema.parse({executor:{autonomy:{version:1,ceiling:'direct',rules:mode==='default'?[]:[{workspace:'/work/a',action:'dispatch',environment:'local',level:'announce'}]}}}),projects:async()=>[{path:'/work/a',label:'a'}],transport:async(notice,tools,signal)=>{
 const card=JSON.parse(notice)
 if(card.delta){
   const {delta}=card
   const commit=tools.find(t=>t.name==='matter_commit')!
   const changes=delta[0].event?[
     {op:'update',progress:'已收到异常反馈，原因待核实'},
     {op:'open',evidence:[{event:delta[0].event}],targetRef:mode==='wrong-target'?'/other':'/work/a',
       goal:'核实异常发生的环节和原因',doneWhen:['给出可复核的依据和未确认项']},
   ]:[]
   if(changes.length){
     const result=await commit.execute({reason:'independent request',changes},signal) as any
     if(result.state==='rejected')await commit.execute({reason:'record refusal',changes:[{op:'update',blocker:result.reason}]},signal)
   }
   return
 }
 const {policy,events:[e]}=card
 await tools.find(t=>t.name==='route_commit')!.execute({commandId:'request',reason:'independent request',expected:{policy,events:{[e.id]:e.version}},changes:[
 {op:'create',local:'x',title:'task'},{op:'attach',event:e.id,matter:'x'}]},signal)
 } }),{...kase,signals:[message]})
 expect(replay.error).toBe(mode==='wrong-target'?'pending changes: 1':undefined)
 expect(replay.receipts?.[0]).toMatchObject({state:'applied'})
 if(mode==='historical')expect(replay.receipts).toHaveLength(1)
 else expect(replay.receipts?.[1]).toMatchObject({state:mode==='wrong-target'?'rejected':'applied'})
 expect(replay.works).toHaveLength(['authorized','quoted','unaddressed','default'].includes(mode)?2:1)
 expect(replay.events.filter(e=>e.type==='codex_start')).toHaveLength(['authorized','quoted','unaddressed','default'].includes(mode)?1:0)
})

it('replays a wrong ordinary assignment through Worker handback, Main correction and quoted follow-up', async () => {
  const quota = '将门店员工账号名额提高到五十个，以后台上限为准'
  const disable = '请停用离职员工的子账号，确认不能登录'
  const signals = [
    message(0, 'capacity', quota), message(1, 'disable', disable),
    { ...message(2, 'reminder', '这件事今天能办好吗？'), quotedMessageId: 'disable' },
  ]
  const steps: string[] = []
  const result = await replayCase(host({
    transport: async (notice, tools, signal) => {
      const card = JSON.parse(notice)
      const call = (name: string, args: object) => tools.find(t => t.name === name)!.execute(args, signal) as Promise<any>
      if (card.delta) {
        const [entry] = card.delta
        steps.push(entry.kind)
        if (entry.kind === 'attach' && card.fragments[0].content === disable) {
          expect(card.candidates).toEqual([])
          expect(card.goal).toBe(quota)
          const response = await call('matter_commit', {
            reason: '登录状态不属于名额验收',
            changes: [{ op: 'handback', event: entry.event, fragment: entry.fragment }],
          })
          expect(response.state).toBe('applied')
        }
        if (entry.kind === 'correct') {
          expect(card.fragments[0]).toMatchObject({ content: disable, reviewed: '独立验收' })
          if (card.recovery) return
          const duplicate = await call('matter_commit', {
            reason: '重复退回', changes: [{ op: 'handback', event: entry.event, fragment: entry.fragment }],
          })
          expect(duplicate).toMatchObject({ state: 'rejected', reason: expect.stringContaining('already disputed') })
          await call('matter_commit', { reason: '接收改归', changes: [{ op: 'update', progress: '等待停用' }] })
        }
        return
      }
      const { policy, events: [e] } = card
      const [link] = e.links
      const [dispute] = e.disputes
      if (e.replyTo) {
        expect(e.context[0]).toMatchObject({ quoted: true, preview: disable, owners: [{ matter: link.matter }] })
        expect(link.title).toBe(disable)
      }
      if (dispute) expect(dispute.reason).toBe('登录状态不属于名额验收')
      const changes = dispute
        ? [{ op: 'create', local: 'b', title: disable },
          { op: 'correct', event: e.id, matter: 'b', supersedes: dispute.fragment }]
        : [...(link ? [] : [{ op: 'create', local: 'a', title: quota }]),
          { op: 'attach', event: e.id, matter: link?.matter ?? 'a' }]
      const response = await call('route_commit', {
        commandId: e.version, reason: dispute ? '独立验收' : 'fixture',
        expected: { policy, events: { [e.id]: e.version }, matters: link ? { [link.matter]: link.revision } : {} },
        changes,
      })
      expect(response.result.state).toBe('applied')
    },
  }), { ...zhongzhuan(), signals, codex: [], expect: [] })
  // Recording progress cannot erase the rejected second handback. The retry can end naturally.
  expect(result.error).toBeUndefined()
  expect(steps.sort()).toEqual(['attach', 'attach', 'attach', 'correct', 'correct', 'correction'])
  expect(result.works).toHaveLength(2)
  expect(result.works.find(w => w.title === quota)?.messages).toEqual(['capacity'])
  expect(result.works.find(w => w.title === disable)?.messages).toEqual(['disable', 'reminder'])
  expect(result.diagnostics?.tickets).toBe(0)
})

it.each(['accept','stop','failed'] as const)('replays the actual Worker terminal path %s',async mode=>{
  const {controls}=await import('./fixtures/attribution-1404.ts')
  const kase=controls[0]!
  const message=kase.signals.find((s):s is DingTalkSignal=>s.kind==='dingtalk')!
  const at=(seconds:number)=>new Date(Date.parse(message.at)+seconds*1000).toISOString()
  const decisions:any[]=[]
  const replay=await replayCase(host({
    settings:SettingsSchema.parse({executor:{autonomy:{version:1,ceiling:'direct',rules:[]}}}),
    projects:async()=>[{path:'/work/a',label:'a'}],
    transport:async(notice,tools,signal)=>{
      const card=JSON.parse(notice)
      if (!card.delta) {
        const {policy,events:[e]}=card
        await tools.find(t=>t.name==='route_commit')!.execute({commandId:'route',reason:'original',expected:{policy,events:{[e.id]:e.version}},
          changes:[{op:'create',local:'one',title:'核查差异'},{op:'attach',event:e.id,matter:'one'}]},signal)
        return
      }
      const ticket=card.tickets?.[0]
      if(ticket && !ticket.report)return
      const change=ticket?{op:mode==='stop'?'stop':'accept',ticket:ticket.ticket,assignment:ticket.assignment}
        :{op:'open',targetRef:'/work/a',goal:'核查差异',doneWhen:['列出差异'],evidence:[{event:card.delta[0].event}]}
      decisions.push(await tools.find(t=>t.name==='matter_commit')!.execute({reason:'核对差异表',changes:[change]},signal))
    }
  }),{...kase,signals:[{...message,seenLive:true},{kind:'codex',role:'dsh',by:'dsh',workspace:'/work/a',threadId:'chat',turnId:'one',
    at:at(90),endedAt:at(120),tools:1,status:mode==='failed'?'failed':'completed',final:'差异表见附录。\nDSH_QUESTION {"requiresApproval":false,"question":"还要导出吗？"}'}]})
  expect(decisions,JSON.stringify({decisions,works:replay.works,error:replay.error})).toMatchObject([{state:'applied'},{state:mode==='failed'?'rejected':'applied'}])
  const ticket=replay.works.find(w=>w.kind==='ticket')
  if(mode==='failed')expect(ticket?.ended).toBeUndefined()
  else expect(ticket).toMatchObject(mode==='stop'?{ended:'stopped',endedBy:'worker'}:{ended:'completed',endedBy:'executor'})
  expect(replay.works.find(w=>w.kind==='matter')?.ended).toBeUndefined()
})
