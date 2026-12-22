import type { Context } from '@deepseek-ai/cordis'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Sessions } from './sessions.ts'
import { initializeRoleModel, mainSessionModel } from './role-models.ts'
import type { WorkerSend } from './worker-inbox.ts'

export function workerTransport(ctx: Context, sessions: Sessions, root: string, main: () => string): WorkerSend {
  return async ({ session, request }, notice, guard, accepted) => {
    guard()
    const cwd = join(root, 'workers', session)
    mkdirSync(cwd, { recursive: true, mode: 0o700 })
    const agent = await sessions.ensure(session, cwd, 'SuperAgent 事项')
    await initializeRoleModel(ctx, agent, mainSessionModel(ctx, main()))
    guard()
    await sessions.prompt(session, request, notice, 'queue', guard, accepted)
    await agent.whenIdle()
  }
}
