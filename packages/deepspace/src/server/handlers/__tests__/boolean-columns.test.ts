/**
 * Boolean columns read back as booleans.
 *
 * A `storage: 'number', interpretation: { kind: 'boolean' }` column stores
 * `true` as 1, and reads used to hand the 1/0 straight back: `enabled ===
 * true` was never true, and `{row.pinned && <Icon />}` rendered a stray `0`
 * (OnlyBuddy ledger #45). These lock down the read, the filter, and the
 * unchanged-value checks that compare a caller's value with the stored row.
 */

import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import type { CollectionSchema } from '../../../shared/types'
import { getRecord, putRecord, type RecordContext } from '../records'
import { executeQuery, recordMatchesSubscription } from '../subscriptions'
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
      putRecord(ctx, 'skills', 'a', { title: 'A', enabled: false, pinned: true }, 'u', 'admin')
        .success,
    ).toBe(true)
    expect(
      putRecord(ctx, 'skills', 'b', { title: 'B', pinned: 'maybe' }, 'u', 'admin').success,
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
    putRecord(ctx, 'skills', 'on', { title: 'on', enabled: true }, 'u', 'admin')
    putRecord(ctx, 'skills', 'off', { title: 'off', enabled: false }, 'u', 'admin')

    for (const value of [true, 1]) {
      const rows = executeQuery(
        ctx,
        { collection: 'skills', where: { enabled: value } },
        'u',
        'admin',
      )
      expect(rows.map((r) => r.recordId)).toEqual(['on'])
    }
    const off = executeQuery(ctx, { collection: 'skills', where: { enabled: false } }, 'u', 'admin')
    expect(off.map((r) => r.recordId)).toEqual(['off'])

    const live = getRecord(ctx.sql, 'skills', 'on', skills)!
    const record = { recordId: 'on', data: live.data, createdBy: live.createdBy }
    const matches = (value: unknown) =>
      recordMatchesSubscription(
        record,
        'skills',
        { collection: 'skills', where: { enabled: value } },
        'u',
        'admin',
        skills,
        noopPermissionContext,
      )
    expect(matches(true)).toBe(true)
    expect(matches(1)).toBe(true)
    expect(matches(false)).toBe(false)
  })

  it('treats re-sending a stored boolean as unchanged (writableFields, immutable)', () => {
    const ctx = makeContext([skills])
    putRecord(ctx, 'skills', 's', { title: 'S', builtIn: true }, 'u', 'admin')

    // A client saving its typed form state: `builtIn` is outside the member's
    // writableFields and immutable, but `true` is what is stored.
    const echo = putRecord(ctx, 'skills', 's', { title: 'S2', builtIn: true }, 'u', 'member')
    expect(echo.success).toBe(true)

    const flip = putRecord(ctx, 'skills', 's', { builtIn: false }, 'u', 'member')
    expect(flip.success).toBe(false)
  })

  it('still treats the legacy 1/0 for a stored boolean as unchanged', () => {
    // Code written while reads returned 1/0 echoes them back. That was an
    // unchanged value before booleans decoded, and must stay one now.
    const ctx = makeContext([skills])
    putRecord(ctx, 'skills', 's', { title: 'S', builtIn: true }, 'u', 'admin')

    const echo = putRecord(ctx, 'skills', 's', { title: 'S2', builtIn: 1 }, 'u', 'member')
    expect(echo.success, echo.success ? '' : echo.error).toBe(true)
    const flip = putRecord(ctx, 'skills', 's', { builtIn: 0 }, 'u', 'member')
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
    putRecord(ctx, 'tasks', 't', { title: 'T', done: true }, 'u', 'admin')
    expect(getRecord(ctx.sql, 'tasks', 't', tasks)!.data.touchedAt).toBeDefined()

    // A restamp would overwrite the marker.
    ctx.sql.exec(`UPDATE c_tasks SET col_touchedat = 'marker' WHERE _row_id = ?`, 't')
    expect(putRecord(ctx, 'tasks', 't', { title: 'T2', done: 1 }, 'u', 'admin').success).toBe(true)
    expect(getRecord(ctx.sql, 'tasks', 't', tasks)!.data.touchedAt).toBe('marker')

    putRecord(ctx, 'tasks', 't', { done: false }, 'u', 'admin')
    expect(getRecord(ctx.sql, 'tasks', 't', tasks)!.data.touchedAt).not.toBe('marker')
  })
})
