import { codexDiscoveryInput } from './collection/codex-turns.ts'
import type { Collection } from './collection/index.ts'
import type { CollectionStore } from './collection/store.ts'
import type { Effects } from './effects.ts'
import { PollAgain } from './effects.ts'
import { key } from '../core/index.ts'
import { MatterMemory, type MatterReview } from './matter-memory.ts'
import { workChats } from './work-keys.ts'

/** Routes committed Codex records into durable per-target deliveries and schedules business follow-up. */
export class CodexConsumer {
  private scopeAvailable=false
  constructor(private journal: CollectionStore, private collection: Collection, private effects: Effects,
    private paused: () => boolean, private authorized: (ticket: import('../core/index.ts').Ticket) => boolean, private consume?: (thread?: string) => Promise<void>, private discovery?: {
      apply: boolean; judge: (input: object) => Promise<MatterReview>
    }, private reviewLinked?: (input:object)=>Promise<MatterReview>) {
    journal.store.db.exec(`
      CREATE TABLE IF NOT EXISTS codex_turn_revision (
        change_seq INTEGER PRIMARY KEY AUTOINCREMENT, access TEXT NOT NULL, workspace TEXT NOT NULL,
        thread TEXT NOT NULL, turn TEXT NOT NULL, revision TEXT NOT NULL, value TEXT NOT NULL,
        UNIQUE(access,workspace,thread,turn,revision)
      );
      CREATE TABLE IF NOT EXISTS codex_subscription (
        id TEXT PRIMARY KEY, target TEXT NOT NULL, workspace TEXT NOT NULL, thread TEXT NOT NULL,
        epoch INTEGER NOT NULL, access TEXT NOT NULL, boundary INTEGER NOT NULL, routed INTEGER NOT NULL,
        active INTEGER NOT NULL, checked INTEGER, reason TEXT
      );
      CREATE TABLE IF NOT EXISTS codex_matter_review (
        id TEXT PRIMARY KEY, subscription TEXT NOT NULL, epoch INTEGER NOT NULL, at INTEGER NOT NULL,
        batch TEXT NOT NULL, decision TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS codex_review (
        id TEXT PRIMARY KEY, subscription TEXT NOT NULL, epoch INTEGER NOT NULL,
        at INTEGER NOT NULL, batch TEXT NOT NULL, selected TEXT NOT NULL, decision TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS codex_delivery (
        subscription TEXT NOT NULL, epoch INTEGER NOT NULL, turn TEXT NOT NULL, revision TEXT NOT NULL,
        state TEXT NOT NULL, at INTEGER NOT NULL, due INTEGER, reason TEXT, principal TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(subscription,epoch,turn,revision)
      );
      CREATE TABLE IF NOT EXISTS codex_delegation_candidate (
        subscription TEXT NOT NULL, epoch INTEGER NOT NULL, relation TEXT NOT NULL,
        child_thread TEXT NOT NULL, child_turn TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL,
        value TEXT NOT NULL, PRIMARY KEY(subscription,epoch,relation)
      );
      CREATE TABLE IF NOT EXISTS codex_discovery (
        access TEXT NOT NULL, workspace TEXT NOT NULL, thread TEXT NOT NULL, turn TEXT NOT NULL,
        revision TEXT, state TEXT NOT NULL, at INTEGER NOT NULL, decision TEXT, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, route TEXT NOT NULL,
        PRIMARY KEY(access,workspace,thread,turn)
      );
      CREATE INDEX IF NOT EXISTS codex_subscription_thread ON codex_subscription(thread,active);
    `)
    effects.handle('codex-consumption', async ({ thread }) => {
      await this.route(thread)
      if (this.consume) await this.consume(thread)
      if (this.consume && this.reviewLinked) await this.followLinked(thread)
      if (this.discovery && this.consume) await this.discover()
      if (thread) {
        const due=this.journal.store.db.prepare("SELECT min(d.due) due FROM codex_delivery d JOIN codex_subscription s ON s.id=d.subscription AND d.epoch=s.epoch WHERE s.active=1 AND s.thread=? AND d.state='candidate' AND d.due>?").get(thread,Date.now())?.due
        if (typeof due==='number') throw new PollAgain('Wait for Codex conversation to settle',Math.max(1000,due-Date.now()))
      }
      if (!thread) throw new PollAgain('Reconcile Codex subscriptions', 120_000)
    }, { limit: () => this.paused() ? 0 : 1 })
    effects.enqueue('codex-consumption', 'scan', {})
  }
  hint(thread: string) {
    this.effects.enqueue('codex-consumption', key(thread), { thread })
  }
  async retryFailed() {
    const access=await this.collection.codexAccess()
    if (!access || this.paused()) return
    const scope=key('codex',access.connection,access.principal,access.generation),db=this.journal.store.db
    this.journal.store.atomic(()=>{
      db.prepare(`UPDATE codex_delivery SET state='candidate',attempts=0,due=?,reason=NULL
        WHERE state='failed' AND EXISTS(SELECT 1 FROM codex_subscription s WHERE s.id=codex_delivery.subscription
          AND s.epoch=codex_delivery.epoch AND s.active=1 AND s.access=?)`).run(Date.now(),scope)
      db.prepare("UPDATE codex_discovery SET state='pending',attempts=0,due=? WHERE state='failed' AND access=?").run(Date.now(),scope)
      this.effects.enqueue('codex-consumption','scan',{})
    })
  }
  private async route(thread?: string) {
    const store = this.journal.store
    const access = await this.collection.codexAccess()
    const scope = access && key('codex',access.connection,access.principal,access.generation)
    this.scopeAvailable=!!scope
    const targets = store.tickets.open().filter(ticket => ticket.executionTarget === 'codex' && this.authorized(ticket)).flatMap(ticket => {
      const row = store.db.prepare('SELECT value FROM codex_ticket_binding WHERE ticket=?').get(ticket.id)
      const binding = row && JSON.parse(String(row.value))
      return binding?.threadId && binding?.turnId ? [{target: ticket.id, workspace: String(binding.workspace),
        thread: String(binding.threadId), boundary: Number(binding.sentAt ?? Date.parse(ticket.createdAt)), binding: String(binding.turnId)}] : []
    })
    if (store.matterMode) for (const matter of new MatterMemory(store).list()) {
      if (matter.dismissed || matter.closed || matter.paused || matter.tracking==='record' || store.tickets.open().some(ticket=>ticket.matterId===matter.id)) continue
      for (const chat of store.get(workChats(matter.id)) ?? []) targets.push({target: matter.id, workspace:chat.workspace,
        thread:chat.threadId, boundary:Date.parse(chat.at), binding:chat.at})
    }
    const active = new Set(targets.map(target => key(target.target,target.workspace,target.thread,target.binding)))
    store.atomic(() => {
      for (const row of store.db.prepare('SELECT id,access FROM codex_subscription WHERE active=1').all())
        if (!scope || row.access !== scope || !active.has(String(row.id))) store.db.prepare('UPDATE codex_subscription SET active=0 WHERE id=?').run(String(row.id))
      if (scope) for (const target of targets) {
        const id = key(target.target,target.workspace,target.thread,target.binding)
        store.db.prepare(`INSERT INTO codex_subscription VALUES(?,?,?,?,1,?,?,0,1,NULL,NULL)
          ON CONFLICT(id) DO UPDATE SET epoch=epoch+1,access=excluded.access,routed=0,active=1,checked=NULL,reason=NULL
          WHERE active=0 OR access<>excluded.access`).run(id,target.target,target.workspace,target.thread,scope,target.boundary)
      }
    })
    if (!access || !scope) return
    const subscriptions = store.db.prepare('SELECT * FROM codex_subscription WHERE active=1 AND (? IS NULL OR thread=?)')
      .all(thread ?? null,thread ?? null)
    const snapshots=new Map<string,Awaited<ReturnType<Collection['readCodexTurns']>>>()
    for (const subscription of subscriptions) {
      try {
        const workspace=String(subscription.workspace),threadId=String(subscription.thread)
        const changed=!!thread || Number(subscription.routed)===0 || await this.collection.codexThreadChanged(access,workspace,threadId,Number(subscription.routed),access.waterline)
        const scopeKey=key(workspace,threadId)
        if(changed&&!snapshots.has(scopeKey)) snapshots.set(scopeKey,await this.collection.readCodexTurns(access,workspace,threadId,access.waterline))
        const turns=changed?snapshots.get(scopeKey)!:[]
        if (this.paused()) return
        const bindingRow=store.db.prepare('SELECT value FROM codex_ticket_binding WHERE ticket=?').get(String(subscription.target))
        const dispatchId=bindingRow?JSON.parse(String(bindingRow.value)).turnId:undefined
        const dispatch=turns.find(turn=>turn.id===dispatchId)
        const boundary=Math.max(Number(subscription.boundary),dispatch?.endedAt??dispatch?.startedAt??0)
        const relations=await this.collection.delegations({workId:String(subscription.target),limit:100})
          .catch(()=>undefined)
        const matches=(relations?.items??[]).filter(link=>link.link==='matched' && !!link.source &&
          link.source.threadId===subscription.thread && link.sourceWork?.id===subscription.target && !!link.target.turnId)
        const fresh = await this.collection.codexAccess()
        if (!fresh || key('codex',fresh.connection,fresh.principal,fresh.generation)!==scope) return
        store.atomic(() => {
          const current = store.db.prepare('SELECT epoch FROM codex_subscription WHERE id=? AND active=1 AND access=?').get(String(subscription.id),scope)
          if (current?.epoch !== subscription.epoch) return
          for (const turn of turns) {
            store.db.prepare('INSERT OR IGNORE INTO codex_turn_revision(access,workspace,thread,turn,revision,value) VALUES(?,?,?,?,?,?)')
              .run(scope,String(subscription.workspace),String(subscription.thread),turn.id,turn.revision,JSON.stringify(turn))
            if ((turn.startedAt ?? 0) <= boundary || turn.origin !== 'operator') continue
            const due = turn.endedAt === undefined ? null : turn.endedAt + 600_000
            const reason = turn.gaps.join(',') || null
            store.db.prepare("UPDATE codex_delivery SET state='superseded' WHERE subscription=? AND epoch=? AND turn=? AND revision<>? AND state IN ('candidate','gap','assessment_pending')")
              .run(String(subscription.id),Number(subscription.epoch),turn.id,turn.revision)
            const receipt=store.db.prepare(`SELECT state,reason FROM codex_delivery WHERE subscription=? AND principal=? AND turn=? AND revision=?
              AND state IN ('adopted','excluded','discoverable') ORDER BY epoch DESC LIMIT 1`)
              .get(String(subscription.id),access.principal,turn.id,turn.revision)
            const assessed=this.collection.assessment?.turnDisposition(scope,threadId,turn.id,String(subscription.target))
            if(assessed&&!reason) store.db.prepare(`UPDATE codex_delivery SET state=?,reason=NULL WHERE subscription=? AND epoch=? AND turn=? AND revision=?
              AND state IN ('candidate','assessment_pending')`).run(assessed,String(subscription.id),Number(subscription.epoch),turn.id,turn.revision)
            store.db.prepare(`INSERT OR IGNORE INTO codex_delivery VALUES(?,?,?,?,?,?,?,?,?,0)`)
              .run(String(subscription.id),Number(subscription.epoch),turn.id,turn.revision,
                receipt?String(receipt.state):reason?'gap':this.collection.assessment?.turnDisposition(scope,threadId,turn.id,String(subscription.target))??'candidate',Date.now(),due,receipt?.reason??reason,access.principal)
          }
          if (relations) {
            store.db.prepare('DELETE FROM codex_delegation_candidate WHERE subscription=? AND epoch=?').run(String(subscription.id),Number(subscription.epoch))
            for (const link of matches) store.db.prepare('INSERT OR IGNORE INTO codex_delegation_candidate VALUES(?,?,?,?,?,?,?,?)')
              .run(String(subscription.id),Number(subscription.epoch),link.id,link.target.threadId,link.target.turnId!,
                link.execution,link.at,JSON.stringify({source:link.source,target:link.target,execution:link.execution,
                  resultReadBySource:link.resultReadBySource,evidence:link.evidence}))
          }
          store.db.prepare('UPDATE codex_subscription SET routed=?,checked=?,reason=NULL WHERE id=? AND epoch=?')
            .run(access.waterline,Date.now(),String(subscription.id),Number(subscription.epoch))
        })
      } catch {
        store.db.prepare('UPDATE codex_subscription SET reason=? WHERE id=? AND epoch=?').run('scope or ledger unavailable',String(subscription.id),Number(subscription.epoch))
      }
    }
  }
  private async followLinked(thread?:string) {
    const store=this.journal.store
    const access=await this.collection.codexAccess()
    if (!access || !this.reviewLinked || this.paused() || !store.matterMode) return
    const scope=key('codex',access.connection,access.principal,access.generation)
    const memory=new MatterMemory(store)
    const subscriptions=store.db.prepare(`SELECT * FROM codex_subscription s WHERE s.active=1 AND s.access=?
      AND (? IS NULL OR s.thread=?) AND NOT EXISTS(SELECT 1 FROM ticket t WHERE t.id=s.target)`).all(scope,thread??null,thread??null)
    for (const sub of subscriptions) {
      const target=String(sub.target),workspace=String(sub.workspace),threadId=String(sub.thread),id=String(sub.id),epoch=Number(sub.epoch)
      const eligible=()=>{
        const matter=memory.list().find(item=>item.id===target && !item.closed && !item.paused)
        if (!matter || store.tickets.open().some(ticket=>ticket.matterId===target) ||
          !store.get(workChats(target))?.some(chat=>chat.threadId===threadId && chat.workspace===workspace &&
            key(target,workspace,threadId,chat.at)===id)) return
        return matter
      }
      const matter=eligible()
      if (!matter) continue
      const pending=store.db.prepare("SELECT turn,revision FROM codex_delivery WHERE subscription=? AND epoch=? AND state='candidate' AND due<=? ORDER BY due LIMIT 12")
        .all(id,epoch,Date.now())
      if (!pending.length) continue
      try {
        const turns=await this.collection.readCodexTurns(access,workspace,threadId,access.waterline)
        if (turns.some(turn=>turn.status==='running'||turn.status==='waiting')) continue
        const candidates=turns.filter(turn=>turn.status==='completed' && !turn.gaps.length &&
          pending.some(row=>row.turn===turn.id && row.revision===turn.revision))
        const evidence=candidates.flatMap(turn=>{
          const input=codexDiscoveryInput(turn)
          return input && turn.endedAt ? [{id:key(id,turn.revision),source:'Codex' as const,group:threadId,
            reference:turn.id,at:new Date(turn.endedAt).toISOString(),content:input.text.slice(0,4000)+'\n'+(turn.final??'').slice(0,4000),
            authorConfidence:input.authorConfidence,contextOnly:true}] : []
        })
        if (!evidence.length) {
          store.atomic(()=>{for(const turn of candidates)store.db.prepare("UPDATE codex_delivery SET state='excluded',reason='unverified input' WHERE subscription=? AND epoch=? AND turn=? AND revision=? AND state='candidate'")
            .run(id,epoch,turn.id,turn.revision)})
          continue
        }
        const {sources,...summary}=matter
        const review=await this.reviewLinked({evidence,items:[{...summary,sources:sources.map(({content:_content,context:_context,...reference})=>reference)}],cleanup:[]})
        const seen=new Set(review.decisions.map(decision=>decision.evidence_id))
        if (seen.size!==evidence.length || review.decisions.length!==evidence.length ||
          evidence.some(source=>!seen.has(source.id)) || review.cleanup?.length) throw new Error('Invalid linked-matter review')
        const fresh=await this.collection.codexAccess()
        if (!fresh || key('codex',fresh.connection,fresh.principal,fresh.generation)!==scope || this.paused()) return
        const current=await this.collection.readCodexTurns(fresh,workspace,threadId,fresh.waterline)
        if (JSON.stringify(turns.map(turn=>turn.revision))!==JSON.stringify(current.map(turn=>turn.revision))) continue
        store.atomic(()=>{
          if (JSON.stringify(eligible())!==JSON.stringify(matter)||!store.db.prepare('SELECT 1 FROM codex_subscription WHERE id=? AND epoch=? AND active=1').get(id,epoch)) return
          const batch=candidates.map(turn=>({id:turn.id,revision:turn.revision}))
          const reviewId=key(id,String(epoch),JSON.stringify(batch))
          if (!store.db.prepare('INSERT OR IGNORE INTO codex_matter_review VALUES(?,?,?,?,?,?)')
            .run(reviewId,id,epoch,Date.now(),JSON.stringify(batch),JSON.stringify(review)).changes) return
          for (const turn of candidates) {
            const source=evidence.find(item=>item.reference===turn.id)
            const decision=review.decisions.find(item=>item.evidence_id===source?.id)
            const adopt=source && decision?.kind==='update' && decision.id===target && !decision.advance_ticket_id &&
              !decision.merge_from_id && !decision.same_as_evidence_id
            if (adopt && decision.kind==='update') {
              memory.observe(source.id,source)
              const {kind:_kind,advance_ticket_id:_advance,same_as_evidence_id:_same,...update}=decision
              memory.save({...update,action:'wait'})
            }
            store.db.prepare("UPDATE codex_delivery SET state=?,reason=? WHERE subscription=? AND epoch=? AND turn=? AND revision=? AND state='candidate'")
              .run(adopt?'adopted':'excluded',adopt?'linked matter review':'unrelated or unsupported closure',id,epoch,turn.id,turn.revision)
          }
        })
      } catch {
        store.db.prepare("UPDATE codex_delivery SET due=?,attempts=attempts+1,state=CASE WHEN attempts>=7 THEN 'failed' ELSE state END,reason='linked matter review unavailable' WHERE subscription=? AND epoch=? AND state='candidate' AND due<=?")
          .run(Date.now()+120_000,id,epoch,Date.now())
      }
    }
  }
  private async discover() {
    const store = this.journal.store
    const access = await this.collection.codexAccess()
    if (!access || !store.matterMode || !this.discovery || this.paused()) return
    const scope = key('codex',access.connection,access.principal,access.generation)
    const cursor = key('codex-discovery',scope)
    const prior = this.journal.cursor<{through:number;enabledAt:number}>(cursor)
    if (prior === undefined) { this.journal.save(cursor,{through:access.waterline,enabledAt:Date.now()}); return }
    let after = prior.through
    while (after < access.waterline) {
      const page = await this.collection.readCodexChangesPage(access,after,access.waterline)
      store.atomic(() => {
        for (const item of page.items) {
          const record = item.record
          if (record.at<prior.enabledAt || record.kind!=='turn-started' || record.detail?.origin!=='operator' || !record.group ||
              typeof record.detail.turn !== 'string') continue
          store.db.prepare(`INSERT OR IGNORE INTO codex_discovery VALUES(?,?,?,?,NULL,'pending',?,NULL,?,0,'unbound')`)
            .run(scope,item.scope,record.group,record.detail.turn,item.added,Date.now())
        }
        this.journal.save(cursor,{...prior,through:page.next})
      })
      after=page.next
    }
    const memory = new MatterMemory(store)
    // A bound turn can enter discovery only after its explicit exclusion from all competing ticket targets.
    store.db.prepare(`INSERT OR IGNORE INTO codex_discovery
      SELECT DISTINCT s.access,s.workspace,s.thread,d.turn,NULL,'pending',d.at,NULL,?,0,'switch'
      FROM codex_delivery d JOIN codex_subscription s ON s.id=d.subscription AND s.epoch=d.epoch
      WHERE s.active=1 AND s.access=? AND d.state='discoverable' AND NOT EXISTS (
        SELECT 1 FROM codex_delivery other JOIN codex_subscription t ON t.id=other.subscription AND t.epoch=other.epoch
        WHERE t.active=1 AND t.thread=s.thread AND other.turn=d.turn AND other.revision=d.revision AND other.state IN ('candidate','adopted'))
      `).run(Date.now(),scope)
    const pending = store.db.prepare("SELECT * FROM codex_discovery WHERE access=? AND state='pending' AND due<=? ORDER BY due,at LIMIT 24").all(scope,Date.now())
    for (const row of pending) {
      if (this.paused()) break
      const workspace=String(row.workspace), thread=String(row.thread), id=String(row.turn)
      const switched=row.route==='switch'
      const bound=store.db.prepare('SELECT 1 FROM codex_subscription WHERE thread=? AND workspace=? AND active=1').get(thread,workspace)
      const finish=(state:string,revision:string|null,decision:unknown) => store.db.prepare(
        "UPDATE codex_discovery SET state=?,revision=?,decision=? WHERE access=? AND workspace=? AND thread=? AND turn=? AND state='pending'")
        .run(state,revision,JSON.stringify(decision),scope,workspace,thread,id)
      const reschedule=(delay:number,reason:string,failed=false)=>{
        const attempts=Number(row.attempts)+(failed?1:0)
        if (attempts>=8) {finish('failed',null,reason);return}
        store.db.prepare("UPDATE codex_discovery SET due=?,attempts=?,decision=? WHERE access=? AND workspace=? AND thread=? AND turn=? AND state='pending'")
          .run(Date.now()+delay,attempts,JSON.stringify(reason),scope,workspace,thread,id)
      }
      try {
      if (bound && !switched) { finish('bound',null,'existing subscription'); continue }
      const turns=await this.collection.readCodexTurns(access,workspace,thread,access.waterline).catch(()=>undefined)
      const turn=turns?.find(turn=>turn.id===id)
      if (turn?.status==='interrupted') {finish('ignored',turn.revision,'interrupted turn');continue}
      if (!turn || turn.status!=='completed' || turn.gaps.length || !turn.endedAt ||
          Date.now()-turn.endedAt<600_000 || turns?.some(item=>item.status==='running'||item.status==='waiting')) {
        reschedule(120_000,'waiting for complete and settled turn')
        continue
      }
      const input=codexDiscoveryInput(turn)
      if (!input) { finish('ignored',turn.revision,'unverified individual input'); continue }
      const evidenceId=key('codex-discovery',scope,thread,id,turn.revision)
      const evidence={id:evidenceId,source:'Codex' as const,group:thread,reference:id,
        at:new Date(turn.endedAt).toISOString(),content:input.text.slice(0,4000)+'\n'+(turn.final??'').slice(0,4000)}
      const relations=await this.collection.delegations({threadId:thread,direction:'incoming',limit:20}).catch(()=>undefined)
      const matched=(relations?.items??[]).filter(link=>link.link==='matched' && link.target.threadId===thread &&
        !!link.sourceWork && !!link.source && link.target.turnId===id)
      const known=new Set(matched.flatMap(link=>link.sourceWork?[link.sourceWork.id]:[]))
      const linked=store.tickets.open().filter(ticket=>known.has(ticket.id)).flatMap(ticket=>ticket.matterId?[ticket.matterId]:[])
      const existingTargets=new Set(store.db.prepare('SELECT target FROM codex_subscription WHERE thread=? AND active=1').all(thread).map(row=>String(row.target)))
      for (const ticket of store.tickets.open()) if (existingTargets.has(ticket.id) && ticket.matterId) existingTargets.add(ticket.matterId)
      const candidates=memory.batch(0).items.filter(item=>!existingTargets.has(item.id)).sort((a,b)=>Number(linked.includes(b.id))-Number(linked.includes(a.id)))
      const version=key(JSON.stringify(memory.batch(0).items))
      const result=await this.discovery.judge({evidence:[{...evidence,authorConfidence:input.authorConfidence,contextOnly:true}],items:candidates,matched_delegations:matched.map(link=>({id:link.id,source:link.source,target:link.target,work:link.sourceWork?.id})),cleanup:[]})
      const decision=result.decisions.length===1 ? result.decisions[0] : undefined
      if (!decision || decision.evidence_id!==evidenceId || result.cleanup?.length) throw new Error('Invalid Codex discovery decision')
      const fresh=await this.collection.codexAccess()
      if (!fresh || key('codex',fresh.connection,fresh.principal,fresh.generation)!==scope || this.paused()) return
      const current=await this.collection.readCodexTurns(fresh,workspace,thread,fresh.waterline).catch(()=>undefined)
      if (JSON.stringify(current?.map(item=>item.revision))!==JSON.stringify(turns?.map(item=>item.revision))) {reschedule(120_000,'turn changed');continue}
      store.atomic(()=>{
        if (key(JSON.stringify(memory.batch(0).items))!==version || !switched && store.db.prepare('SELECT 1 FROM codex_subscription WHERE thread=? AND active=1').get(thread)) {reschedule(120_000,'target changed');return}
        if (decision.kind==='update' && decision.next.trim() && decision.action!=='none' && !decision.merge_from_id &&
            !decision.advance_ticket_id && !decision.same_as_evidence_id &&
            (!decision.id || candidates.some(item=>item.id===decision.id))) {
          if (this.discovery?.apply) {
            memory.observe(evidenceId,evidence)
            const {kind:_kind,advance_ticket_id:_advance,same_as_evidence_id:_same,...update}=decision
            const target=memory.save({...update,action:'wait'})
            const chats=store.get(workChats(target))??[]
            if (!chats.some(chat=>chat.threadId===thread)) store.set(workChats(target),[...chats,{threadId:thread,workspace,by:'operator',at:evidence.at}])
            finish('applied',turn.revision,{decision,target})
          } else finish('candidate',turn.revision,decision)
        } else finish('ignored',turn.revision,decision)
      })
      } catch {
        reschedule(Math.min(3600_000,120_000*2**Number(row.attempts)),'discovery review unavailable',true)
      }
    }
  }
  view() {
    const db = this.journal.store.db
    const stats = db.prepare(`SELECT count(*) subscriptions,count(DISTINCT thread) threads,max(checked) last,
      sum(reason IS NOT NULL) unavailable FROM codex_subscription WHERE active=1`).get()
    const deliveries = db.prepare(`SELECT sum(d.state='candidate') candidates,count(DISTINCT d.turn) turns,
      sum(d.state='gap') gaps,sum(d.state='adopted') adopted,sum(d.state='excluded') excluded,sum(d.state='failed') failed FROM codex_delivery d JOIN codex_subscription s ON s.id=d.subscription AND s.epoch=d.epoch WHERE s.active=1`).get()
    const recent=db.prepare(`SELECT s.target,s.thread,d.turn,d.revision,d.state,d.at,d.due,d.reason FROM codex_delivery d
      JOIN codex_subscription s ON s.id=d.subscription AND s.epoch=d.epoch WHERE s.active=1
      ORDER BY d.at DESC,d.turn LIMIT 30`).all().map(row=>({target:String(row.target),thread:String(row.thread),
        turn:String(row.turn),revision:String(row.revision),state:String(row.state),at:Number(row.at),
        due:row.due===null?undefined:Number(row.due),reason:row.reason===null?undefined:String(row.reason)}))
    const delegations=Number(db.prepare(`SELECT count(*) count FROM codex_delegation_candidate c JOIN codex_subscription s
      ON c.subscription=s.id AND c.epoch=s.epoch WHERE s.active=1`).get()?.count??0)
    const counts=db.prepare("SELECT state,count(*) count FROM codex_discovery GROUP BY state").all()
      .map(row=>({state:String(row.state),count:Number(row.count)}))
    return { available:this.scopeAvailable,threads:Number(stats?.threads??0),recent,delegations,discoveryCounts:counts, discovery: this.discovery ? (this.discovery.apply ? 'live' as const : 'shadow' as const) : 'off' as const, mode: this.consume ? 'live' as const : 'shadow' as const, subscriptions:Number(stats?.subscriptions ?? 0), last:Number(stats?.last ?? 0),
      unavailable:Number(stats?.unavailable ?? 0), candidates:Number(deliveries?.candidates ?? 0),
      turns:Number(deliveries?.turns ?? 0), adopted:Number(deliveries?.adopted??0),excluded:Number(deliveries?.excluded??0),failed:Number(deliveries?.failed??0),gaps:Number(deliveries?.gaps ?? 0) }
  }
}
