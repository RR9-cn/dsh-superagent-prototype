// The built-in Codex Desktop client and the relay registration the Connections settings change.
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { pointRelayAt, relayRegistration } from '../src/app/codex-connection.ts'
import { builtinCodexBridge } from '../src/executor/codex-bridge.ts'
import { vendorRoot } from '../src/executor/codex-desktop-client.ts'

const VENDOR = '/srv/dsh/vendor/codex-bridge'
const EXTERNAL = `model = "gpt"

[mcp_servers.codex-native-relay]
command = "/Applications/Codex.app/node"
args = ["/srv/codex-mcp-bridge/src/mcp-supervisor.mjs", "native-relay-companion.mjs"]
env_vars = ["CODEX_APP_TOOLS_PIPE_PATH"]

[mcp_servers.other]
command = "other"
args = ["keep"]
`

describe('relay registration', () => {
  it('reads where Codex starts the relay from, and whether that is the vendored supervisor', () => {
    expect(relayRegistration(EXTERNAL, VENDOR)).toEqual({ source: 'external', command: '/Applications/Codex.app/node',
      entry: '/srv/codex-mcp-bridge/src/mcp-supervisor.mjs', envVars: ['CODEX_APP_TOOLS_PIPE_PATH'] })
    expect(relayRegistration('model = "gpt"\n', VENDOR)).toEqual({ source: 'missing', envVars: [] })
    expect(relayRegistration(pointRelayAt(EXTERNAL, VENDOR, '/unused'), VENDOR).source).toBe('dsh')
  })

  it('changes only the relay\'s args, keeping its command, environment and the other servers', () => {
    const after = pointRelayAt(EXTERNAL, VENDOR, '/unused')
    expect(after).toBe(EXTERNAL.replace('/srv/codex-mcp-bridge/src/mcp-supervisor.mjs', `${VENDOR}/src/mcp-supervisor.mjs`))
    const multiline = EXTERNAL.replace(/args = \[(.*)\]\n(?=env_vars)/, 'args = [\n  "/srv/old.mjs",\n  "native-relay-companion.mjs",\n]\n')
    expect(pointRelayAt(multiline, VENDOR, '/unused')).toBe(after)
  })

  it('adds a missing relay table with the runtime Codex Desktop trusts', () => {
    expect(pointRelayAt('model = "gpt"\n', VENDOR, '/Applications/Codex.app/node')).toBe(`model = "gpt"

[mcp_servers.codex-native-relay]
command = "/Applications/Codex.app/node"
args = ["${VENDOR}/src/mcp-supervisor.mjs", "native-relay-companion.mjs"]
env_vars = ["CODEX_APP_TOOLS_PIPE_PATH"]
`)
  })
})

describe('built-in Codex Desktop client', () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-codex-builtin-')))

  it('answers the ticket bridge from in-process calls limited to the ticket\'s workspace', async () => {
    const calls: [string, Record<string, unknown>][] = []
    let roots: readonly string[] = []
    const bridge = builtinCodexBridge(workspace, new AbortController().signal, 1000, undefined, allowed => {
      roots = allowed
      return async (name, args) => {
        calls.push([name, args])
        if (name === 'list_codex_projects') return { projects: [{ path: workspace, label: 'widgets' }] }
        if (name === 'send_to_codex_thread') return { threadId: args.threadId, deliveryId: '6f1d3c2e-8a4b-4c1d-9e2f-1a2b3c4d5e6f', deliveryStatus: 'accepted' }
        return { thread: { id: args.threadId, hostId: 'local', cwd: workspace, status: { type: 'idle' } }, turns: [] }
      }
    })
    expect(roots).toEqual([workspace])
    expect(await bridge.projects()).toEqual([{ path: workspace, label: 'widgets' }])
    expect((await bridge.send('thread-1', 'continue')).deliveryStatus).toBe('accepted')
    expect((await bridge.read('thread-1')).thread.cwd).toBe(workspace)
    expect(calls.map(([name]) => name)).toEqual(['list_codex_projects', 'send_to_codex_thread', 'read_codex_thread'])
    expect(calls[2]![1]).toEqual({ threadId: 'thread-1', turnLimit: 10 })
  })

  it('gives up on a call Codex Desktop does not answer in time, without sending it again', async () => {
    let sent = 0
    const bridge = builtinCodexBridge(workspace, new AbortController().signal, 20, undefined,
      () => async () => { sent++; return new Promise(() => {}) })
    await expect(bridge.send('thread-1', 'continue')).rejects.toThrow()
    expect(sent).toBe(1)
  })

  it.each(['newest_first','oldest_first',undefined])('normalizes a multi-turn Desktop page (%s) before comparing the latest turn', async order => {
    const ids = ['old','middle','latest']
    const bridge = builtinCodexBridge(workspace, new AbortController().signal, 1000, undefined, () => async () => ({
      thread: {id:'t',hostId:'local',cwd:workspace,status:{type:'idle'}},
      page: order ? {order} : undefined,
      turns: (order === 'newest_first' ? [...ids].reverse() : ids).map(id => ({id,status:'completed',items:[]})),
    }))
    expect((await bridge.read('t')).turns.map(t=>t.id)).toEqual(ids)
  })

  it('finds the vendored bridge in the package', () => {
    expect(vendorRoot()).toBe(realpathSync(join(import.meta.dirname, '..', 'vendor', 'codex-bridge')))
  })
})
