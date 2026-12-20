import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { COLLECTION_SOURCES, day, type CollectionAccounts, type CollectionStore, type MessageFilter, type MessagePosition, type MessageScope } from './store.ts'
import type { DelegationPartition } from './codex.ts'
import { disabledDelegations, newDelegationSnapshot, readDelegations, type DelegationQuery, type DelegationSnapshot } from './codex-delegation-read.ts'
import { connectionId } from './normalize.ts'

const cursorKey = 'collection-read-key-v1'
const permissionKey = 'collection-read-permissions-v1'
/** Signals that the client must replace cached messages with a fresh snapshot. */
export class CollectionCursorExpired extends Error {
  constructor() { super('Collection cursor is invalid or expired. Reload the message snapshot.') }
}
export interface MessageQuery extends MessageFilter { cursor?: string }
export interface ChangeQuery extends MessageScope { after: string; limit: number }

interface Cursor {
  type: 'page' | 'changes' | 'delegations'
  scope: string
  through: number
  expires: number
  position?: MessagePosition
  delegation?: DelegationSnapshot
}

/** Reads consistent message snapshots and authenticates resumable cursors against current access. */
export class CollectionRead {
  private readonly secret: string
  constructor(private journal: CollectionStore, private now: () => number) {
    this.secret = journal.store.atomic(() => {
      const previous = journal.cursor<string>(cursorKey)
      if (previous) return previous
      const secret = randomBytes(32).toString('hex')
      journal.save(cursorKey, secret)
      return secret
    })
  }

  private sign(body: string) { return createHmac('sha256', this.secret).update(body).digest('base64url') }
  private encode(cursor: Cursor) {
    const body = Buffer.from(JSON.stringify(cursor)).toString('base64url')
    return body + '.' + this.sign(body)
  }
  private decode(token: string, type: Cursor['type'], scope: string): Cursor {
    const [body, sig, extra] = token.split('.')
    if (!body || !sig || extra !== undefined || !/^[a-zA-Z0-9_-]{43}$/.test(sig) ||
      !timingSafeEqual(Buffer.from(sig), Buffer.from(this.sign(body)))) throw new CollectionCursorExpired()
    const cursor = JSON.parse(Buffer.from(body, 'base64url').toString()) as Cursor
    if (cursor.type !== type || cursor.scope !== scope || cursor.expires <= this.now()) throw new CollectionCursorExpired()
    return cursor
  }

  // Update even when a request presents an obsolete cursor. Failed reads must still record a permission transition.
  observeAccounts(accounts: CollectionAccounts, roots: string[], source?: 'codex' | 'dingtalk') {
    // Business consumers keep independent checkpoints. Public snapshots still span all sources.
    const partition = source ? permissionKey + ':' + source : permissionKey
    if (source) {
      accounts = { [source]: accounts[source] }
      if (source === 'dingtalk') roots = []
    }
    const state = this.sign(JSON.stringify([
      COLLECTION_SOURCES.map(source => accounts[source] ?? null), roots,
      accounts.codex === undefined ? [] : this.journal.deniedWorkspaces(accounts.codex, roots),
    ]))
    const previous = this.journal.cursor<{ state: string; generation: string }>(partition)
    if (previous?.state === state) return previous.generation
    const generation = randomBytes(16).toString('hex')
    this.journal.save(partition, { state, generation })
    return generation
  }
  invalidatePermissions(source?: string) {
    if (source === 'codex' || source === 'dingtalk') this.journal.save(permissionKey + ':' + source, null)
    this.journal.save(permissionKey, null)
  }
  private scope(generation: string, query: MessageScope) {
    return this.sign(JSON.stringify([generation, query.source, query.connection, query.conversationId]))
  }
  private accounts(accounts: CollectionAccounts, query: MessageScope) {
    if (!query.connection) return accounts
    return Object.fromEntries(COLLECTION_SOURCES.flatMap(source => {
      const account = accounts[source]
      return account !== undefined && connectionId(source, account) === query.connection ? [[source, account]] : []
    }))
  }
  messages(accounts: CollectionAccounts, roots: string[], query: MessageQuery) {
    const generation = this.observeAccounts(accounts, roots)
    const scope = this.scope(generation, query)
    const pageScope = this.sign(JSON.stringify([scope, query.from, query.to, query.replyTo]))
    return this.journal.store.atomic(() => {
      const page = query.cursor === undefined ? undefined : this.decode(query.cursor, 'page', pageScope)
      const current = this.journal.waterline()
      const through = page?.through ?? current
      if (through > current) throw new CollectionCursorExpired()
      const expires = page?.expires ?? this.now() + day
      const { items, more, position } = this.journal.messageRows(this.accounts(accounts, query), roots, query, through, page?.position)
      const next = more ? this.encode({ type: 'page', scope: pageScope, through, expires, position }) : undefined
      const changeCursor = query.from === undefined && query.to === undefined && query.replyTo === undefined
        ? this.encode({ type: 'changes', scope, through, expires }) : undefined
      return { items, more, next, waterline: through, changeCursor }
    })
  }
  delegations(accounts: CollectionAccounts, roots: string[], context: DelegationPartition | undefined, query: DelegationQuery) {
    if (accounts.codex === undefined || !context) {
      if (query.cursor) throw new CollectionCursorExpired()
      return disabledDelegations()
    }
    const generation = this.observeAccounts(accounts, roots)
    const scope = this.sign(JSON.stringify([generation, context.partition, query.threadId, query.turnId,
      query.workId, query.direction ?? 'both']))
    return this.journal.store.atomic(() => {
      const page = query.cursor === undefined ? undefined : this.decode(query.cursor, 'delegations', scope)
      const latest = newDelegationSnapshot(this.journal, this.now())
      const snapshot = page?.delegation ?? latest
      if (snapshot.through > latest.through || snapshot.evidenceThrough > latest.evidenceThrough) throw new CollectionCursorExpired()
      const { accessKey, position, ...result } = readDelegations(this.journal, context, roots, accounts.superagent !== undefined, query, snapshot)
      if (page && snapshot.access !== accessKey) throw new CollectionCursorExpired()
      const next = result.more ? this.encode({ type: 'delegations', scope, through: snapshot.through,
        expires: page?.expires ?? this.now() + day, delegation: { ...snapshot, access: accessKey, position } }) : undefined
      return { ...result, next }
    })
  }
  changes(accounts: CollectionAccounts, roots: string[], query: ChangeQuery) {
    const generation = this.observeAccounts(accounts, roots)
    const scope = this.scope(generation, query)
    return this.journal.store.atomic(() => {
      const after = this.decode(query.after, 'changes', scope).through
      const through = this.journal.waterline()
      if (after > through) throw new CollectionCursorExpired()
      const { items, more, position } = this.journal.messageRows(this.accounts(accounts, query), roots, query, through, undefined, after)
      const next = this.encode({ type: 'changes', scope, through: more && position ? position.seq : through, expires: this.now() + day })
      return { items: items.map(item => ({ op: 'upsert' as const, ref: item.ref, seq: item.seq, item })), next, more }
    })
  }
}
