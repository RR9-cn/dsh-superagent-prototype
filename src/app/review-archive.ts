import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { basename, join } from 'node:path'
import { WorkspaceActiveSessionError, WorkspaceUnknownSessionError } from '@deepseek-ai/dsh-workspace'
import { key } from '../core/ids.ts'
const REVIEW_PRESET = 'dsh-superagent-review'
/** Retire settled historical review sessions without creating or driving agents. */
export class ReviewArchive {
  private readonly prefix: string
  private readonly archiveCandidates = new Set<SessionId>()
  private archiveScanned = false
  constructor(private readonly ctx: Context, private readonly stateDir: string, private readonly lifetime: AbortSignal) {
    this.prefix = `review-${key(stateDir).slice(0, 12)}-`
  }

  private ownsSession(header: Pick<Agent['session']['header'], 'id' | 'cwd' | 'agentPreset'>): boolean {
    return header.id.startsWith(this.prefix) && header.agentPreset === REVIEW_PRESET
      && header.cwd === join(this.stateDir, 'review-workspaces', header.id)
  }

  /** Hides completed internal sessions through the host archive and retires only their generated workspace entries. */
  async archiveFinished(keep: ReadonlySet<string>, limit = 30): Promise<boolean> {
    const registry = this.ctx.workspaceRegistry
    if (typeof registry.archiveSession !== 'function' || typeof this.ctx.sessionPersistence.list !== 'function') return false
    if (!this.archiveScanned) {
      const sessions = await this.ctx.sessionPersistence.list({ signal: this.lifetime })
      const archived = new Set(registry.archivedSessionIds)
      for (const { header } of sessions) {
        if (this.ownsSession(header) && !archived.has(header.id)) this.archiveCandidates.add(header.id)
      }
      this.archiveScanned = true
    }
    let processed = 0
    for (const id of this.archiveCandidates) {
      if (processed >= limit) break
      this.lifetime.throwIfAborted()
      const agent = this.ctx.agents.get(id)
      if (keep.has(id)
        || (agent && (agent.status !== 'idle' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length))) continue
      try {
        await registry.archiveSession(id)
        this.archiveCandidates.delete(id)
        processed++
      } catch (error) {
        if (error instanceof WorkspaceUnknownSessionError) this.archiveCandidates.delete(id)
        else if (!(error instanceof WorkspaceActiveSessionError)) throw error
      }
    }
    const archived = new Set(registry.archivedSessionIds)
    const legacy = join(this.stateDir, 'review-workspaces')
    let removed = 0
    for (const workspace of registry.list()) {
      if (removed >= limit) break
      const name = basename(workspace.path)
      if (!name.startsWith(this.prefix) || workspace.path !== join(legacy, name) || workspace.title !== name
        || !workspace.sessionIds.every(id => id === name && archived.has(id))) continue
      this.lifetime.throwIfAborted()
      if (await registry.delete(workspace.id)) removed++
    }
    return processed >= limit || removed >= limit
  }

  sessionId(batchId: string, attempt: number): string { return `${this.prefix}${batchId}-${attempt}` }
}
