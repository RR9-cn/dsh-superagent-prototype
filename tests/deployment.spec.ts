import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Config, machineOf, resolveFeishuBot, type Machine, type Probe } from '../src/deployment.ts'

const exec = promisify(execFile)
let dir: string
let path: string
const program = (file: string, body = ''): string => { writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); return file }
/** Fake lark-cli script body returning canned auth, strict-mode, and bot info responses. */
const lark = (status: object, mode = 'bot', bot: object = { bot: { open_id: 'ou_bot', app_name: 'Widgets Bot' }, code: 0 }): string =>
  `case "$*" in\n  "auth status") echo '${JSON.stringify(status)}' ;;\n  "config strict-mode") echo 'strict-mode: ${mode} (source: profile)' ;;\n  "api GET /open-apis/bot/v3/info --as bot --format ndjson") echo '${JSON.stringify(bot)}' ;;\nesac`
const minimal = (overrides: Record<string, unknown> = {}) => ({ stateDir: join(dir, 'state'), ...overrides })
const machine = (overrides: Partial<Machine> = {}): Machine => ({ ...machineOf(Config(minimal())), ...overrides })
/** Runs commands like worker shells do, but locally: the stand-ins first on PATH, then the system's git. */
const probe: Probe = async argv => (await exec(argv[0]!, argv.slice(1), { env: { PATH: path, HOME: dir } })).stdout
const setupError = (place: string, code: string, values: Record<string, unknown> = {}) => expect.objectContaining({ place, code, values: expect.objectContaining(values) })

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'deployment-'))
  mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true }); mkdirSync(join(dir, 'widgets', 'src'), { recursive: true })
  path = [join(dir, 'state-link', 'worker-bin'), `${join(dir, 'state', 'worker-bin')}/`, join(dir, 'bin'), '/usr/bin', '/bin'].join(':')
  program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', brand: 'lark', identities: { bot: { status: 'ready' } } }))
  // Stale worker shims with the same binary name must be skipped regardless of PATH normalization or symlinks.
  symlinkSync(join(dir, 'state'), join(dir, 'state-link'))
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

// Setup spawns CLI subprocesses that can take several seconds when tests run in parallel.
vi.setConfig({ testTimeout: 30_000 })

describe('configuration schema', () => {
  it('requires only the state directory and reads the editable fields through references', () => {
    expect(() => Config({})).toThrow('stateDir')
    const read = machineOf(Config({ stateDir: join(dir, 'state') }))
    // Limits are volatile references that the loader updates in place and callers read when used.
    expect({ ...read, promptMaxChars: read.promptMaxChars.get(), admissionContextMaxPages: read.admissionContextMaxPages.get(),
      admissionContextTimeoutMs: read.admissionContextTimeoutMs.get() })
      .toEqual({ stateDir: join(dir, 'state'), promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000 })
    expect(() => Config(minimal({ stateDir: 'relative/dir' }))).toThrow()
    expect(() => Config(minimal({ stateDir: '~/dir' }))).toThrow()
    expect(machineOf(Config(minimal({ repositoryPath: '/srv/widgets' }))).repositoryPath).toBe('/srv/widgets')
    expect(() => Config(minimal({ repositoryPath: 'widgets' }))).toThrow()
  })
  it('persists a profile-specific personal Feishu path and rejects relative paths', () => {
    expect(machineOf(Config(minimal({ personalFeishuConfig: '/private/owner.json' }))).personalFeishuConfig).toBe('/private/owner.json')
    expect(() => Config(minimal({ personalFeishuConfig: 'owner.json' }))).toThrow()
  })
  it('leaves the test Jenkins instance disabled unless explicitly enabled', () => {
    const instance = { id: 'acktest', environment: 'test', discovery: 'local-repositories',
      url: 'http://ci-acktest.fshows.com:8888/jenkins/' }
    const legacy = { enabled: true, url: 'https://legacy.invalid/ci/', jobs: ['test'] }
    expect(machineOf(Config(minimal({ jenkins: { instances: [instance] } }))).jenkins?.instances?.[0])
      .toMatchObject({ ...instance, enabled: false, allowHttp: false })
    expect(machineOf(Config(minimal({ jenkinsCollection: legacy }))).jenkinsCollection).toEqual(legacy)
  })
  it('runs direct Codex execution on the built-in client unless an external Bridge launcher is configured', () => {
    const codex = { codexProjectPaths: ['/srv/coding'], dingTalkProfile: 'corp:user' }
    expect(machineOf(Config(minimal(codex))).codexExecutor)
      .toEqual({ workspaces: ['/srv/coding'], dingTalkCli: 'dws', dingTalkProfile: 'corp:user' })
    expect(machineOf(Config(minimal({ ...codex, codexBridgeNode: '/usr/bin/node', codexBridgeLauncher: '/srv/bridge/launcher.mjs' })))
      .codexExecutor?.external).toEqual({ node: '/usr/bin/node', launcher: '/srv/bridge/launcher.mjs' })
    expect(machineOf(Config(minimal({ codexProjectPaths: ['/srv/coding'] }))).codexExecutor).toBeUndefined()
    expect(() => machineOf(Config(minimal({ codexBridgeLauncher: '/srv/bridge/launcher.mjs', ...codex })))).toThrow('codexBridgeNode')
  })
  it('names keys the configuration does not define, and where the values of older keys live now', () => {
    const raw = minimal({ repository: 'acme/widgets', repositoryPath: '/srv/widgets', blockedCommands: [], author: { name: 'Alice' }, extra: 1 })
    expect(() => machineOf(Config(raw))).toThrow('keys it does not use: repository (now the optional local repositoryPath), blockedCommands (now in the Execution settings), author (now prompt text), extra;')
  })
})

describe('setup', () => {
  it('reads the Feishu bot from a bot-only lark-cli, or finds none when the Feishu Source names no CLI', async () => {
    expect(await resolveFeishuBot(machine(), {}, probe, path)).toBeUndefined()
    expect(await resolveFeishuBot(machine(), { cli: 'lark-cli' }, probe, path)).toEqual({ cli: join(dir, 'bin', 'lark-cli'), appId: 'cli_bot', brand: 'lark', botId: 'ou_bot', name: 'Widgets Bot' })
    const refuses = async (code: string, values: Record<string, unknown> = {}) => expect(resolveFeishuBot(machine(), { cli: 'lark-cli' }, probe, path)).rejects.toEqual(setupError('feishu', code, values))
    program(join(dir, 'bin', 'lark-cli'), lark({ identities: { bot: { status: 'ready' } } }))
    await refuses('feishuNoApp')
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'missing' } } }))
    await refuses('feishuBotNotReady', { app: 'cli_bot', status: 'missing' })
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'ready' } } }, 'off'))
    await refuses('feishuUserIdentity', { mode: 'off' })
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'ready' } } }, 'bot', { code: 0, data: {} }))
    await refuses('feishuNoBot')
    program(join(dir, 'bin', 'lark-cli'), 'echo "not configured" >&2; exit 1')
    await refuses('feishuCliFailed', { output: expect.stringContaining('not configured') })
  })
})

it('uses unified collection even when old rollout keys remain in host settings', () => {
  const old = { discoveryMode: 'legacy', codexConsumptionMode: 'legacy', followMode: 'shadow',
    discoveryMatterEnabled: true, discoveryLiveConversations: ['room'], followLiveWorkIds: ['work'],
    followConsumerEnabled: true, followConsumerPush: false, codexDiscoveryEnabled: true, codexDiscoveryApply: true }
  const result = machineOf(Config(minimal(old)))
  for (const key of Object.keys(old)) {
    expect(Config.dict).not.toHaveProperty(key)
    expect(result).not.toHaveProperty(key)
  }
  expect(result.collectionEnabled).toBeUndefined()
  expect(() => machineOf(Config(minimal({unknownConsumer: true})))).toThrow('unknownConsumer')
  expect(machineOf(Config(minimal({collectionEnabled:false}))).collectionEnabled).toBe(false)
})
