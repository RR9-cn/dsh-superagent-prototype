import {ReviewAgent} from './review-agent.ts'
import {randomUUID} from 'node:crypto'
import { MainInbox } from './main-inbox.ts'
import { startPersonal } from './personal-feishu/index.ts'
import { MessageAssessmentConsumer } from './message-assessment.ts'

import type { DingTalkMessage } from '../sources/dingtalk.ts'
/** Application composition root and lifecycle manager for dsh-superagent. */
import { Collection } from './collection/index.ts'
import { CollectionStore } from './collection/store.ts'
import { CodexCollection } from './collection/codex.ts'
import { DingTalkCollection, sharedDingTalkHistory } from './collection/dingtalk.ts'
import { JenkinsCollection } from './collection/jenkins.ts'
import { SuperAgentCollection } from './collection/superagent.ts'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join as joinPath } from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, type EngineForSettings, type Executor, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { settingsPolicy } from '../policy.ts'
import { initializeRoleModel, mainSessionModel } from './role-models.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import { executable, type Deployment, type Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { sourceTrigger } from './ticket-context.ts'
import { CodexExecutor } from '../executor/codex-executor.ts'
import { dingTalkRoutingContext, DINGTALK_CONTEXT_LIMIT } from '../sources/dingtalk-context.ts'
import { dingTalkOriginLabels, messageSenders, type DingTalkOrigin, type DingTalkOriginLabels } from './dingtalk-origin.ts'
import { DingTalkListener, type DingTalkListenerStatus } from '../sources/dingtalk-listener.ts'
import { DINGTALK, dingTalkKind, dingTalkMeta, dingTalkRequesterConfirmation, pilotTrigger, receiveDingTalk, type DingTalkIntake, type DingTalkIntakeResult, type DingTalkMeta } from '../sources/dingtalk.ts'
import { family, KV } from '../kv.ts'
import { Store } from './store.ts'
import { TextCache } from './cache.ts'
import { CodexConnection } from './codex-connection.ts'
import { Effects, PollAgain } from './effects.ts'
import { pilotCommand } from '../infra/pilot-cli.ts'
import { acceptanceEvidence } from '../executor/codex-acceptance.ts'
import {scopeCurrent} from './delivery-commands.ts'
import { Prompts } from './prompts.ts'
import { inaccessibleWorks, registerHttp, type HttpHost } from './http.ts'
import { quietMode,publishMateEndpoint } from './mate.ts'
import type { LinkTarget } from './views/records.ts'
import { repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice } from './notices.ts'
import { retireSources } from './retired-sources.ts'
import { HealthBoard } from '../infra/health.ts'
import { dingTalkMemoryPull } from './dingtalk-memory-pull.ts'
import { ObsidianMemory } from './obsidian-memory.ts'
import { MatterMemory } from './matter-memory.ts'
import { imageReader } from './dingtalk-image.ts'
import { routineAcknowledgement } from './dingtalk-memory-signal.ts'
import { Outbox } from './outbox.ts'




import { announcedSteps, holdRequest, holdStep } from './work-steps.ts'
import { evalDirectory } from './evals/cases.ts'
import { DeliveryCommands, dispatchScope, standaloneWorkspace, approveCommand } from './delivery-commands.ts'
import { selectedMatterChat, workChats } from './work-keys.ts'
import { turnVersion } from './matter-return.ts'
import { evalApi, type EvalApi } from './evals/api.ts'
import { replayCase } from './evals/replay.ts'
import { EvalRunner, codeVersion } from './evals/runs.ts'
import { readPilotJson } from '../infra/pilot-cli.ts'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import { dingTalkNotices, isOwnNotice, operatorChat, sentNotice, stopRequest, type NoticeKind } from './dingtalk-notify.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'


// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

let checkout: string | null | undefined
/**
 * The root of the checkout this plugin runs from, where DSH works on the operator's own machine outside any repository, such
 * as DSH's configuration (user decision 2026-12-12); undefined when it is not a git checkout.
 */
function pluginCheckout(): string | undefined {
  if (checkout === undefined) {
    try {
      checkout = execFileSync('git', ['-C', dirname(fileURLToPath(import.meta.url)), 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim() || null
    } catch { checkout = null }
  }
  return checkout ?? undefined
}

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `CodexExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */

export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects

  private readonly reviewAgent:ReviewAgent
  private evals?: EvalApi
  private readonly inbox:MainInbox
  private personalScope?:AbortController
  private bindPersonal(){
    this.personalScope?.abort()
    this.personal=undefined
    const scope=this.personalScope=new AbortController()
    const signal=AbortSignal.any([scope.signal,this.stopped.signal])
    void startPersonal(this.ctx,this.httpHost(),signal).then(bot=>{if(!signal.aborted)this.personal=bot})
  }
  private personal?:Awaited<ReturnType<typeof startPersonal>>
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: Executor & Pick<CodexExecutor, 'activeCount' | 'resume'>
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps

  private readonly experience?:import("./obsidian-memory.ts").ObsidianMemory
  private readonly backfillCodexMatters?: (day: string, threadId?: string) => Promise<{ scanned: number; queued: number }>
  private readonly dingTalk?: DingTalkIntake
  private notifyDingTalk?: ((ticket: Ticket, kind: NoticeKind) => void) & { say(id: string, text: string, followup: string): void }
  private readonly readDingTalkContext?: ReturnType<typeof dingTalkRoutingContext>
  messageSenders?: ReturnType<typeof messageSenders>
  dingTalkOriginLabels?: (origin: DingTalkOrigin) => Promise<DingTalkOriginLabels>
  private dingTalkListener?: DingTalkListener
  private readonly collection: Collection

  private readonly codexConnection: CodexConnection
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report, true)
      const journal = new CollectionStore(store)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed)
      const masterId = this.masterId = ''
      const databaseKey=family<string>('main-database:')('id')
      const database=store.get(databaseKey)??randomUUID()
      store.set(databaseKey,database)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      let memory: ObsidianMemory | undefined
      if (machine.memoryVaultPath) {
        try {
          memory = new ObsidianMemory(machine.memoryVaultPath, store)
          board.claim('obsidian-memory', { state: 'ready', detail: 'Obsidian memory Vault is available' })
        } catch (error) {
          board.claim('obsidian-memory', { state: 'error', detail: String(error) })
          report(error)
        }
      }
      const matters = new MatterMemory(store)
      effects.cancel('matter-memory-project', 'current')
      effects.cancel('codex-memory-pull', 'codex-memory-pull')
      this.backfillCodexMatters = async (day, threadId) => {
        if (this.paused() || this.closing()) throw new Error('DSH is paused')
        const from=Date.parse(`${day}T00:00:00+08:00`)
        if (!Number.isFinite(from)) throw new Error('Invalid Beijing date')
        return this.collection?.assessment?.backfillCodex(from,from+86_400_000,threadId)??{scanned:0,queued:0}
      }
      const codexMemoryRoots = machine.codexProjectPaths
      // Maintenance of historical sessions only. Main owns all acceptance.
      this.reviewAgent=new ReviewAgent(ctx,machine.stateDir,this.lifetime)
      effects.handle('review-session-archive',async()=>{
        const more=await this.reviewAgent.archiveFinished(new Set())
        throw new PollAgain('Next background session archive check',more?250:15000)
      },{limit:()=>this.closing()?0:1})
      if(!effects.pending('review-session-archive','background'))effects.enqueue('review-session-archive','background',{})
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, sources }
      const link = async (trigger: Trigger) => sourceLink(trigger)
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), get masterId(){return runtime.masterId},
        lifetime: this.lifetime,
        closing: () => this.closing(),
        memoryEnabled: !!memory,
        codexMemoryEnabled: !!codexMemoryRoots?.length,
        codexExecution: !!machine.codexExecutor,
        authorize:async()=>{if(this.collection?.assessment)await inbox.authorizeNotice()},
        current:()=>!this.collection?.assessment||inbox.current(),
        tools: agent => inbox.tools(agent.id) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources,revoke:()=>codex?.revoke(), engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused() })
      const policy = () => settingsPolicy(store.settings(), sources)
      const direct = machine.codexExecutor
      let notify: ((ticket: Ticket, kind: NoticeKind) => void) & { say(id: string, text: string, followup: string): void } | undefined
      const codex = direct ? new CodexExecutor(store, effects, direct, () => runtime.engine,
        ticket => policy().version===ticket.mandate.policyVersion && policy().revalidate(ticket.mandate), () => this.paused() || this.closing(), this.lifetime, undefined,
        () => prompts.current().config) : undefined
      const inbox:MainInbox=this.inbox=new MainInbox(store,masterId,
        async (notice,d)=>{
          await inbox.authorize()
          await sessions.prompt(this.masterId,d.requestId,notice,d.mode,d.authorize,d.accepted)
        },
        this.lifetime,()=>policy().version,()=>this.paused()||this.closing(),async()=> (await codex?.projects()??[]).map(p=>({label:p.label,targetRef:p.path})))
      effects.handle('main-card',async()=>{await inbox.publish()},{ordered:true})
      ctx.on('agent/inbox/inserted', ({agent,message}) => {
        if (agent.id === this.masterId && ctx.agents.get(agent.id) === agent) inbox.inserted(message)
      })
      ctx.on('agent/inbox/claimed', ({agent,message,turn}) => {
        if (agent.id === this.masterId && ctx.agents.get(agent.id) === agent) inbox.claimed(message,turn)
      })
      ctx.on('agent/inbox/discarded', ({agent,message}) => {
        if (agent.id === this.masterId && ctx.agents.get(agent.id) === agent) inbox.discarded(message.id)
      })
      ctx.on('session/event',(session,event)=>{
        if(session.id!==this.masterId||!inbox.active())return
        inbox.observe(session.id,event)
        if(event.type==='turn/end')this.collection?.assessment?.hint()
        if(String(event.type)==='compaction/end')this.recoveryNotice()
      })
      const connection = this.codexConnection = new CodexConnection({ store, roots: machine.codexProjectPaths ?? [],
        mode: direct ? direct.external ? 'external' : 'builtin' : 'off' })
      if (direct) {
        effects.handle('codex-relay-check', async () => {
          await connection.check()
          throw new PollAgain('Next Codex relay check', 300_000)
        }, { limit: () => this.closing() ? 0 : 1 })
        if (!effects.pending('codex-relay-check', 'relay')) effects.enqueue('codex-relay-check', 'relay', {})
      }
      let dingTalkCollection: DingTalkCollection | undefined
      if (direct) {
        const scope = {}
        const dws = { cli: executable(direct.dingTalkCli, process.env.PATH ?? ''), profile: direct.dingTalkProfile }
        // Direct execution retains the authenticated DingTalk listener, with daily automatic replies disabled.
        this.disposers.push(sources.register(dingTalkKind(scope, async () => 'gone')))
        this.dingTalk = {
          scope, getTrigger: id => store.triggers.get(id),
          getReference: id => store.triggers.disposition(id)?.filtered ? undefined : store.triggers.get(id),
          receive: trigger => this.passes.receive(trigger),
          confirmMention: () => false,
        }
        const sharedRead = sharedDingTalkHistory(pilotCommand)
        if (machine.collectionEnabled !== false) dingTalkCollection = new DingTalkCollection(journal, dws, sharedRead, this.lifetime,
          () => !this.closing() && setup.configured() && sources.instance(DINGTALK)?.enabled === true)
        this.readDingTalkContext = dingTalkRoutingContext(pilotCommand, dws)
        this.dingTalkOriginLabels = dingTalkOriginLabels(pilotCommand, dws)
        this.messageSenders = messageSenders(pilotCommand, dws, this.lifetime)
        if (memory && machine.dingTalkMemoryPull !== false) {
          dingTalkMemoryPull({ store, effects, config: dws, command: sharedRead, signal: this.lifetime,
            enabled: () => !this.closing() && !this.paused() && sources.instance(DINGTALK)?.enabled === true,
            observe: (value, from, to) => {
              try { dingTalkCollection?.memoryWindow(value, from, to) } catch (error) { report(error) }
            },
            review: id => effects.enqueue('dingtalk-memory-review', id, { messageId: id }),
            retain: (conversationId, direct, text) =>
              !!matters && !routineAcknowledgement(text) && (direct || matters.linked('DingTalk', conversationId)) })
        }
        this.dingTalkListener = new DingTalkListener(dws, scope, pilotCommand, async () => {},
          message => this.receiveCollectedDingTalk(message), undefined, (event, stream) => {
            try { dingTalkCollection?.live(event, stream) } catch (error) { report(error) }
          }, () => {
            try { dingTalkCollection?.drop() } catch (error) { report(error) }
          }, (message, observe, deliver, event) => {
            if (!this.collection?.assessment) { observe(); deliver(); return }
            // Authenticated controls remain reachable even when collection storage fails.
            if (message && (holdRequest(message.text) || stopRequest(message.text))) { deliver(); observe(); return }
            try { store.atomic(() => { observe(); deliver() }) } catch (error) { report(error) }
          })
      }
      this.executor = codex ?? {
        start() { throw new Error('Direct Codex execution is not configured.') },
        deliver() {},
        stop() {},
        activeCount: () => 0,
        resume() {},
      }
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, executor: {start(){},deliver(){},stop:(...args)=>this.executor.stop(...args)},
        command:(ticket,kind,answerTo)=>{
          approveCommand(store,policy(),ticket,kind,answerTo)
          store.afterCommit(()=>codex?.start(ticket))
        },
        outbox,
        assessOnIntake: () => false,
        requesterConfirmation: (ticket, trigger) => ticket.executionTarget === 'codex' && dingTalkRequesterConfirmation(trigger),
        emit: event => {
          if (event.type === 'ticket.ended') {
            if (memory) store.forgetTicketProgress(event.data.ticketId)
          }
        } })
      const allowMemoryReview = () => !this.closing() && !this.paused() && sources.instance(DINGTALK)?.enabled === true
      const authorized = (ticket: Ticket) => {
        const current=policy()
        return current.version===ticket.mandate.policyVersion && current.revalidate(ticket.mandate)
      }
      if (direct) {
        notify = this.notifyDingTalk = dingTalkNotices({ canSay:id=>inbox.canNotify(id),store, effects, command: pilotCommand, authorized, lifetime: this.lifetime,
          collected: message => {
            try { dingTalkCollection?.receipt(message) } catch (error) { report(error) }
          },
          ...(codex ? { operatorActive: (ticket: Ticket) => codex.operatorActive(ticket.id) } : {}),
          dws: { cli: executable(direct.dingTalkCli, process.env.PATH ?? ''), profile: direct.dingTalkProfile },
          paused: () => this.paused() || this.closing() })
      }
      if (direct && codex) {
        const reviewModel = () => mainSessionModel(ctx, this.masterId)
        const directory = evalDirectory(machine.stateDir)
        const runner = new EvalRunner({ directory, lifetime: this.lifetime,
          version: () => ({ code: codeVersion(join(dirname(fileURLToPath(import.meta.url)), '..')), prompt: prompts.current().revision,
            model: (model => model ? `${model.provider}/${model.model}` : 'default')(reviewModel()) }),
          replay: (kase, signal) => replayCase({ sandboxRoot: directory, sources, settings: store.settings(), signal,
            main:async(sandbox,cwd,effects)=>{
              const id='evaluation-'+randomUUID()
              const stop=new AbortController()
              const lifetime=AbortSignal.any([signal,stop.signal])
              const isolated=new Sessions({context:ctx,store:sandbox,prompts,effects,health:new HealthBoard().claim('models'),
                masterId:id,lifetime,closing:()=>lifetime.aborted,
                tools:agent=>evaluation.tools(agent.id)})
              const evaluation:MainInbox=new MainInbox(sandbox,id,
                async (notice,d)=>{
                  await isolated.prompt(id,d.requestId,notice,d.mode,d.authorize,d.accepted)
                  evaluation.ledger.mark(d.requestId,'persisted')
                  const agent=ctx.agents.get(id as SessionId)
                  if(!agent)throw Error('Replay session unavailable')
                  await agent.whenIdle()
                  const receipt=sandbox.db.prepare('SELECT outcome FROM main_delivery WHERE request=?').get(d.requestId)
                  if(receipt?.outcome!=='completed')throw Error('Replay did not finish naturally')
                },
                lifetime,()=>settingsPolicy(sandbox.settings(),sources).version,()=>lifetime.aborted,
                async()=>[...new Set(kase.codex.map(c=>c.workspace))].map(targetRef=>({targetRef})))
              const unsubscribe=ctx.on('session/event',(session,event)=>{if(session.id===id)evaluation.observe(id,event)})
              const dispose=()=>{unsubscribe();stop.abort();isolated.dispose()}
              try{
                const agent=await isolated.ensure(id,cwd,'SuperAgent isolated evaluation')
                await initializeRoleModel(ctx,agent,reviewModel())
                return {inbox:evaluation,dispose}
              }catch(error){dispose();throw error}
            },
            projects:async()=>[...new Set(kase.codex.map(c=>c.workspace))].map(path=>({path,label:path})), localWorkspace: pluginCheckout() }, kase) })
        const dws = { cli: executable(direct.dingTalkCli, process.env.PATH ?? ''), profile: direct.dingTalkProfile }
        const liveTrigger = store.db.prepare("SELECT value FROM trigger WHERE value ->> '$.meta.conversationId' = ? AND value ->> '$.meta.messageId' = ?")
        this.evals = evalApi(directory, runner, {
          history: async (conversationId, time) => {
            const data = readPilotJson(await pilotCommand(dws.cli, ['chat', '+messages-list', '--conversation-id', conversationId, '--time', time,
              '--forward=false', '--limit', '50', '--no-reactions', '--profile', dws.profile, '--format', 'json'], { signal: this.lifetime }),
              'DWS eval history') as { messages?: Record<string, string>[]; hasMore?: boolean; nextPage?: { time?: string } }
            return { messages: data.messages ?? [], ...(data.hasMore ? { hasMore: true } : {}), ...(data.nextPage?.time ? { nextTime: data.nextPage.time } : {}) }
          },
          live: (conversationId, messageId) => {
            const row = liveTrigger.get(conversationId, messageId) as { value?: string } | undefined
            const trigger = row?.value ? JSON.parse(row.value) as { addressed?: 'mention' | 'direct'; meta?: { quotedMessageId?: string } } : undefined
            return trigger ? { ...(trigger.addressed ? { addressed: trigger.addressed } : {}),
              ...(trigger.meta?.quotedMessageId ? { quotedMessageId: trigger.meta.quotedMessageId } : {}) } : undefined
          },
          operator: () => {
            const { operator: id, selfChat } = operatorChat(store)
            return { id, selfChat }
          },
          turns: (workspace, threadId, since) => this.collection?.codexBusinessTurns(workspace,threadId,since) ?? Promise.resolve(undefined),
          codexReviews:(workspace,threadId,from,to)=>this.collection?.recordedCodexReviews(workspace,threadId,from,to)??Promise.resolve([]),
        })
      }
      if (memory && direct && machine.dingTalkMemoryPull !== false) {
        effects.handle('dingtalk-memory-review', async ({ messageId }) => {
          const message = store.read.dingTalkPulledMessage(messageId)
          const ticket = message && memory.matchPulledProgress(message, authorized)
          if (!message || !ticket || this.formalDingTalkWork(dingTalkMeta(message.meta)?.conversationId ?? '',ticket.id)) return
          store.atomic(() => { memory.rememberPulledProgress(ticket.id, message) })
        }, { limit: () => allowMemoryReview() ? 1 : 0 })
      }
      const evaluateDue = () => this.collection?.assessment?.hint()
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, receive: trigger => this.receive(trigger) }
      effects.cancel('matter-memory-review', 'current')
      this.experience=memory
      this.collection = new Collection(journal, {
        ...(dingTalkCollection ? { dingtalk: dingTalkCollection } : {}),
        codex: new CodexCollection(journal, codexMemoryRoots ?? [], this.lifetime),
        ...(machine.collectionEnabled !== false ? { superagent: new SuperAgentCollection(journal) } : {}),
        jenkins: new JenkinsCollection(journal, machine.collectionEnabled === false ? undefined : (machine.jenkins ?? machine.jenkinsCollection), this.lifetime,
          undefined, undefined, machine.codexProjectPaths?.length ? machine.codexProjectPaths : [joinPath(homedir(), 'coding'), joinPath(homedir(), '.codex', 'worktrees')]),
      }, this.lifetime, () => this.listenerStatus(), Date.now, machine.collectionEnabled !== false, () => setup.configured() && !this.closing())
      this.collection.codexTicketAuthorized=authorized
      if (store.matterMode && machine.collectionEnabled !== false) {
        const assessment = new MessageAssessmentConsumer(store,this.collection,()=>!inbox.active()||this.paused()||this.closing(),
          Date.now,undefined,authorized)
        if (direct) assessment.readImage = imageReader({
          cli: executable(direct.dingTalkCli, process.env.PATH ?? ''), profile: direct.dingTalkProfile,
        }, this.lifetime)
        this.collection.assessment=assessment
        if(codex)codex.refreshScope=()=>inbox.authorize()
        const planner=new DeliveryCommands(store,{
          policy, paused:()=>!inbox.active()||this.paused()||this.closing(),
          schedule:ticket=>codex?.start(ticket),
          target:async(matter,trigger,ref,ownTicket)=>{
            const link=selectedMatterChat(store,matter.id,trigger.at,ref,ownTicket)
            if(!codex) return {blocked:'没有配置 Codex 执行器'}
            // A new workspace session does not inherit any existing conversation.
            if(!link){
              const workspace=standaloneWorkspace(await codex.projects(),ref)
              if(workspace && codex.accepts(workspace))return {workspace}
              return
            }
            if(ref!==link.threadId || !codex.accepts(link.workspace)) return
            const latest=(await this.collection.codexBusinessTurns(link.workspace,link.threadId))?.at(-1)
            if(!latest || latest.by==='other'||latest.status!=='completed'||!latest.endedAt||
              latest.endedAt>Date.parse(trigger.at)||
              !await assessment.ownsTurn(link.threadId,latest.id,matter.id)) return
            if(!await codex.verifyThread(link.workspace,link.threadId))return {blocked:'会话工作区不一致或不可续用'}
            return {workspace:link.workspace,threadId:link.threadId,operatorTurn:{id:latest.id,version:turnVersion(latest)}}
          }
        })
        inbox.bind(assessment,planner,{denied:()=>inaccessibleWorks(this.httpHost(),true),
          quiet:()=>!!store.get(quietMode),
          notify:notify&&direct?.dingTalkProfile.split(':')[1]?(id,text,mid)=>notify!.say(id,text,mid):undefined,
          ownerNotice:(mid,text)=>this.personal?.ownerNotice(mid,text),
          feishu:async(mid,text,id,current)=>{
            if(!this.personal)throw Error('Personal Feishu unavailable')
            return this.personal.notify(mid,text,id,current)
          },
          fingerprint:async()=>key('main-v5','dsh-superagent-router',database,machine.stateDir,
            machine.repositoryPath??'',direct?.dingTalkProfile??'',JSON.stringify([...(machine.codexProjectPaths??[])].sort()),
            JSON.stringify([...(direct?.workspaces??[])].sort()),await assessment.fingerprint()),
          rotate:async id=>{
            ctx.agents.get(this.masterId as SessionId)?.cancel({kind:'user'},{keepInbox:false})
            sessions.dispose()
            this.masterId=id
            store.set(KV.runtime.masterId,id)
            await sessions.ensure(id,machine.stateDir,'dsh-superagent orchestrator',()=>inbox.sessionReady(true))
            this.bindPersonal()
            this.recoveryNotice()
          },
          inspect:async(ref,mid)=>{
            if(!codex)return
            const link=mid&&(store.get(workChats(mid))??[]).find(l=>l.threadId===ref)
            const workspace=link?link.workspace:standaloneWorkspace(await codex.projects(),ref)
            if(!workspace||!codex.accepts(workspace))return
            const latest=link?(await this.collection.codexBusinessTurns(workspace,ref))?.at(-1):undefined
            return {workspace,targetRef:ref,dispatch:dispatchScope(store,workspace,mid).result,latest:latest&&{id:latest.id,by:latest.by,status:latest.status,version:turnVersion(latest)},
              ...await codex.capabilities({provider:'codex',workspace,threadId:link?ref:undefined})}
          },
          deliveryEvidence:async(ticket,turnId)=>{
            const origin=store.triggers.get(ticket.origin.triggerId)
            const valid=()=>origin&&authorized(ticket)&&scopeCurrent(store,ticket)
            if (!valid() || !ticket.codexTarget) return
            const binding=store.db.prepare("SELECT value->>'$.threadId' thread,value->>'$.turnId' turn FROM codex_ticket_binding WHERE ticket=?").get(ticket.id)
            if (!binding?.thread || binding.turn!==turnId) return
            const turns=await this.collection.codexBusinessTurns(ticket.codexTarget.workspace,String(binding.thread),
              Date.parse(ticket.createdAt)-60000,ticket.id)
            const turn=turns?.find(t=>t.id===turnId)
            if (!valid() || !turn || turn.by!=='dsh' || turn.status!=='completed') return
            return {turn:turn.id,latest:turns?.at(-1)?.id===turn.id,checks:acceptanceEvidence(turn.items)}
          },
          stop:t=>engine.stopTicket(t.id,'Main stopped delivery')})
        assessment.publish=async()=>{
          if(this.paused())inbox.ledger.pause(true)
          if(!effects.pending('main-card','changes'))effects.enqueue('main-card','changes',{})
        }
        if(codex)codex.mainAvailable=()=>inbox.available()
        this.disposers.push(this.collection.subscribeDingTalk(()=>assessment.hint()),this.collection.subscribeCodex(()=>assessment.hint()))
      }
      if(codex)codex.useCollection(this.collection)
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  links(): LinkTarget { return channel => this.sources.link(channel, {}) }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult {
    if (trigger.source === 'feishu') throw new Error('The Feishu source has been removed')
    if (trigger.source === DINGTALK) throw new Error('Use receiveDingTalk for authenticated DingTalk events')
    return this.passes.receive(trigger)
  }
  private formalDingTalkWork(group:string,ticketId:string) {
    if (this.store.matterMode) return true
    if (this.machine.discoveryMode==='live' && (!this.machine.discoveryLiveConversations?.length || this.machine.discoveryLiveConversations.includes(group))) return true
    if (this.machine.followMode!=='live') return false
    const ids = this.machine.followLiveWorkIds
    const owner = this.store.tickets.get(ticketId)?.matterId
    return !ids?.length || ids.includes(ticketId) || !!owner && (ids.includes(owner) ||
      this.store.tickets.list().some(t=>t.matterId===owner && ids.includes(t.id)))
  }
  private receiveCollectedDingTalk(message: DingTalkMessage): DingTalkIntakeResult {
    if (this.collection.assessment) {
      if (holdRequest(message.text) || stopRequest(message.text)) {
        const receipt=family<boolean>('assessment-control-v1:')(key(this.machine.codexExecutor?.dingTalkProfile??'',message.conversationId,message.messageId))
        const result=this.store.atomic(()=>{
          if(this.store.get(receipt)) return 'duplicate' as const
          const delivered=this.receiveDingTalk(message)
          this.store.set(receipt,true)
          return delivered
        })
        this.collection.assessment.admit(message,true)
        return result
      }
      if (isOwnNotice(message.text)) return 'duplicate'
      this.collection.assessment.admit(message)
      return 'stored'
    }
    if(holdRequest(message.text)||stopRequest(message.text)) return this.receiveDingTalk(message)
    return {manual:'collection_unavailable'}
  }
  receiveDingTalk(message: unknown): DingTalkIntakeResult {
    if (!this.dingTalk) throw new Error('The DingTalk source is unavailable')
    const event = message && typeof message === 'object' ? message as Record<string, unknown> : undefined
    // A notice SuperAgent sent from the operator's account is never a request.
    if (typeof event?.text === 'string' && isOwnNotice(event.text)) return 'duplicate'
    // A reply that quotes a notice in the operator's self-chat is the operator's, who directs every ticket.
    const quoted = typeof event?.replyToMessageId === 'string' ? this.store.get(sentNotice(event.replyToMessageId)) : undefined
    const ticket = quoted && quoted.conversationId === event?.conversationId ? this.store.tickets.get(quoted.ticketId) : undefined
    // A short 「等等」 from the operator in their self-chat holds the step counting down: the quoted ticket's, or the only one.
    if (typeof event?.text === 'string' && holdRequest(event.text)) {
      const chat = operatorChat(this.store)
      const own = !!chat.selfChat && event.conversationId === chat.selfChat && !!chat.operator && chat.operator === event.senderId
      // The step its notice names, or else the only step counting down anywhere.
      const steps = own ? announcedSteps(this.store) : []
      const named = quoted ? quoted.workId ?? quoted.ticketId : undefined
      const step = named ? steps.find(item => item.workId === named) : steps.length === 1 ? steps[0] : undefined
      if (step && holdStep(this.store, step.workId, step.id, 'DingTalk')) {
        const held = step.kind === 'ticket' ? this.store.tickets.get(step.workId) : undefined
        if (held) this.notifyDingTalk?.(held, 'held')
        else this.notifyDingTalk?.say(`${step.id}:held`, `【SuperAgent】好，「${step.title}」这一步先不做：${step.step.slice(0, 120)}`, step.workId)
        return 'stored'
      }
    }
    const { operator } = ticket ? operatorChat(this.store) : {}
    if (!ticket || !operator || operator !== event?.senderId) return receiveDingTalk(this.dingTalk, message)
    // A short 「不用做了」 stops the ticket, without asking Eval what it meant.
    if (typeof event?.text === 'string' && stopRequest(event.text)) {
      if (ticket.ended) return 'duplicate'
      const stopped = this.engine.stopTicket(ticket.id, 'Stopped from a DingTalk reply to its notice')
      this.notifyDingTalk?.(stopped, 'stopped')
      return 'stored'
    }
    // Replies provide evidence. Quoting a notification cannot mint a dispatch.
    return receiveDingTalk(this.dingTalk,message)
  }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private recoveryNotice(){
    if(!this.collection.assessment)return
    const card=this.inbox.recovery()
    if(card.matters.length||card.watches.length||card.operations.length)this.sessions.notify('main-recovery',card,'恢复事项与关注')
  }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    try { this.disposers.push(publishMateEndpoint(this.machine.stateDir, this.ctx.webServer.port)) }
    catch (error) { this.ctx.logger.warn('Could not publish the Mate desktop endpoint: %s', String(error)) }
    this.collection.start()


    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.reviewAgent.install()

    try{
      this.masterId=await this.inbox.restore(this.store.get(KV.runtime.masterId))
    }catch{
      this.runtimeHealth.set({state:'paused',detail:'Main visibility unverified. Verify source identity before resuming.',at:now()})
      return
    }
    this.store.set(KV.runtime.masterId,this.masterId)
    let created=false
    const agent=await this.sessions.ensure(this.masterId,this.machine.stateDir,'dsh-superagent orchestrator',()=>{created=true})
    this.inbox.sessionReady(created)
    if(this.collection.assessment){
      await this.inbox.reconcile(request=>this.sessions.position(agent,request))
      if(created)this.recoveryNotice()
    }
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.quiet++
    try { retireSources(this.store, this.engine, this.effects) } finally { this.quiet-- }
    this.collection.assessment?.start()
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.bindPersonal()
    this.startListener()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  private listenerStatus(): DingTalkListenerStatus {
    return this.dingTalkListener?.status() ?? { state: 'unavailable' }
  }
  private startListener(): DingTalkListenerStatus {
    if (!this.dingTalkListener) return this.listenerStatus()
    const status = this.dingTalkListener.status()
    if (status.state === 'listening' || status.state === 'starting' || status.state === 'stopping') return status
    if (this.closing() || this.paused() || !this.sources.instance(DINGTALK)?.enabled) {
      return { state: 'error', detail: 'Resume the DingTalk source and DSH processing before starting the listener.' }
    }
    return this.dingTalkListener.start()
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, get masterId(){return runtime.masterId}, ready, sourceLinks,
      approved:id=>{
        const ticket=store.tickets.get(id),assignment=ticket?.assignments.at(-1)
        if(ticket && assignment)executor.start(ticket,assignment)
      },
      get messageSenders() { return runtime.messageSenders },
      dingTalkOriginLabels: origin => runtime.dingTalkOriginLabels?.(origin) ?? Promise.resolve({}),
      backfillCodexMatters: this.backfillCodexMatters, codexConnection: this.codexConnection,
      evals: this.evals, collection: this.collection,
      ...(machine.codexExecutor ? { codexTurns: (workspace: string, threadId: string) => !(this.executor instanceof CodexExecutor && this.executor.accepts(workspace)) ? Promise.resolve(undefined) : this.collection?.codexBusinessTurns(workspace,threadId) ?? Promise.resolve(undefined) } : {}),
      get deployment() { return setup.deployment },
      listenerStatus: () => runtime.listenerStatus(), listenerStart: () => runtime.startListener(),
      listenerStop: () => runtime.dingTalkListener?.stop() ?? runtime.listenerStatus(),
      get setupProblem() { return setup.problem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.collection.assessment?.stop()

    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    try {
      await Promise.allSettled([this.dingTalkListener?.dispose(), this.collection.stop()])
      const agent: Agent | undefined = this.ctx.agents.get(this.masterId as SessionId)
      agent?.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), agent?.whenIdle()])

      await this.reviewAgent.shutdown()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
