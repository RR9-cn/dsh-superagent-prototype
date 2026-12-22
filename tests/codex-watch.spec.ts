import { mkdtempSync, mkdirSync, realpathSync, appendFileSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { vendorRoot } from '../src/executor/codex-desktop-client.ts'
import { builtinCodexBridge } from '../src/executor/codex-bridge.ts'
import { CodexWatch } from '../src/executor/codex-watch.ts'
import { appended, position, type Snapshot } from '../src/executor/codex-position.ts'
import { Store } from '../src/app/store.ts'
const vendor = (name: string) => import(pathToFileURL(join(vendorRoot(), 'src', name + '.mjs')).href)

it('batches bounded native waits, resumes cursors and wakes only changed targets or top-level wake', async () => {
  const { validateDesktopOperation } = await vendor('native-relay')
  const controller = new AbortController(),
    watcher = new CodexWatch(controller.signal)
  const calls: any[] = []
  const bridge = builtinCodexBridge(process.cwd(), controller.signal, 45000, undefined, () => async (name, args) => {
    expect(name).toBe('watch_codex_threads')
    const targets = args.targets as any[]
    validateDesktopOperation('wait_threads', { targets, timeoutMs: args.timeoutMs })
    calls.push(targets)
    return {
      wake: targets.some((t) => t.threadId === '2') ? { hostId: 'local', threadId: '2' } : null,
      polls: targets.map((t) => ({
        thread: { id: t.threadId, hostId: 'local' },
        changed: t.threadId === '0',
        cursor: 'next',
      })),
    }
  })
  const wake = vi.fn()
  for (let n = 0; n < 10; n++)
    watcher.add(String(n), {
      threadId: String(n),
      afterCursor: 'old',
      watch: bridge.watch!,
      wake: (c, changed = true) => {
        if (changed) wake(n, c)
      },
    })
  watcher.remove('9')
  await vi.waitFor(() => expect(calls).toHaveLength(2))
  expect(calls.map((c) => c.length)).toEqual([8, 1])
  expect(calls.flat().every((t) => t.afterCursor === 'old')).toBe(true)
  expect(wake.mock.calls).toEqual([
    [0, 'next'],
    [2, 'next'],
  ])
  for (const timeoutMs of [-1, 15001, 1.5])
    expect(() => validateDesktopOperation('wait_threads', { targets: calls[0], timeoutMs })).toThrow()
  controller.abort()
})
it('rejects historical, ambiguous and wrong-source inputs', () => {
  const prompt = 'a',
    input = (source: string) => ({
      type: 'toolOutput',
      output: `<codex_delegation>\n  <source_thread_id>${source}</source_thread_id>\n  <input>a</input>\n</codex_delegation>`,
    })
  const turn = { id: 'R', items: [input('A')], status: 'inProgress' },
    snapshot = { turns: [turn] } as Snapshot
  const receipt = { prompt, observed: 'R', before: position(turn), source: 'A' }
  turn.items.push(input('B'))
  expect(appended(snapshot, receipt)).toBeUndefined()
  turn.items.push(input('A'))
  expect(appended(snapshot, receipt)?.index).toBe(2)
  turn.items.push(input('A'))
  expect(appended(snapshot, receipt)).toBeUndefined()
})
it('checks two same-turn delegations after separate rollout marks with no visible Desktop tool output', async () => {
  const { captureCodexRolloutWatermark, readCodexNativeTurnResponse } = await vendor('codex-native-response')
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'append-')))
  try {
    const threadId = randomUUID(),
      turnId = randomUUID(),
      executorThreadId = randomUUID()
    const opts = { env: { CODEX_HOME: cwd } }
    mkdirSync(join(cwd, 'sessions/2026/12/22'), { recursive: true })
    const file = join(cwd, 'sessions/2026/12/22', 'rollout-2026-12-22-' + threadId + '.jsonl')
    const write = (type: string, payload: object) => appendFileSync(file, JSON.stringify({ type, payload }) + '\n')
    write('session_meta', { id: threadId, cwd, originator: 'Codex Desktop', source: 'vscode' })
    write('event_msg', { type: 'task_started', turn_id: turnId })
    write('turn_context', { turn_id: turnId, cwd })
    const args = {
      threadId,
      turnId,
      previousTurnId: turnId,
      executorThreadId,
      expectedCwd: cwd,
      desktopEvidence: { latestTurnId: turnId },
    }
    const observations: object[] = []
    let last: object = {}
    for (const prompt of ['Dispatch 1. same', 'Dispatch 2. same']) {
      const watermark = captureCodexRolloutWatermark(args, opts)
      expect(watermark.status, watermark.reason).toBe('available')
      last = { ...args, watermark, prompt }
      observations.push(last)
      const locate = () => readCodexNativeTurnResponse({ ...last, dispatchOnly: true }, opts)
      expect(locate().status).toBe('unavailable')
      write('response_item', {
        type: 'function_call_output',
        name: 'send_message_to_thread',
        namespace: 'codex_app',
        internal_chat_message_metadata_passthrough: { turn_id: turnId },
        output: `<codex_delegation>\n  <source_thread_id>${executorThreadId}</source_thread_id>\n  <input>${prompt}</input>\n</codex_delegation>`,
      })
      expect(locate().status, locate().reason).toBe('delivered')
      expect(readCodexNativeTurnResponse({ ...last, executorThreadId: randomUUID(), dispatchOnly: true }, opts).status).toBe(
        'unavailable',
      )
    }
    write('response_item', {
      type: 'message',
      role: 'assistant',
      phase: 'final_answer',
      id: 'reply',
      turn_id: turnId,
      content: [{ type: 'output_text', text: 'verified' }],
    })
    write('event_msg', { type: 'task_complete', turn_id: turnId })
    const result = readCodexNativeTurnResponse(last, opts)
    expect(result.text, result.reason).toBe('verified')
    const { DesktopTaskDelivery } = await vendor('thread-delivery')
    const thread = { id: threadId, hostId: 'local', cwd, status: { type: 'idle' } }
    let clock = 0
    const delivery = new DesktopTaskDelivery({
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms
      },
      security: { assertThread: vi.fn(), assertCwd: vi.fn() },
      readResponse: (args: object) => readCodexNativeTurnResponse(args, opts),
      relay: {
        requestDesktop: async (operation: string, args: any) => {
          if (operation === 'read_thread') return { executorThreadId, result: { thread, turns: [{ id: turnId }] } }
          expect(operation).toBe('wait_threads')
          expect(args.timeoutMs).toBeLessThanOrEqual(15000)
          return { result: { polls: [{ thread, latestTurn: { id: turnId, status: 'completed' } }] } }
        },
      },
    })
    for (const responseObservation of observations)
      expect(await delivery.wait(threadId, { previousTurnId: turnId, responseObservation, timeoutMs: 18000 })).toMatchObject({
        turnId,
        text: 'verified',
      })
    write('response_item', {
      type: 'function_call_output',
      namespace: 'codex_app',
      name: 'send_message_to_thread',
      internal_chat_message_metadata_passthrough: { turn_id: turnId },
      output: `<codex_delegation>\n  <source_thread_id>${executorThreadId}</source_thread_id>\n  <input>Dispatch 1. same</input>\n</codex_delegation>`,
    })
    expect(readCodexNativeTurnResponse(observations[0], opts).status).toBe('unavailable')
    expect(
      await delivery.wait(threadId, { previousTurnId: turnId, responseObservation: observations[0], timeoutMs: 1500 }),
    ).toMatchObject({ status: 'timeout', text: '' })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
it('upgrades existing V6 inflight constraints on reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'upgrade-')),
    file = join(dir, 'db')
  let store = new Store(file, undefined, true)
  try {
    store.db.exec(`DROP INDEX dispatch_subscription;DROP TRIGGER retire_subscription;ALTER TABLE matter_dispatch DROP COLUMN execution_version;DROP INDEX inflight;DROP INDEX inflight_append;DROP TRIGGER release_inputs;
      ALTER TABLE matter_dispatch DROP COLUMN parent_dispatch;
      ALTER TABLE matter_dispatch DROP COLUMN receipt;
      CREATE UNIQUE INDEX inflight ON matter_dispatch(ticket) WHERE state IN ('pending','running','unknown');`)
    store.close()
    store = new Store(file, undefined, true)
    expect(store.db.prepare("SELECT sql FROM sqlite_master WHERE name='inflight'").get()?.sql).toContain(
      'parent_dispatch IS NULL',
    )
    expect(
      store.db
        .prepare('pragma table_info(matter_dispatch)')
        .all()
        .map((c) => c.name),
    ).toContain('receipt')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('runs the builtin append under the real vendor thread lock and preserves the actual host turn', async () => {
  const { codexDesktopCalls, loadVendor } = await import('../src/executor/codex-desktop-client.ts')
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vendor-test-')))
  try {
    const source = randomUUID(),
      threadId = randomUUID(),
      operationId = randomUUID()
    const events: string[] = []
    const module = await loadVendor()
    class Relay {
      async requestDesktop(operation: string) {
        events.push(operation)
        if (operation === 'read_thread')
          return {
            executorThreadId: source,
            result: {
              thread: { id: threadId, cwd, hostId: 'local', status: { type: 'active', activeFlags: [] } },
              turns: [{ id: 'R1', status: 'inProgress', items: [] }],
            },
          }
        if (operation === 'send_message_to_thread')
          return { executorThreadId: source, result: { threadId, turnId: 'R2', status: 'accepted' } }
        throw Error(operation)
      }
    }
    const desktop = builtinCodexBridge(cwd, new AbortController().signal, 1000, undefined, (roots) =>
      codexDesktopCalls(roots, async () => ({
        ...module,
        NativeDesktopRelay: Relay,
        readCodexAccountContext: () => ({ status: 'verified', fingerprint: 'isolated', reason: '' }),
        DesktopTaskDelivery: class extends module.DesktopTaskDelivery {
          constructor(options: any) {
            super({ ...options, captureResponse: () => ({ status: 'unavailable' }) })
          }
        },
      })),
    )
    const input = {
      operationId,
      threadId,
      observedTurnId: 'R1',
      prompt: 'example',
      guard: () => {
        events.push('claim')
      },
    }
    expect(await desktop.inspect!(threadId)).toMatchObject({ turnId: 'R1', itemCount: 0, version: expect.any(String) })
    events.length = 0
    expect(await desktop.append!(input)).toEqual({
      threadId,
      turnId: 'R2',
      deliveryId: operationId,
      deliveryStatus: 'accepted',
      source,
    })
    expect(events).toEqual(['read_thread', 'claim', 'send_message_to_thread'])
    await expect(desktop.append!({ ...input, observedTurnId: 'R0' })).rejects.toThrow('Observed turn changed')
    expect(events.filter((e) => e === 'claim')).toHaveLength(1)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

it.each(['inspect', 'wait_threads'])(
  'drains an aborted %s before a remaining or replaced subscription can wait again',
  async (phase) => {
    const { codexDesktopCalls, loadVendor } = await import('../src/executor/codex-desktop-client.ts')
    const vendor = await loadVendor()
    const cwd = realpathSync(process.cwd())
    const lifetime = new AbortController()
    const watcher = new CodexWatch(lifetime.signal)
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>()
    const waits: string[][] = []
    const active = new Set<string>(),
      overlap: string[] = []
    let held = false
    class Relay {
      async requestDesktop(operation: string, args: any) {
        const ids = operation === 'read_thread' ? [args.threadId] : args.targets.map((t: any) => t.threadId)
        if (operation === 'wait_threads') waits.push(ids)
        for (const id of ids) {
          if (active.has(id)) overlap.push(id)
          active.add(id)
        }
        if (!held && operation === (phase === 'inspect' ? 'read_thread' : phase)) {
          held = true
          entered.resolve()
          await release.promise
        }
        for (const id of ids) active.delete(id)
        const thread = (id: string) => ({ id, cwd, hostId: 'local' })
        return {
          result:
            operation === 'read_thread'
              ? { thread: thread(args.threadId), turns: [] }
              : { polls: ids.map((id: string) => ({ thread: thread(id), changed: true, cursor: 'next' })) },
        }
      }
    }
    const bridge = builtinCodexBridge(cwd, lifetime.signal, 5000, undefined, (roots) =>
      codexDesktopCalls(roots, async () => ({
        ...vendor,
        NativeDesktopRelay: Relay,
        readCodexAccountContext: () => ({ status: 'verified', fingerprint: 'test', reason: '' }),
      })),
    )
    const wake = vi.fn()
    const add = (id: string) => watcher.add(id, { threadId: id, watch: bridge.watch!, wake: () => wake(id) })
    try {
      add('old')
      add('stay')
      await entered.promise
      watcher.remove('old')
      add('stay')
      await new Promise((resolve) => setTimeout(resolve, 70))
      expect(waits).toHaveLength(phase === 'inspect' ? 0 : 1)
      release.resolve()
      await vi.waitFor(() => expect(wake.mock.calls).toEqual([['stay']]))
      expect(waits).toEqual(phase === 'inspect' ? [['stay']] : [['old', 'stay'], ['stay']])
      expect(overlap).toEqual([])
    } finally {
      release.resolve()
      lifetime.abort()
    }
  },
)
