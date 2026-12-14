/**
 * Boolean columns read back as booleans.
 *
 * A `storage: 'number', interpretation: { kind: 'boolean' }` column stores
 * `true` as 1, and reads used to hand the 1/0 straight back: `enabled ===
 * true` was never true, and `{row.pinned && <Icon />}` rendered a stray `0`
 * (OnlyBuddy ledger #45). These lock down the read, the filter, and the
 * unchanged-value checks that compare a caller's value with the stored row.
 */

import { resolveColumn } from '../../../shared/record-columns'
import { recordMatchesWhere } from '../../../client/storage/record-matching'
import { subscriptionChange } from '../../../client/storage/record-socket'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import type { CollectionSchema } from '../../../shared/types'
import { getRecord, putRecord, type RecordContext } from '../records'
import { executeQuery } from '../subscriptions'
import { ensureCollectionTable } from '../../rooms/collection-table-migration'
import { SchemaRegistry, noopPermissionContext } from '../../schemas/registry'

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

function makeContext(schemas: CollectionSchema[]): RecordContext {
  const sql = makeSql(new Database(':memory:'))
  for (const schema of schemas) ensureCollectionTable(sql, schema)
  return {
    sql,
    schemaRegistry: new SchemaRegistry(schemas),
    state: { getWebSockets: () => [] } as unknown as DurableObjectState,
    getPermissionContext: () => noopPermissionContext,
    send: () => {},
  }
}

const skills: CollectionSchema = {
  name: 'skills',
  columns: [
    { name: 'title', storage: 'text', interpretation: 'plain' },
    { name: 'enabled', storage: 'number', interpretation: { kind: 'boolean' }, default: true },
    { name: 'pinned', storage: 'text', interpretation: { kind: 'boolean' } },
    { name: 'builtIn', storage: 'number', interpretation: { kind: 'boolean' }, immutable: true },
  ],
  permissions: {
    '*': { read: true, create: true, update: true, delete: true },
    member: {
      read: true,
      create: true,
      update: true,
      delete: true,
      writableFields: ['title', 'enabled', 'pinned'],
    },
  },
}

describe('boolean columns', () => {
  it('reads back true/false, on number and text storage, and keeps an unparsed value', () => {
    const ctx = makeContext([skills])
    expect(
      putRecord(ctx, { userId: 'u', role: 'admin', rbac: true }, { collection: 'skills', recordId: 'a', data: { title: 'A', enabled: false, pinned: true } })
        .success,
    ).toBe(true)
    expect(
      putRecord(ctx, { userId: 'u', role: 'admin', rbac: true }, { collection: 'skills', recordId: 'b', data: { title: 'B', pinned: 'maybe' } }).success,
    ).toBe(true)

    const a = getRecord(ctx.sql, 'skills', 'a', skills)!.data
    expect(a.enabled).toBe(false)
    expect(a.pinned).toBe(true)
    // `default: true` materializes as a boolean too.
    const b = getRecord(ctx.sql, 'skills', 'b', skills)!.data
    expect(b.enabled).toBe(true)
    // Not one of the encodings a boolean is stored as: returned as written.
    expect(b.pinned).toBe('maybe')
  })

  it('filters by true and by the legacy 1 alike, on the query and on live updates', () => {
    const ctx = makeContext([skills])
    putRecord(ctx, { userId: 'u', role: 'admin', rbac: true }, { collection: 'skills', recordId: 'on', data: { title: 'on', enabled: true } })
    putRecord(ctx, { userId: 'u', role: 'admin', rbac: true }, { collection: 'skills', recordId: 'off', data: { title: 'off', enabled: false } })

    for (const value of [true, 1]) {
      const rows = executeQuery(ctx, { collection: 'skills', where: { enabled: value } }, { userId: 'u', role: 'admin', rbac: true })
      expect(rows.map((r) => r.recordId)).toEqual(['on'])
    }
    const off = executeQuery(ctx, { collection: 'skills', where: { enabled: false } }, { userId: 'u', role: 'admin', rbac: true })
    expect(off.map((r) => r.recordId)).toEqual(['off'])

    const record = { recordId: 'on', ...getRecord(ctx.sql, 'skills', 'on', skills)! }
    const matches = (value: unknown) =>
      recordMatchesWhere(record, { enabled: value }, skills.columns.map(resolveColumn))
    expect(matches(true)).toBe(true)
    expect(matches(1)).toBe(true)
    expect(matches(false)).toBe(false)
  })

  it('treats re-sending a stored boolean as unchanged (writableFields, immutable)', () => {
    const ctx = makeContext([skills])
    putRecord(ctx, { userId: 'u', role: 'admin', rbac: true }, { collection: 'skills', recordId: 's', data: { title: 'S', builtIn: true } })

    // A client saving its typed form state: `builtIn` is outside the member's
    // writableFields and immutable, but `true` is what is stored.
    const echo = putRecord(ctx, { userId: 'u', role: 'member', rbac: true }, { collection: 'skills', recordId: 's', data: { title: 'S2', builtIn: true } })
    expect(echo.success).toBe(true)

    const flip = putRecord(ctx, { userId: 'u', role: 'member', rbac: true }, { collection: 'skills', recordId: 's', data: { builtIn: false } })
    expect(flip.success).toBe(false)
  })

  it('still treats the legacy 1/0 for a stored boolean as unchanged', () => {
    // Code written while reads returned 1/0 echoes them back. That was an
    // unchanged value before booleans decoded, and must stay one now.
    const ctx = makeContext([skills])
    putRecord(ctx, { userId: 'u', role: 'admin', rbac: true }, { collection: 'skills', recordId: 's', data: { title: 'S', builtIn: true } })

    const echo = putRecord(ctx, { userId: 'u', role: 'member', rbac: true }, { collection: 'skills', recordId: 's', data: { title: 'S2', builtIn: 1 } })
    expect(echo.success, echo.success ? '' : echo.error).toBe(true)
    const flip = putRecord(ctx, { userId: 'u', role: 'member', rbac: true }, { collection: 'skills', recordId: 's', data: { builtIn: 0 } })
    expect(flip.success).toBe(false)
  })

  it('does not fire a timestampTrigger when a boolean is re-sent as 1', () => {
    const tasks: CollectionSchema = {
      name: 'tasks',
      columns: [
        { name: 'title', storage: 'text', interpretation: 'plain' },
        { name: 'done', storage: 'number', interpretation: { kind: 'boolean' } },
        { name: 'touchedAt', storage: 'text', interpretation: 'plain', timestampTrigger: { field: 'done' } },
      ],
      permissions: { '*': { read: true, create: true, update: true, delete: true } },
    }
    const ctx = makeContext([tasks])
    putRecord(ctx, { userId: 'u', role: 'admin', rbac: true }, { collection: 'tasks', recordId: 't', data: { title: 'T', done: true } })
    expect(getRecord(ctx.sql, 'tasks', 't', tasks)!.data.touchedAt).toBeDefined()

    // A restamp would overwrite the marker.
    ctx.sql.exec(`UPDATE c_tasks SET col_touchedat = 'marker' WHERE _row_id = ?`, 't')
    expect(putRecord(ctx, { userId: 'u', role: 'admin', rbac: true }, { collection: 'tasks', recordId: 't', data: { title: 'T2', done: 1 } }).success).toBe(true)
    expect(getRecord(ctx.sql, 'tasks', 't', tasks)!.data.touchedAt).toBe('marker')

    putRecord(ctx, { userId: 'u', role: 'admin', rbac: true }, { collection: 'tasks', recordId: 't', data: { done: false } })
    expect(getRecord(ctx.sql, 'tasks', 't', tasks)!.data.touchedAt).not.toBe('marker')
  })
})

describe('SQL and live filter parity', () => {
  for (const where of [{ enabled: '1' }, { title: 1 }, { details: { priority: 2 } }]) {
    it(
      'keeps the initial result when only an unrelated field changes ' + JSON.stringify(where),
      () => {
        const schema: CollectionSchema = {
          ...skills,
          columns: [
            ...skills.columns,
            { name: 'details', storage: 'text', interpretation: { kind: 'json' } },
          ],
        }
        const ctx = makeContext([schema])
        const caller = { userId: 'u', role: 'admin', rbac: true }
        const data = { title: '1', enabled: true, details: { priority: 2 } }
        const write = (pinned: boolean) =>
          putRecord(ctx, caller, {
            collection: 'skills',
            recordId: 'one',
            data: { ...data, pinned },
          })
        expect(write(false).success).toBe(true)
        const query = { collection: 'skills', where }
        expect(executeQuery(ctx, query, caller)).toHaveLength(1)
        expect(write(true).success).toBe(true)
        const rows = executeQuery(ctx, query, caller)
        expect(rows).toHaveLength(1)
        const record = JSON.parse(JSON.stringify(rows[0]))
        expect(
          subscriptionChange(
            'update',
            recordMatchesWhere(record, where, schema.columns.map(resolveColumn)),
            true,
          ),
        ).toBe('update')
      },
    )
  }
})
