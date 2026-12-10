/**
 * Server-side writes through the tools API, as server code reaches them
 * (`createActionTools`): create-only inserts, compare-and-set updates, typed
 * refusal codes, role changes, and acting as a given member.
 *
 * OnlyBuddy ledger #57 (a create with a chosen id silently replaced an
 * existing row; "not found" was only a string), #8 (read-modify-write races
 * had no precondition), #14 (server code could not change a role), and #51
 * (a row created "for" a member was stamped with the caller).
 */

import Database from 'better-sqlite3'
import { describe, expect, it, vi } from 'vitest'
import type { ConnectionAttachment } from '../../../shared/protocol/types'
import { handleToolsRequest, type ToolsApiContext } from '../tools-api'
import { registerUser } from '../users'
import { ensureCollectionTable } from '../../rooms/collection-table-migration'
import {
  BASE_USERS_SCHEMA,
  SchemaRegistry,
  noopPermissionContext,
  type CollectionSchema,
} from '../../schemas/registry'

function makeSql(db: Database.Database): SqlStorage {
  return {
    exec(query: string, ...bindings: unknown[]): { toArray: () => unknown[] } {
      const isSelect = /^(SELECT|PRAGMA)/i.test(query.trim())
      if (bindings.length === 0 && !isSelect) {
        db.exec(query)
        return { toArray: () => [] }
      }
      const statement = db.prepare(query)
      if (isSelect) return { toArray: () => statement.all(...bindings) }
      statement.run(...bindings)
      return { toArray: () => [] }
    },
    get databaseSize(): number {
      return 0
    },
  } as unknown as SqlStorage
}

const profiles: CollectionSchema = {
  name: 'profiles',
  columns: [
    { name: 'ownerId', storage: 'text', interpretation: 'plain', userBound: true, immutable: true },
    { name: 'title', storage: 'text', interpretation: 'plain' },
    { name: 'status', storage: 'text', interpretation: 'plain' },
  ],
  ownerField: 'ownerId',
  uniqueOn: ['ownerId'],
  permissions: {
    member: { read: 'own', create: true, update: 'own', delete: 'own', writableFields: ['title'] },
    admin: { read: true, create: true, update: true, delete: true },
  },
}

function setup(sockets: WebSocket[] = []) {
  const sql = makeSql(new Database(':memory:'))
  const schemas = [BASE_USERS_SCHEMA, profiles]
  for (const schema of schemas) ensureCollectionTable(sql, schema)
  const ctx: ToolsApiContext = {
    sql,
    schemaRegistry: new SchemaRegistry(schemas),
    state: { getWebSockets: () => sockets } as unknown as DurableObjectState,
    getPermissionContext: () => noopPermissionContext,
    send: () => {},
    yjsDocs: new Map(),
    sendBinary: () => {},
  }
  return ctx
}

interface StoredRecord {
  data: Record<string, unknown>
  createdBy: string
  updatedAt: string
}

/** The parts of a tools API response these tests read. */
interface ToolBody {
  success: boolean
  data: { record: StoredRecord; records: StoredRecord[] }
}

async function call(
  ctx: ToolsApiContext,
  tool: string,
  params: Record<string, unknown>,
  { userId = 'admin-1', appAction = true }: { userId?: string; appAction?: boolean } = {},
): Promise<{ status: number; body: ToolBody }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-User-Id': userId }
  if (appAction) headers['X-App-Action'] = 'true'
  const response = await handleToolsRequest(
    ctx,
    new Request('https://internal/api/tools/execute', {
      method: 'POST',
      headers,
      body: JSON.stringify({ tool, params }),
    }),
    'tools/execute',
  )
  return { status: response.status, body: (await response.json()) as ToolBody }
}

describe('records.create with ifAbsent', () => {
  it('creates once, then refuses the same id with code conflict instead of replacing it', async () => {
    const ctx = setup()
    const first = await call(ctx, 'records.create', {
      collection: 'profiles',
      recordId: 'chat-1',
      data: { title: 'first' },
      ifAbsent: true,
    })
    expect(first.body.success).toBe(true)

    const second = await call(ctx, 'records.create', {
      collection: 'profiles',
      recordId: 'chat-1',
      data: { title: 'second' },
      ifAbsent: true,
    })
    expect(second.status).toBe(409)
    expect(second.body).toMatchObject({ success: false, code: 'conflict' })

    const read = await call(ctx, 'records.get', { collection: 'profiles', recordId: 'chat-1' })
    expect(read.body.data.record.data.title).toBe('first')
  })
})

describe('typed not_found', () => {
  it('codes a missing record on get, update and delete', async () => {
    const ctx = setup()
    for (const [tool, params] of [
      ['records.get', { collection: 'profiles', recordId: 'nope' }],
      ['records.update', { collection: 'profiles', recordId: 'nope', data: { title: 'x' } }],
      ['records.delete', { collection: 'profiles', recordId: 'nope' }],
    ] as const) {
      const result = await call(ctx, tool, params)
      expect(result.status).toBe(404)
      expect(result.body).toMatchObject({ success: false, code: 'not_found' })
    }
  })
})

describe('records.update with ifUpdatedAt', () => {
  it('writes against the version read, and refuses once another write landed', async () => {
    const ctx = setup()
    const created = await call(ctx, 'records.create', {
      collection: 'profiles',
      recordId: 'p',
      data: { title: 'v1' },
    })
    const v1 = created.body.data.record.updatedAt as string

    // Two writers read v1. The first wins; the second sees a conflict, even
    // when both land within the same millisecond.
    const winner = await call(ctx, 'records.update', {
      collection: 'profiles',
      recordId: 'p',
      data: { title: 'v2' },
      ifUpdatedAt: v1,
    })
    expect(winner.body.success).toBe(true)
    const v2 = winner.body.data.record.updatedAt as string
    expect(v2 > v1).toBe(true)

    const loser = await call(ctx, 'records.update', {
      collection: 'profiles',
      recordId: 'p',
      data: { title: 'stale' },
      ifUpdatedAt: v1,
    })
    expect(loser.status).toBe(409)
    expect(loser.body).toMatchObject({ success: false, code: 'conflict' })

    const retry = await call(ctx, 'records.update', {
      collection: 'profiles',
      recordId: 'p',
      data: { title: 'v3' },
      ifUpdatedAt: v2,
    })
    expect(retry.body.success).toBe(true)
  })

  it('answers a stale write with a conflict before judging its fields', async () => {
    const ctx = setup()
    await registerUser(ctx.sql, { userId: 'member-1', name: 'M', email: 'm@example.com', isAdmin: false }, ctx.schemaRegistry)
    await call(
      ctx,
      'records.create',
      { collection: 'profiles', recordId: 'p', data: { title: 'mine' } },
      { userId: 'member-1' },
    )
    const write = (ifUpdatedAt?: string) =>
      call(
        ctx,
        'records.update',
        { collection: 'profiles', recordId: 'p', data: { title: 'mine', status: 'stale' }, ifUpdatedAt },
        { userId: 'member-1', appAction: false },
      )

    expect((await write()).body).toMatchObject({ error: expect.stringContaining('FIELD ERROR') })
    expect((await write('2020-01-01T00:00:00.000Z')).body).toMatchObject({ code: 'conflict' })
  })

  it('refuses an ifUpdatedAt that is not a string', async () => {
    const ctx = setup()
    await call(ctx, 'records.create', { collection: 'profiles', recordId: 'p', data: {} })
    const result = await call(ctx, 'records.update', {
      collection: 'profiles',
      recordId: 'p',
      data: { title: 'x' },
      ifUpdatedAt: 123,
    })
    expect(result.body.success).toBe(false)
  })

  it("does not answer a writer the record refuses with the record's updatedAt", async () => {
    // records.update (with ifUpdatedAt) is an assistant tool that runs as
    // the member: a stale precondition must not reveal when another
    // member's private record last changed.
    const ctx = setup()
    await registerUser(ctx.sql, { userId: 'member-1', name: 'M', email: 'm@example.com', isAdmin: false }, ctx.schemaRegistry)
    const theirs = await call(
      ctx,
      'records.create',
      { collection: 'profiles', recordId: 'theirs', data: { title: 'private' } },
      { userId: 'member-2' },
    )
    const updatedAt = theirs.body.data.record.updatedAt

    const probe = await call(
      ctx,
      'records.update',
      { collection: 'profiles', recordId: 'theirs', data: { title: 'x' }, ifUpdatedAt: 'stale' },
      { userId: 'member-1', appAction: false },
    )
    // A record the writer may neither update nor read answers as a missing
    // one does, so an update can't probe which ids exist either.
    expect(probe.status).toBe(404)
    expect(probe.body).toMatchObject({ success: false, code: 'not_found' })
    expect(JSON.stringify(probe.body)).not.toContain(updatedAt)
  })
})

describe('users.setRole', () => {
  it('moves a user row forward even when the clock has not, so ifUpdatedAt sees the change', async () => {
    // Production Workers freeze Date.now() between I/O, so a connect and a
    // role change in one request share a millisecond. Record writes already
    // step updatedAt past the previous value; these users-table writes
    // stamped plain now, which left updatedAt unchanged (or stepped it back
    // below a record write's bump), and a stale ifUpdatedAt still matched.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-25T00:00:00.000Z'))
    try {
      const ctx = setup()
      await registerUser(ctx.sql, { userId: 'admin-1', name: 'A', email: 'a@example.com', isAdmin: true }, ctx.schemaRegistry)
      await registerUser(ctx.sql, { userId: 'member-1', name: 'M', email: 'm@example.com', isAdmin: false }, ctx.schemaRegistry)
      const updatedAt = async () =>
        (await call(ctx, 'records.get', { collection: 'users', recordId: 'member-1' })).body.data
          .record.updatedAt

      const registered = await updatedAt()
      expect((await call(ctx, 'users.setRole', { userId: 'member-1', role: 'viewer' })).body.success).toBe(true)
      const afterRole = await updatedAt()
      expect(Date.parse(afterRole)).toBeGreaterThan(Date.parse(registered))

      // Reconnecting re-registers the user; that write must move it too.
      await registerUser(ctx.sql, { userId: 'member-1', name: 'M', email: 'm@example.com', isAdmin: false }, ctx.schemaRegistry)
      expect(Date.parse(await updatedAt())).toBeGreaterThan(Date.parse(afterRole))
    } finally {
      vi.useRealTimers()
    }
  })

  it('changes a role from server code and closes that member\'s sockets', async () => {
    const closed: string[] = []
    const memberSocket = {
      deserializeAttachment: () =>
        ({ userId: 'member-1', role: 'member' }) as unknown as ConnectionAttachment,
      close: () => closed.push('member-1'),
    } as unknown as WebSocket
    const ctx = setup([memberSocket])
    await registerUser(ctx.sql, { userId: 'member-1', name: 'M', email: 'm@example.com', isAdmin: false }, ctx.schemaRegistry)
    await registerUser(ctx.sql, { userId: 'admin-1', name: 'A', email: 'a@example.com', isAdmin: true }, ctx.schemaRegistry)

    const demote = await call(ctx, 'users.setRole', { userId: 'member-1', role: 'viewer' })
    expect(demote.body).toMatchObject({ success: true, data: { user: { role: 'viewer' } } })
    expect(closed).toEqual(['member-1'])

    // A role is still not writable as a record field.
    const viaRecord = await call(ctx, 'records.update', {
      collection: 'users',
      recordId: 'member-1',
      data: { role: 'admin' },
    })
    expect(viaRecord.body.success).toBe(false)
  })

  it('is refused for a non-admin caller without app-action authority, and for bad input', async () => {
    const ctx = setup()
    await registerUser(ctx.sql, { userId: 'member-1', name: 'M', email: 'm@example.com', isAdmin: false }, ctx.schemaRegistry)
    await registerUser(ctx.sql, { userId: 'admin-1', name: 'A', email: 'a@example.com', isAdmin: true }, ctx.schemaRegistry)

    const asMember = await call(
      ctx,
      'users.setRole',
      { userId: 'admin-1', role: 'viewer' },
      { userId: 'member-1', appAction: false },
    )
    expect(asMember.body.success).toBe(false)

    const asAdmin = await call(
      ctx,
      'users.setRole',
      { userId: 'member-1', role: 'admin' },
      { userId: 'admin-1', appAction: false },
    )
    expect(asAdmin.body.success).toBe(true)

    expect((await call(ctx, 'users.setRole', { userId: 'member-1', role: '' })).body.success).toBe(false)
    expect(
      (await call(ctx, 'users.setRole', { userId: 'ghost', role: 'member' })).body,
    ).toMatchObject({ success: false, code: 'not_found' })
  })
})

describe('users.register', () => {
  it('is refused for a non-admin caller without app-action authority', async () => {
    // Tools that enforce a member's permissions must not reach the role (or
    // another user's identity columns) through registration, the side door
    // around users.setRole's admin check.
    const ctx = setup()
    await registerUser(ctx.sql, { userId: 'member-1', name: 'M', email: 'm@example.com', isAdmin: false }, ctx.schemaRegistry)
    await registerUser(ctx.sql, { userId: 'admin-1', name: 'A', email: 'a@example.com', isAdmin: true }, ctx.schemaRegistry)
    const asMember = { userId: 'member-1', appAction: false }

    const selfPromote = await call(ctx, 'users.register', { isAdmin: true }, asMember)
    expect(selfPromote.body.success).toBe(false)
    const spoof = await call(
      ctx,
      'users.register',
      { userId: 'admin-1', email: 'member@example.com' },
      asMember,
    )
    expect(spoof.body.success).toBe(false)

    const users = await call(ctx, 'records.query', { collection: 'users' })
    const byId = Object.fromEntries(users.body.data.records.map((r) => [r.data.email, r.data.role]))
    expect(byId).toEqual({ 'm@example.com': 'member', 'a@example.com': 'admin' })

    // App actions (the default tools) and admin callers keep it.
    expect((await call(ctx, 'users.register', { userId: 'new-1', name: 'N' })).body.success).toBe(true)
    expect(
      (await call(ctx, 'users.register', { userId: 'new-2' }, { userId: 'admin-1', appAction: false })).body
        .success,
    ).toBe(true)
  })
})

describe('acting as a member from server code', () => {
  it('stamps userBound columns with the member the tools act as', async () => {
    const ctx = setup()
    // An admin's action creating the member's profile uses tools for the
    // member, so the owner column and uniqueOn see the member, not the admin.
    const created = await call(
      ctx,
      'records.create',
      { collection: 'profiles', data: { title: 'filled in by admin', ownerId: 'admin-1' } },
      { userId: 'member-1' },
    )
    expect(created.body.data.record.data.ownerId).toBe('member-1')
    expect(created.body.data.record.createdBy).toBe('member-1')

    const adminOwn = await call(ctx, 'records.create', {
      collection: 'profiles',
      data: { title: 'admin profile' },
    })
    expect(adminOwn.body.success).toBe(true)
  })

  it("applies the member's read rules when the tools enforce permissions", async () => {
    const ctx = setup()
    await registerUser(ctx.sql, { userId: 'member-1', name: 'M', email: 'm@example.com', isAdmin: false }, ctx.schemaRegistry)
    await call(ctx, 'records.create', { collection: 'profiles', data: { title: 'mine' } }, { userId: 'member-1' })
    await call(ctx, 'records.create', { collection: 'profiles', data: { title: 'theirs' } }, { userId: 'member-2' })

    const enforced = await call(
      ctx,
      'records.query',
      { collection: 'profiles' },
      { userId: 'member-1', appAction: false },
    )
    expect(enforced.body.data.records.map((r) => r.data.title)).toEqual(['mine'])
    const appAction = await call(ctx, 'records.query', { collection: 'profiles' }, { userId: 'member-1' })
    expect(appAction.body.data.records).toHaveLength(2)
  })
})
