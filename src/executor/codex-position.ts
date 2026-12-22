import { key } from '../core/ids.ts'
import type { CodexTicketBridge } from './codex-bridge.ts'
export type Snapshot = Awaited<ReturnType<CodexTicketBridge['read']>>
export function position(turn: Snapshot['turns'][number]) {
  // Ignore changing tool progress. Only input positions and already visible answers matter.
  return turn.items.flatMap((item: any, index) => {
    if (item?.type === 'userMessage' || item?.type === 'toolOutput' || item?.phase === 'final_answer')
      return [{ index, version: key(JSON.stringify(item)) }]
    return []
  })
}
export function appended(
  history: Snapshot,
  r: { observed: string; before: ReturnType<typeof position>; prompt: string; source?: string; delivery?: { turnId?: string } },
) {
  const start = history.turns.findIndex((t) => t.id === r.observed)
  if (start < 0) return
  const prefix = position(history.turns[start]!).slice(0, r.before.length)
  if (JSON.stringify(prefix) !== JSON.stringify(r.before)) return
  const hits = history.turns.slice(start).flatMap((turn, n) =>
    turn.items.flatMap((item: any, index) => {
      if (!n && index <= (r.before.at(-1)?.index ?? -1)) return []
      const output = item?.output ?? item?.text
      const plain = item?.type === 'userMessage' && !r.source && item.content?.map((p: any) => p.text).join('') === r.prompt
      const envelope =
        item?.type === 'toolOutput' &&
        typeof output === 'string' &&
        /^<codex_delegation>\n  <source_thread_id>([^<]+)<\/source_thread_id>\n  <input>([\s\S]*)<\/input>\n<\/codex_delegation>$/.exec(
          output,
        )
      const escaped = r.prompt.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
      if (
        !plain &&
        !(
          envelope &&
          (!r.source || envelope[1] === r.source) &&
          [r.prompt, escaped].includes(envelope[2]!) &&
          (!item.name || item.name === 'send_message_to_thread') &&
          (!item.namespace || item.namespace === 'codex_app')
        )
      )
        return []
      return [{ turn: turn.id, index, item: item.id }]
    }),
  )
  if (hits.length === 1 && (!r.delivery?.turnId || hits[0]!.turn === r.delivery.turnId)) return hits[0]
}

// Hidden tool outputs have a rollout byte offset, never a comparable Desktop array index.
export async function hiddenAnswerProof(
  history: Snapshot,
  turn: string,
  final: string,
  db: import('node:sqlite').DatabaseSync,
  ticket: string,
  bridge: CodexTicketBridge,
) {
  const hidden = db
    .prepare(
      `SELECT id,receipt FROM matter_dispatch WHERE ticket=? AND turn=?
    AND state IN ('running','delivered') AND receipt->>'$.confirmed.index'=-1 ORDER BY rowid DESC LIMIT 1`,
    )
    .get(ticket, turn)
  if (!hidden) return true
  const r = JSON.parse(String(hidden.receipt))
  if (!bridge.nativeReply || !r.source || r.threadId !== history.thread.id || r.confirmed.turn !== turn) return false
  const reply = await bridge.nativeReply({
    threadId: r.threadId,
    turnId: turn,
    previousTurnId: r.observed,
    executorThreadId: r.source,
    prompt: r.prompt,
    watermark: r.watermark,
    desktopEvidence: history,
    expectedOffset: r.confirmed.item,
  })
  if (reply.status === 'unavailable') return { unavailable: String(hidden.id) }
  return reply.status === 'completed' && reply.text === final
}

/** Never reuse an answer which was already present when the last visible input arrived. */
export function terminalAnswerPrecedesInput(
  history: Snapshot,
  turn: string,
  db: import('node:sqlite').DatabaseSync,
  ticket: string,
) {
  const items = history.turns.find((t) => t.id === turn)?.items
  if (!items) return false
  const final = items.findLastIndex((item: any) => item?.type === 'agentMessage' && item.phase === 'final_answer')
  if (final < 0) return false
  const latest = db
    .prepare(
      `SELECT max(receipt->>'$.confirmed.index') AS idx FROM matter_dispatch
    WHERE ticket=? AND turn=? AND state IN ('delivered','running')`,
    )
    .get(ticket, turn)
  return typeof latest?.idx === 'number' && latest.idx >= final
}
