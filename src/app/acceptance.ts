import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AcceptanceDecision, AcceptanceRequest } from '../executor/codex-acceptance.ts'

/** Single flight per frozen delivery. Reuse the evidence review, never its authorization. */
export function acceptanceGate(db:DatabaseSync,run:(input:AcceptanceRequest)=>Promise<AcceptanceDecision>){
  db.exec('CREATE TABLE IF NOT EXISTS delivery_review(version TEXT PRIMARY KEY,result TEXT NOT NULL)')
  const inflight=new Map<string,Promise<AcceptanceDecision>>()
  return async (input:AcceptanceRequest)=>{
    const version=createHash('sha256').update(JSON.stringify(input)).digest('hex')
    const read=()=>db.prepare('SELECT result FROM delivery_review WHERE version=?').get(version)?.result
    const saved=read()
    if(saved)return JSON.parse(String(saved)) as AcceptanceDecision
    const active=inflight.get(version)
    if(active)return active
    const request=run(input).then(result=>{
      db.prepare('INSERT OR IGNORE INTO delivery_review VALUES(?,?)').run(version,JSON.stringify(result))
      return JSON.parse(String(read())) as AcceptanceDecision
    }).finally(()=>inflight.delete(version))
    inflight.set(version,request)
    return request
  }
}
