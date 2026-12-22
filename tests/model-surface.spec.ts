import { afterEach, expect, it } from 'vitest'
import { builtInParts } from '../src/app/prompts.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let host: Host | undefined
afterEach(async () => { await host?.stop(); host = undefined })

it('restricts Main to reading evidence and committing routes', async () => {
  host = await startRuntime()
  const tools = host.tools.get(host.runtime.masterId)!
  expect([...tools.keys()].sort()).toEqual([
    'changes_list', 'evidence_read', 'matters_search', 'messages_search', 'route_commit',
  ])
  expect(builtInParts()['runtime/dispatch'].text).not.toMatch(/hifox/i)
})

it('keeps delivery acceptance in the matter Worker without a separate model call',async()=>{
 const {readFileSync,readdirSync}=await import('node:fs')
 const files=readdirSync('src',{recursive:true,encoding:'utf8'}).filter(name=>/\.tsx?$/.test(name))
 const callers=(pattern:RegExp)=>files.filter(name=>pattern.test(readFileSync('src/'+name,'utf8')))
 expect(callers(/\.llm\.(stream|complete|generate)\s*\(/)).toEqual([])
 expect(callers(/\.reviewAcceptance\s*\(|\bacceptanceGate\s*\(store/)).toEqual([])
 expect(callers(/orchestrator_decide|submit_message_assessment|submit_matter_plan|new MatterPlanner/)).toEqual([])
})
