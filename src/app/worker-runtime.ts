import type { Context } from '@deepseek-ai/cordis'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Sessions } from './sessions.ts'
import { initializeRoleModel, mainSessionModel } from './role-models.ts'
import type { WorkerSend, WorkerInbox } from './worker-inbox.ts'

export function workerTransport(
  ctx: Context,
  sessions: Sessions,
  root: string,
  main: () => string,
  workers: WorkerInbox,
): WorkerSend {
  sessions.observeWorkers(workers)
  return async ({ session, request, prior, legacy }, notice, guard, accepted) => {
    guard()
    const cwd = join(root, 'workers', session)
    mkdirSync(cwd, { recursive: true, mode: 0o700 })
    const agent = await sessions.ensure(session, cwd, 'SuperAgent 事项')
    await initializeRoleModel(ctx, agent, mainSessionModel(ctx, main()))
    guard()
    if (prior) {
      const position = await sessions.position(agent, request)
      guard()
      if (position === 'seen' && agent.status === 'idle') return 'resume'
      if (position === 'missing' && legacy) return 'migrate'
      if (position !== 'missing') {
        accepted()
        if (position === 'queued' && agent.status === 'idle') {
          // Wake a parked inbox without duplicating its pending work.
          await sessions.prompt(session, 'wake-' + request, '继续处理队列中未完成的增量。', 'steer', guard)
        }
        return
      }
    }
    await sessions.prompt(session, request, notice, 'auto', guard, accepted)
  }
}
