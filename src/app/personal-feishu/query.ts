import type { Work } from './works.ts'

export const menus = { mate_you: '需要我', mate_tracking: '跟进中', mate_today: '今日简报' }
export type View = keyof typeof menus | 'detail' | 'choose' | 'help'
export type Query = { view: View; id?: string; page?: number }
export async function query(text: string, works: Work[]): Promise<Query> {
  if (/帮我(发|改|删|执行|部署|重试)|请(发布|合并|派工)|执行命令/.test(text)) return { view: 'help' }
  const normalize = (s: string) => s.toLowerCase().replace(/[\s，。？！?！]/g, '')
  const topic = normalize(text)
    .replace(/^(请问|帮我看下|查一下)/, '')
    .replace(/(怎么样了|怎么样|进展如何|还差什么|进度如何|做完了吗|的进展)$/, '')
  const found = works.filter((w) =>
    [w.name, w.title].some(
      (n) => n && (normalize(text).includes(normalize(n)) || (topic.length >= 3 && normalize(n).includes(topic))),
    ),
  )
  if (found.length === 1) return { view: 'detail', id: found[0]!.id }
  if (found.length > 1) return { view: 'choose' }
  if (/需要我|要我|待回答|待验收|卡住|受阻|等我|要我处理/.test(text)) return { view: 'mate_you' }
  if (/今天|今日|简报/.test(text)) return { view: 'mate_today' }
  if (/跟进|进展|进度|进行中|在做|在忙/.test(text)) return { view: 'mate_tracking' }
  return { view: 'help' }
}

export function render(q: Query, works: Work[], version: string) {
  const midnight = new Date().setHours(0, 0, 0, 0)
  const rows = works.filter((w) =>
    q.view === 'detail'
      ? w.id === q.id
      : q.view === 'mate_you'
        ? !!w.attention
        : q.view === 'mate_today'
          ? Date.parse(w.at) >= midnight
          : q.view === 'mate_tracking'
            ? !w.done
            : q.view === 'choose',
  )
  const page = Math.max(0, Math.min(q.page ?? 0, Math.ceil(rows.length / 4) - 1))
  const shown = rows.slice(page * 4, page * 4 + 4)
  const plain = (content: string) => ({ tag: 'plain_text', content })
  const line = (content: string) => ({ tag: 'div', text: plain(content) })
  const actions: Query[] = []
  function button(label: string, target: Query) {
    return { tag: 'button', text: plain(label), value: { version, index: actions.push(target) - 1 } }
  }
  const elements: unknown[] = []
  const title =
    q.view === 'help' ? '只读查询' : q.view === 'choose' ? '请选择一项' : q.view === 'detail' ? '事项详情' : menus[q.view]
  if (!shown.length)
    elements.push(
      line(
        q.view === 'help'
          ? '我只能查询事项。可以问「今天有什么进展」或引用单项卡片。'
          : q.view === 'detail'
            ? '这项工作已不可见。'
            : '暂无符合条件的事项。',
      ),
    )
  for (const w of shown) {
    const lines = [w.title ?? w.name, w.status]
    if (w.progress) lines.push('进展 · ' + w.progress)
    if (w.next && !w.done) lines.push('下一步 · ' + w.next)
    lines.push(new Date(w.at).toLocaleString('zh-CN'))
    elements.push(line(lines.join('\n')))
    if (q.view !== 'detail') elements.push({ tag: 'action', actions: [button('查看详情', { view: 'detail', id: w.id })] })
    else elements.push(line('具体依据请在 SuperAgent 面板查看。'))
  }
  const nav = []
  if (page) nav.push(button('上一页', { ...q, page: page - 1 }))
  if (q.view !== 'help') nav.push(button('刷新', q))
  if ((page + 1) * 4 < rows.length) nav.push(button('下一页', { ...q, page: page + 1 }))
  if (nav.length) elements.push({ tag: 'action', actions: nav })
  return {
    actions,
    ids: shown.map((w) => w.id),
    card: {
      config: { wide_screen_mode: true, enable_forward: false, update_multi: true },
      header: {
        title: plain('SuperAgent · ' + title + (rows.length > 4 ? ' ' + (page + 1) + '/' + Math.ceil(rows.length / 4) : '')),
      },
      elements,
    },
  }
}
