import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { key } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { MessageAssessmentConsumer } from '../src/app/message-assessment.ts'
import type { Collection } from '../src/app/collection/index.ts'
import type { NormalizedMessage } from '../src/app/collection/normalize.ts'
import { CollectionStore } from '../src/app/collection/store.ts'
import { MatterMemory } from '../src/app/matter-memory.ts'

const clean: (() => void)[] = []
afterEach(() => {
  for (const fn of clean.splice(0)) fn()
})
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'normalized-assessment-'))
  const store = new Store(join(root, 'state.sqlite'), undefined, true)
  new CollectionStore(store)
  clean.push(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  let now = 100000,
    seq = 0,
    generation = 'a'
  const messages: NormalizedMessage[] = []
  const access = (source: 'dingtalk' | 'codex') => ({ source, connection: source, principal: source, generation, waterline: seq })
  const collection = {
    assessmentAccess: async (source: 'dingtalk' | 'codex') => access(source),
    normalizedChanges: async (source: 'dingtalk' | 'codex', _access: unknown, after: number, through: number) => ({
      next: through,
      items: messages.filter((m) => m.ref.source === source && m.seq > after && m.seq <= through),
    }),
    normalizedAt: async (source: 'dingtalk' | 'codex', _access: unknown, id: number) =>
      messages.find((m) => m.ref.source === source && m.seq === id),
  } as unknown as Collection
  return {
    store,
    collection,
    clock: () => now,
    advance: () => {
      now += 20000
    },
    revoke: () => {
      generation = 'b'
    },
    add(source: 'dingtalk' | 'codex', text: string, ref?: string, turnId?: string) {
      seq++
      messages.push({
        kind: 'message',
        ref: { source, connection: source, id: ref ?? String(seq) },
        conversationId: 'room',
        turnId,
        self: true,
        sender: { type: 'person' },
        seq,
        occurredAt: now,
        observedAt: now,
        partial: false,
        parts: [{ type: 'text', text }],
        deleted: null,
      })
    },
  }
}
it('starts at the activation boundary and recovers missed pushes without replaying old history', async () => {
  const f = fixture()
  f.add('dingtalk', 'old')
  const judge = vi.fn(async (input: object) => {
    const rows = (input as { inputs: { id: string; text: string }[] }).inputs
    return {
      fragments: rows.map((row) => ({
        input: row.id,
        start: 0,
        end: row.text.length,
        outcome: 'new' as const,
        target: 'one',
        title: '记录',
        progress: row.text,
        reason: '明确决定',
        references: [],
      })),
    }
  })
  let consumer = new MessageAssessmentConsumer(f.store, f.collection, () => false, judge, f.clock)
  await consumer.tick()
  expect(judge).not.toHaveBeenCalled()
  f.add('dingtalk', '新的决定')
  await consumer.tick()
  f.advance()
  await consumer.tick()
  expect(judge).toHaveBeenCalledTimes(1)
  expect(new MatterMemory(f.store).list()).toMatchObject([{ tracking: 'record', action: 'none', next: '', progress: '新的决定' }])
  consumer = new MessageAssessmentConsumer(f.store, f.collection, () => false, judge, f.clock)
  await consumer.tick()
  expect(judge).toHaveBeenCalledTimes(1)
})
it('uses the same contract for Codex and DingTalk and rejects an overlapping fragment', async () => {
  const f = fixture()
  const judge = vi.fn(async (input: object) => {
    const [row] = (input as { inputs: { id: string; text: string }[] }).inputs
    const fragment = {
      input: row!.id,
      start: 0,
      end: row!.text.length,
      outcome: 'ignore' as const,
      reason: '附带内容',
      references: [],
    }
    return { fragments: row!.text === 'invalid' ? [fragment, fragment] : [fragment] }
  })
  const consumer = new MessageAssessmentConsumer(f.store, f.collection, () => false, judge, f.clock)
  await consumer.tick()
  f.add('dingtalk', 'valid')
  f.add('codex', 'invalid')
  await consumer.tick()
  f.advance()
  await consumer.tick()
  expect(judge).toHaveBeenCalledTimes(2)
  const view = await consumer.view()
  expect(view.counts).toMatchObject({ done: 1, pending: 1 })
  expect(new MatterMemory(f.store).list()).toEqual([])
  f.revoke()
  expect((await consumer.view()).items).toEqual([])
})

it('joins a cross-source decision and promotes a record only on a real commitment', async () => {
  const f = fixture()
  const judge = vi.fn(async (input: object) => {
    const { inputs, candidates } = input as { inputs: { id: string; text: string }[]; candidates: { id: string }[] }
    return {
      fragments: inputs.map((row) => ({
        input: row.id,
        start: 0,
        end: row.text.length,
        outcome: candidates.length ? ('existing' as const) : ('new' as const),
        target: candidates[0]?.id ?? 'mobile',
        title: '移动端提醒',
        progress: row.text,
        reason: '同一个目标',
        references: [],
        ...(row.text.includes('明天验证') ? { action: 'wait' as const, next: '等明天验证', commitment: '明天验证' } : {}),
      })),
    }
  })
  const consumer = new MessageAssessmentConsumer(f.store, f.collection, () => false, judge, f.clock)
  await consumer.tick()
  f.add('dingtalk', '移动端只看事项')
  await consumer.tick()
  f.advance()
  await consumer.tick()
  expect(new MatterMemory(f.store).list()).toMatchObject([{ tracking: 'record' }])
  f.add('codex', '移动端明天验证')
  await consumer.tick()
  f.advance()
  await consumer.tick()
  const records = new MatterMemory(f.store).list()
  expect(records).toHaveLength(1)
  expect(records[0]).toMatchObject({ action: 'wait', next: '等明天验证' })
  expect(records[0]?.tracking).toBeUndefined()
  expect(records[0]?.sources.map((s) => s.source)).toEqual(['Codex', 'DingTalk'])
  expect((await consumer.view(undefined, undefined, undefined, 0, '', records[0]!.id)).items).toHaveLength(2)
})

it('preserves effective fragments during a deferred recheck and retains correction history', async () => {
  const f = fixture()
  let first = true
  const consumer = new MessageAssessmentConsumer(
    f.store,
    f.collection,
    () => false,
    async (input) => {
      const { inputs } = input as { inputs: { id: string; text: string }[] }
      return {
        fragments: inputs.flatMap<import('../src/app/message-assessment-contract.ts').MessageAssessment['fragments'][number]>(
          (row) =>
            row.text === 'AB'
              ? [
                  {
                    input: row.id,
                    start: 0,
                    end: 1,
                    outcome: 'new' as const,
                    target: 'first',
                    title: 'A',
                    progress: 'A',
                    reason: '第一件事',
                    references: [],
                  },
                  first
                    ? {
                        input: row.id,
                        start: 1,
                        end: 2,
                        outcome: 'defer' as const,
                        reason: '缺少上下文',
                        references: [],
                        waitingFor: 'B 的身份',
                      }
                    : {
                        input: row.id,
                        start: 1,
                        end: 2,
                        outcome: 'new' as const,
                        target: 'second',
                        title: 'B',
                        progress: 'B',
                        reason: '已获依据',
                        references: [],
                      },
                ]
              : [
                  {
                    input: row.id,
                    start: 0,
                    end: row.text.length,
                    outcome: 'ignore' as const,
                    reason: '重复说明',
                    references: [],
                  },
                ],
        ),
      }
    },
    f.clock,
  )
  await consumer.tick()
  f.add('dingtalk', 'AB')
  await consumer.tick()
  f.advance()
  await consumer.tick()
  const one = new MatterMemory(f.store).list()
  expect(one).toHaveLength(1)
  first = false
  f.add('dingtalk', '补充依据')
  await consumer.tick()
  f.advance()
  await consumer.tick()
  const both = new MatterMemory(f.store).list()
  expect(both).toHaveLength(2)
  const page = await consumer.view()
  const original = page.items.find((i) => i.text === 'AB')!
  expect(original.results.filter((r) => r.effective)).toHaveLength(2)
  const result = original.results.find((r) => r.effective && r.fragment.start === 1)!
  expect(await consumer.correct(original.id, result.id, one[0]!.id, '人工核对属于同一事项')).toBe(true)
  expect(await consumer.correct(original.id, result.id, undefined, '旧结果无效')).toBe(false)
  const updated = (await consumer.view()).items.find((i) => i.id === original.id)!
  expect(updated.results.filter((r) => r.effective)).toHaveLength(2)
  expect(updated.results.find((r) => r.effective && r.fragment.start === 1)).toMatchObject({
    policy: 'manual-correction-v1',
    supersedes: result.id,
    fragment: { target: one[0]!.id },
  })
  const correction = updated.results.find(r => r.effective && r.fragment.start === 1)!
  expect(await consumer.correct(original.id, correction.id, undefined, '撤销订正', true)).toBe(true)
  expect(await consumer.correct(original.id, correction.id, undefined, '失效撤销', true)).toBe(false)
  expect((await consumer.matters()).map(m => m.title).sort()).toEqual(['A', 'B'])
  expect((await consumer.view()).items.find(i => i.id === original.id)?.results.find(r=>r.effective && r.fragment.start===1))
    .toMatchObject({ policy: 'manual-undo-v1', fragment: {target: result.fragment.target} })
})

it('drains 30 minutes of uninterrupted additions across a transient failure and restart with stable pagination', async () => {
  const f = fixture()
  const seen = new Set<string>()
  let offline = true
  const build = () =>
    new MessageAssessmentConsumer(
      f.store,
      f.collection,
      () => false,
      async (batch) => {
        if (offline) {
          offline = false
          throw new Error('temporarily offline')
        }
        const { inputs } = batch as { inputs: { id: string; text: string }[] }
        return {
          fragments: inputs.map(({ id, text }) => {
            if (seen.has(id)) throw new Error('duplicate input')
            seen.add(id)
            return { input: id, start: 0, end: text.length, outcome: 'ignore' as const, reason: '过程更新', references: [] }
          }),
        }
      },
      f.clock,
    )
  let consumer = build()
  await consumer.tick()
  for (let i = 0; i < 90; i++) {
    f.add('codex', '追加' + i)
    await consumer.tick()
    f.advance()
    if (i === 5) expect(seen.size).toBeGreaterThan(0)
    if (i === 44) consumer = build()
  }
  await consumer.tick()
  expect(seen.size).toBe(90)
  const first = await consumer.view()
  const second = await consumer.view(undefined, undefined, first.next)
  expect(first.items).toHaveLength(50)
  expect(second.items).toHaveLength(40)
  expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(90)
  expect(first.outcomes.ignore).toBe(90)
  expect(first.metrics.submissions).toBe(90)
  expect(first.metrics.calls).toBeGreaterThan(1)
  expect(first.metrics.meanDelayMs).toBeGreaterThan(0)
})

it('allows Codex acceptance only for a unique currently assessed owner', async () => {
  const f = fixture()
  const consumer = new MessageAssessmentConsumer(
    f.store,
    f.collection,
    () => false,
    async (input) => {
      const { inputs } = input as { inputs: { id: string; text: string }[] }
      return {
        fragments: inputs.map((row) => ({
          input: row.id,
          start: 0,
          end: row.text.length,
          outcome: 'new',
          target: row.text,
          title: row.text,
          progress: row.text,
          reason: '独立工作',
          references: [],
        })),
      }
    },
    f.clock,
  )
  await consumer.tick()
  f.add('codex', '退款', 'one', 'turn')
  await consumer.tick()
  f.advance()
  await consumer.tick()
  const target = new MatterMemory(f.store).list()[0]!.id
  const scope = key('codex', 'codex', 'a')
  expect(consumer.turnDisposition(scope, 'room', 'turn', target)).toBe('candidate')
  f.add('codex', '商户入网', 'two', 'turn')
  await consumer.tick()
  expect(consumer.turnDisposition(scope, 'room', 'turn', target)).toBe('assessment_pending')
  f.advance()
  await consumer.tick()
  expect(consumer.turnDisposition(scope, 'room', 'turn', target)).toBe('excluded')
})

it('retires the entire unresolved span when new evidence splits it into two fragments', async () => {
  const f = fixture()
  let split = false
  const consumer = new MessageAssessmentConsumer(
    f.store,
    f.collection,
    () => false,
    async (batch) => {
      const {
        inputs: [row],
      } = batch as { inputs: [{ id: string }] }
      const common = { input: row.id, reason: '补充上下文', references: [] }
      return {
        fragments: split
          ? [
              { ...common, start: 0, end: 1, outcome: 'new', target: 'work', title: '调研', progress: '开始调研' },
              { ...common, start: 1, end: 2, outcome: 'new', target: 'work', title: '调研', progress: '补充机型' },
            ]
          : [{ ...common, start: 0, end: 2, outcome: 'defer', waitingFor: '缺少对象' }],
      }
    },
    f.clock,
  )
  await consumer.tick()
  f.add('codex', 'AB')
  await consumer.tick()
  f.advance()
  await consumer.tick()
  const pending = (await consumer.view()).items[0]!
  split = true
  expect(await consumer.retry(pending.id)).toBe(true)
  await consumer.tick()
  const view = await consumer.view()
  expect(view.items[0]?.status).toBe('done')
  expect(view.outcomes).toEqual({ new: 1, existing: 1, ignore: 0 })
  expect(view.matters).toBe(1)
  expect(view.items[0]?.results.filter((r) => r.effective).map((r) => r.supersedes)).toEqual(
    Array(2).fill(pending.results[0]!.id),
  )
})

it('defers a second first-create decision for an already claimed explicit business object', async () => {
  const f = fixture()
  const consumer = new MessageAssessmentConsumer(
    f.store,
    f.collection,
    () => false,
    async (input) => {
      const { inputs } = input as { inputs: { id: string; text: string }[] }
      return {
        fragments: inputs.map((row) => ({
          input: row.id,
          start: 0,
          end: row.text.length,
          outcome: 'new',
          target: row.id,
          title: row.text,
          progress: row.text,
          reason: '明确的对象进展',
          references: [],
        })),
      }
    },
    f.clock,
  )
  await consumer.tick()
  f.add('dingtalk', 'FSH-12 开始核对')
  f.add('codex', 'FSH-12 验证进展')
  await consumer.tick()
  f.advance()
  await consumer.tick()
  expect(new MatterMemory(f.store).list()).toHaveLength(1)
  expect((await consumer.view()).outcomes).toMatchObject({ new: 1, defer: 1 })
})

it('resolves short wire IDs and computes exact UTF-16 spans without asking the model to count', async () => {
  const { assessmentRequest } = await import('../src/app/message-assessment-contract.ts')
  const text = '我都17了，补充𠮷字'
  const req = assessmentRequest({ inputs: [{ id: 'event', text }], context: [{id:'prior', text:'上下文'}], candidates:[{id:'work'}] })
  const f = {input:'m1',reason:'同一目标',references:['c1','w1'],outcome:'existing',target:'w1'}
  expect(req.read({fragments:[f]}).fragments[0]).toMatchObject({input:'event',start:0,end:text.length,references:['prior'],target:'work'})
  expect(req.read({fragments:[{...f,quote:'补充𠮷字'}]}).fragments[0]).toMatchObject({start:6,end:text.length})
  expect(()=>req.read({fragments:[{...f,quote:'不存在'}]})).toThrow()
  expect(()=>req.read({fragments:[{...f,input:'c1'}]})).toThrow()
})

it('keeps ownership but strips ungrounded actions without weakening reference validation', async () => {
  const { assessmentRequest } = await import('../src/app/message-assessment-contract.ts')
  const req = assessmentRequest({ inputs: [{ id: 'x', text: '我明天验证' }, {id:'y',text:'我明天验证',message:{role:'assistant'}}],
    context: [], candidates:[{id:'work'}] })
  const f = {input:'m1',reason:'跟进',references:[],outcome:'existing',target:'w1',action:'wait',next:'等验证',commitment:'明天验证'}
  const read = (overrides: object) => req.read({fragments:[{...f,...overrides}]}).fragments[0]!
  expect(read({})).toMatchObject({target:'work',action:'wait'})
  for (const overrides of [{input:'m2'}, {commitment:'下周发布'}, {next:''}]) {
    expect(read(overrides).target).toBe('work')
    expect(read(overrides).action).toBeUndefined()
    expect(read(overrides).commitment).toBeUndefined()
  }
  expect(()=>read({references:['w2']})).toThrow()
})
