import { key } from '../../core/index.ts'

export const delegationVersion = 'v2'
export const previousDelegationVersion = 'v1'
export const codexIdPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const id = (value: unknown): string | undefined => typeof value === 'string' && codexIdPattern.test(value) ? value : undefined
const eventId = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[\w:.-]{1,160}$/.test(value) ? value : undefined
const operations = { create_thread: 'create', send_message_to_thread: 'followup' } as const
type Operation = typeof operations[keyof typeof operations]
const operation = (value: unknown) => value === 'create_thread' || value === 'send_message_to_thread' ? operations[value] : undefined
const trigger = (value: unknown): Operation | undefined =>
  value === 'app_tool_create_thread' ? 'create' : value === 'app_tool_send_message' ? 'followup' : undefined

export type TurnState = 'started' | 'completed' | 'interrupted' | 'unknown'
export type EvidenceKind = 'send' | 'receive' | 'read' | 'turn' | 'started' | 'interacted' | 'completed' | 'communication' | 'diagnostic'
export interface Evidence {
  native: string
  at: number
  turn: string
  kind: EvidenceKind
  peer?: string
  peerTurn?: string
  operation?: Operation
  appended?: true
  state?: TurnState
  method?: 'wait_threads' | 'read_thread'
  path?: string
  category?: 'message' | 'final' | 'new-task' | 'unknown'
  triggersTurn?: boolean
  diagnostic?: 'unconfirmed-tool' | 'missing-receipt-id'
}
export interface DelegationContext {
  owns?: boolean
  turn?: string
  context?: boolean
  started?: boolean
  ended?: boolean
  startOperation?: Operation
  contextOperation?: Operation
  contextHasTrigger?: boolean
  conflict?: boolean
  receipts?: (Evidence & { duringTurn?: boolean })[]
  marker?: { from: number; to: number; triggersTurn: boolean }
}

export function evidenceKey(e: Evidence) {
  // Batch observations name one target turn. Other facts use the native event identity.
  if (e.kind === 'read') return key(e.kind, e.native, e.turn, e.peer!, e.peerTurn!)
  if (e.kind === 'send' || e.kind === 'receive') return key(e.kind, e.native)
  return key(e.kind, e.turn, e.native)
}

function obj(input: unknown) {
  if (typeof input !== 'string') return input
  try { return JSON.parse(input) } catch { return undefined }
}

function resultOf(item: any) {
  const result = item.result
  if (item.error != null || item.status !== 'completed' || !result || result.is_error === true ||
    result.isError === true || result.success === false) return
  const content = result.content ?? result.contentItems
  const text = Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : undefined
  const decoded = obj(result.structuredContent ?? result.structured_content ?? text ?? result)
  if (decoded && decoded.error == null && decoded.is_error !== true && decoded.isError !== true && decoded.success !== false) return decoded
}

function turnStatus(value: unknown): TurnState {
  switch (value) {
    case 'completed': return 'completed'
    case 'interrupted': case 'aborted': case 'failed': return 'interrupted'
    case 'inProgress': case 'in_progress': case 'running': return 'started'
    default: return 'unknown'
  }
}

function desktopTool(base: Pick<Evidence, 'native' | 'at' | 'turn'>, owner: string, item: any): Evidence[] {
  if (item.server !== 'codex_app') return []
  const op = operation(item.tool)
  if (!op && item.tool !== 'read_thread' && item.tool !== 'wait_threads') return []
  const args = obj(item.arguments)
  const result = resultOf(item)
  if (!args || !result || args.hostId !== undefined && args.hostId !== 'local') return []
  if (op) {
    const peer = id(result.threadId ?? (op === 'create' ? result.conversationId : undefined))
    const suppliedTurn = result.turnId ?? result.firstTurn?.turnId
    const peerTurn = id(suppliedTurn)
    const host = result.hostId === undefined && op === 'followup' ? args.hostId : result.hostId
    if (!peer || peer === owner || host !== 'local' || (suppliedTurn != null && !peerTurn) ||
      (result.turnId != null && result.firstTurn?.turnId != null && result.turnId !== result.firstTurn.turnId) ||
      (result.threadId != null && result.conversationId != null && result.threadId !== result.conversationId) ||
      (result.status != null && !['accepted', 'sent', 'created', 'completed', 'success'].includes(result.status)) ||
      (result.firstTurn != null && result.firstTurn.status !== 'accepted') ||
      (op === 'followup' && id(args.threadId) !== peer)) return []
    return [{ ...base, kind: 'send', operation: op, peer, peerTurn }]
  }

  const observes = (thread: any, turns: unknown, request: any, timedOut = false): Evidence[] => {
    const peer = id(thread?.id)
    if (!peer || peer === owner || thread.hostId !== 'local' || request?.threadId !== peer ||
      (request.hostId != null && request.hostId !== 'local') || !Array.isArray(turns)) return []
    return turns.flatMap(turn => {
      const peerTurn = id(turn?.id)
      if (!peerTurn) return []
      const state = turnStatus(turn.status)
      return [{ ...base, kind: 'read', method: item.tool, peer, peerTurn,
        state: timedOut && (state === 'completed' || state === 'interrupted') ? 'unknown' : state }]
    })
  }
  if (item.tool === 'read_thread') return observes(result.thread, result.turns ?? result.thread?.turns, args)
  if (!Array.isArray(args.targets) || !Array.isArray(result.polls) || typeof result.timedOut !== 'boolean') return []
  return result.polls.flatMap((poll: any) => {
    const targets = args.targets.filter((target: any) => target?.threadId === poll?.thread?.id)
    return targets.length === 1 ? observes(poll.thread, [poll.latestTurn], targets[0], result.timedOut) : []
  })
}

const startTypes = ['task_started', 'turn_started']
const completedTypes = ['task_complete', 'task_completed', 'turn_complete', 'turn_completed']
const interruptedTypes = ['task_aborted', 'turn_aborted', 'task_failed', 'turn_failed', 'turn_interrupted']
const pathValue = (value: unknown) => typeof value === 'string' && /^\/root(?:\/[\w.-]{1,80}){0,12}$/.test(value) ? value : undefined

export function ownsSession(row: any, thread: string) {
  const payload = row?.payload
  return row?.type === 'session_meta' && payload?.id === thread && !payload.forked_from_id &&
    !payload.forked_from_thread_id && !payload.source?.subagent
}

/** Parse only native envelopes. Prompt text and complete tool results never leave this function. */
export function decodeDelegation(row: any, state: DelegationContext, owner: string, cwd: string, workspace: string, from: number, to: number) {
  const facts: Evidence[] = []
  let explained: DelegationContext['marker']
  const marker = state.marker
  delete state.marker
  const p = row?.payload
  if (row?.type === 'session_meta') {
    Object.assign(state, { owns: ownsSession(row, owner), turn: undefined, context: undefined,
      started: undefined, ended: undefined, startOperation: undefined, contextOperation: undefined, contextHasTrigger: undefined, conflict: undefined, receipts: undefined })
    return { facts, explained }
  }
  if (!p || !Number.isFinite(Date.parse(row.timestamp))) return { facts, explained }
  const at = Date.parse(row.timestamp)
  const event = row.type === 'event_msg'
  const response = row.type === 'response_item'
  const metadata = p.internal_chat_message_metadata_passthrough
  const threads = [p.thread_id, p.turn_attribution?.thread_id, metadata?.thread_id]
  if (threads.some(value => value != null && value !== owner)) return { facts, explained }
  const turnIds = [p.turn_id, p.turn_attribution?.turn_id, metadata?.turn_id].filter(value => value != null)
  if (new Set(turnIds).size > 1) return { facts, explained }
  const explicitTurn = id(turnIds[0])
  const turn = explicitTurn ?? state.turn
  const start = event && startTypes.includes(p.type)
  if ((row.type === 'turn_context' || start) && explicitTurn) {
    if (explicitTurn !== state.turn) {
      Object.assign(state, { turn: explicitTurn, context: undefined, started: undefined, ended: undefined,
        startOperation: undefined, contextOperation: undefined, contextHasTrigger: undefined, conflict: undefined,
        receipts: state.receipts?.filter(fact => fact.turn === explicitTurn) })
    }
    if (start) {
      const kinds = [p.turn_attribution?.turn_trigger, p.turn_trigger, metadata?.turn_trigger].filter(value => value != null)
      const op = trigger(kinds[0])
      state.conflict ||= new Set(kinds).size > 1 || state.started === true && state.startOperation !== op
      state.started = true
      state.startOperation = op
    } else {
      state.context = p.cwd === cwd || p.cwd === workspace
      state.contextOperation = trigger(p.turn_trigger)
      state.contextHasTrigger = p.turn_trigger != null
      state.conflict ||= !state.context
    }
  }
  if (!state.owns || !turn) return { facts, explained }
  if (row.type === 'inter_agent_communication_metadata' && typeof p.trigger_turn === 'boolean' &&
    Object.keys(p).every(name => name === 'trigger_turn')) {
    state.marker = { from, to, triggersTurn: p.trigger_turn }
  }

  if (response && p.type === 'function_call_output' && p.namespace === 'codex_app' && explicitTurn) {
    const op = operation(p.name)
    const native = eventId(p.id ?? p.call_id)
    const source = typeof p.output === 'string' &&
      /^<codex_delegation>\n  <source_thread_id>([\da-fA-F-]{36})<\/source_thread_id>\n  <input>[\s\S]*<\/input>\n<\/codex_delegation>$/.exec(p.output)?.[1]
    const peer = id(source)
    const active = turn === state.turn
    if (op && peer && peer !== owner && id(metadata?.turn_id) === turn && !(active && state.ended)) {
      if (native) {
        const receipts = state.receipts ??= []
        receipts.push({ native, at, turn, peer, kind: 'receive', operation: op, duringTurn: active && state.started })
      } else {
        facts.push({ native: key(turn, op, String(at)), at, turn, kind: 'diagnostic', diagnostic: 'missing-receipt-id' })
      }
    }
  }
  if (state.receipts && state.receipts.length > 64) state.receipts = state.receipts.slice(-64)
  if (state.context && state.started && !state.conflict && state.receipts?.length) {
    for (const { duringTurn, ...receipt } of state.receipts) {
      if (receipt.turn !== state.turn || state.contextHasTrigger && state.contextOperation !== state.startOperation) continue
      // The turn trigger describes how the turn began. A native send can steer it while it is running.
      if (receipt.operation === state.startOperation) facts.push(receipt)
      else if (receipt.operation === 'followup' && duringTurn) facts.push({ ...receipt, appended: true })
    }
    state.receipts = state.receipts.filter(receipt => receipt.turn !== state.turn).slice(-64)
  }

  if (event && p.type === 'item_completed' && p.item?.type === 'McpToolCall' && p.thread_id === owner && explicitTurn) {
    const native = eventId(p.item.id)
    if (native) {
      facts.push(...desktopTool({ native, at, turn }, owner, p.item))
      if (!facts.some(fact => fact.native === native) && p.item.server === 'codex_app' &&
        (operation(p.item.tool) || ['read_thread', 'wait_threads'].includes(p.item.tool)) && !resultOf(p.item)) {
        facts.push({ native, at, turn, kind: 'diagnostic', diagnostic: 'unconfirmed-tool' })
      }
    }
  }
  if (event && (start || completedTypes.includes(p.type) || interruptedTypes.includes(p.type))) {
    const phase = start ? 'started' : completedTypes.includes(p.type) ? 'completed' : 'interrupted'
    const native = eventId(p.id) ?? key(turn, phase, String(at))
    if (!start && turn === state.turn) state.ended = true
    facts.push({ native, at, turn, kind: 'turn', state: phase, operation: start ? state.startOperation : undefined })
  }
  const activity = event && (p.type === 'sub_agent_activity' ? p :
    ['item_completed', 'item_started'].includes(p.type) && p.item?.type === 'SubAgentActivity' ? p.item.activity ?? p.item : undefined)
  if (activity && p.thread_id === owner && explicitTurn) {
    const peer = id(activity.agent_thread_id)
    const path = pathValue(activity.agent_path)
    const phase = activity.kind ?? activity.activity_type ?? activity.activity ?? activity.state ?? activity.status ?? activity.type
    if (peer && peer !== owner && path && ['started', 'interacted', 'completed'].includes(phase)) {
      const native = eventId(activity.id ?? p.item?.id ?? p.id) ?? key(turn, peer, phase, String(at))
      facts.push({ native, at, turn, peer, kind: phase, path: key(path) })
    }
  }
  if (marker && response && p.type === 'agent_message') {
    const author = pathValue(p.author)
    const recipient = pathValue(p.recipient)
    const native = eventId(p.id)
    const annotations = metadata?.content_item_metadata
    const collaboration = Array.isArray(p.content) && Array.isArray(annotations) && annotations.length === p.content.length &&
      annotations.length > 0 && annotations.every(part => part?.provenance?.type === 'tool' && part.provenance.namespace === 'collaboration')
    if (collaboration &&
      author && author !== '/root' && recipient === '/root' && native && explicitTurn === state.turn) {
      const heading = typeof p.content === 'string' ? p.content : Array.isArray(p.content) ? p.content[0]?.text : p.message
      const type = typeof heading === 'string' ? /^\s*Message Type: (FINAL_ANSWER|MESSAGE|NEW_TASK)\b/.exec(heading)?.[1] : undefined
      const category = type === 'FINAL_ANSWER' ? 'final' : type === 'MESSAGE' ? 'message' : type === 'NEW_TASK' ? 'new-task' : 'unknown'
      facts.push({ native, at, turn, kind: 'communication', path: key(author), category, triggersTurn: marker.triggersTurn })
      explained = marker
    }
  }
  return { facts, explained }
}
