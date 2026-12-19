import { execFile } from 'node:child_process'
import { readdir, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

export const acktestUrl = 'http://ci-acktest.fshows.com:8888/jenkins/'
export const verifiedJobs = [
  'storemate-agent-gateway', 'storemate-ai-billing-service', 'storemate-merchant',
  'storemate-channel', 'storemate-consumer', 'storemate-merchant-entry-h5', 'storemate-data-batch',
]
export const validJob = (job: string) => {
  const parts = job.split('/')
  return parts.length <= 10 && parts.every(part => /^[\w.@+ -]{1,160}$/.test(part) && part !== '.' && part !== '..')
}

export function scmIdentity(remote: string) {
  const ssh = /^(?:[\w.-]+@)?([\w.-]+):([^/].*)$/.exec(remote)
  let url: URL
  try { url = new URL(ssh ? `ssh://${ssh[1]}/${ssh[2]}` : remote) } catch { return }
  if (!['http:', 'https:', 'ssh:'].includes(url.protocol) || !url.hostname || url.search || url.hash ||
    url.password || (url.username && url.protocol !== 'ssh:')) return
  const path = url.pathname.replace(/\/$/, '').replace(/\.git$/, '')
  if (!/^\/[\w.-]+(?:\/[\w.-]+)+$/.test(path) || path.split('/').some(part => part === '.' || part === '..')) return
  const port = url.port && !(url.protocol === 'ssh:' && url.port === '22') ? ':' + url.port : ''
  return url.hostname.toLowerCase() + port + path
}

export const companyScm = (scm: string) =>
  /^(?:fshows-cn-hangzhou\.devops\.aliyuncs\.com\/codeup|codeup\.aliyun\.com\/(?:[a-f0-9]{24}|fshows))\/[\w.-]+\//i.test(scm)

// An alias is only a candidate identity. Its build also needs a local commit witness.
export function scmAlias(candidate: string, source: string) {
  const codeupPath = (scm: string) =>
    /^(?:fshows-cn-hangzhou\.devops\.aliyuncs\.com\/codeup|codeup\.aliyun\.com\/(?:[a-f0-9]{24}|fshows))\/(storemate\/[\w.-]+)$/i.exec(scm)?.[1]
  const path = codeupPath(candidate)
  return path !== undefined && path === codeupPath(source)
}

export interface LocalJenkinsRepository {
  scm: string
  hasCommit(sha: string): Promise<boolean>
}
const git = promisify(execFile)
const skipped = new Set(['node_modules', 'vendor', 'dist', 'build', 'target', 'coverage', 'Pods'])
const gitOptions = { timeout: 2000, maxBuffer: 8192, env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' } }

export async function discoverRepositories(roots: string[], signal: AbortSignal) {
  const repos: LocalJenkinsRepository[] = []
  const visited = new Set<string>()
  const visit = async (path: string, depth: number): Promise<void> => {
    signal.throwIfAborted()
    if (visited.size >= 5000) throw new Error('Jenkins local repository discovery exceeded its directory limit')
    let directory: string
    try { directory = await realpath(path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    if (visited.has(directory)) return
    visited.add(directory)
    const children = await readdir(directory, { withFileTypes: true })
    const dotGit = children.find(child => child.name === '.git' && (child.isDirectory() || child.isFile()))
    if (dotGit) {
      try {
        const { stdout } = await git('git', ['-C', directory, 'config', '--local', '--no-includes', '--get-all', 'remote.origin.url'], gitOptions)
        const values = stdout.trim().split('\n')
        const scm = values.length === 1 && scmIdentity(values[0]!)
        if (scm) repos.push({ scm, hasCommit: async sha => {
          if (!/^[a-f0-9]{40}$/i.test(sha)) return false
          try {
            const { stdout } = await git('git', ['--no-lazy-fetch', '-C', directory, 'cat-file', '-t', sha], gitOptions)
            return stdout.trim() === 'commit'
          } catch { return false }
        } })
      } catch (error) {
        if ((error as { code?: number }).code !== 1) throw error
      }
      return
    }
    if (!depth) return
    for (const child of children) {
      if (!child.isDirectory() || child.name.startsWith('.') || skipped.has(child.name)) continue
      await visit(join(directory, child.name), depth - 1)
    }
  }
  for (const root of roots) {
    if (await stat(root).then(item => item.isDirectory(), error => {
      if (error.code === 'ENOENT') return false
      throw error
    })) await visit(root, 4)
  }
  return repos
}

/** Accepts the GitSCM configuration shape verified on the test controller. */
export function jobScope(xml: string) {
  const config = xml.replace(/<!--[\s\S]*?-->/g, '')
  if (/<!DOCTYPE|<!ENTITY|<!\[CDATA\[/i.test(config) || !/^\s*(?:<\?xml[^?]*\?>\s*)?<project(?:\s[^>]*)?>[\s\S]*<\/project>\s*$/.test(config)) return
  const scm = [...config.matchAll(/<scm\s+class="hudson\.plugins\.git\.GitSCM"(?:\s[^>]*)?>([\s\S]*?)<\/scm>/g)]
  if (scm.length !== 1) return
  const configs = /<userRemoteConfigs>([\s\S]*?)<\/userRemoteConfigs>/.exec(scm[0]![1]!)?.[1] ?? ''
  const remotes = [...configs.matchAll(/<url>([^<]+)<\/url>/g)]
  if (remotes.length !== 1) return
  const identity = scmIdentity(remotes[0]![1]!.trim())
  if (!identity) return
  const definitions = [...config.matchAll(/<parameterDefinitions>([\s\S]*?)<\/parameterDefinitions>/g)]
  const parameter = /^(?:\s*)<([\w.]+)(?:\s+plugin="[\w.@+-]+")?>\s*<name>BRANCH<\/name>([\s\S]*?)<\/\1>\s*$/.exec(definitions[0]?.[1] ?? '')
  const branchOnly = definitions.length === 1 &&
    ['hudson.model.StringParameterDefinition', 'hudson.model.ChoiceParameterDefinition',
      'net.uaznia.lukanus.hudson.plugins.gitparameter.GitParameterDefinition'].includes(parameter?.[1] ?? '') &&
    !/<name>|ParameterDefinition(?:\s|>)/.test(parameter?.[2] ?? '')
  return { identity, branchOnly }
}
