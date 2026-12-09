/** The Codex Desktop connection the panel shows: relay registration and health, account, dispatch roots and bound threads. */
import { chmodSync, existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { Ticket } from '../core/index.ts'
import { codexDesktopCalls, codexDesktopFacts, vendorRoot } from '../executor/codex-desktop-client.ts'
import { codexTicket } from '../executor/codex-executor.ts'
import type { Store } from './store.ts'

export const RELAY_SERVER = 'codex-native-relay'
const SECTION = /^\s*\[\s*mcp_servers\s*\.\s*(?:"codex-native-relay"|codex-native-relay)\s*\]\s*(?:#.*)?$/
const HEADER = /^\s*\[/

export type RelaySource = 'dsh' | 'external' | 'missing'
export interface RelayRegistration { source: RelaySource; command?: string; entry?: string; envVars: string[] }
export interface RelayCheck { available: boolean; reason?: string; localProjects?: number; at: string }

/** The lines of the relay's `[mcp_servers.codex-native-relay]` table, as [start, end) indexes, or undefined. */
function section(lines: readonly string[]): [number, number] | undefined {
  const start = lines.findIndex(line => SECTION.test(line))
  if (start < 0) return undefined
  const next = lines.findIndex((line, index) => index > start && HEADER.test(line))
  return [start, next < 0 ? lines.length : next]
}
/** One key of the table: its value text, joined across lines for a multi-line array, and the lines it spans. */
function entry(lines: readonly string[], [start, end]: [number, number], key: string): { text: string; from: number; to: number } | undefined {
  const pattern = new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`)
  for (let index = start + 1; index < end; index++) {
    const found = pattern.exec(lines[index]!)
    if (!found) continue
    let text = found[1]!.trim(), to = index + 1
    if (text.startsWith('[')) while (!text.includes(']') && to < end) text += lines[to++]!.trim()
    return { text, from: index, to }
  }
  return undefined
}
const strings = (text: string | undefined): string[] => text
  ? [...text.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map(match => match[2] ?? JSON.parse(`"${match[1]}"`) as string) : []
const supervisor = (vendor: string) => join(vendor, 'src', 'mcp-supervisor.mjs')
const same = (a: string, b: string) => { try { return realpathSync(a) === realpathSync(b) } catch { return a === b } }

/** Where Codex Desktop starts the relay from, read from its `config.toml` text. */
export function relayRegistration(config: string, vendor: string): RelayRegistration {
  const lines = config.split('\n')
  const range = section(lines)
  if (!range) return { source: 'missing', envVars: [] }
  const command = strings(entry(lines, range, 'command')?.text)[0]
  const [script] = strings(entry(lines, range, 'args')?.text)
  return { source: script && same(script, supervisor(vendor)) ? 'dsh' : 'external', ...(command ? { command } : {}),
    ...(script ? { entry: script } : {}), envVars: strings(entry(lines, range, 'env_vars')?.text) }
}

/**
 * `config.toml` text whose relay starts from the vendored supervisor. An existing table keeps its command, environment and
 * every other key; only `args` changes. A missing table is added with `node`, the runtime Codex Desktop trusts.
 */
export function pointRelayAt(config: string, vendor: string, node: string): string {
  const args = `args = [${[supervisor(vendor), 'native-relay-companion.mjs'].map(value => JSON.stringify(value)).join(', ')}]`
  const lines = config.split('\n')
  const range = section(lines)
  if (!range) {
    const table = [`[mcp_servers.${RELAY_SERVER}]`, `command = ${JSON.stringify(node)}`, args, 'env_vars = ["CODEX_APP_TOOLS_PIPE_PATH"]']
    return `${config.replace(/\n*$/, '')}${config.trim() ? '\n\n' : ''}${table.join('\n')}\n`
  }
  const current = entry(lines, range, 'args')
  if (current) lines.splice(current.from, current.to - current.from, args)
  else lines.splice(range[0] + 1, 0, ...(entry(lines, range, 'command') ? [] : [`command = ${JSON.stringify(node)}`]), args)
  return lines.join('\n')
}

const codexHome = () => process.env.CODEX_HOME || join(homedir(), '.codex')
const configPath = () => join(codexHome(), 'config.toml')
const readConfig = () => existsSync(configPath()) ? readFileSync(configPath(), 'utf8') : ''

/** Replaces `file` atomically, keeping its permissions. */
function replace(file: string, text: string): void {
  const mode = existsSync(file) ? statSync(file).mode & 0o777 : 0o600
  const temporary = join(dirname(file), `.${randomBytes(6).toString('hex')}.tmp`)
  writeFileSync(temporary, text, { mode, flag: 'wx' })
  chmodSync(temporary, mode)
  renameSync(temporary, file)
}

export interface CodexConnectionHost {
  store: Store
  /** Dispatch roots from `codexProjectPaths`. */
  roots: readonly string[]
  /** How direct execution reaches Codex Desktop, or `off` when it is not configured. */
  mode: 'builtin' | 'external' | 'off'
}

/** Tracks the relay's last known health and builds the panel's connection view. */
export class CodexConnection {
  private last: RelayCheck | undefined
  constructor(private readonly host: CodexConnectionHost) {}

  /** What `GET state` carries: enough for the overview to say the relay is down. */
  summary() { return { mode: this.host.mode, ...(this.last ? { relay: this.last } : {}) } }

  /** Asks Codex Desktop, through the relay, for its projects; never throws. */
  async check(): Promise<RelayCheck> {
    const at = new Date().toISOString()
    try {
      const status = await codexDesktopCalls(this.host.roots.length ? this.host.roots : [homedir()])('codex_bridge_status', {}) as
        { available: boolean; reason?: string; localProjects?: number }
      this.last = { available: status.available, ...(status.reason ? { reason: status.reason } : {}),
        ...(status.localProjects !== undefined ? { localProjects: status.localProjects } : {}), at }
    } catch (error) {
      this.last = { available: false, reason: error instanceof Error ? error.message : String(error), at }
    }
    return this.last
  }

  async view() {
    const vendor = vendorRoot()
    const [relay, facts] = await Promise.all([this.check(), codexDesktopFacts()])
    const threads = this.host.store.tickets.open().flatMap((ticket: Ticket) => {
      const codex = codexTicket(this.host.store, ticket)
      return codex ? [{ ticketId: ticket.id, title: ticket.title, workspace: codex.workspace, threadId: codex.threadId ?? null, state: codex.state }] : []
    })
    return {
      mode: this.host.mode, roots: [...this.host.roots], relay, account: facts.account,
      socket: facts.socket, relayThread: facts.relayThread, registration: relayRegistration(readConfig(), vendor),
      vendor: supervisor(vendor), configPath: configPath(), threads,
    }
  }

  /** Points Codex Desktop's relay at the vendored supervisor; Codex Desktop loads it once the relay reconnects. */
  async install(): Promise<{ changed: boolean; registration: RelayRegistration }> {
    const vendor = vendorRoot()
    const before = readConfig()
    if (relayRegistration(before, vendor).source === 'dsh') return { changed: false, registration: relayRegistration(before, vendor) }
    const facts = await codexDesktopFacts()
    const after = pointRelayAt(before, vendor, facts.desktopNode.path)
    replace(configPath(), after)
    return { changed: true, registration: relayRegistration(after, vendor) }
  }
}
export type CodexConnectionView = Awaited<ReturnType<CodexConnection['view']>>
