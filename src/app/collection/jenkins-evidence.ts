import { z } from 'zod'

export const sha = z.string().regex(/^[a-f0-9]{40}$/i)
export const branch = z.string().max(255).regex(/^[\w./+@-]+$/)
export const normalizedBranch = (value?: string) => value?.replace(/^refs\/(heads|remotes)\//, '').replace(/^origin\//, '')
export const deploymentSchema = z.object({
  environment: z.enum(['test', 'staging', 'production']).optional(),
  environmentEvidence: z.literal('deployment-command').optional(),
  conflict: z.boolean().optional(),
  namespace: z.string().optional(),
  image: z.string().optional(),
  digest: z.string().optional(),
  pushedImage: z.string().optional(),
  deployment: z.object({ name: z.string(), operation: z.string() }).optional(),
  service: z.object({ name: z.string(), operation: z.string() }).optional(),
  pods: z.array(z.object({ name: z.string(), ready: z.string(), state: z.string() })),
  state: z.enum(['submitted', 'unconfirmed']),
  readiness: z.literal('unknown'),
  failureStage: z.enum(['checkout', 'build', 'image', 'deploy']).optional(),
  observedAt: z.number(),
  offset: z.number(),
  truncated: z.boolean().optional(),
})
export type DeploymentEvidence = z.infer<typeof deploymentSchema>
export const changeHints = z.object({ commits: z.array(sha), paths: z.number(), truncated: z.boolean().optional() })

const imagePattern = /^(?:[\w.-]+(?::\d+)?\/)+[\w.-]+(?::[\w.-]{1,128})$/
const resource = /^\s*(deployment(?:\.apps)?|service)\/([a-z0-9][a-z0-9.-]{0,252}) (created|configured|unchanged|image updated|patched)\s*$/
const pod = /^([a-z0-9][a-z0-9.-]{0,252})\s+(\d+\/\d+)\s+(Running|Pending|ContainerCreating|Terminating|CrashLoopBackOff|ImagePullBackOff|Error|Completed)\s+/
const target = /(?:^|\s)(?:--context[= ]|--namespace[= ]|-n\s+)([a-z0-9-]{1,63})(?=\s|$)/g
const stages = [
  ['checkout', /Couldn.t find any revision to build|ERROR: Error cloning remote repo/i],
  ['build', /(?:^|\n)BUILD FAILED\b|Execution failed for task/i],
  ['image', /(?:denied: requested access|failed to push|error pushing image)/i],
  ['deploy', /Error from server|error: error validating|rollout status.*timed out/i],
] as const
const environments = { test: 'test', acktest: 'test', staging: 'staging', prod: 'production', production: 'production' } as const

export function deploymentEvidence(log: string, failed: boolean, observedAt: number, offset: number, truncated = false): DeploymentEvidence {
  const result: DeploymentEvidence = { pods: [], state: 'unconfirmed', readiness: 'unknown', observedAt, offset,
    ...(truncated && { truncated: true }) }
  let context: string | undefined, namespace: string | undefined, deploymentImage: string | undefined
  let apply = false
  const deployments = new Set<string>()
  const pushDigests = new Map<string, string>()
  let pushImage: string | undefined
  for (const raw of log.split(/\r?\n/)) {
    const line = raw.replace(/^\s*(?:\[[^\]\r\n]{1,32}\]\s*)?/, '')
    const pushed = /(?:^\+ (?:docker|podman) push |(?:^|\s)(?:推送|镜像标签|镜像)[:：]\s*)([^\s]+)\s*$/.exec(line)?.[1]
    if (pushed && imagePattern.test(pushed)) pushImage = pushed
    const digest = /^(\S+): digest: (sha256:[a-f0-9]{64})\b/.exec(line)
    if (digest && pushImage?.endsWith(':' + digest[1])) pushDigests.set(pushImage, digest[2]!)
    if (/^\+ kubectl\b/.test(line) && /\b(apply|set image)\b/.test(line)) {
      context = undefined; namespace = undefined; deploymentImage = undefined
      apply = true
      for (const match of line.matchAll(target)) {
        if (match[0].includes('--context')) context = match[1]
        else namespace = match[1]
      }
      const image = /(?:\s|=)([^\s='"]+)\s*$/.exec(line)?.[1]
      if (image && imagePattern.test(image) && /\bset image\b/.test(line)) deploymentImage = image
    } else if (/^\+ /.test(line)) apply = false
    const receipt = resource.exec(line)
    if (receipt?.[1]?.startsWith('deployment')) {
      const name = receipt[2]!
      deployments.add(name)
      result.deployment = { name, operation: receipt[3]! }
      result.state = 'submitted'
      if (namespace && apply) result.namespace = namespace
      if (apply) {
        const environment = environments[(context ?? namespace) as keyof typeof environments]
        if (result.environment && environment && result.environment !== environment) result.conflict = true
        else if (environment) { result.environment = environment; result.environmentEvidence = 'deployment-command' }
        if (context && namespace) {
          const fromNamespace = environments[namespace as keyof typeof environments]
          if (environment && fromNamespace && fromNamespace !== environment) result.conflict = true
        }
        if (deploymentImage) result.image = deploymentImage
      }
    }
    if (receipt?.[1] === 'service') result.service = { name: receipt[2]!, operation: receipt[3]! }
    const row = pod.exec(line)
    if (row && result.pods.length < 12) result.pods.push({ name: row[1]!, ready: row[2]!, state: row[3]! })
  }
  if (deployments.size > 1) result.conflict = true
  if (result.conflict) { delete result.environment; delete result.environmentEvidence; delete result.namespace }
  if (pushDigests.size === 1) {
    result.pushedImage = pushDigests.keys().next().value
    result.digest = result.pushedImage && pushDigests.get(result.pushedImage)
  }
  if (failed) result.failureStage = stages.find(([, pattern]) => pattern.test(log))?.[0]
  return result
}
