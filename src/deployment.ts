/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import type { ConsumerMode } from './app/discovery-consumer.ts'
import type { JenkinsConfig } from './app/collection/jenkins.ts'
import type { JenkinsInstance } from './app/collection/jenkins-local.ts'
import { LIMITS } from './limits.ts'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { runAsWorker, sameDirectory, withoutDirectory, workerBin } from './infra/environment.ts'
import { SetupError } from './setup.ts'

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const absolute = (description: string) => s.string().pattern(/^\//).description(`${description} Absolute path.`)
const JenkinsInstanceSchema: s<JenkinsInstance> = s.object({
  id: s.string(),
  name: s.string(),
  environment: s.string(),
  url: s.string(),
  allowHttp: s.boolean().default(false),
  enabled: s.boolean().default(false),
  discovery: s.string(),
})
const JenkinsConfigSchema: s<{ instances?: JenkinsInstance[] }> = s.object({ instances: s.array(JenkinsInstanceSchema) })

/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir` remounts the plugin. */
export const Config = s.object({
  stateDir: absolute('Directory for the database, locks, worker shims, the agent\'s git configuration and, by default, the ticket directories.').required(),
  personalFeishuConfig: absolute('Private owner-only Feishu configuration file.'),
  repositoryPath: absolute('Optional local Git worktree for read-only assessment context.'),
  memoryVaultPath: absolute('Dedicated Obsidian vault for SuperAgent short- and long-term memory.'),
  dingTalkMemoryPull: s.boolean().default(true).description('Periodically read DingTalk for short-term memory when the Vault is configured.'),
  dingTalkIsolatedRouting: s.boolean().default(true).description('Route explicit DingTalk candidates in isolated sessions. Turn off to restore main-session routing.'),
  codexBridgeNode: absolute('Node executable for an external Codex Bridge; only read together with codexBridgeLauncher.'),
  codexBridgeLauncher: absolute('Optional external Codex Bridge MCP launcher. Without it, direct Codex execution uses the built-in client.'),
  dreamingOpenVikingCli: absolute('Legacy Dreaming configuration. Move this value to dsh-dreaming.'),
  dreamingAutoMaintenance: s.boolean().default(false).description('Legacy Dreaming configuration. Move this value to dsh-dreaming.'),
  // Accept the retired single-project configuration when loading existing profiles.
  dreamingProject: s.string(),
  dreamingOpenVikingPeers: s.array(s.string()),
  codexProjectPaths: s.array(absolute('Local root containing Codex projects eligible for dispatch and session evidence.')),
  dingTalkCli: s.string().default('dws'),
  dingTalkProfile: s.string(),
  followConsumerEnabled: s.boolean().default(false).description('Read-only DingTalk follow-up consumption diagnostics.'),
  followConsumerPush: s.boolean().default(true).description('Wake follow-up diagnostics after collection commits.'),
  discoveryMode: s.union(['legacy', 'shadow', 'live']).default('legacy'),
  discoveryMatterEnabled: s.boolean().default(false),
  discoveryLiveConversations: s.array(s.string()),
  followLiveWorkIds: s.array(s.string()),
  followMode: s.union(['legacy', 'shadow', 'live']).default('legacy'),
  codexDiscoveryEnabled: s.boolean().default(false),
  codexDiscoveryApply: s.boolean().default(false),
  codexConsumptionMode: s.union(['legacy', 'shadow', 'live']).default('live'),
  collectionEnabled: s.boolean().default(true).description('Index messages and source coverage for the local Collection panel.'),
  jenkins: JenkinsConfigSchema,
  jenkinsCollection: s.object({
    enabled: s.boolean().default(false),
    url: s.string().description('HTTPS URL of the read-only Jenkins controller.'),
    jobs: s.array(s.string()).description('Explicit full Jenkins job paths visible to the read-only account.'),
  }),
  // Retired HiFox pilot fields are accepted so existing DSH profiles can still load. Nothing reads them.
  hiFoxEnabled: s.boolean(),
  hiFoxCli: s.string(),
  hiFoxSpace: s.string(),
  hiFoxAgent: s.string(),
  hiFoxComputer: s.string(),
  hiFoxProject: s.string(),
  hiFoxLogstore: s.string(),
  hiFoxAliyunCli: s.string(),
  hiFoxSlsProfile: s.string(),
  hiFoxRequireVpn: s.boolean(),
  dingTalkConversationId: s.string(),
  dingTalkRepliesEnabled: s.boolean(),
  dingTalkClarificationGroup: s.string(),
  dingTalkClarificationResponder: s.string(),
  promptMaxChars: s.number().min(LIMITS.promptMaxChars.min).max(LIMITS.promptMaxChars.max).step(1).default(100000)
    .description('Largest saved prompt configuration, in characters.').volatile(),
  admissionContextMaxPages: s.number().min(LIMITS.admissionContextMaxPages.min).max(LIMITS.admissionContextMaxPages.max).step(1).default(10)
    .description('Pages of thread context one assessment may read.').volatile(),
  admissionContextTimeoutMs: s.number().min(LIMITS.admissionContextTimeoutMs.min).max(LIMITS.admissionContextTimeoutMs.max).step(1)
    .default(15000).description('Time limit of one context read during an assessment, in milliseconds.').volatile(),
})
export type DeploymentConfig = ReturnType<typeof Config>
export interface Machine {
  stateDir: string
  personalFeishuConfig?: string
  repositoryPath?: string
  memoryVaultPath?: string
  dingTalkMemoryPull?: boolean
  dingTalkIsolatedRouting?: boolean
  codexProjectPaths?: string[]
  codexDiscoveryEnabled?: boolean
  codexDiscoveryApply?: boolean
  codexConsumptionMode?: 'legacy' | 'shadow' | 'live'
  collectionEnabled?: boolean
  discoveryMode?: ConsumerMode
  discoveryMatterEnabled?: boolean
  discoveryLiveConversations?: string[]
  followLiveWorkIds?: string[]
  followMode?: ConsumerMode
  followConsumerEnabled?: boolean
  followConsumerPush?: boolean
  jenkins?: JenkinsConfig
  jenkinsCollection?: JenkinsConfig
  /** Direct Codex execution; `external` names an external Codex Bridge MCP server, otherwise the built-in client is used. */
  codexExecutor?: { dedicatedReselection?: boolean; external?: { node: string; launcher: string }; workspaces: string[]; dingTalkCli: string; dingTalkProfile: string
    /** How long new inputs must stop arriving before they go to Codex together; not configurable, tests shorten it. */
    inputQuietMs?: number }
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
}
const MOVED: Record<string, string> = {
  repository: 'the optional local repositoryPath', branchPrefix: 'in the prepare command of the Execution settings',
  feishu: 'on the Feishu Source', author: 'prompt text',
  worktreeRoot: 'the ticket directory of the Execution settings', blockedCommands: 'in the Execution settings',
}

/** Read machine settings and reject unknown configuration keys (naming where deprecated keys moved). */
export function machineOf(config: DeploymentConfig): Machine {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length) throw new Error(`dsh-superagent configuration has keys it does not use: ${unknown.map(key => MOVED[key] ? `${key} (now ${MOVED[key]})` : key).join(', ')}; docs/006-deployment.md lists the keys`)
  const { stateDir, repositoryPath, memoryVaultPath, dingTalkMemoryPull, dingTalkIsolatedRouting, codexBridgeNode, codexBridgeLauncher, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs,
    codexProjectPaths, dingTalkCli, dingTalkProfile, codexConsumptionMode, codexDiscoveryEnabled, codexDiscoveryApply, collectionEnabled, followConsumerEnabled, followConsumerPush, discoveryMode, discoveryMatterEnabled, discoveryLiveConversations, followMode, followLiveWorkIds, jenkins, jenkinsCollection } = config
  if (codexBridgeLauncher && (!codexBridgeNode || !codexProjectPaths?.length || !dingTalkProfile)) {
    throw new Error('Direct Codex requires codexBridgeNode, codexProjectPaths, and dingTalkProfile')
  }
  return { stateDir, ...(config.personalFeishuConfig && { personalFeishuConfig: config.personalFeishuConfig }), ...(codexConsumptionMode && codexConsumptionMode !== 'live' && { codexConsumptionMode }), ...(codexDiscoveryEnabled && { codexDiscoveryEnabled }), ...(codexDiscoveryApply && { codexDiscoveryApply }), ...(discoveryMode !== 'legacy' && { discoveryMode }), ...(discoveryMatterEnabled && { discoveryMatterEnabled }),
    ...(discoveryLiveConversations?.length && { discoveryLiveConversations }), ...(followMode !== 'legacy' && { followMode }),
    ...(followLiveWorkIds?.length && { followLiveWorkIds }), ...(followConsumerEnabled ? { followConsumerEnabled } : {}), ...(followConsumerPush === false ? { followConsumerPush } : {}), ...(collectionEnabled === false ? { collectionEnabled } : {}),
    ...(jenkins?.instances?.length ? { jenkins } : jenkinsCollection?.enabled === true ? { jenkinsCollection } : {}), ...(dingTalkMemoryPull === false ? { dingTalkMemoryPull } : {}), ...(repositoryPath ? { repositoryPath } : {}),
    ...(dingTalkIsolatedRouting === false ? { dingTalkIsolatedRouting } : {}),
    ...(codexProjectPaths?.length ? { codexProjectPaths } : {}),
    ...(memoryVaultPath ? { memoryVaultPath } : {}),
    ...(codexProjectPaths?.length && dingTalkProfile ? { codexExecutor: { ...(process.env.SUPERAGENT_DEDICATED_RESELECTION === '1' && {dedicatedReselection:true}), workspaces: codexProjectPaths, dingTalkCli, dingTalkProfile,
      ...(codexBridgeLauncher && codexBridgeNode ? { external: { node: codexBridgeNode, launcher: codexBridgeLauncher } } : {}) } } : {}),
    promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }
}

export const FeishuBotSchema = z.object({ cli: z.string().trim().default('') })
/** Source configuration keys that affect deployment setup and trigger a restart when changed. */
export const SETUP_FIELDS: Readonly<Record<string, readonly string[]>> = { feishu: Object.keys(FeishuBotSchema.shape) }

export interface Deployment extends Machine {
  feishu?: FeishuBot
}
export interface FeishuBot { cli: string; appId: string; brand: 'feishu' | 'lark'; botId: string; name: string }

/** Resolve a command name or absolute path to an executable file, ignoring the worker shim directory. */
export function executable(name: string, path: string, exclude?: string): string {
  if (name.includes('/') && !isAbsolute(name)) throw new Error(`${name} must be a command name or an absolute path`)
  const candidates = isAbsolute(name) ? [name] : path.split(delimiter).filter(dir => isAbsolute(dir) && !(exclude && sameDirectory(dir, exclude))).map(dir => join(dir, name))
  for (const candidate of candidates) {
    try { if (statSync(candidate).isFile()) { accessSync(candidate, constants.X_OK); return candidate } }
    catch { /* Not an executable file here; try the next PATH directory. */ }
  }
  throw new Error(`${name} is not an executable file${isAbsolute(name) ? '' : ' on PATH'}`)
}

export type Probe = (argv: string[]) => Promise<string>
/** Run startup checks through DSH's worker subprocess service with worker shims removed from PATH. */
export function workerProbe(subprocess: SubprocessRuntime, stateDir: string, cwd: string, signal: AbortSignal): Probe {
  const path = withoutDirectory(process.env.PATH ?? '', workerBin(stateDir))
  return argv => runAsWorker(subprocess, ['env', `PATH=${path}`, ...argv], cwd, AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
}

function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined }
  return schema.safeParse(value).data
}

const AuthStatus = z.object({ appId: z.string().regex(/^cli_[A-Za-z0-9]+$/), brand: z.enum(['feishu', 'lark']).default('feishu'), identities: z.object({ bot: z.object({ status: z.string() }) }) })
const BotInfo = z.object({ bot: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), app_name: z.string().default('') }) })
/**
 * Verify that the configured Feishu CLI is authenticated as a bot and restricted to strict mode `bot`.
 * Workers invoke this CLI as `lark-cli`, so a CLI that also permits a user identity would let workers act as that user.
 */
export async function resolveFeishuBot(machine: Machine, feishu: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<FeishuBot | undefined> {
  const { cli: name } = FeishuBotSchema.parse(feishu ?? {})
  if (!name) return undefined
  const fail = (error: unknown): never => { throw error instanceof SetupError ? error : new SetupError('feishuCliFailed', { output: reason(error) }) }
  let cli = ''
  try { cli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { fail(error) }
  const run = (...args: string[]): Promise<string> => probe(['env', 'LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1', 'LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1', cli, ...args]).catch(fail)
  const text = await run('auth', 'status')
  const status = parsed(AuthStatus, text.slice(text.indexOf('{')))
  if (!status) return fail(new SetupError('feishuNoApp'))
  if (status.identities.bot.status !== 'ready') fail(new SetupError('feishuBotNotReady', { app: status.appId, status: status.identities.bot.status }))
  const mode = /strict-mode:\s*(\w+)/.exec(await run('config', 'strict-mode'))?.[1]
  if (mode !== 'bot') fail(new SetupError('feishuUserIdentity', { mode: mode ?? 'unknown' }))
  // `--format json` unwraps only `data`, whereas this endpoint returns the payload under `bot`.
  const info = parsed(BotInfo, (await run('api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson')).split('\n')[0] ?? '')
  if (!info) return fail(new SetupError('feishuNoBot'))
  return { cli, appId: status.appId, brand: status.brand, botId: info.bot.open_id, name: info.bot.app_name }
}
