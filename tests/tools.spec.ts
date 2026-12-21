import {afterEach,beforeEach,it,expect} from 'vitest'
import {startRuntime,type Host} from './fixtures/host.ts'
let h:Host
beforeEach(async()=>{h=await startRuntime()})
afterEach(async()=>{await h.stop()})

it.each(['reply','settings_save','prompts_save','policy_sync','route','eval','eval_decide','trigger_requeue',
  'memory_remember','read','dingtalk_context'])('never exposes %s to the decision session',async name=>{
  const settings=h.runtime.store.settings()
  const prompts=h.runtime.prompts.current()
  await expect(h.runTool(h.runtime.masterId,'orchestrator_'+name,{block:'pause',value:{paused:false}})).rejects.toThrow()
  expect(h.runtime.store.settings()).toEqual(settings)
  expect(h.runtime.prompts.current()).toEqual(prompts)
})
