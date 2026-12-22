import type { CodexTicketBridge } from './codex-bridge.ts'

type Entry = {
  threadId: string
  afterCursor?: string
  watch: NonNullable<CodexTicketBridge['watch']>
  wake: (cursor?: string, changed?: boolean) => void
  batch?: AbortController
}
/** One outstanding wait per local workspace client and thread. Wake only schedules a durable reread. */
export class CodexWatch {
  private entries = new Map<string, Entry>()
  // Entries can be replaced while a transport call is draining. The new entry
  // must still wait for that client's previous request for this thread.
  private outstanding = new Map<Entry['watch'], Set<string>>()
  private scheduled = false
  constructor(private signal: AbortSignal) {
    signal.addEventListener(
      'abort',
      () => {
        for (const e of this.entries.values()) e.batch?.abort()
        this.entries.clear()
      },
      { once: true },
    )
  }
  remove(ticket: string) {
    const e = this.entries.get(ticket)
    this.entries.delete(ticket)
    e?.batch?.abort()
  }
  add(ticket: string, entry: Entry) {
    if (this.signal.aborted) return
    this.remove(ticket)
    this.entries.set(ticket, entry)
    this.schedule()
  }
  private schedule() {
    if (this.scheduled || this.signal.aborted) return
    this.scheduled = true
    setTimeout(() => {
      this.scheduled = false
      for (const first of this.entries.values()) {
        const busy = this.outstanding.get(first.watch)
        if (first.batch || busy?.has(first.threadId)) continue
        const group = new Map<string, Entry[]>()
        for (const e of this.entries.values()) {
          if (e.batch || first.watch !== e.watch || busy?.has(e.threadId)) continue
          if (!group.has(e.threadId) && group.size === 8) continue
          group.set(e.threadId, [...(group.get(e.threadId) ?? []), e])
        }
        void this.wait(first.watch, group)
      }
    }, 20).unref()
  }
  private async wait(watch: Entry['watch'], group: Map<string, Entry[]>) {
    const controller = new AbortController()
    const busy = this.outstanding.get(watch) ?? new Set<string>()
    this.outstanding.set(watch, busy)
    for (const id of group.keys()) busy.add(id)
    for (const entries of group.values()) for (const e of entries) e.batch = controller
    try {
      const targets = Array.from(group, ([threadId, entries]) => ({
        threadId,
        ...(entries[0]?.afterCursor ? { afterCursor: entries[0].afterCursor } : {}),
      }))
      const result = await watch(targets, { timeoutMs: 15000, signal: controller.signal })
      if (controller.signal.aborted) return
      for (const [ticket, e] of this.entries) {
        if (e.batch !== controller) continue
        this.entries.delete(ticket)
        const poll = result.polls.find((p) => p.thread.id === e.threadId && p.thread.hostId === 'local')
        if (!poll || result.errors?.length) e.wake()
        else if ((poll.changed || result.wake?.threadId === e.threadId) && poll.cursor !== e.afterCursor) e.wake(poll.cursor)
        else if (poll.cursor && poll.cursor !== e.afterCursor) e.wake(poll.cursor, false)
        // Empty immediate replies and timeouts fall back to scheduled reconciliation.
      }
    } catch {
      if (!controller.signal.aborted)
        for (const [ticket, e] of this.entries)
          if (e.batch === controller) {
            this.entries.delete(ticket)
            e.wake()
          }
    } finally {
      for (const id of group.keys()) busy.delete(id)
      if (!busy.size) this.outstanding.delete(watch)
      for (const e of this.entries.values()) if (e.batch === controller) delete e.batch
      if (this.entries.size) this.schedule()
    }
  }
}
