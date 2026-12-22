import { key } from '../core/ids.ts'
import { realpathSync } from 'node:fs'
import { delimiter } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { z } from 'zod'
import { loadVendor,codexDesktopCalls, type DesktopCall } from './codex-desktop-client.ts'
import { localCodexDispatchTurns } from './codex-history.ts'

const message = z.object({
  type: z.enum(['userMessage', 'agentMessage']),
  content: z.array(z.object({ text: z.string().optional() })).optional(),
  text: z.string().optional(),
  phase: z.string().optional(),
})
const thread = z.object({
  page: z.object({ order: z.enum(['newest_first', 'oldest_first']).optional() }).optional(),
  thread: z.object({ id: z.string(), hostId: z.literal('local'), kind:z.string().optional(), cwd: z.string(), status: z.object({ type: z.string(),activeFlags:z.array(z.string()).optional() }) }),
  turns: z.array(z.object({ id: z.string(), status: z.string(), items: z.array(z.unknown()) })),
})
const receipt = z.object({ threadId: z.string(), deliveryId: z.string().min(1),turnId:z.string().optional(),source:z.string().optional(), deliveryStatus: z.enum(['accepted', 'unconfirmed']) })

export interface CodexFollowupBridge {
  read(threadId: string): Promise<z.infer<typeof thread>>
  dispatchTurns?(threadId: string, prompt: string): Promise<{ turn: string; source: string }[]>
  send(threadId: string, prompt: string, operationId?:string): Promise<z.infer<typeof receipt>>
}

export interface CodexTicketBridge extends CodexFollowupBridge {
  inspect?(id: string): Promise<z.infer<typeof thread> & { version: string; turnId?: string; itemCount: number }>
  append?(input: {
    operationId: string
    threadId: string
    observedTurnId: string
    prompt: string
    guard: (source?: string, watermark?: unknown, latest?: z.infer<typeof thread>['turns'][number]) => void
  }): Promise<z.infer<typeof receipt>>
  nativeReply?(input: object): Promise<{ status: string; text?: string }>
  locate?(input: object): Promise<number | undefined>
  watch?(
    targets: { threadId: string; afterCursor?: string }[],
    options: { timeoutMs: number; signal: AbortSignal },
  ): Promise<{
    polls: { thread: { id: string; hostId: string }; cursor?: string; changed?: boolean }[]
    wake?: { threadId: string; hostId: string } | null
    errors?: unknown[]
  }>
  lookupCreation?(requestId: string, prompt?: string): Promise<string | undefined>
  projects(): Promise<{ path: string; label: string }[]>
  create(title: string, prompt: string, requestId: string): Promise<string>
  creationTurns(id: string, prompt: string): Promise<string[]>
}

/** The ticket bridge over the Codex Desktop client built into dsh-superagent, bounded by `requestTimeoutMs` like the external one. */
export function builtinCodexBridge(
  workspace: string,
  signal: AbortSignal,
  requestTimeoutMs = 45_000,
  allowedWorkspaces?: readonly string[],
  calls: (roots: readonly string[]) => DesktopCall = codexDesktopCalls,
): CodexTicketBridge {
  workspace = realpathSync(workspace)
  const desktop = calls(allowedWorkspaces ?? [workspace])
  const call: DesktopCall = async (name, args) => {
    signal.throwIfAborted()
    const bounded = AbortSignal.any([
      signal,
      AbortSignal.timeout(requestTimeoutMs),
      ...(args.signal instanceof AbortSignal ? [args.signal] : []),
    ])
    // Native waits are bounded but cannot be interrupted once submitted. Keep
    // the batch occupied until the transport settles, even on local cancellation.
    if (name === 'watch_codex_threads') {
      bounded.throwIfAborted()
      const result = await desktop(name, { ...args, signal: bounded, deadline: Date.now() + requestTimeoutMs })
      bounded.throwIfAborted()
      return result
    }
    // A timed-out call may still complete in Codex Desktop; callers reconcile it as they do an MCP timeout.
    return await new Promise((resolve, reject) => {
      const abort = () => {
        reject(bounded.reason instanceof Error ? bounded.reason : new Error(`Codex Desktop did not answer ${name} in time`))
      }
      bounded.addEventListener('abort', abort, { once: true })
      const guard = args.guard
      if (typeof guard === 'function')
        args = {
          ...args,
          guard: (...values: unknown[]) => {
            bounded.throwIfAborted()
            guard(...values)
          },
        }
      desktop(name, args)
        .then(resolve, reject)
        .finally(() => {
          bounded.removeEventListener('abort', abort)
        })
    })
  }
  const bridge = ticketBridge(workspace, signal, call, true)
  bridge.lookupCreation = async (requestId, prompt) => {
    if (!prompt) return
    return z
      .object({ threadId: z.string().uuid() })
      .nullable()
      .parse(await call('lookup_codex_thread_creation', { cwd: workspace, requestId, prompt }))?.threadId
  }
  bridge.nativeReply = async (input) => (await loadVendor()).readCodexNativeTurnResponse({ ...input, expectedCwd: workspace })
  bridge.locate = async (input) =>
    (await loadVendor()).readCodexNativeTurnResponse({ ...input, expectedCwd: workspace, dispatchOnly: true }).offset
  bridge.append = async (input) => receipt.parse(await call('send_to_codex_thread', { ...input, workspace }))
  bridge.watch = async (targets, options) => {
    options.signal.throwIfAborted()
    return z
      .object({
        polls: z.array(
          z.object({
            thread: z.object({ id: z.string(), hostId: z.literal('local') }),
            cursor: z.string().optional(),
            changed: z.boolean().optional(),
          }),
        ),
        wake: z.object({ threadId: z.string(), hostId: z.literal('local') }).nullish(),
        errors: z.array(z.unknown()).optional(),
      })
      .parse(
        await call('watch_codex_threads', { workspace, targets: targets.map((t) => ({ ...t, hostId: 'local' })), ...options }),
      )
  }
  return bridge
}

/** The ticket bridge over an external Codex Bridge MCP server, started as `node launcher`. */
export function codexBridge(node: string, launcher: string, workspace: string, signal: AbortSignal, requestTimeoutMs = 45_000, allowedWorkspaces?: readonly string[]): CodexTicketBridge {
  workspace = realpathSync(workspace)
  let connection: Promise<Client> | undefined
  const close = (client: Client) => { void client.close().catch(() => {}) }
  signal.addEventListener('abort', () => { if (connection) void connection.then(close, () => {}) }, { once: true })

  function connect() {
    const client = new Client({ name: 'dsh-superagent', version: '0.1.0' })
    const transport = new StdioClientTransport({
      command: node, args: [launcher], cwd: workspace, stderr: 'ignore',
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
        CODEX_BRIDGE_ALLOWED_ROOTS: allowedWorkspaces?.join(delimiter) ?? workspace,
      },
    })
    client.onclose = () => { if (connection === opening) connection = undefined }
    const opening = client.connect(transport, { signal, timeout: 12_000 }).then(() => client, error => {
      if (connection === opening) connection = undefined
      close(client)
      throw error
    })
    return opening
  }

  async function call(name: string, args: Record<string, unknown>) {
    signal.throwIfAborted()
    const open = connection ??= connect()
    const client = await open
    let result
    try {
      result = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: requestTimeoutMs })
    } catch (error) {
      if (connection === open) connection = undefined
      close(client)
      throw error
    }
    if (result.isError) throw new Error(`Codex Bridge could not confirm ${name}`)
    return result.structuredContent
  }
  const bridge=ticketBridge(workspace,signal,call)
  bridge.lookupCreation=async requestId=>{
    const client=await (connection ??= connect())
    const name='lookup_codex_thread_creation'
    if(!(await client.listTools({}, {signal,timeout:requestTimeoutMs})).tools.some(t=>t.name===name && t.annotations?.readOnlyHint===true)) return
    const result=await call(name,{cwd:workspace,requestId})
    return z.object({requestId:z.literal(requestId),threadId:z.string().uuid().nullable()}).parse(result).threadId??undefined
  }
  return bridge
}

function ticketBridge(workspace: string, signal: AbortSignal, call: DesktopCall,builtin=false): CodexTicketBridge {
  const bridge:CodexTicketBridge={
    async projects() {
      return z.object({ projects: z.array(z.object({ path: z.string(), label: z.string() })) })
        .parse(await call('list_codex_projects', {})).projects
    },
    async create(title, prompt, requestId) {
      const result = z.object({ threadId: z.string().uuid() })
        .parse(await call('start_codex_thread', { cwd: workspace, title, prompt, requestId }))
      return result.threadId
    },
    creationTurns: async (id, prompt) => (await localCodexDispatchTurns(workspace, id, prompt, signal, undefined, 'create_thread')).map(match => match.turn),
    dispatchTurns: (id, prompt) => localCodexDispatchTurns(workspace, id, prompt, signal),
    async read(id) {
      const { page, ...history } = thread.parse(await call('read_codex_thread', { threadId: id, turnLimit: 10 }))
      // The executor and collection both use chronological order, with the latest turn last.
      if (page?.order === 'newest_first') history.turns.reverse()
      return history
    },
    async send(threadId, prompt,operationId) {
      return receipt.parse(await call('send_to_codex_thread', { threadId, prompt,...(builtin&&operationId?{operationId,workspace}:{}) }))
    },
  }
  bridge.inspect=async id=>{
    const snapshot=await bridge.read(id)
    if(snapshot.thread.id!==id||realpathSync(snapshot.thread.cwd)!==workspace)throw Error('Thread binding changed')
    const turn=snapshot.turns.at(-1)
    return {...snapshot,version:key(JSON.stringify([snapshot.thread.status,turn])),turnId:turn?.id,itemCount:turn?.items.length??0}
  }
  return bridge
}

/** Match the exact submitted user input and only a final response from that same turn. */
export function codexFollowupTurns(history: Awaited<ReturnType<CodexFollowupBridge['read']>>, prompt: string, nativeTurns: readonly string[] = []) {
  return history.turns.flatMap(turn => {
    const messages = turn.items.flatMap(item => message.safeParse(item).data ?? [])
    if (!nativeTurns.includes(turn.id)
      && !messages.some(item => item.type === 'userMessage' && item.content?.map(part => part.text ?? '').join('') === prompt)) return []
    const final = messages.slice(messages.findLastIndex(item=>item.type==='userMessage'&&item.content?.map(p=>p.text??'').join('')===prompt)+1).reverse().find(item => item.type === 'agentMessage' && item.phase === 'final_answer')?.text
    return [{ id: turn.id, status: turn.status, final }]
  })
}
