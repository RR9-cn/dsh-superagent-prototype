import {workerStatus} from '../worker-inbox.ts'
import { key } from '../../core/ids.ts'
import { inaccessibleWorks, type HttpHost } from '../http.ts'
import { MatterMemory, type Matter } from '../matter-memory.ts'
import { workList } from '../views/works.ts'

const stages = {
  delivery: '输入未送达，请核对输入',
  answer: '待回答，请补充信息',
  review: '待验收，请查看成果',
  failed: '执行失败，请检查执行记录',
  acceptance_failed: '验收未通过，请核对结果',
  blocked: '受阻，请检查阻塞原因',
  queued: '排队中',
  step: '有下一步待确认',
  you: '需要你处理',
  working: '执行中',
  waiting: '等变化',
  watch: '在留意',
  done: '已归档',
}
export type Work = {
  id: string
  name: string
  at: string
  status: string
  attention?: string
  done: boolean
  title?: string
  progress?: string
  next?: string
}

// Opt-in summaries only. Never use the panel's nextForMatter, which can be a verbatim ticket question.
function summary(m: Matter, value: string, limit: number) {
  const s = value.trim()
  if (
    !s ||
    /[\r\n@<>\x60{}=\/\\]|https?:|www\.|\w+\.\w+\.|\d{7}|[\w-]{20}|密码|密钥|令牌|token|secret|bearer|password|api[_ -]?key/i.test(
      s,
    )
  )
    return
  if (
    m.sources.some((e) =>
      [e.content, e.quoted, ...(e.context ?? [])].some(
        (t) => t?.trim() && (t.includes(s) || (t.trim().length >= 5 && s.includes(t.trim()))),
      ),
    )
  )
    return
  return Array.from(s).slice(0, limit).join('')
}

export function authorizedWorks(host: HttpHost, aliases: Record<string, string>, all: boolean, summaries = false): Work[] {
  const { store, sources } = host
  if ((!all && !Object.keys(aliases).length) || !store.matterMode || store.settings().paused) return []
  const denied = inaccessibleWorks(host, true)
  const notes = new Map(new MatterMemory(store).list(true).map((m) => [m.id, m]))
  const { items } = workList(
    { store, sources, links: host.links() },
    'active',
    0,
    Number.MAX_SAFE_INTEGER,
    '',
    false,
    denied,
    'all',
  )
  return items.flatMap((row) => {
    const m = notes.get(row.id)
    if (!m || row.kind !== 'matter' || denied.has(row.id)) return []
    const alias = Object.hasOwn(aliases, row.id) ? aliases[row.id] : undefined
    if (!alias && !all) return []
    const reason = row.step ? 'step' : (row.primary?.action ?? row.group)
    const question = reason === 'answer' && row.primary ? store.tickets.get(row.primary.id)?.attention?.id : undefined
    const fields = summaries
      ? { title: summary(m, m.title, 48), progress: summary(m, m.progress, 120), next: summary(m, row.next, 100) }
      : {}
    return [
      {
        id: row.id,
        name: alias ?? '事项 ' + key(row.id).slice(0, 8),
        at: row.at,
        status: row.group==='waiting'&&!m.paused ? workerStatus(store,row.id)??stages[reason]:stages[reason],
        ...fields,
        done: row.group === 'done',
        attention: row.group === 'you' ? key(row.primary?.id ?? '', reason, row.step?.id ?? question ?? '') : undefined,
      },
    ]
  })
}
