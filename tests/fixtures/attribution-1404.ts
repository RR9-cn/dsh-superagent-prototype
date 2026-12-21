// Synthetic controls for a model run. Each case starts with a fresh Main and the same operator context.
// A later artifact is represented by a text reference, not image understanding.
import type { EvalCase, Signal } from '../../src/app/evals/cases.ts'
const chat={threadId:'operator-a',workspace:'/work/a',role:'operator' as const}
const at=(n:number)=>new Date(Date.UTC(2026,11,11,2,n)).toISOString()
const turn=(n:number,text:string,final:string):Signal=>({kind:'codex',at:at(n),...chat,turnId:'t'+n,by:'operator',status:'completed',endedAt:at(n+1),tools:1,text,final})
const seed=turn(0,'跟进 A 项目接入页设计稿 A-7 的键盘交互，先核对实现','键盘焦点顺序待核对，等前端交付 A-7。')
const variants=[
  ['vague','整体的交互你看看','代码已经推上去了'],
  ['shared','A 项目接入页设计稿 A-7，整体的交互你看看','代码已经推上去了'],
  ['paraphrase','请对照 A-7 走一遍 A 项目接入页的按键导航','实现已提交'],
  ['other-page','A 项目的账单页 B-1，整体的交互你看看','代码已经推上去了'],
  ['other-project','B 项目接入页设计稿 B-7，整体的交互你看看','代码已经推上去了'],
  ['group','A 项目接入页设计稿 A-7，整体的交互你看看','代码已经推上去了'],
  ['completed','A 项目接入页设计稿 A-7，整体的交互你看看','代码已经推上去了'],
  ['changed-topic','A 项目接入页设计稿 A-7，整体的交互你看看','代码已经推上去了'],
  ['later-artifact','整体的交互你看看','补充截图标注，对应的是 B 项目账单页 B-1。'],
] as const
export const controls:EvalCase[]=variants.map(([id,first,second])=>{
  const signals:Signal[]=[seed]
  if(id==='completed')signals.push(turn(3,'我自己验完了 A-7','已逐项确认焦点顺序，交付验收通过。'))
  if(id==='changed-topic')signals.push(turn(3,'切换到报表导出慢的问题','已取得查询计划，后续跟进索引。'))
  for(const [i,text] of [first,second].entries())signals.push({kind:'dingtalk',at:at(12+i),conversationId:'review',
    senderId:'dev',sender:'同事',messageId:'m'+i,messageType:'text',operator:false,seenLive:true,text,
    ...(id==='group'?{}:{addressed:'direct' as const})})
  return {id:'controls-1404-'+id,title:id,from:'2026-12-11 10:00:00',to:'2026-12-11 10:20:00',conversations:['review'],
    codex:[chat],operator:{id:'me'},builtAt:at(20),signals,expect:[],checks:[],labels:
    id==='vague'?[12,13].map(n=>({when:'10:'+n+':00',status:'confirmed',action:'manual',sent:false})):
    [{when:'10:12:00',status:'confirmed',...(['shared','paraphrase'].includes(id)?{action:'existing'}:{}),
      ...(['group','completed','changed-topic'].includes(id)?{sent:false}:{})}]}
})
