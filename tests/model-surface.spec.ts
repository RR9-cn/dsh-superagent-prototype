import { afterEach, expect, it } from 'vitest'
import { builtInParts } from '../src/app/prompts.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let host: Host | undefined
afterEach(async () => { await host?.stop(); host = undefined })

it('exposes orchestration tools on the main Session', async () => {
  host = await startRuntime()
  const tools = host.tools.get(host.runtime.masterId)!
  expect([...tools.keys()]).toEqual(expect.arrayContaining([
    'changes_list','work_commit','matters_search','evidence_read','targets_list','operations_get',
  ]))
  for(const legacy of ['ticket_retry','ticket_note','thread_unsubscribe','route','eval','eval_decide','trigger_requeue','report'])
    expect([...tools.keys()]).not.toContain('orchestrator_'+legacy)
  expect([...tools.keys()]).not.toContain('orchestrator_hifox_agents')
  expect(builtInParts()['runtime/dispatch'].text).not.toMatch(/hifox/i)
})

it('keeps delivery acceptance in Main without a separate model call',async()=>{
 const {readFileSync,readdirSync}=await import('node:fs')
 const files=readdirSync('src',{recursive:true,encoding:'utf8'}).filter(name=>/\.tsx?$/.test(name))
 const callers=(pattern:RegExp)=>files.filter(name=>pattern.test(readFileSync('src/'+name,'utf8')))
 expect(callers(/\.llm\.(stream|complete|generate)\s*\(/)).toEqual([])
 expect(callers(/\.reviewAcceptance\s*\(|\bacceptanceGate\s*\(store/)).toEqual([])
 expect(callers(/orchestrator_decide|submit_message_assessment|submit_matter_plan|new MatterPlanner/)).toEqual([])
})
