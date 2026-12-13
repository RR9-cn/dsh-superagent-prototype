import { mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { MatterMemory, MatterReviewResult } from '../src/app/matter-memory.ts'
import { ObsidianMemory } from '../src/app/obsidian-memory.ts'
import { Store } from '../src/app/store.ts'
import { attribution, workChats } from '../src/app/work-keys.ts'

it('keeps separate Codex and DingTalk matters, combines evidence, and keeps a closed page off the current index', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-matters-')))
  const store = new Store(join(root, 'state.sqlite'))
  try {
    for (const folder of ['.obsidian', 'short-term', 'long-term/entries']) mkdirSync(join(root, folder), { recursive: true })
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
    vault.syncMatters(memory.list(true))
    expect(readdirSync(itemFolder).sort()).toEqual([`事项-${other}.md`, `事项-${shared}.md`, '私人笔记.md'].sort())
    expect(readFileSync(note, 'utf8')).toContain('已结束')
    const index = readFileSync(join(root, 'short-term/当前事项.md'), 'utf8')
    expect(index).toContain('独立测试')
    expect(index).not.toContain(shared)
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

it('revises facts and decisions independently and resolves just the cited question', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-matter-entries-')))
  const store = new Store(join(root, 'state.sqlite'))
  try {
    for (const folder of ['.obsidian', 'short-term', 'long-term/entries']) mkdirSync(join(root, folder), { recursive: true })
    writeFileSync(join(root, '.superagent-memory-v1'), 'SuperAgent Memory v1')
    const memory = new MatterMemory(store)
    const fields = { title: '生视频尺寸', background: '排查失败样本', progress: '核对规则',
      next: '等样本', action: 'wait' as const, reason: '两项待核实' }
    const codex = { source: 'Codex' as const, at: '2026-12-02T02:00:00Z', group: 'fixture-thread',
      reference: 'rule-turn', content: '核对尺寸规则，失败原因未明' }
    const dingTalk = { source: 'DingTalk' as const, at: '2026-12-02T02:10:00Z', group: 'fixture-chat',
      reference: 'plan-message', content: '先重跑样本，由测试同事回报结果' }
    memory.observe('rule', codex)
    const id = memory.save({ ...fields, evidence_id: 'rule', entry_changes: [
      { op: 'add', type: 'fact', text: '首轮核对：只检查单边尺寸' },
      { op: 'ask', text: '原失败是否由图片尺寸引起？' },
    ] })
    memory.observe('plan', dingTalk)
    memory.save({ ...fields, id, evidence_id: 'plan', entry_changes: [
      { op: 'add', type: 'decision', text: '先重跑全部样本' },
      { op: 'ask', text: '原样本实测结果是什么？', waiting_for: '测试同事' },
    ] })
    const [rule, cause, decision, sample] = memory.list()[0]!.entries!
    memory.observe('corrected-rule', { ...codex, at: '2026-12-02T02:15:00Z', reference: 'rule-correction' })
    memory.save({ ...fields, id, evidence_id: 'corrected-rule', entry_changes: [
      { op: 'revise', entry_id: rule!.id, text: '已核对：尺寸规则同时检查宽、高与总像素。' },
    ] })
    memory.observe('result', { ...dingTalk, at: '2026-12-02T02:20:00Z', reference: 'test-result' })
    memory.save({ ...fields, id, evidence_id: 'result', entry_changes: [
      { op: 'revise', entry_id: decision!.id, text: '优先复测原失败样本' },
      { op: 'resolve', entry_id: sample!.id, text: '同事报告原样本实测通过。' },
    ] })
    expect(memory.observe('result', dingTalk)).toBe(false)
    memory.observe('older', { ...codex, reference: 'old-turn' })
    memory.save({ ...fields, id, evidence_id: 'older', entry_changes: [
      { op: 'revise', entry_id: rule!.id, text: '过时结果' },
    ] })
    memory.observe('invalid', { ...dingTalk, reference: 'invalid-message' })
    expect(() => memory.save({ ...fields, id, evidence_id: 'invalid', entry_changes: [
      { op: 'add', type: 'fact', text: '事务应整体回滚' },
      { op: 'resolve', entry_id: rule!.id, text: '非法的确认操作' },
    ] })).toThrow('Only a pending question')
    expect(memory.pending('invalid')).toBeDefined()
    const record = new MatterMemory(store).read([], id).items[0]!
    expect(record.entries).toHaveLength(4)
    expect(record.entries).toEqual([
      expect.objectContaining({ id: rule!.id, versions: [
        expect.objectContaining({ supersedesId: rule!.versions[0].id, sources: [expect.objectContaining({ source: 'Codex', reference: 'rule-correction' })] }),
        rule!.versions[0],
      ] }),
      cause,
      expect.objectContaining({ id: decision!.id, versions: [expect.objectContaining({ text: '优先复测原失败样本' }), decision!.versions[0]] }),
      expect.objectContaining({ id: sample!.id, versions: [expect.objectContaining({ resolution: '同事报告原样本实测通过。',
        sources: [expect.objectContaining({ source: 'DingTalk', reference: 'test-result' })] }), sample!.versions[0]] }),
    ])
    new ObsidianMemory(root, store).syncMatters([record])
    const page = readFileSync(join(root, 'short-term/items', `事项-${id}.md`), 'utf8')
    expect(page.split('## 还在等什么')[1]?.split('## 已解决')[0]).toContain('原失败是否由图片尺寸引起？')
    expect(page.split('## 已解决')[1]).toContain('test-result')
    expect(page).toContain('codex://threads/fixture-thread')
    expect(page).toContain('## 决定')
    expect(page).toContain('## 变化记录')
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
  expect(MatterReviewResult.parse({ decisions: [], cleanup: [{ kind: 'keep', id: 'existing' }] }).cleanup)
    .toEqual([{ kind: 'keep', id: 'existing' }])
})

it('cleans duplicate, finished and routine notes while preserving pending work and archived evidence', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-matter-cleanup-')))
  const store = new Store(join(root, 'state.sqlite'))
  try {
    for (const folder of ['.obsidian', 'short-term', 'long-term/entries']) mkdirSync(join(root, folder), { recursive: true })
    writeFileSync(join(root, '.superagent-memory-v1'), 'SuperAgent Memory v1')
    const memory = new MatterMemory(store)
    const vault = new ObsidianMemory(root, store)
    const add = (reference: string, content: string, changes: Pick<Parameters<MatterMemory['save']>[0], 'entry_changes'> = {}) => {
      memory.observe(reference, { source: 'DingTalk', group: 'chat', reference, at: '2026-12-02T02:00:00Z', content })
      return memory.save({ title: reference, progress: content, background: '', next: '', action: 'none', reason: '',
        evidence_id: reference, ...changes })
    }
    const original = add('first-test', '10 条已保存', { entry_changes: [{ op: 'ask', text: '音频能播放吗？' }] })
    const duplicate = add('extra-test', '追加到 20 条', { entry_changes: [{ op: 'add', type: 'fact', text: '20 条已保存' }] })
    const finished = add('finished', '确认验收完成，结论是支持追加 10 条')
    const fragment = add('fragment', '收到')
    vault.syncMatters(memory.list(true))
    const snapshot = (id: string) => memory.read([], id).items[0]!
    expect(memory.cleanup({ kind: 'merge', id: duplicate, into_id: original, progress: '已保存 20 条', next: '检查播放' },
      snapshot(duplicate), snapshot(original))).toBe(true)
    expect(memory.cleanup({ kind: 'discard', id: original, completion_reference: 'extra-test' }, snapshot(original))).toBe(false)
    expect(memory.cleanup({ kind: 'compact', id: original, entry_ids: [] }, snapshot(original))).toBe(true)
    expect(snapshot(original).entries).toMatchObject([{ type: 'question' }])
    expect(snapshot(original).next).toBe('检查播放')
    expect(memory.cleanup({ kind: 'archive', id: finished, summary: '支持追加 10 条', completion_reference: 'missing' },
      snapshot(finished))).toBe(false)
    const archive = { kind: 'archive', id: finished, summary: '支持追加 10 条', completion_reference: 'finished' } as const
    expect(memory.cleanup(archive, snapshot(finished), undefined, true)).toBe(false)
    expect(memory.cleanup(archive, snapshot(finished))).toBe(true)
    expect(memory.cleanup({ kind: 'discard', id: fragment, fragment_reference: 'fragment' }, snapshot(fragment))).toBe(true)
    vault.syncMatters(memory.list(true), memory.archived())
    expect(readdirSync(join(root, 'short-term/items'))).toEqual([`事项-${original}.md`])
    expect(readFileSync(join(root, 'long-term/事项结论', `事项-${finished}.md`), 'utf8')).toContain('消息 finished')
    expect(memory.cleanupBatch(8)).toEqual([])
    expect(memory.observe('fragment', { source: 'DingTalk', at: '2026-12-02T02:00:00Z', group: 'chat',
      reference: 'fragment', content: '收到' })).toBe(false)
  } finally {
    store.close()
    rmSync(root, { force: true, recursive: true })
  }
})

it('paginates a full current-matters index without truncating or discarding matters', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-matter-index-')))
  const store = new Store(join(root, 'state.sqlite'))
  try {
    for (const folder of ['.obsidian', 'short-term', 'long-term/entries']) mkdirSync(join(root, folder), { recursive: true })
    writeFileSync(join(root, '.superagent-memory-v1'), 'SuperAgent Memory v1')
    const vault = new ObsidianMemory(root, store)
    const matters = Array.from({ length: 100 }, (_, index) => ({
      id: index.toString(16).padStart(32, '0'), title: `事项 ${index}`, progress: '仍然需要跟进'.repeat(25),
      background: '', at: '', next: '', action: 'none' as const, reason: '', sources: [],
    }))
    vault.syncMatters(matters)
    const short = join(root, 'short-term')
    const pages = readdirSync(short).filter(name => name.endsWith('.md'))
    expect(pages.length).toBeGreaterThan(1)
    const bodies = pages.map(name => readFileSync(join(short, name), 'utf8'))
    expect(bodies.every(body => Buffer.byteLength(body) <= 24_000)).toBe(true)
    expect(bodies.join('\n').match(/\[\[items\//g)).toHaveLength(matters.length)
    vault.syncMatters(matters.slice(0, 1))
    expect(readdirSync(short).sort()).toEqual(['items', '当前事项.md'])
  } finally {
    store.close()
    rmSync(root, { force: true, recursive: true })
  }
})

it('corrects an invented next step and archives a useful answer without dropping real pending questions', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-matter-focus-')))
  const store = new Store(join(root, 'state.sqlite'))
  try {
    const memory = new MatterMemory(store)
    const observe = (id: string, content: string) => memory.observe(id, { source: 'DingTalk', group: 'chat',
      reference: id, at: '2026-12-02T06:35:00Z', content })
    const fields = { title: '测试包', background: '', progress: '猜测提交导致失败', next: '修复并重新发布',
      action: 'act' as const, reason: '待排查' }
    observe('speaker', '我在看原因')
    const build = memory.save({ ...fields, evidence_id: 'speaker', entry_changes: [
      { op: 'ask', text: '打包报错对应哪些提交？' },
      { op: 'ask', text: '对方什么时候会反馈排查结果？', waiting_for: '排查人' },
    ] })
    const initial = memory.read([], build).items[0]!
    const [invented, real] = initial.entries!
    const focus = { source_reference: 'speaker', progress: '对方正在排查出包失败', next: '等排查人反馈',
      action: 'none' as const, reason: '排查由对方负责' }
    const compact = { kind: 'compact' as const, id: build, entry_ids: [], dismiss_question_ids: [invented!.id], focus }
    expect(memory.cleanup({ ...compact, focus: { ...focus, source_reference: 'unknown' } }, initial)).toBe(false)
    expect(memory.cleanup(compact, initial, undefined, true)).toBe(true)
    expect(memory.read([], build).items[0]).toMatchObject({
      progress: focus.progress, next: focus.next, action: 'none', entries: [{ id: real!.id }],
    })
    const rewritten = memory.read([], build).items[0]!
    expect(memory.cleanup({ ...compact, dismiss_question_ids: [],
      focus: { ...focus, action: 'act', next: '修复并重新发布', next_reference: 'speaker', next_quote: '修复并重新发布' } },
    rewritten)).toBe(true)
    const unsupported = memory.read([], build).items[0]!
    expect(unsupported).toMatchObject({ next: '', action: 'none' })
    expect(memory.cleanup({ ...compact, dismiss_question_ids: [],
      focus: { ...focus, next_reference: 'speaker', next_quote: '我在看原因' } }, unsupported)).toBe(true)
    expect(memory.read([], build).items[0]).toMatchObject({ next: '我在看原因', action: 'none' })
    observe('result', '已试验，新模型可以出片')
    const answer = memory.save({ ...fields, title: '模型对比', evidence_id: 'result',
      progress: '新模型可以出片', next: '再跑一遍', entry_changes: [{ op: 'ask', text: '是否还要复跑？' }] })
    const result = memory.read([], answer).items[0]!
    const archive = { kind: 'archive' as const, id: answer, summary: '新模型在该样本可生成', no_followup_reference: 'result' }
    expect(memory.cleanup(archive, result)).toBe(false)
    const resolved = { ...archive, dismiss_question_ids: [result.entries![0]!.id] }
    expect(memory.cleanup(resolved, result, undefined, true)).toBe(false)
    expect(memory.cleanup(resolved, result)).toBe(true)
    expect(memory.read([], answer).items).toEqual([])
    expect(memory.archived()).toMatchObject([{ id: answer, summary: archive.summary, sources: [{ reference: 'result' }] }])
  } finally {
    store.close()
    rmSync(root, { force: true, recursive: true })
  }
})


it('removes only legacy generated short-term Obsidian pages', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-retired-matters-')))
  const store = new Store(join(root, 'state.sqlite'))
  try {
    for (const folder of ['.obsidian', 'short-term/items', 'long-term/entries']) mkdirSync(join(root, folder), { recursive: true })
    writeFileSync(join(root, '.superagent-memory-v1'), 'SuperAgent Memory v1')
    const generated = '<!-- superagent:current-matter -->\n'
    writeFileSync(join(root, 'short-term/当前事项.md'), generated)
    writeFileSync(join(root, 'short-term/当前事项-2.md'), '# Hand-written notes')
    writeFileSync(join(root, 'short-term/items', `事项-${'a'.repeat(32)}.md`), generated + '旧事项'.repeat(10_000))
    writeFileSync(join(root, 'short-term/items', `事项-${'b'.repeat(32)}.md`), '# Hand-written note')
    writeFileSync(join(root, 'long-term/entries/lesson.md'), '# Lesson')
    new ObsidianMemory(root, store)
    new ObsidianMemory(root, store)
    expect(readdirSync(join(root, 'short-term')).sort()).toEqual(['items', '当前事项-2.md'])
    expect(readdirSync(join(root, 'short-term/items'))).toEqual([`事项-${'b'.repeat(32)}.md`])
    expect(readFileSync(join(root, 'long-term/entries/lesson.md'), 'utf8')).toBe('# Lesson')
  } finally {
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})
it('moves the messages and Codex chats of a merged matter onto the matter it merged into', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-matters-')))
  const store = new Store(join(root, 'state.sqlite'))
  try {
    const memory = new MatterMemory(store)
    const message = (reference: string, at: string) => ({ evidenceId: `evidence-${reference}`, source: 'DingTalk' as const, at, reference, group: 'chat',
      content: reference })
    const fields = { title: '中转站接入流水线', progress: '在对齐', next: '', action: 'wait' as const }
    const first = memory.applyFollowup(undefined, fields, [message('m1', '2026-12-11T02:56:27Z')])!
    const second = memory.applyFollowup(undefined, fields, [message('m5', '2026-12-11T02:56:49Z')])!
    store.set(attribution('trigger-m2'), { workId: first, kind: 'matter', via: 'conversation', at: '2026-12-11T02:56:28Z' })
    store.set(workChats(first), [{ threadId: 'chat-1', workspace: '/work', by: 'pasted', at: '2026-12-11T03:19:00Z' }])
    store.set(workChats(second), [{ threadId: 'chat-2', workspace: '/work', by: 'pasted', at: '2026-12-11T03:20:00Z' }])
    memory.applyFollowup(second, fields, [], [first])
    expect(memory.list().map(matter => matter.id)).toEqual([second])
    expect(memory.handledBy('evidence-m1')).toBe(second)
    expect(store.get(attribution('trigger-m2'))).toMatchObject({ workId: second, kind: 'matter' })
    expect(store.get(workChats(second))!.map(chat => chat.threadId)).toEqual(['chat-2', 'chat-1'])
    expect(store.get(workChats(first))).toBeUndefined()
  } finally {
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})
