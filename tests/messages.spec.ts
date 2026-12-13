/** The Messages view: what DSH did with each message, in mutually exclusive results with the work it went to. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Engine, type ChannelRef, type Trigger } from '../src/core/index.ts'
import { attribution } from '../src/app/attribution.ts'
import { Store } from '../src/app/store.ts'
import { messageList } from '../src/app/views/messages.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-messages-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
const sources = new SourceRegistry(() => SettingsSchema.parse({}))
const host = () => ({ store, sources, links: (channel: ChannelRef) => sources.link(channel, {}) })
const engine = () => new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(SettingsSchema.parse({}), sources),
  assessor: { request: () => {} }, executor: { start: async () => {}, deliver: async () => {}, stop: async () => {} },
  outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
const message = (id: string, minute: number, text: string): Trigger => ({ id, source: 'inbox', threads: [{ source: 'inbox', id }],
  actor: { source: 'inbox', id: 'li' }, human: true, at: new Date(Date.parse('2026-12-09T02:00:00.000Z') + minute * 60_000).toISOString(), text, meta: {} })

it('says what DSH did with each message, newest first, with counts matching each list and filtered messages apart', () => {
  for (const [id, minute, text] of [['plain', 1, '只是存一下'], ['filed', 2, '放开了'], ['filtered', 3, '别的群'], ['ignored', 4, '谢谢']] as const) {
    store.triggers.save(message(id, minute, text))
  }
  store.triggers.saveDisposition('plain', { fanout: [], recordedOnly: true, at: '' })
  store.triggers.saveDisposition('filtered', { fanout: [], filtered: { code: 'notListening' }, at: '' })
  store.set(attribution('filed'), { workId: 'm1', kind: 'matter', via: 'conversation', at: '' })
  const e = engine()
  e.receive(store.triggers.get('ignored')!)
  const all = messageList(host(), 'all', 0, 50)
  expect(all.items.map(item => [item.id, item.result])).toEqual(expect.arrayContaining([['filed', 'filed'], ['plain', 'ignored']]))
  expect(all.items.some(item => item.id === 'filtered')).toBe(false)
  expect(all.counts.filtered).toBe(1)
  expect(all.counts.all).toBe(all.items.length)
  expect(all.items.find(item => item.id === 'filed')).toMatchObject({ via: 'conversation' })
  expect(messageList(host(), 'filtered', 0, 50).items).toEqual([expect.objectContaining({ id: 'filtered', reason: { code: 'notListening' } })])
  expect(messageList(host(), 'filed', 0, 50).items.map(item => item.id)).toEqual(['filed'])
  expect(all.items.every(item => !item.operator)).toBe(true)
})
