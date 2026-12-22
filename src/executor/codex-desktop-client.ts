/**
 * Reach Codex Desktop in process through the Codex Bridge client vendored in `vendor/codex-bridge`.
 * The vendored files stay plain JavaScript loaded at runtime, so their own paths, and the native relay Codex Desktop runs
 * from the same directory, keep working unchanged.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { packagePath } from '../infra/paths.ts'

export interface DesktopProject { projectKind?: string; hostId?: string; path?: string; label?: string; projectId?: string }
interface Delivery {
  status(): Promise<{ available: boolean; socketPath?: string; localProjects?: number; reason?: string }>
  request(operation: string, args: Record<string, unknown>, options?: { scopeBinding?: unknown; deadline?:number;signal?:AbortSignal }): Promise<any>
  inspect(threadId: string, cwd?:string, options?:{deadline?:number}): Promise<{ thread: { cwd: string }; scopeBinding?: unknown }>
  withThread<T>(threadId: string, operation: () => Promise<T>): Promise<T>
  send(input: { threadId: string; prompt: string; cwd?:string; name?: string; onPrepared?: (receipt: unknown, inspected:unknown) => void }): Promise<{ deliveryStatus: string; turnId?:string }>
  lookupCreation(input:{cwd:string;requestId:string;prompt:string}):Promise<{threadId:string}|null>
  create(input: { cwd: string; prompt: string; name: string; requestId: string }): Promise<{ threadId: string; projectId?: string; reused?: boolean }>
}
interface Security { assertCwd(path: string): void; summary(): { allowedRoots: unknown } }
export interface AccountContext { status: string; fingerprint: string | null; reason: string }
export interface RelayConfig { relayThreadId?: string }
interface Vendor {
  readCodexNativeTurnResponse(input:object):{status:string;offset?:number;text?:string}
  DesktopTaskDelivery: new (options: { relay: unknown; security: Security; accountContext: () => { codex: string } }) => Delivery
  NativeDesktopRelay: new () => unknown
  BridgeSecurityPolicy: new (env: Record<string, string | undefined>) => Security
  readCodexAccountContext(options?: { root: string }): AccountContext
  nativeRelayStatus(): { enabled: boolean; socketPath: string; reason: string | null }
  readRelayConfig(): RelayConfig | null
  resolveCodexDesktopNodeBin(): { path: string; source: string }
}

/** The vendored bridge directory, real so it matches the path Codex Desktop starts the relay from. */
export function vendorRoot(): string {
  const root = packagePath('vendor', 'codex-bridge')
  if (!existsSync(join(root, 'package.json'))) throw new Error(`The vendored Codex Bridge is missing from ${root}`)
  return realpathSync(root)
}

let vendor: Promise<Vendor> | undefined
/** Loads the vendored modules once; a failed load is retried on the next call. */
export function loadVendor(): Promise<Vendor> {
  vendor ??= (async () => {
    const root = vendorRoot()
    const load = (name: string) => import(pathToFileURL(join(root, 'src', `${name}.mjs`)).href) as Promise<Record<string, unknown>>
    const [delivery, relay, security, account, platform,response] = await Promise.all(['thread-delivery', 'native-relay', 'security-policy',
      'codex-account-context', 'platform','codex-native-response'].map(load))
    return { ...response,...delivery, ...relay, ...security, ...account, ...platform } as unknown as Vendor
  })().catch(error => { vendor = undefined; throw error })
  return vendor
}

export type DesktopCall = (name: string, args: Record<string, unknown>) => Promise<unknown>

const account = (bridge: Vendor): string => {
  const context = bridge.readCodexAccountContext()
  if (context.status !== 'verified' || !context.fingerprint) throw new Error(`Codex account is unavailable: ${context.reason}`)
  return context.fingerprint
}
const allowed = (security: Security, project: DesktopProject) => {
  if (project.projectKind !== 'local' || project.hostId !== 'local' || !project.path) return false
  try { security.assertCwd(project.path); return true } catch { return false }
}

/**
 * The Codex Bridge operations dsh-superagent uses, with the same arguments, checks and results as the bridge's MCP tools,
 * limited to `roots`. Each call verifies that the Codex account did not change while it ran.
 */
export function codexDesktopCalls(roots: readonly string[], load: () => Promise<Vendor> = loadVendor): DesktopCall {
  let ready: Promise<{ bridge: Vendor; security: Security; delivery: Delivery }> | undefined
  const open = () => ready ??= load().then(bridge => {
    const security = new bridge.BridgeSecurityPolicy({ ...process.env, CODEX_BRIDGE_ALLOWED_ROOTS: roots.join(delimiter),
      CODEX_BRIDGE_THREAD_POLICY: 'roots' })
    const delivery = new bridge.DesktopTaskDelivery({ relay: new bridge.NativeDesktopRelay(), security,
      accountContext: () => ({ codex: account(bridge) }) })
    return { bridge, security, delivery }
  }).catch(error => { ready = undefined; throw error })
  return async (name, args) => {
    const { bridge, security, delivery } = await open()
    const before = account(bridge)
    const value = await run(name, args, security, delivery)
    if (account(bridge) !== before) throw new Error('Codex account changed during this operation; inspect the task before retrying')
    return value
  }
}

async function run(name: string, args: Record<string, unknown>, security: Security, delivery: Delivery): Promise<unknown> {
  switch (name) {
    case 'codex_bridge_status': return { ...await delivery.status(), allowedRoots: security.summary().allowedRoots }
    case 'list_codex_projects': {
      const response = await delivery.request('list_projects', {})
      return { projects: (response.projects as DesktopProject[]).filter(project => allowed(security, project)) }
    }
    case 'watch_codex_threads': {
      const targets=args.targets as {threadId:string}[]
      if(!targets.length||targets.length>8) throw Error('Invalid watch batch')
      const signal=args.signal as AbortSignal
      const deadline=()=>Math.min(Date.now()+30000,Number(args.deadline))
      for(const target of targets){
        signal.throwIfAborted()
        const info=await delivery.inspect(target.threadId,String(args.workspace),{deadline:deadline()})
        signal.throwIfAborted()
        if(realpathSync(info.thread.cwd)!==args.workspace)throw Error('Watch workspace changed')
      }
      signal.throwIfAborted()
      const until=deadline()
      const timeoutMs=Math.max(0,Math.min(Number(args.timeoutMs),until-Date.now()-1000))
      return delivery.request('wait_threads',{targets,timeoutMs},{deadline:until,signal})
    }
    case 'read_codex_thread': {
      const threadId = String(args.threadId)
      const inspected = await delivery.inspect(threadId)
      const response = await delivery.request('read_thread', { threadId, hostId: 'local', turnLimit: args.turnLimit ?? 10 },
        { scopeBinding: inspected.scopeBinding })
      if (response.thread?.id !== threadId || response.thread?.cwd !== inspected.thread.cwd) throw new Error('Codex task workspace changed during read')
      security.assertCwd(response.thread.cwd)
      return response
    }
    case 'lookup_codex_thread_creation':
      return delivery.lookupCreation({cwd:String(args.cwd),requestId:String(args.requestId),prompt:String(args.prompt)})
    case 'start_codex_thread': {
      const cwd = String(args.cwd)
      security.assertCwd(cwd)
      const created = await delivery.create({ cwd: realpathSync.native(cwd), prompt: String(args.prompt), name: String(args.title),
        requestId: String(args.requestId) })
      return { threadId: created.threadId, projectId: created.projectId, reused: Boolean(created.reused) }
    }
    case 'send_to_codex_thread': {
      const threadId = String(args.threadId)
      const deliveryId = String(args.operationId ?? randomUUID())
      let source:string|undefined
      let prepared = false
      try {
        const sent = await delivery.withThread(threadId, () => delivery.send({ threadId, prompt: String(args.prompt),
          cwd:args.workspace as string|undefined,
          onPrepared: (value:any, inspected:any) => {
            source=value?.responseObservation?.executorThreadId??undefined
            if(args.observedTurnId && value.previousTurnId!==args.observedTurnId) throw Error('Observed turn changed')
            if(typeof args.guard==='function'){
              if(!source||inspected.thread.status?.type!=='active'||inspected.thread.status.activeFlags?.length)throw Error('Original execution no longer active')
              args.guard(source,value?.responseObservation?.watermark,inspected.latestTurn)
            }
            prepared = true
          } }))
        return { threadId, deliveryId, ...(sent.turnId && {turnId:sent.turnId}), ...(source && {source}), deliveryStatus: sent.deliveryStatus }
      } catch (error) {
        // Once the prompt was prepared for Desktop, the send may have happened: report it as unconfirmed for reconciliation.
        if (!prepared) throw error
        return { threadId, deliveryId, deliveryStatus: 'unconfirmed', deliveryNote: error instanceof Error ? error.message : String(error) }
      }
    }
    default: throw new Error(`Unknown Codex Desktop operation ${name}`)
  }
}

/** Codex Desktop facts the panel shows without sending anything to a task. */
export async function codexDesktopFacts(load: () => Promise<Vendor> = loadVendor) {
  const bridge = await load()
  const context = bridge.readCodexAccountContext()
  const socket = bridge.nativeRelayStatus()
  return { account: { status: context.status, reason: context.reason }, socket: { present: socket.enabled, path: socket.socketPath,
    reason: socket.reason }, relayThread: !!bridge.readRelayConfig()?.relayThreadId, desktopNode: bridge.resolveCodexDesktopNodeBin() }
}
