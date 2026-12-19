import { expect, it } from 'vitest'
import { operatorBatch, selectOperatorTurns } from '../src/executor/operator-review.ts'
import { turnVersion } from '../src/app/matter-return.ts'
import type { ThreadTurn } from '../src/executor/codex-thread-log.ts'
import type { AcceptanceDecision } from '../src/executor/codex-acceptance.ts'

function turn(id:string, reply:string, output?:string): ThreadTurn {
  return {id,by:'operator',startedAt:1,status:'completed',text:'再看一下',final:reply,items:output ? [{
    type:'CommandExecution',id:'read',command:'lookup',exit_code:0,status:'completed',aggregated_output:output,
  }] : []}
}
const decision = (ids:string[],evidenceId:string,quote:string):AcceptanceDecision=>({
  relatedTurnIds:ids,outcome:'pass',reason:'已核实',checks:[{requestId:'req',requirement:'核实处理结果',evidenceId,quote}],
})
const select = (turns:ThreadTurn[],answer:AcceptanceDecision) => {
  const batch=operatorBatch(turns)
  return selectOperatorTurns(batch,{...batch.input,requests:[{id:'req',text:'核实退款'}],result:''},answer)
}

it('scopes repeated tool IDs to selected turns and ignores a later unrelated success',()=>{
  const turns=[turn('order','银行已退款','退款已入账'),turn('other','导出成功','报表已生成')]
  expect(select(turns,decision(['order'],'0:read','退款已入账'))?.decision.outcome).toBe('pass')
  expect(select(turns,decision(['order'],'1:read','报表已生成'))?.decision.outcome).toBe('uncertain')
  expect(select(turns,decision([],'1:read','报表已生成'))?.selected).toEqual([])
  expect(select(turns,decision(['unknown'],'1:read','报表已生成'))).toBeUndefined()
  expect(select(turns,decision(['order','order'],'0:read','退款已入账'))).toBeUndefined()
})
it('preserves text-only progress but cannot accept it with a prior check',()=>{
  const turns=[turn('db','数据已订正','订正一条记录'),turn('verify','还要确认生产状态')]
  const result=select(turns,decision(['verify','db'],'0:read','订正一条记录'))
  expect(result?.selected).toEqual(turns)
  expect(result?.decision.outcome).toBe('uncertain')
})
it('advances the cursor over long mixed chats without accepting an incomplete batch',()=>{
  const turns=Array.from({length:15},(_,i)=>turn(String(i),'处理中','退款已入账'))
  const first=operatorBatch(turns)
  expect(first.input.more).toBe(true)
  expect(select(turns,decision(['11'],'11:read','退款已入账'))?.decision.outcome).toBe('uncertain')
  const remaining=operatorBatch(turns,turnVersion(first.turns.at(-1)!))
  expect(remaining.turns).toEqual(turns.slice(12))
  expect(remaining.input.more).toBe(false)
  expect(operatorBatch(turns,turnVersion(turns.at(-1)!)).turns).toEqual([])
})
