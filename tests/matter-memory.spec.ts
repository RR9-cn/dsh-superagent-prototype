import { mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { MatterMemory, MatterReviewResult } from '../src/app/matter-memory.ts'
import { ObsidianMemory } from '../src/app/obsidian-memory.ts'
import { Store } from '../src/app/store.ts'

it('keeps separate Codex and DingTalk matters, combines evidence for the same matter, and clears only the finished note', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-matters-')))
  const store = new Store(join(root, 'state.sqlite'))
  try {
    for (const folder of ['.obsidian', 'short-term/tasks', 'long-term/entries']) mkdirSync(join(root, folder), { recursive: true })
    writeFileSync(join(root, '.superagent-memory-v1'), 'SuperAgent Memory v1')
    const memory = new MatterMemory(store)
    const vault = new ObsidianMemory(root, store)
    const itemFolder = join(root, 'short-term/items')
    const template = { title: '结算接口', background: '配置结算回调', progress: '已做本地验证',
      next: '等联调', action: 'wait' as const, reason: '尚无联调结果' }
    const codex = { source: 'Codex' as const, at: '2026-11-30T04:00:00Z', reference: 'turn-1',
      group: '01a22af7-f0f7-76b0-9109-864e9da1c462', content: '本地验证通过' }
    const dingTalk = { source: 'DingTalk' as const, at: '2026-11-30T04:10:00Z', reference: 'message-1',
      group: 'conversation-1', content: '准备开始测试独立功能' }

    expect(memory.observe('codex-only', codex)).toBe(true)
    const shared = memory.save({ ...template, evidence_id: 'codex-only' })
    expect(memory.observe('dingtalk-only', dingTalk)).toBe(true)
    const other = memory.save({ ...template, title: '独立测试', evidence_id: 'dingtalk-only' })
    expect(memory.list()).toHaveLength(2)
    expect(memory.observe('dingtalk-only', dingTalk)).toBe(false)

    const follow = { ...dingTalk, reference: 'message-2', at: '2026-11-30T04:12:00Z', content: '结算接口开始联调' }
    memory.observe('cross-source', follow)
    memory.save({ ...template, progress: '结算接口开始联调', evidence_id: 'cross-source', id: shared })
    memory.observe('older', { ...codex, reference: 'older-turn', at: '2026-11-30T03:58:00Z' })
    memory.save({ ...template, evidence_id: 'older', id: shared })
    expect(memory.list()[0]).toMatchObject({ id: shared, progress: '结算接口开始联调' })

    vault.syncMatters(memory.list())
    const note = join(itemFolder, `事项-${shared}.md`)
    expect(readFileSync(note, 'utf8')).toContain('结算接口开始联调')
    expect(readFileSync(note, 'utf8')).toContain('codex://threads/')
    expect(readFileSync(note, 'utf8')).toContain('message-2')
    writeFileSync(join(itemFolder, '私人笔记.md'), 'keep')

    memory.observe('completion', { ...follow, reference: 'message-3', at: '2026-11-30T04:30:00Z', content: '我确认联调通过，结束跟进' })
    memory.close(shared, 'completion')
    vault.syncMatters(memory.list())
    expect(readdirSync(itemFolder).sort()).toEqual([`事项-${other}.md`, '私人笔记.md'].sort())
    expect(readFileSync(join(root, 'short-term/当前事项.md'), 'utf8')).toContain('独立测试')
    expect(memory.observe('cross-source', follow)).toBe(false)
    memory.observe('running-first', { ...codex, content: 'running · 开始排查' })
    memory.observe('running-latest', { ...codex, at: '2026-11-30T04:35:00Z', content: 'running · 已定位到回调' })
    memory.observe('turn-result', { ...codex, at: '2026-11-30T04:36:00Z', content: 'finished · 已核对回调' })
    expect(memory.batch(12).evidence.map(item => item.id)).toEqual(['running-latest', 'turn-result'])
    expect(memory.observe('running-first', { ...codex, content: 'running · 开始排查' })).toBe(false)
  } finally {
    store.close()
    rmSync(root, { force: true, recursive: true })
  }
})

it('accepts null optional references in a model result and validates required update fields', () => {
  const update = { kind: 'update', evidence_id: 'full-evidence-id', id: null, merge_from_id: null,
    same_as_evidence_id: null, advance_ticket_id: null, title: '排查接口', background: '504',
    progress: '正在查日志', next: '核对日志', action: 'wait', reason: '待日志结果' }
  expect(MatterReviewResult.parse({ decisions: [update] }).decisions[0])
    .toMatchObject({ id: undefined, same_as_evidence_id: undefined })
  expect(MatterReviewResult.safeParse({ decisions: [{ kind: 'update', evidence_id: 'full-evidence-id' }] }).success).toBe(false)
})
