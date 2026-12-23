import { delegationDigests } from '../../executor/codex-thread-log.ts'
import { redactSecrets } from '../../infra/text.ts'
import { foldCodexTurns, codexDiscoveryInput } from './codex-turns.ts'
import { key } from '../../core/index.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { DingTalkListenerStatus } from '../../sources/dingtalk-listener.ts'
import type { CodexCollection, CodexScan } from './codex.ts'
import type { DingTalkCollection } from './dingtalk.ts'
import { CollectionPermissionError, JenkinsCredentialsMissing, type JenkinsCollection } from './jenkins.ts'
import { day, minute, type CollectedRecord, type CollectionFilter, type CollectionSource, type CollectionStatus, type CollectionStore, COLLECTION_SOURCES } from './store.ts'
import type { SuperAgentCollection } from './superagent.ts'
import { CollectionRead, type ChangeQuery, type MessageQuery } from './read.ts'
import type { DelegationQuery } from './codex-delegation-read.ts'
import { connectionId, normalize, type NormalizedMessage } from './normalize.ts'

type AssessmentAccess = { connection: string; generation: string; principal: string }
type AssessmentRow = { seq: number; added: number; scope?: string; record?: CollectedRecord }

const intervals = { dingtalk: 5 * minute, codex: 15_000, superagent: 5 * minute, jenkins: 30_000 }
type Mode = 'check' | 'pull'
interface Health { state: CollectionStatus; at?: number; detail?: string }
interface Activity { codex?: CodexScan; check?: Health; pull?: Health; blocked?: boolean; failures?: number; next?: number }

/** Runs independent read-only collectors and serves snapshots for the local panel. */
export class Collection {
  private codexProgress?: CodexScan
  private codexFallback?: Activity
  private reader?: CollectionRead
  private backfill?: Promise<void>
  private timer?: ReturnType<typeof setTimeout>
  private observed = new Map<CollectionSource, number>()
  private running = new Map<CollectionSource, { mode: Mode; job: Promise<void> }>()
  constructor(private journal: CollectionStore, private adapters: {
    dingtalk?: DingTalkCollection; codex: CodexCollection; superagent?: SuperAgentCollection; jenkins: JenkinsCollection
  }, private signal: AbortSignal, private listener: () => DingTalkListenerStatus, private now = Date.now, private enabled = true, private ready = () => true) {}
  private activity(source: CollectionSource, account: string) {
    if (source === 'codex' && this.codexFallback) return this.codexFallback
    return this.journal.cursor<Activity>(JSON.stringify(['activity', source, account])) ?? {}
  }
  private accounts(exposeRecords: boolean): Partial<Record<CollectionSource, string>> {
    if (!this.enabled) return {}
    return Object.fromEntries(COLLECTION_SOURCES.flatMap(source => {
      const adapter = this.adapters[source]
      if (!adapter?.enabled() || (exposeRecords && this.activity(source, adapter.account).blocked)) return []
      return [[source, adapter.account]]
    }))
  }
  private reading() { return this.reader ??= new CollectionRead(this.journal, this.now) }
  async codexAccess() {
    if (!this.ready()) return
    const accounts = this.accounts(true)
    if (accounts.codex === undefined) {
      this.journal.save('codex-business-access',null)
      return
    }
    const identity = await this.adapters.codex.delegationPartition()
    if (!this.ready()) return
    if (!identity?.verified || this.accounts(true).codex !== accounts.codex) {
      this.journal.save('codex-business-access',null)
      return
    }
    const permission=this.reading().observeAccounts(accounts,this.adapters.codex.roots(),'codex')
    const state=key(identity.principal,permission)
    const generation=this.journal.store.atomic(()=>{
      const prior=this.journal.cursor<{state:string;generation:string}>('codex-business-access')
      if (prior?.state===state) return prior.generation
      const next=key(state,randomUUID())
      this.journal.save('codex-business-access',{state,generation:next})
      return next
    })
    return { connection: connectionId('codex', accounts.codex), principal: identity.principal, generation,
      waterline: this.journal.waterline() }
  }
  private async checkCodexAccess(access: { connection: string; principal: string; generation: string }, through?: number) {
    const current = await this.codexAccess()
    if (!current || current.connection !== access.connection || current.principal !== access.principal ||
      current.generation !== access.generation || (through !== undefined && through > current.waterline))
      throw new Error('Codex collection scope unavailable')
    return current
  }
  subscribeCodex(listener: (threadId: string) => void) {
    const records=this.journal.subscribe(hint => {
      if (hint.source === 'codex' && hint.account === this.accounts(true).codex) listener(hint.group)
    })
    const evidence=this.journal.subscribeCodexEvidence(thread=>{
      if (this.accounts(true).codex!==undefined) listener(thread)
    })
    return ()=>{records();evidence()}

  }
  async readCodexChangesPage(access: { connection: string; principal: string; generation: string }, after: number, through: number, limit = 100) {
    await this.checkCodexAccess(access, through)
    if (!Number.isSafeInteger(after) || !Number.isSafeInteger(through) || after < 0 || after > through) throw new Error('Invalid Codex waterline')
    const page = this.journal.codexChanges(this.accounts(true).codex!, access.principal, this.adapters.codex.roots(), after, through, Math.max(1,Math.min(100,limit)))
    return { ...page, items: await this.verifiedRows(page.items, access, through) }
  }
  private async verifiedRows<T extends { scope: string; record: CollectedRecord }>(rows: T[], access: AssessmentAccess, through: number) {
    const requested = new Map<string, { workspace: string; thread: string }>()
    for (const { scope, record } of rows) {
      if (record.group) requested.set(key(scope, record.group), { workspace: scope, thread: record.group })
    }
    const files = await this.adapters.codex.verifiedFiles(requested, access.principal)
    await this.checkCodexAccess(access, through)
    return rows.filter(({ scope, record }) => record.group && record.detail?.rolloutIdentity &&
      files.get(key(scope, record.group)) === record.detail.rolloutIdentity)
  }
  async codexThreadChanged(access:{connection:string;principal:string;generation:string},workspace:string,threadId:string,after:number,through:number) {
    await this.checkCodexAccess(access,through)
    const thread=await this.adapters.codex.verifiedThread(workspace,threadId,access.principal)
    if (!thread) throw new Error('Codex thread unavailable')
    let next=after
    while(next<through){
      const page=this.journal.codexChanges(this.accounts(true).codex!,access.principal,this.adapters.codex.roots(),next,through,100,threadId)
      if(page.items.some(item=>item.scope===workspace&&item.record.detail?.rolloutIdentity===thread.file)) return true
      next=page.next
    }
    return false
  }
  async readCodexTurns(access: { connection: string; principal: string; generation: string }, workspace: string, threadId: string, through: number, affected?:string[]) {
    if (!Number.isSafeInteger(through) || through<0) throw new Error('Invalid Codex waterline')
    await this.checkCodexAccess(access, through)
    const thread = await this.adapters.codex.verifiedThread(workspace, threadId, access.principal)
    if (!thread) throw new Error('Codex thread unavailable')
    const changes = affected ? this.journal.codexTurnChanges(this.accounts(true).codex!,access.principal,this.adapters.codex.roots(),
      workspace,threadId,affected,through).filter(item=>item.record.detail?.rolloutIdentity===thread.file) : []
    let after = 0
    while (!affected && after < through) {
      const page = this.journal.codexChanges(this.accounts(true).codex!, access.principal, this.adapters.codex.roots(), after, through, 100, threadId)
      changes.push(...page.items.filter(item => item.scope === workspace && item.record.detail?.rolloutIdentity === thread.file))
      after = page.next
    }
    await this.checkCodexAccess(access, through)
    if ((await this.adapters.codex.verifiedThread(workspace,threadId,access.principal))?.file!==thread.file) throw new Error('Codex rollout changed')
    return foldCodexTurns(changes)
  }
  async recordedCodexReviews(workspace:string,threadId:string,from:number,to:number) {
    const access=await this.codexAccess()
    if (!access || !await this.adapters.codex.verifiedThread(workspace,threadId,access.principal) ||
      !this.journal.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='codex_review'").get()) return []
    const scope=key('codex',access.connection,access.principal,access.generation)
    return this.journal.store.db.prepare(`SELECT r.* FROM codex_review r JOIN codex_subscription s ON s.id=r.subscription
      WHERE s.workspace=? AND s.thread=? AND s.access=? AND r.epoch=s.epoch AND r.at>=? AND r.at<=? ORDER BY r.at,r.id`)
      .all(workspace,threadId,scope,from,to).map(row=>({id:String(row.id),threadId,at:Number(row.at),
        batch:JSON.parse(String(row.batch)),selected:JSON.parse(String(row.selected)),decision:JSON.parse(String(row.decision))}))
  }
  async codexActivities(from = this.now()-2*day,to = this.now()+1): Promise<import('../../executor/codex-activity.ts').CodexActivity[]> {
    const access = await this.codexAccess()
    if (!access) return []
    const threads = this.journal.codexThreads(this.accounts(true).codex!,access.principal,this.adapters.codex.roots(),from,to)
    const activities: import('../../executor/codex-activity.ts').CodexActivity[] = []
    for (const thread of threads) {
      const turns = await this.readCodexTurns(access,thread.workspace,thread.threadId,access.waterline).catch(()=>undefined)
      const turn = turns?.filter(item => (item.endedAt ?? item.startedAt ?? 0)>=from && (item.startedAt ?? 0)<to).at(-1)
      if (!turn) continue
      const goal = codexDiscoveryInput(turn)?.text.slice(0,260)
      activities.push({threadId:thread.threadId,workspace:thread.workspace,title:goal ?? thread.threadId,turnId:turn.id,
        at:new Date(turn.endedAt ?? turn.startedAt ?? thread.at).toISOString(),goal,progress:turn.final?.slice(0,260),
        state:turn.status==='completed'?'finished':turn.status==='waiting'?'waiting':turn.status==='running'?'running':'unknown'})
    }
    return activities
  }
  codexTicketAuthorized?: (ticket: import('../../core/index.ts').Ticket) => boolean
  private codexBindingAuthorized(ticketId: string,workspace:string,threadId:string) {
    const ticket=this.journal.store.tickets.get(ticketId)
    return !!ticket && !ticket.ended && ticket.executionTarget==='codex' && this.codexTicketAuthorized?.(ticket)===true &&
      !!this.journal.store.db.prepare(`SELECT 1 FROM codex_ticket_binding WHERE ticket=? AND value ->> '$.workspace'=? AND value ->> '$.threadId'=?`).get(ticketId,workspace,threadId)
  }
  // The start may have been journaled before the executor confirmed the dispatch.
  // Only project a tool turn onto its current authorized ticket, never rewrite its origin.
  private verifiedExecution(
    ticket: string,
    workspace: string,
    thread: string,
    turn: string,
    native: import('../../executor/codex-thread-log.ts').ThreadTurn['delegations'],
  ) {
    if (!native?.length || !this.journal.store.matterMode) return false
    const db = this.journal.store.db
    const root = db
      .prepare(
        `SELECT d.id,d.receipt,b.value->>'$.current.prompt' prompt,b.value->>'$.current.creating' creating
      FROM codex_ticket_binding b JOIN matter_dispatch d ON d.ticket=b.ticket
      JOIN ticket t ON t.id=b.ticket AND d.assignment=t.value->>'$.assignments[#-1].id'
      WHERE b.ticket=? AND b.value->>'$.workspace'=? AND b.value->>'$.threadId'=? AND d.turn=?
      AND d.parent_dispatch IS NULL AND d.target->>'$.workspace'=? AND d.target->>'$.provider'='codex'
      AND (d.target->>'$.threadId' IS NULL OR d.target->>'$.threadId'=b.value->>'$.threadId')
      AND ((d.state='running' AND d.id=b.value->>'$.current.id' AND d.assignment=b.value->>'$.current.assignment')
        OR (d.state='completed' AND b.value->>'$.current' IS NULL AND b.value->>'$.turnId'=d.turn))`,
      )
      .get(ticket, workspace, thread, turn, workspace)
    if (!root) return false
    const children = db
      .prepare("SELECT receipt FROM matter_dispatch WHERE parent_dispatch=? AND state='delivered' AND turn=? ORDER BY rowid")
      .all(root.id!, turn)
    return (
      native.length === children.length + 1 &&
      [root, ...children].every((row, i) => {
        const r = JSON.parse(String(row.receipt ?? '{}'))
        const input = native[i]!
        const prompt = i === 0 ? root.prompt : r.prompt
        const digests = typeof prompt === 'string' ? delegationDigests(prompt) : r.inputDigests
        const source = r.source ?? r.delivery?.source
        return (
          input.operation === (i === 0 && (root.creating ?? r.creating) ? 'create_thread' : 'send_message_to_thread') &&
          !!input.source &&
          (!source || source === input.source) &&
          !!digests?.includes(input.input)
        )
      })
    )
  }

  /** Business history uses the collected revision. Tool results are fetched once, only for an authorized bound ticket. */
  async codexBusinessTurns(workspace: string, threadId: string, since = 0, authorizedTicket?: string) {
    const access = await this.codexAccess()
    if (!access) return
    const turns = await this.readCodexTurns(access,workspace,threadId,access.waterline).catch(() => undefined)
    if (!turns) return
    const activeTurn = authorizedTicket && this.journal.store.matterMode
      ? this.journal.store.db.prepare(`SELECT d.turn FROM matter_dispatch d JOIN codex_ticket_binding b
          ON d.ticket=b.ticket AND d.id=b.value->>'$.current.id'
          WHERE d.ticket=? AND d.state='running' AND b.value->>'$.workspace'=? AND b.value->>'$.threadId'=?`)
          .get(authorizedTicket,workspace,threadId)?.turn : undefined
    const selected = turns.filter(turn => turn.id===activeTurn || (turn.startedAt ?? 0) >= since)
    const permitsTicket = () => !authorizedTicket || this.codexBindingAuthorized(authorizedTicket,workspace,threadId)
    if (!permitsTicket()) return
    const native = authorizedTicket ? await this.adapters.codex.evidenceTurns(workspace,threadId,access.principal) : undefined
    if (authorizedTicket && !native) return
    if (native?.some(raw=>raw.startedAt>=since && !selected.some(turn=>turn.id===raw.id))) return
    const current = await this.checkCodexAccess(access)
    const fresh = await this.readCodexTurns(access,workspace,threadId,current.waterline).catch(() => undefined)
    if (!permitsTicket() || !fresh || JSON.stringify(fresh.map(turn => turn.revision)) !== JSON.stringify(turns.map(turn => turn.revision))) return
    return selected.map((turn): import('../../executor/codex-thread-log.ts').ThreadTurn => {
      const raw = native?.find(item => item.id === turn.id)
      const evidence = raw?.evidence ?? []
      const evidenceMatches = JSON.stringify(evidence.map(item => key(JSON.stringify(item))).sort()) === JSON.stringify([...turn.evidence].sort())
      const completed = turn.status === 'completed' && !turn.gaps.length && (!authorizedTicket ||
        raw?.status === 'completed' && redactSecrets(raw.final ?? '') === turn.final && evidenceMatches)
      const items = completed ? evidence.map(item => item.command !== undefined
        ? {type:'CommandExecution',id:item.id,command:item.command,status:item.exitCode===0?'completed':'failed',exitCode:item.exitCode,aggregatedOutput:item.output}
        : {type:'McpToolCall',id:item.id,tool:item.tool,status:'completed',readOnlyHint:true,result:{content:[{type:'text',text:item.output}]}}) : []
      const operator = turn.origin==='operator'||raw?.by==='operator'
      const owned = authorizedTicket && raw?.by==='dsh' && (turn.origin==='tool'||turn.origin==='superagent') &&
        turn.status!=='conflict' && this.verifiedExecution(authorizedTicket,workspace,threadId,turn.id,raw.delegations)
      return {id:turn.id,revision:turn.revision,startedAt:turn.startedAt ?? 0,endedAt:turn.endedAt,
        by:operator?'operator':(owned || turn.origin==='superagent' && turn.id!==activeTurn)?'dsh':'other',
        status:completed?'completed':turn.status==='interrupted'?'aborted':'running',
        text:codexDiscoveryInput(turn)?.text,
        final:completed?turn.final:undefined,items}
    })
  }
  async readCodexEvidence(access: { connection: string; principal: string; generation: string }, workspace: string, threadId: string, turnId: string, revision: string, ticketId?:string) {
    const current = await this.checkCodexAccess(access)
    const turn = (await this.readCodexTurns(access, workspace, threadId, current.waterline)).find(item => item.id === turnId)
    if (!turn || turn.revision !== revision || turn.status !== 'completed') return { reason: 'revision-unavailable' as const }
    if (!ticketId || !this.codexBindingAuthorized(ticketId,workspace,threadId)) return { reason: 'binding-unavailable' as const }
    const native = (await this.adapters.codex.evidenceTurns(workspace, threadId, access.principal))?.find(item => item.id === turnId)
    const latest = await this.checkCodexAccess(access)
    const fresh=(await this.readCodexTurns(access,workspace,threadId,latest.waterline)).find(item=>item.id===turnId)
    if (!this.codexBindingAuthorized(ticketId,workspace,threadId) || fresh?.revision!==revision || !native || native.status !== 'completed' || !turn.final ||
      redactSecrets(native.final ?? '') !== turn.final) return { reason: 'evidence-unavailable' as const }
    const evidence = native.evidence
    if (JSON.stringify(evidence.map(item => key(JSON.stringify(item))).sort()) !== JSON.stringify([...turn.evidence].sort()))
      return { reason: 'evidence-version-mismatch' as const }
    return { evidence }
  }
  dingTalkAccess() {
    if (!this.ready()) return
    const accounts = this.accounts(true)
    const generation = this.reading().observeAccounts(accounts, [], 'dingtalk')
    return accounts.dingtalk === undefined ? undefined : { connection: connectionId('dingtalk', accounts.dingtalk), generation,
      waterline: this.journal.waterline() }
  }
  // An at-me record may precede the all-group copy. Use confirmed chat type from
  // the same account up to this waterline, without changing normalized evidence hashes.
  confirmedDingTalkGroups(access: AssessmentAccess & { source: string; waterline: number }, candidates: string[]) {
    const account = this.accounts(true).dingtalk
    if (!account || access.source !== 'dingtalk' || connectionId('dingtalk', account) !== access.connection)
      return new Set<string>()
    const rows = this.journal.store.db.prepare(`SELECT c.value AS room FROM json_each(?) c WHERE
      (SELECT r.value ->> '$.detail.direct' FROM collection_record r
       WHERE r.source='dingtalk' AND r.account=? AND (r.value ->> '$.group')=c.value
       AND r.seq<=? AND r.value ->> '$.detail.direct' IS NOT NULL ORDER BY r.seq DESC LIMIT 1)=0`)
      .all(JSON.stringify(candidates), account, access.waterline)
    return new Set(rows.map(row => String(row.room)))
  }
  accountFacts(message: NormalizedMessage) {
    return message.ref.source === 'dingtalk' ? this.adapters.dingtalk?.accountFacts(message) ?? message : message
  }
  canReadDingTalkConversation(group: string) {
    return this.accounts(true).dingtalk !== undefined && this.adapters.dingtalk?.permitsConversation(group) === true
  }
  subscribeDingTalk(listener: (group: string) => void) {
    return this.journal.subscribe(hint => {
      if (hint.source === 'dingtalk' && hint.account === this.accounts(true).dingtalk && this.adapters.dingtalk?.permitsConversation(hint.group)) listener(hint.group)
    })
  }
  readDingTalkEvidencePage(access: { connection: string; generation: string }, group: string, after: number, through: number, limit = 100, latestOnly = false) {
    const current = this.dingTalkAccess()
    if (!this.adapters.dingtalk?.permitsConversation(group) || !current || current.connection !== access.connection || current.generation !== access.generation ||
        after > through || through > current.waterline) throw new Error('Collection scope unavailable')
    return this.journal.dingTalkPage(this.accounts(true), group, after, through, Math.max(1, Math.min(100, limit)), latestOnly)
  }
  readDingTalkChangesPage(access: { connection: string; generation: string }, after: number, through: number, limit = 100) {
    const current = this.dingTalkAccess()
    if (!current || current.connection !== access.connection || current.generation !== access.generation ||
        after < 0 || after > through || through > current.waterline) throw new Error('Collection scope unavailable')
    const page = this.journal.dingTalkPage(this.accounts(true), undefined, after, through, Math.max(1, Math.min(100, limit)))
    return { ...page, items: page.items.filter(item => item.record?.group && this.canReadDingTalkConversation(item.record.group)) }
  }
  dingTalkMessageSeq(group:string, message:string) {
    const account = this.accounts(true).dingtalk
    if (!account || !this.canReadDingTalkConversation(group)) return
    return this.journal.store.db.prepare("SELECT seq FROM collection_record WHERE source='dingtalk' AND account=? AND id=? ORDER BY seq DESC LIMIT 1")
      .get(account, key(group,message))?.seq
  }
  readDingTalkLatest(access: { connection: string; generation: string }, group: string, message: string) {
    const current = this.dingTalkAccess()
    if (!current || current.connection !== access.connection || current.generation !== access.generation ||
      !this.canReadDingTalkConversation(group)) return undefined
    return this.journal.latest('dingtalk', this.accounts(true).dingtalk!, key(group, message))
  }
  dingTalkVersionStats(access: { connection:string; generation:string }, from:number) {
    const current=this.dingTalkAccess()
    if (!current || current.connection!==access.connection || current.generation!==access.generation) return {messages:0,versions:0}
    return this.journal.dingTalkVersionStats(this.accounts(true),from).reduce<{messages:number;versions:number}>((total,row)=>{
      if (typeof row.group_id==='string' && this.canReadDingTalkConversation(row.group_id)) {
        total.messages+=Number(row.messages);total.versions+=Number(row.versions)
      }
      return total
    },{messages:0,versions:0})
  }
  dingTalkBacklog(access: { connection: string; generation: string }, group: string, after: number) {
    const current = this.dingTalkAccess()
    if (!this.adapters.dingtalk?.permitsConversation(group) || !current || current.connection !== access.connection ||
      current.generation !== access.generation) throw new Error('Collection scope unavailable')
    return this.journal.dingTalkBacklog(this.accounts(true), group, after)
  }
  requiresPrincipal(source:'dingtalk'|'codex'){
    return this.enabled&&source==='codex'&&this.adapters.codex.delegationsEnabled()
  }
  async assessmentAccess(source: 'dingtalk' | 'codex') {
    const access = source === 'codex' ? await this.codexAccess() : this.dingTalkAccess()
    if (!access) return undefined
    return { source, ...access, principal: 'principal' in access ? String(access.principal) : '' }
  }
  private assessmentMessages(source: 'dingtalk' | 'codex', account: string, rows: AssessmentRow[]): NormalizedMessage[] {
    const messages: NormalizedMessage[] = []
    for (const { record, seq, added, scope } of rows) {
      if (!record) continue
      // Preserve turn events in the public feed. Only their otherwise missing final text is conversation evidence.
      const final = source === 'codex' && record.kind === 'turn-completed' && record.text?.trim()
      if (final && this.journal.hasAssistantBody(account, record, seq)) continue
      const item = normalize({ ...record, kind: final ? 'assistant-message' : record.kind, source, seq, added }, account)
      if (item?.kind !== 'message') continue
      if (source === 'codex') {
        item.workspace = scope
        const detail = record.detail
        // Never rewrite self/sentBy. This narrower evidence is for assessment only.
        if (scope && item.role === 'user' && !item.partial && !item.sentBy && detail?.origin === 'operator' &&
          this.journal.firstOperatorInput(account, scope, record)) item.firstOperatorInput = true
        // Several inputs can share a turn. Never infer their author from the turn alone.
        if (item.role === 'user' && detail?.origin === 'operator' && detail.identityConflict && !detail.conflict &&
          !detail.quoteConflict && !record.work && !item.sentBy) item.attributionUncertain = true
      }
      messages.push(item)
    }
    return messages
  }
  async normalizedChanges(source: 'dingtalk' | 'codex', access: AssessmentAccess, after: number, through: number) {
    const account = this.accounts(true)[source]
    if (!account) throw new Error('Collection scope unavailable')
    const page = source === 'codex' ? await this.readCodexChangesPage(access, after, through) :
      this.readDingTalkChangesPage(access, after, through)
    const changed = new Map<string,{workspace:string;thread:string;turns:Set<string>}>()
    if(source==='codex')for(const row of page.items){
      if(!('scope' in row))continue
      const {scope,record}=row
      if(scope && record.group && typeof record.detail?.turn==='string' && record.kind!=='turn-evidence'){
        const ref=key(scope,record.group)
        const group=changed.get(ref)??{workspace:scope,thread:record.group,turns:new Set<string>()}
        group.turns.add(record.detail.turn)
        changed.set(ref,group)
      }
    }
    return { changed:[...changed.values()], next: 'next' in page ? page.next : page.through, items: this.assessmentMessages(source, account, page.items) }
  }
  async normalizedContext(source: 'dingtalk' | 'codex', access: AssessmentAccess, conversation: string, before: number) {
    const account = this.accounts(true)[source]
    if (!account) return []
    const rows = this.journal.store.db.prepare(`SELECT max(seq) AS seq FROM collection_record WHERE source=? AND account=?
      AND value ->> '$.group'=? AND seq<? AND value ->> '$.kind' IN ('message','user-message','assistant-message','turn-completed')
      GROUP BY id ORDER BY seq DESC LIMIT 60`).all(source, account, conversation, before)
    const messages = await this.normalizedAtMany(source, access, rows.map(row => Number(row.seq)))
    return [...messages.values()].reverse().slice(0, 30)
  }
  async normalizedAtMany(source: 'dingtalk' | 'codex', access: AssessmentAccess, seqs: number[]) {
    const current = await this.assessmentAccess(source)
    const account = this.accounts(true)[source]
    if (!account || !current || current.connection !== access.connection || current.generation !== access.generation ||
      current.principal !== access.principal || seqs.some(seq => !Number.isSafeInteger(seq) || seq <= 0 || seq > current.waterline))
      throw new Error('Collection scope unavailable')
    const rows = this.journal.assessmentRows(source, account, access.principal, this.adapters.codex.roots(), seqs)
    const verified = source === 'codex' ? await this.verifiedRows(rows, access, current.waterline) :
      rows.filter(row => row.record.group && this.canReadDingTalkConversation(row.record.group))
    return new Map(this.assessmentMessages(source, account, verified).map(m => [m.seq, m]))
  }
  async normalizedAt(source: 'dingtalk' | 'codex', access: AssessmentAccess, seq: number) {
    return (await this.normalizedAtMany(source, access, [seq])).get(seq)
  }
  assessment?: import('../message-assessment.ts').MessageAssessmentConsumer
  retryCodexConsumption?: () => Promise<void>
  /** Exact, still-readable dependencies only. Never infer a build from a bare number or a job name. */
  completedDependencies(request:string, waiting:string, since:number) {
    const account=this.accounts(true).jenkins
    if(!account || !this.ready() || !Number.isFinite(since)) return []
    const links=this.adapters.jenkins.linkedBuilds(request,this.now())
    const expected=this.adapters.jenkins.linkedBuilds(waiting,this.now())
    return links.flatMap(({job,build})=>{
      if(!expected.some(x=>x.job===job && x.build===build)) return []
      const record=this.journal.latest('jenkins',account,key(job,String(build)))
      const ended=record?.detail?.ended
      if(record?.detail?.state!=='SUCCESS'||typeof ended!=='number'||ended<since||ended>this.now()) return []
      return [{version:key(account,job,String(build),String(ended),String(record.detail.commit??'')),
        text:JSON.stringify({job,build,state:'SUCCESS',ended})}]
    })
  }
  private linkMessage(message: NormalizedMessage, jenkins: boolean) {
    if (!jenkins || message.ref.source !== 'dingtalk') return message
    const text = message.parts.flatMap(part => part.type === 'text' ? [part.text] : part.type === 'card' && part.preview ? [part.preview] : []).join('\n')
    const builds = this.adapters.jenkins.linkedBuilds(text, this.now())
    return builds.length ? { ...message, builds } : message
  }
  messages(query: MessageQuery) {
    const accounts = this.accounts(true)
    const result = this.reading().messages(accounts, this.adapters.codex.roots(), query)
    return { ...result, items: result.items.map(item => this.linkMessage(item, accounts.jenkins !== undefined)) }
  }
  changes(query: ChangeQuery) {
    const accounts = this.accounts(true)
    const result = this.reading().changes(accounts, this.adapters.codex.roots(), query)
    return { ...result, items: result.items.map(change => ({ ...change, item: this.linkMessage(change.item, accounts.jenkins !== undefined) })) }
  }
  async delegations(query: DelegationQuery) {
    const context = this.accounts(true).codex === undefined ? undefined : await this.adapters.codex.delegationPartition()
    return this.reading().delegations(this.accounts(true), this.adapters.codex.roots(), context, query)
  }
  records(filter: CollectionFilter) {
    const accounts = this.accounts(true)
    const scopes = this.adapters.jenkins.scopes(this.now())
    const records = this.journal.records(accounts, this.adapters.codex.roots(), filter, scopes)
    const scoped = filter.source === 'jenkins' || filter.instance !== undefined || filter.sourceEnvironment !== undefined
    const scopeRevision = scoped ? createHash('sha256').update(JSON.stringify([accounts.jenkins, scopes])).digest('hex') : undefined
    const result = { ...records, ...(scopeRevision && { scopeRevision }) }
    if (accounts.jenkins === undefined) return result
    return { ...result, items: records.items.map(record => {
      if (record.source !== 'dingtalk' || !record.text) return record
      const builds = this.adapters.jenkins.linkedBuilds(record.text, this.now())
      return builds.length ? { ...record, detail: { ...record.detail, builds },
        ...(record.normalized?.kind === 'message' && { normalized: { ...record.normalized, builds } }) } : record
    }) }
  }
  view(source?: CollectionSource, offset = 0) {
    const now = this.now(), roots = this.adapters.codex.roots()
    const enabled = this.accounts(false)
    const allowed = this.accounts(true)
    const sources = COLLECTION_SOURCES.map(name => {
      const account = enabled[name]
      const activity = account === undefined ? {} : this.activity(name, account)
      const history = activity.pull
      const check = activity.check
      const latest = (check?.at ?? 0) >= (history?.at ?? 0) ? check ?? history : history
      const listener = name === 'dingtalk' && account !== undefined ? this.listener().state : undefined
      let state: CollectionStatus = account === undefined ? 'disabled' : latest?.state ?? 'pending'
      if (state !== 'disabled' && account !== undefined && (history?.state === 'attention' || activity.blocked
        || (listener !== undefined && listener !== 'listening' && listener !== 'starting') ||
        (latest?.at !== undefined && now - latest.at > Math.max(3 * intervals[name], 2 * minute)))) state = 'attention'
      const coverage = this.journal.coverage(name, account ?? '', now)
      const counts = allowed[name] !== undefined ? this.journal.counts(name, allowed[name], roots, now - day, name === 'jenkins' ? this.adapters.jenkins.scopes(now) : undefined) : { count: 0, recovered: 0, volume: undefined }
      const stats = name === 'codex' && account !== undefined ? this.codexProgress ?? activity.codex : undefined
      const latestInsert = stats && allowed.codex !== undefined ? this.journal.latestCodexInsert(allowed.codex, roots) : undefined
      return { ...(name === 'jenkins' && account !== undefined && { jenkins: this.adapters.jenkins.instance() }),
        ...(name === 'codex' && allowed.codex !== undefined && this.adapters.codex.delegationsEnabled() && { delegations: true }),
        ...(stats && { codex: { ...stats, ...(latestInsert !== undefined && { latest: latestInsert }) } }), source: name, state, listener, check, history, next: activity.next, busy: this.running.get(name)?.mode,
        ...coverage, ...counts, last: latest?.at, blocked: !!activity.blocked }
    })
    return { now, sources, logs: this.journal.logs(enabled, source, offset, 5) }
  }
  async run(mode: Mode, source?: CollectionSource, manual = true) {
    await Promise.all((source ? [source] : COLLECTION_SOURCES).map(name => this.one(name, mode, manual)))
    if (manual && mode==='pull' && (!source || source==='codex')) await this.retryCodexConsumption?.()
  }
  private async one(source: CollectionSource, mode: Mode, manual: boolean): Promise<void> {
    const adapter = this.adapters[source]
    if (!this.enabled || !adapter?.enabled() || this.signal.aborted) return
    const running = this.running.get(source)
    if (running) {
      await running.job
      if (running.mode !== mode && manual) return this.one(source, mode, manual)
      return
    }
    const job = this.collect(source, adapter.account, mode, manual).catch(error => {
      if (source !== 'codex') throw error
      this.databaseFailure(mode)
    })
    this.running.set(source, { mode, job })
    try { await job } finally {
      this.running.delete(source)
      if (source === 'codex') this.codexProgress = undefined
    }
  }
  private databaseFailure(mode: Mode) {
    if (this.signal.aborted) return
    console.error('Codex collection database unavailable')
    const at = this.now()
    let previous = this.codexFallback
    if (!previous) {
      try { previous = this.activity('codex', this.adapters.codex.account) } catch { previous = {} }
    }
    if (mode === 'pull') this.observed.delete('codex')
    const failures = (previous.failures ?? 0) + 1
    this.codexFallback = { ...previous, [mode]: { at, state: 'attention', detail: 'Collection database unavailable' },
      ...(mode === 'pull' && { failures, next: at + intervals.codex * 2 ** Math.min(5, failures - 1) }) }
  }
  private async collect(source: CollectionSource, account: string, mode: Mode, manual: boolean) {
    const at = this.now(), previous = this.activity(source, account)
    let codex = previous.codex
    let result: Health
    let blocked = previous.blocked ?? false
    let interesting = false
    try {
      const observedAt = this.observed.get(source)
      let detail
      if (source === 'dingtalk') detail = await (mode === 'pull' ? this.adapters.dingtalk!.pull(at) : this.adapters.dingtalk!.check())
      else if (source === 'codex') {
        if (mode === 'check') {
          await this.adapters.codex.check(at)
          detail = 'Codex index is readable'
        } else {
          const scan = await this.adapters.codex.pull(at, current => {
            this.codexProgress = { ...codex, ...current, complete: codex?.complete,
              gaps: codex?.gaps ?? 0, reasons: codex?.reasons ?? [] }
          })
          const complete = !scan.issues && !scan.remaining
          codex = { ...scan, complete: complete ? this.now() : codex?.complete }
          interesting = !!scan.added || scan.files !== previous.codex?.files || scan.workspaces !== previous.codex?.workspaces ||
            scan.gaps !== previous.codex?.gaps
          if (scan.issues) this.journal.cover(source, account, at - intervals.codex, at, 'gap')
          detail = `${scan.added} new Codex records · ${scan.inaccessible} inaccessible · ${scan.issues - scan.inaccessible} invalid · ${scan.remaining} pending`
        }
      } else if (source === 'jenkins') {
        if (mode === 'pull' && previous.blocked) await this.adapters.jenkins.check(true, at)
        detail = await (mode === 'pull' ? this.adapters.jenkins.pull(at, manual) : this.adapters.jenkins.check(false, at))
      } else {
        detail = this.adapters.superagent!.check()
        if (mode === 'pull' && observedAt !== undefined && at - observedAt < 2 * intervals.superagent)
          this.journal.cover(source, account, observedAt, at, 'checked')
      }
      this.signal.throwIfAborted()
      // Connection checks do not lift access holds for historical content.
      if (mode === 'pull') {
        if (source === 'codex' && !codex?.issues && !codex?.remaining && observedAt !== undefined && at - observedAt < 2 * intervals.codex)
          this.journal.cover(source, account, observedAt, at, 'checked')
        blocked = false
        if (source === 'codex' && (codex?.issues || codex?.remaining)) this.observed.delete(source)
        else this.observed.set(source, at)
      }
      result = { at: this.now(), state: 'ready', detail }
      interesting ||= source === 'dingtalk' || (source === 'jenkins' && !detail.startsWith('0 jobs'))
    } catch (error) {
      if (this.signal.aborted || !this.adapters[source]?.enabled()) return
      if (mode === 'pull') this.observed.delete(source)
      if (error instanceof CollectionPermissionError) blocked = true
      const detail = source === 'codex' ? 'Codex index, workspace roots or collection database unavailable'
        : error instanceof Error && error.name === 'Error' ? error.message.split('\n')[0]?.slice(0,300)
        : error instanceof CollectionPermissionError ? error.message : 'Source response could not be read or validated'
      result = { at: this.now(), state: error instanceof JenkinsCredentialsMissing ? 'disabled' : 'attention', detail }
    }
    if (this.signal.aborted || !this.adapters[source]?.enabled()) return
    this.journal.store.atomic(() => {
      if (blocked !== !!previous.blocked) this.reading().invalidatePermissions(source)
      const failures = mode === 'check' ? previous.failures ?? 0 : result.state === 'ready' ? 0 : (previous.failures ?? 0) + 1
      const next = mode === 'check' ? previous.next : at + Math.min(15 * minute, intervals[source] * Math.max(1, 2 ** Math.min(failures - 1, 5)))
      this.journal.save(JSON.stringify(['activity', source, account]), { ...previous, codex, [mode]: result, blocked, failures, next })
      if (manual || interesting || previous[mode]?.state !== result.state ||
        (result.state === 'attention' && previous[mode]?.detail !== result.detail))
        this.journal.log(source, account, result.state === 'ready' ? mode : 'gap', result.detail ?? '', result.at)
    })
    if (source === 'codex') this.codexFallback = undefined
  }
  start() {
    if (!this.enabled || this.timer) return
    let startup = true
    const tick = () => {
      if (this.signal.aborted) return
      for (const source of COLLECTION_SOURCES) {
        const adapter = this.adapters[source]
        if (!adapter?.enabled() || this.running.has(source)) continue
        try {
          if ((startup && source === 'codex') || (this.activity(source, adapter.account).next ?? 0) <= this.now())
            void this.one(source, 'pull', false).catch(() => {})
        } catch (error) {
          if (source !== 'codex') throw error
          this.databaseFailure('pull')
        }
      }
      if (!this.backfill && !this.running.has('codex') && this.adapters.codex.delegationsEnabled()) {
        try {
          const activity = this.activity('codex', this.adapters.codex.account)
          if (!activity.blocked && activity.pull?.state === 'ready' && (activity.next ?? 0) > this.now() + 1000) {
            this.backfill = this.adapters.codex.backfill(this.now()).catch(() => {
              if (!this.signal.aborted) this.databaseFailure('pull')
            }).finally(() => { this.backfill = undefined })
          }
        } catch { this.databaseFailure('pull') }
      }
      startup = false
      this.timer = setTimeout(tick, 1000)
      this.timer.unref()
    }
    this.timer = setTimeout(tick, 1000)
    this.timer.unref()
  }
  async stop() {
    clearTimeout(this.timer)
    await Promise.allSettled([...this.running.values()].map(item => item.job).concat(this.backfill ?? []))
  }
}
