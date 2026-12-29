/**
 * Tests for built-in tool dispatch, paging, result caps, and Yjs cache lifetime.
 *
 * Two related guarantees, locked down end to end:
 *
 *   1. The shared `records.query` dispatch (`handleToolsRequest`) stays
 *      unbounded when the caller omits `limit`. The assistant's page-size
 *      default is applied upstream in the AI tool layer
 *      (`applyAiToolDefaults`), so internal record readers (chat history,
 *      cron, app `actions.query`) that hit this dispatch directly are not
 *      silently capped.
 *
 *   2. A page that is oversized degrades *gracefully* via `capToolResultSize`:
 *      the caller gets a usable `success: true` prefix with
 *      `{ truncated, returned, total }` flags, not a hard failure that drops
 *      every record.
 *
 * The cap is applied where a result reaches a model (`streamDeepSpaceAgent`
 * and the local agent route); these tests call `capToolResultSize` directly
 * to exercise that step against the real `executeQuery` output.
 *
 *   3. `offset` and `nextOffset` page through every record exactly once, also
 *      through pages the cap trimmed.
 *
 * Setup mirrors `subscriptions.test.ts`: an in-memory better-sqlite3 instance
 * fronted by a small `SqlStorage` shim, a registered schema materialised via
 * `ensureCollectionTable`, and hand-inserted fixtures.
 */

import { columnId } from '../../../shared/record-columns'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import type { ConnectionAttachment } from '../../../shared/protocol/types'
import type { YjsSubscription } from '../../../shared/types'
import { executeQuery } from '../subscriptions'
import { deleteWhere, putRecord } from '../records'
import { handleToolsRequest, type ToolsApiContext } from '../tools-api'
import {
  BUILT_IN_TOOLS,
  DEFAULT_DELETE_WHERE_LIMIT,
  MAX_DELETE_WHERE_LIMIT,
} from '../../utils/tools'
import {
  changeYjsDoc,
  getOrCreateYjsDoc,
  getYjsDocKey,
  handleYjsDisconnect,
  handleYjsLeave,
  type YjsContext,
} from '../yjs'
import {
  BASE_USERS_SCHEMA,
  SchemaRegistry,
  noopPermissionContext,
  type CollectionSchema,
} from '../../schemas/registry'
import { registerUser } from '../users'
import { ensureCollectionTable } from '../../rooms/collection-table-migration'
import { capToolResultSize, DEFAULT_CONTEXT_CONFIG } from '../../utils/chat-context'
import { MSG_YJS_AWARENESS } from '../../../shared/protocol/constants'
import { createDecoder, readVarUint, readVarUint8Array } from '../../../shared/protocol/yjs'

const CAP = DEFAULT_CONTEXT_CONFIG.toolResultCap

// ---------------------------------------------------------------------------
// Test infra (SqlStorage shim over better-sqlite3)
// ---------------------------------------------------------------------------

function makeSql(db: Database.Database): SqlStorage {
  return {
    exec(query: string, ...bindings: unknown[]): { toArray: () => unknown[] } {
      const trimmed = query.trim()
      const isSelect = /^(SELECT|PRAGMA)/i.test(trimmed)
      if (bindings.length === 0 && !isSelect) {
        db.exec(query)
        return { toArray: () => [] }
      }
      const stmt = db.prepare(query)
      if (isSelect) {
        return { toArray: () => stmt.all(...bindings) }
      }
      stmt.run(...bindings)
      return { toArray: () => [] }
    },
    get databaseSize(): number {
      return 0
    },
    Cursor: undefined as unknown as SqlStorage['Cursor'],
    Statement: undefined as unknown as SqlStorage['Statement'],
  } as unknown as SqlStorage
}

function makeToolsContext(
  sql: SqlStorage,
  schemas: CollectionSchema[],
  state: DurableObjectState = {
    getWebSockets: () => [],
  } as unknown as DurableObjectState,
): ToolsApiContext {
  return {
    sql,
    schemaRegistry: new SchemaRegistry(schemas),
    state,
    getPermissionContext: () => noopPermissionContext,
    send: () => {},
    yjsDocs: new Map(),
    sendBinary: () => {},
  }
}

function makeSocket(attachment: ConnectionAttachment): WebSocket {
  return {
    deserializeAttachment: () => attachment,
    serializeAttachment: () => {},
  } as unknown as WebSocket
}

function makeYjsContext(sql: SqlStorage, state: DurableObjectState): YjsContext {
  return {
    sql,
    state,
    yjsDocs: new Map(),
    schemaRegistry: new SchemaRegistry([]),
    getPermissionContext: () => noopPermissionContext,
    send: () => {},
    sendBinary: () => {},
  }
}

function createYjsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE yjs_docs (
      doc_key TEXT PRIMARY KEY,
      state BLOB NOT NULL,
      updated_at TEXT NOT NULL
    )
  `)
}

function yjsAttachment(subscription: YjsSubscription): ConnectionAttachment {
  return {
    userId: crypto.randomUUID(),
    userName: 'Test User',
    userEmail: 'test@example.com',
    role: 'member',
    subscriptions: [],
    yjsSubscriptions: [subscription],
  }
}

/** Insert a row into a c_* table by hand (cols keyed by schema column name). */
function insert(
  db: Database.Database,
  tableName: string,
  row: { recordId: string; createdBy: string; cols?: Record<string, unknown> },
) {
  const ts = '2026-05-06T00:00:00.000Z'
  const cols = row.cols ?? {}
  const names = Object.keys(cols)
  const colCols = names.map((c) => `"${columnId(c)}"`).join(',')
  const colVals = names.map(() => '?').join(',')
  const sql =
    `INSERT INTO ${tableName} ` +
    `(_row_id, _created_by, _created_at, _updated_at${names.length ? ',' + colCols : ''}) ` +
    `VALUES (?, ?, ?, ?${names.length ? ',' + colVals : ''})`
  db.prepare(sql).run(row.recordId, row.createdBy, ts, ts, ...Object.values(cols))
}

/** Execute a tool via the public HTTP entry point, returning the parsed body. */
async function execTool(
  ctx: ToolsApiContext,
  tool: string,
  params: Record<string, unknown>,
): Promise<{
  success: boolean
  data: { records: unknown[]; count?: number; [k: string]: unknown }
  [k: string]: unknown
}> {
  const request = new Request('https://internal/api/tools/execute', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // Bypass per-user RBAC — these tests are about paging/capping, not auth
      // (auth is covered in subscriptions.test.ts).
      'X-App-Action': 'true',
    },
    body: JSON.stringify({ tool, params }),
  })
  const res = await handleToolsRequest(ctx, request, 'tools/execute')
  return res.json() as Promise<Awaited<ReturnType<typeof execTool>>>
}

// ---------------------------------------------------------------------------
// Fixtures: a `companies` collection big enough to exceed the byte cap.
// ---------------------------------------------------------------------------

const companies: CollectionSchema = {
  name: 'companies',
  columns: [
    { name: 'name', storage: 'text', interpretation: 'plain' },
    { name: 'blob', storage: 'text', interpretation: 'plain' },
  ],
  permissions: {
    member: { read: true, create: true, update: true, delete: true },
  },
}

/** Roughly bytes-per-record once serialized — sized so N rows overflow CAP. */
function seed(db: Database.Database, count: number, blobLen: number) {
  for (let i = 0; i < count; i++) {
    insert(db, 'c_companies', {
      recordId: `co${i}`,
      createdBy: 'admin',
      cols: { name: `Company ${i}`, blob: 'x'.repeat(blobLen) },
    })
  }
}

describe('records.query limit (shared dispatch stays unbounded)', () => {
  let db: Database.Database
  let ctx: ToolsApiContext

  beforeEach(() => {
    db = new Database(':memory:')
    const sql = makeSql(db)
    ctx = makeToolsContext(sql, [companies])
    ensureCollectionTable(sql, companies)
    seed(db, 80, 20) // 80 small rows — well under the cap
  })

  it('returns every row when `limit` is omitted (the assistant page-size default lives in the AI tool layer, not here)', async () => {
    // Internal record readers (chat history, cron, app `actions.query`) reach
    // this dispatch directly and must not be silently capped. The 50-row
    // assistant default lives in `applyAiToolDefaults` (buildTools), upstream.
    const out = await execTool(ctx, 'records.query', { collection: 'companies' })
    expect(out.success).toBe(true)
    expect(out.data.records).toHaveLength(80)
    expect(out.data.count).toBe(80)
  })

  it('honors an explicit smaller `limit`', async () => {
    const out = await execTool(ctx, 'records.query', { collection: 'companies', limit: 5 })
    expect(out.success).toBe(true)
    expect(out.data.records).toHaveLength(5)
  })

  it('honors an explicit larger `limit` (up to what exists)', async () => {
    const out = await execTool(ctx, 'records.query', { collection: 'companies', limit: 1000 })
    expect(out.success).toBe(true)
    expect(out.data.records).toHaveLength(80)
  })
})

describe('records.query oversized result degrades to a usable page', () => {
  let db: Database.Database
  let ctx: ToolsApiContext

  beforeEach(() => {
    db = new Database(':memory:')
    const sql = makeSql(db)
    ctx = makeToolsContext(sql, [companies])
    ensureCollectionTable(sql, companies)
    // ~700 bytes/row × 120 rows ≈ 84KB — comfortably over the 30KB cap even
    // after the default 50-row page.
    seed(db, 120, 700)
  })

  it('raw query path: executeQuery → capToolResultSize yields a partial page, not a failure', () => {
    const records = executeQuery(ctx, { collection: 'companies' }, { userId: '', role: 'member', rbac: false })
    expect(records.length).toBe(120) // raw path is unbounded — no default limit here
    const raw = { success: true, data: { records, count: records.length } }
    expect(JSON.stringify(raw).length).toBeGreaterThan(CAP) // precondition: actually oversized

    const out = capToolResultSize(raw, CAP) as { success: boolean; data: Record<string, unknown> }
    expect(out.success).toBe(true)
    expect(out.data.truncated).toBe(true)
    expect(out.data.total).toBe(120)
    expect((out.data.records as unknown[]).length).toBe(out.data.returned)
    expect(out.data.returned as number).toBeGreaterThan(0)
    expect(out.data.returned as number).toBeLessThan(120)
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(CAP)
  })

  it('AI tool executor path: an explicit large limit still degrades gracefully under the cap', async () => {
    const result = await execTool(ctx, 'records.query', { collection: 'companies', limit: 120 })
    expect(result.success).toBe(true)
    expect(result.data.records).toHaveLength(120)
    expect(JSON.stringify(result).length).toBeGreaterThan(CAP) // precondition

    // chat-routes wraps every tool result in capToolResultSize before handing
    // it to the model — replicate that step here.
    const capped = capToolResultSize(result, CAP) as {
      success: boolean
      data: Record<string, unknown>
    }
    expect(capped.success).toBe(true)
    expect(capped.data.truncated).toBe(true)
    expect(capped.data.total).toBe(120)
    expect((capped.data.records as unknown[]).length).toBe(capped.data.returned)
    expect(capped.data.returned as number).toBeGreaterThan(0)
    expect(capped.data.returned as number).toBeLessThan(120)
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(CAP)
  })
})

describe('records.query paging', () => {
  let db: Database.Database
  let ctx: ToolsApiContext

  beforeEach(() => {
    db = new Database(':memory:')
    const sql = makeSql(db)
    ctx = makeToolsContext(sql, [companies])
    ensureCollectionTable(sql, companies)
  })

  it('follows nextOffset through every record once, though every row shares one timestamp', async () => {
    seed(db, 80, 20)
    const seen: string[] = []
    const offsets: number[] = []
    let offset: number | undefined = 0
    while (offset !== undefined) {
      offsets.push(offset)
      const page = await execTool(ctx, 'records.query', {
        collection: 'companies',
        limit: 30,
        offset,
      })
      expect(page.success).toBe(true)
      expect(page.data.offset).toBe(offset)
      seen.push(...(page.data.records as Array<{ recordId: string }>).map((r) => r.recordId))
      offset = page.data.nextOffset as number | undefined
    }
    expect(offsets).toEqual([0, 30, 60])
    expect(new Set(seen).size).toBe(80)
  })

  it('omits nextOffset on a page that ends exactly at the last record', async () => {
    seed(db, 60, 20)
    const page = await execTool(ctx, 'records.query', {
      collection: 'companies',
      limit: 30,
      offset: 30,
    })
    expect(page.data.records).toHaveLength(30)
    expect(page.data).not.toHaveProperty('nextOffset')
  })

  it('continues after a page the model cap trimmed', async () => {
    seed(db, 120, 700)
    const seen: string[] = []
    let offset: number | undefined = 0
    let trimmedPages = 0
    while (offset !== undefined) {
      const raw = await execTool(ctx, 'records.query', {
        collection: 'companies',
        limit: 50,
        offset,
      })
      const page = capToolResultSize(raw, CAP) as typeof raw
      if (page.data.truncated) trimmedPages++
      expect(page.data.count).toBe(page.data.records.length)
      seen.push(...(page.data.records as Array<{ recordId: string }>).map((r) => r.recordId))
      offset = page.data.nextOffset as number | undefined
    }
    expect(trimmedPages).toBeGreaterThan(0)
    expect(seen).toHaveLength(120)
    expect(new Set(seen).size).toBe(120)
  })

  it.each([
    [
      { orderBy: 'nmae' },
      'Unknown orderBy for "companies": "nmae" — sortable fields: createdAt, updatedAt, name, blob',
    ],
    [{ orderDir: 'up' }, 'orderDir must be "asc" or "desc", not "up"'],
    [{ limit: 0 }, 'limit must be a whole number of at least 1, not 0'],
    [{ limit: 2.5 }, 'limit must be a whole number of at least 1, not 2.5'],
    [{ offset: -1 }, 'offset must be a whole number of at least 0, not -1'],
  ])('refuses a page it would misread: %j', async (params, error) => {
    seed(db, 3, 20)
    const out = await execTool(ctx, 'records.query', { collection: 'companies', ...params })
    expect(out).toEqual({ success: false, code: 'invalid', error })
  })
})

// ---------------------------------------------------------------------------
// records.deleteWhere — the bounded batch delete behind cascading deletes.
// ---------------------------------------------------------------------------

const notes: CollectionSchema = {
  name: 'notes',
  columns: [
    { name: 'chatId', storage: 'text', interpretation: 'plain' },
    { name: 'body', storage: 'text', interpretation: 'plain' },
  ],
  permissions: {
    member: { read: true, create: true, update: true, delete: true },
    viewer: { read: true, create: false, update: false, delete: false },
  },
}

function seedNotes(db: Database.Database, chatId: string, count: number, from = 0) {
  for (let i = from; i < from + count; i++) {
    insert(db, 'c_notes', {
      recordId: `${chatId}-n${i}`,
      createdBy: 'author',
      cols: { chatId, body: `note ${i}` },
    })
  }
}

function noteCount(db: Database.Database, chatId?: string): number {
  const sql = chatId
    ? `SELECT COUNT(*) AS n FROM c_notes WHERE "${columnId('chatId')}" = ?`
    : `SELECT COUNT(*) AS n FROM c_notes`
  const row = (chatId ? db.prepare(sql).get(chatId) : db.prepare(sql).get()) as { n: number }
  return row.n
}

describe('records.deleteWhere', () => {
  let db: Database.Database
  let ctx: ToolsApiContext

  beforeEach(() => {
    db = new Database(':memory:')
    const sql = makeSql(db)
    ctx = makeToolsContext(sql, [notes])
    ensureCollectionTable(sql, notes)
  })

  it('deletes only the matching rows and reports how many', async () => {
    seedNotes(db, 'chat-1', 5)
    seedNotes(db, 'chat-2', 3)

    const out = await execTool(ctx, 'records.deleteWhere', {
      collection: 'notes',
      where: { chatId: 'chat-1' },
    })

    expect(out).toMatchObject({ success: true, data: { deleted: 5 } })
    expect(noteCount(db, 'chat-1')).toBe(0)
    expect(noteCount(db, 'chat-2')).toBe(3)
  })

  it('caps a call at `limit` so the caller can drain a large set page by page', async () => {
    seedNotes(db, 'chat-1', 25)

    const first = await execTool(ctx, 'records.deleteWhere', {
      collection: 'notes',
      where: { chatId: 'chat-1' },
      limit: 10,
    })
    expect(first.data.deleted).toBe(10)
    expect(noteCount(db, 'chat-1')).toBe(15)

    // Paging terminates: every full page really removes its rows, and a short
    // page is the last one — the contract `deleteChatCascade` loops on.
    let deleted = 10
    while (deleted === 10) {
      const page = await execTool(ctx, 'records.deleteWhere', {
        collection: 'notes',
        where: { chatId: 'chat-1' },
        limit: 10,
      })
      deleted = page.data.deleted as number
    }
    expect(deleted).toBe(5)
    expect(noteCount(db, 'chat-1')).toBe(0)
  })

  it('clamps an oversized limit to the ceiling instead of running unbounded', async () => {
    seedNotes(db, 'chat-1', MAX_DELETE_WHERE_LIMIT + 20)

    const out = await execTool(ctx, 'records.deleteWhere', {
      collection: 'notes',
      where: { chatId: 'chat-1' },
      limit: 100_000,
    })

    expect(out.data.deleted).toBe(MAX_DELETE_WHERE_LIMIT)
    expect(noteCount(db, 'chat-1')).toBe(20)
  })

  it('defaults to the standard page size when no limit is given', async () => {
    seedNotes(db, 'chat-1', DEFAULT_DELETE_WHERE_LIMIT + 5)

    const out = await execTool(ctx, 'records.deleteWhere', {
      collection: 'notes',
      where: { chatId: 'chat-1' },
    })

    expect(out.data.deleted).toBe(DEFAULT_DELETE_WHERE_LIMIT)
  })

  it('refuses a missing or empty filter — it never truncates a collection', async () => {
    seedNotes(db, 'chat-1', 3)

    for (const params of [{ collection: 'notes' }, { collection: 'notes', where: {} }]) {
      const out = await execTool(ctx, 'records.deleteWhere', params)
      expect(out.success).toBe(false)
      expect(out.error).toContain('where')
    }
    expect(noteCount(db)).toBe(3)
  })

  it('records.query refuses an unknown where key too — a dropped filter over-returns', async () => {
    seedNotes(db, 'chat-1', 3)
    seedNotes(db, 'chat-2', 2)

    const typo = await execTool(ctx, 'records.query', {
      collection: 'notes',
      where: { chatid_typo: 'chat-1' },
    })
    expect(typo.success).toBe(false)
    expect(typo.error).toContain('chatid_typo')
    expect(typo.error).toContain('recordId, createdBy, chatId, body')

    // The real key still filters, and no where still returns everything.
    const real = await execTool(ctx, 'records.query', {
      collection: 'notes',
      where: { chatId: 'chat-1' },
    })
    expect(real.data.count).toBe(3)
    const all = await execTool(ctx, 'records.query', { collection: 'notes' })
    expect(all.data.count).toBe(5)
  })

  it('names an array or scalar `where` for what it is instead of reporting a field "0"', async () => {
    // `refuseUnknownWhere` owns the shape check for both tools now: `[]` used
    // to slip through the query path's emptiness test and filter nothing, and
    // `['chatId']` was reported as an unknown field named "0".
    seedNotes(db, 'chat-1', 3)

    for (const where of [[], ['chatId'], 'chatId', 7]) {
      for (const tool of ['records.query', 'records.deleteWhere']) {
        const out = await execTool(ctx, tool, { collection: 'notes', where })
        expect(out.success, `${tool} with ${JSON.stringify(where)}`).toBe(false)
        expect(out.error).toContain('must be an object of field=value pairs')
        expect(out.error).toContain('recordId, createdBy, chatId, body')
      }
    }
    expect(noteCount(db)).toBe(3)
  })

  it('refuses ANY `where` on a schemaless system collection', async () => {
    // `executeSystemQuery` ignores `where` entirely, so a filter on a
    // schemaless collection — even by `recordId` — would hand back the whole
    // collection as if filtered. The one guard refuses every non-empty
    // `where` there and says why.
    db.exec(
      `CREATE TABLE c_canvas_settings (_row_id TEXT PRIMARY KEY, _created_by TEXT, _created_at TEXT, _updated_at TEXT)`,
    )
    insert(db, 'c_canvas_settings', { recordId: 's1', createdBy: 'someone' })

    for (const where of [{ anything: 'x' }, { recordId: 's1' }]) {
      const out = await execTool(ctx, 'records.query', { collection: 'canvas-settings', where })
      expect(out.success).toBe(false)
      expect(out.error).toBe(
        '"canvas-settings" has no schema, so it has no filterable fields — query it without `where`',
      )
    }

    // Without a `where` it is still a readable collection.
    const rows = await execTool(ctx, 'records.query', { collection: 'canvas-settings' })
    expect(rows).toMatchObject({ success: true, data: { count: 1 } })
  })

  it('refuses a filter key that names no field instead of silently dropping it', async () => {
    // executeQuery ignores unknown where keys; a delete that inherited that
    // leniency would truncate a page of the collection on a typo.
    seedNotes(db, 'chat-1', 8)

    const cases: Record<string, unknown>[] = [
      { chatId_typo: 'chat-1' },
      { chatId: 'chat-1', nosuch: 'x' },
      ['chatId', 'body'] as unknown as Record<string, unknown>,
    ]
    for (const where of cases) {
      const out = await execTool(ctx, 'records.deleteWhere', { collection: 'notes', where })
      expect(out.success).toBe(false)
    }
    const named = await execTool(ctx, 'records.deleteWhere', {
      collection: 'notes',
      where: { chatId_typo: 'chat-1' },
    })
    expect(named.error).toContain('chatId_typo')
    expect(named.error).toContain('recordId, createdBy, chatId, body')
    expect(noteCount(db)).toBe(8)
  })

  it('refuses a non-numeric limit instead of running without one', async () => {
    seedNotes(db, 'chat-1', DEFAULT_DELETE_WHERE_LIMIT + 5)

    for (const limit of ['all', {}, Number.NaN, Number.POSITIVE_INFINITY]) {
      const out = await execTool(ctx, 'records.deleteWhere', {
        collection: 'notes',
        where: { chatId: 'chat-1' },
        limit,
      })
      expect(out).toMatchObject({ success: false })
      expect(out.error).toContain('limit')
    }
    expect(noteCount(db, 'chat-1')).toBe(DEFAULT_DELETE_WHERE_LIMIT + 5)
  })

  it('refuses a schemaless system collection, whose query ignores where entirely', async () => {
    db.exec(
      `CREATE TABLE c_canvas_settings (_row_id TEXT PRIMARY KEY, _created_by TEXT, _created_at TEXT, _updated_at TEXT)`,
    )
    insert(db, 'c_canvas_settings', { recordId: 's1', createdBy: 'someone' })

    const out = await execTool(ctx, 'records.deleteWhere', {
      collection: 'canvas-settings',
      where: { anything: 'x' },
    })

    expect(out).toMatchObject({ success: false })
    expect(out.error).toContain('no schema')
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM c_canvas_settings').get() as { n: number }).n,
    ).toBe(1)
  })

  it('does not use read filtering to hide matched rows from delete authorization', async () => {
    // Bob's rows sort ahead of Alice's. A read filter used as candidate
    // selection would silently hide them and turn a broad delete into
    // "delete whichever matching rows I can read".
    const ownNotes: CollectionSchema = {
      ...notes,
      name: 'own_notes',
      permissions: { member: { read: 'own', create: true, update: 'own', delete: 'own' } },
    }
    const sqlite = makeSql(db)
    ctx = makeToolsContext(sqlite, [ownNotes])
    ensureCollectionTable(sqlite, ownNotes)
    for (let i = 0; i < 4; i++) {
      insert(db, 'c_own_notes', {
        recordId: `bob-${i}`,
        createdBy: 'bob',
        cols: { chatId: 'c', body: 'b' },
      })
    }
    for (let i = 0; i < 4; i++) {
      insert(db, 'c_own_notes', {
        recordId: `alice-${i}`,
        createdBy: 'alice',
        cols: { chatId: 'c', body: 'a' },
      })
    }

    const result = deleteWhere(
      ctx,
      { userId: 'alice', role: 'member', rbac: true },
      { collection: 'own_notes', where: { chatId: 'c' }, limit: 2 },
    )

    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining('DELETE DENIED'),
    })
    expect((db.prepare('SELECT COUNT(*) AS n FROM c_own_notes').get() as { n: number }).n).toBe(8)
  })

  it('authorizes deleteWhere from delete permission alone, independently of read', () => {
    const deleteOnly: CollectionSchema = {
      ...notes,
      name: 'delete_only_notes',
      permissions: {
        deleter: { read: false, create: false, update: false, delete: true },
        reader: { read: true, create: false, update: false, delete: false },
      },
    }
    const sqlite = makeSql(db)
    ctx = makeToolsContext(sqlite, [deleteOnly])
    ensureCollectionTable(sqlite, deleteOnly)
    insert(db, 'c_delete_only_notes', {
      recordId: 'n1',
      createdBy: 'owner',
      cols: { chatId: 'c', body: 'secret' },
    })

    expect(
      deleteWhere(
        ctx,
        { userId: 'dana', role: 'deleter', rbac: true },
        { collection: deleteOnly.name, where: { chatId: 'c' }, limit: undefined },
      ),
    ).toMatchObject({ success: true, data: { deleted: 1 } })

    insert(db, 'c_delete_only_notes', {
      recordId: 'n2',
      createdBy: 'owner',
      cols: { chatId: 'c', body: 'still here' },
    })
    expect(
      deleteWhere(
        ctx,
        { userId: 'riley', role: 'reader', rbac: true },
        { collection: deleteOnly.name, where: { chatId: 'c' }, limit: undefined },
      ),
    ).toMatchObject({ success: false, error: expect.stringContaining('DELETE DENIED') })
  })

  it('refuses the whole page when the caller may not delete one of the matches', async () => {
    // Same posture as records.delete, applied before anything is removed: a
    // half-applied batch would leave the caller unable to tell what happened.
    seedNotes(db, 'chat-1', 4)

    const denied = deleteWhere(
      ctx,
      { userId: 'reader', role: 'viewer', rbac: true },
      { collection: 'notes', where: { chatId: 'chat-1' }, limit: undefined },
    )

    expect(denied).toMatchObject({ success: false })
    expect((denied as { error: string }).error).toContain('DELETE DENIED')
    expect(noteCount(db, 'chat-1')).toBe(4)
  })

  it('deletes under RBAC when the role is allowed to', async () => {
    seedNotes(db, 'chat-1', 4)

    const allowed = deleteWhere(
      ctx,
      { userId: 'member', role: 'member', rbac: true },
      { collection: 'notes', where: { chatId: 'chat-1' }, limit: undefined },
    )

    expect(allowed).toMatchObject({ success: true, data: { deleted: 4 } })
    expect(noteCount(db, 'chat-1')).toBe(0)
  })
})

describe('built-in tool catalog', () => {
  it('advertises only tools owned by the main or Yjs dispatcher', async () => {
    const db = new Database(':memory:')
    const sql = makeSql(db)
    const ctx = makeToolsContext(sql, [companies])

    // The two parameter-free list tools reach storage. Empty tables let the
    // parity check exercise their real dispatcher cases without extra fixtures.
    db.exec(`
      CREATE TABLE c_users (
        _row_id TEXT PRIMARY KEY,
        _created_by TEXT NOT NULL,
        _created_at TEXT NOT NULL,
        _updated_at TEXT NOT NULL
      );
      CREATE TABLE yjs_docs (
        doc_key TEXT PRIMARY KEY,
        updated_at TEXT NOT NULL
      );
    `)

    const listResponse = await handleToolsRequest(
      ctx,
      new Request('https://internal/api/tools/list'),
      'tools/list',
    )
    const { tools } = (await listResponse.json()) as { tools: Array<{ name: string }> }
    const toolNames = tools.map((tool) => tool.name)

    expect(new Set(toolNames).size).toBe(toolNames.length)
    expect(toolNames.filter((name) => name.startsWith('yjs.'))).toEqual([
      'yjs.list',
      'yjs.getText',
      'yjs.setText',
    ])

    for (const toolName of toolNames) {
      const executeResponse = await handleToolsRequest(
        ctx,
        new Request('https://internal/api/tools/execute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tool: toolName, params: {} }),
        }),
        'tools/execute',
      )
      const result = (await executeResponse.json()) as { success: boolean; error?: string }
      const unknownError = toolName.startsWith('yjs.')
        ? `Unknown Yjs tool: ${toolName}`
        : `Unknown tool: ${toolName}`

      expect(result, `${toolName} has no dispatcher case`).not.toEqual(
        expect.objectContaining({ success: false, error: unknownError }),
      )
    }
  })
})

describe('Yjs document cache lifetime', () => {
  it('removes the correct awareness client from each subscribed document on disconnect', () => {
    const db = new Database(':memory:')
    createYjsTable(db)
    const sql = makeSql(db)
    const body = { collection: 'docs', recordId: 'doc-1', fieldName: 'body' }
    const title = { collection: 'docs', recordId: 'doc-1', fieldName: 'title' }
    const bodyKey = getYjsDocKey(body.collection, body.recordId, body.fieldName)
    const titleKey = getYjsDocKey(title.collection, title.recordId, title.fieldName)
    const attachment: ConnectionAttachment = {
      ...yjsAttachment(body),
      yjsSubscriptions: [body, title],
      awarenessClientIds: { [bodyKey]: 11, [titleKey]: 22 },
    }
    const peer = makeSocket({
      ...yjsAttachment(body),
      yjsSubscriptions: [body, title],
    })
    const sent: Uint8Array[] = []
    const ctx: YjsContext = {
      ...makeYjsContext(sql, {
        getWebSockets: () => [peer],
      } as unknown as DurableObjectState),
      sendBinary: (_ws, data) => sent.push(data),
    }

    handleYjsDisconnect(ctx, makeSocket(attachment), attachment)

    const removals = sent.map((frame) => {
      const decoder = createDecoder(frame)
      expect(readVarUint(decoder)).toBe(MSG_YJS_AWARENESS)
      const docKey = new TextDecoder().decode(readVarUint8Array(decoder))
      const payload = createDecoder(readVarUint8Array(decoder))
      expect(readVarUint(payload)).toBe(1)
      const clientId = readVarUint(payload)
      readVarUint(payload) // clock
      const state = new TextDecoder().decode(readVarUint8Array(payload))
      return { docKey, clientId, state }
    })

    expect(removals).toEqual([
      { docKey: bodyKey, clientId: 11, state: 'null' },
      { docKey: titleKey, clientId: 22, state: 'null' },
    ])
    db.close()
  })

  it('keeps a subscribed document and evicts it when the final subscriber leaves', () => {
    const db = new Database(':memory:')
    createYjsTable(db)
    const sql = makeSql(db)
    const subscription = { collection: 'docs', recordId: 'doc-1', fieldName: 'body' }
    const firstAttachment = yjsAttachment(subscription)
    const secondAttachment = yjsAttachment(subscription)
    const firstSocket = makeSocket(firstAttachment)
    const secondSocket = makeSocket(secondAttachment)
    const state = {
      getWebSockets: () => [firstSocket, secondSocket],
    } as unknown as DurableObjectState
    const ctx = makeYjsContext(sql, state)
    const docKey = getYjsDocKey('docs', 'doc-1', 'body')
    changeYjsDoc(ctx, docKey, (target) => target.getText('body').insert(0, 'persisted'))
    const doc = getOrCreateYjsDoc(ctx, docKey)

    handleYjsLeave(ctx, firstSocket, firstAttachment, subscription)
    expect(ctx.yjsDocs.get(docKey)).toBe(doc)
    expect(doc.isDestroyed).toBe(false)

    handleYjsLeave(ctx, secondSocket, secondAttachment, subscription)
    expect(ctx.yjsDocs.has(docKey)).toBe(false)
    expect(doc.isDestroyed).toBe(true)

    const reloaded = getOrCreateYjsDoc(ctx, docKey)
    expect(reloaded).not.toBe(doc)
    expect(reloaded.getText('body').toString()).toBe('persisted')
    db.close()
  })

  it('evicts documents held only by a closed connection', () => {
    const db = new Database(':memory:')
    createYjsTable(db)
    const sql = makeSql(db)
    const subscription = { collection: 'docs', recordId: 'doc-1', fieldName: 'body' }
    const attachment = yjsAttachment(subscription)
    const socket = makeSocket(attachment)
    const state = {
      getWebSockets: () => [socket],
    } as unknown as DurableObjectState
    const ctx = makeYjsContext(sql, state)
    const docKey = getYjsDocKey('docs', 'doc-1', 'body')
    const doc = getOrCreateYjsDoc(ctx, docKey)

    handleYjsDisconnect(ctx, socket, attachment)

    expect(ctx.yjsDocs.has(docKey)).toBe(false)
    expect(doc.isDestroyed).toBe(true)
    db.close()
  })

  it('does not retain documents loaded only for a tool call', async () => {
    const db = new Database(':memory:')
    createYjsTable(db)
    const sql = makeSql(db)
    const ctx = makeToolsContext(sql, [])

    const write = await execTool(ctx, 'yjs.setText', {
      collection: 'canvas-settings',
      recordId: 'canvas-1',
      fieldName: 'body',
      text: 'persisted',
    })
    expect(write.success).toBe(true)
    expect(ctx.yjsDocs.size).toBe(0)

    const read = await execTool(ctx, 'yjs.getText', {
      collection: 'canvas-settings',
      recordId: 'canvas-1',
      fieldName: 'body',
    })
    expect(read).toMatchObject({ success: true, data: { text: 'persisted' } })
    expect(ctx.yjsDocs.size).toBe(0)
    db.close()
  })

  it('keeps saving a document after one save fails, and never reports the failed one saved', async () => {
    const db = new Database(':memory:')
    createYjsTable(db)
    const real = makeSql(db)
    let failNext = false
    const sql = {
      ...real,
      exec(query: string, ...bindings: unknown[]) {
        if (failNext && query.includes('INSERT INTO yjs_docs')) {
          failNext = false
          throw new Error('SQLITE_TOOBIG')
        }
        return real.exec(query, ...bindings)
      },
    } as unknown as SqlStorage
    const ctx = makeToolsContext(sql, [])
    const set = (text: string) =>
      execTool(ctx, 'yjs.setText', {
        collection: 'canvas-settings',
        recordId: 'canvas-1',
        fieldName: 'body',
        text,
      })
    const get = () =>
      execTool(ctx, 'yjs.getText', {
        collection: 'canvas-settings',
        recordId: 'canvas-1',
        fieldName: 'body',
      })

    expect((await set('one')).success).toBe(true)
    failNext = true
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await set('two')).toMatchObject({ success: false })
    quiet.mockRestore()
    // Storage still holds the last saved text, and later saves work (a throwing
    // listener used to stop Yjs firing updates on the doc for good).
    expect(await get()).toMatchObject({ data: { text: 'one' } })
    expect((await set('three')).success).toBe(true)
    expect(await get()).toMatchObject({ data: { text: 'three' } })
    db.close()
  })
})

// ---------------------------------------------------------------------------
// user.list — the tool and the socket answer the same question, so they must
// answer it the same way. The tool used to read the users table directly and
// hand any caller every row, emails included, regardless of the room's users
// policy: the same member's `useUsers()` roster and `useQuery('users')` obeyed
// `roster: 'read-policy'` while this one did not.
// ---------------------------------------------------------------------------

/** Execute a tool as a real caller: identity by header, no app-action bypass. */
async function execToolAs(
  ctx: ToolsApiContext,
  tool: string,
  headers: Record<string, string>,
): Promise<{ success: boolean; error?: string; data: { users: Array<Record<string, unknown>> } }> {
  const request = new Request('https://internal/api/tools/execute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ tool, params: {} }),
  })
  const res = await handleToolsRequest(ctx, request, 'tools/execute')
  return res.json() as Promise<Awaited<ReturnType<typeof execToolAs>>>
}

function usersSchemaWith(extra: Partial<CollectionSchema> = {}): CollectionSchema {
  return {
    ...BASE_USERS_SCHEMA,
    columns: [
      ...BASE_USERS_SCHEMA.columns,
      { name: 'privateNote', storage: 'text', interpretation: 'plain' },
    ],
    ...extra,
  }
}

async function seedRoster(schema: CollectionSchema): Promise<{
  db: Database.Database
  ctx: ToolsApiContext
}> {
  const db = new Database(':memory:')
  const sql = makeSql(db)
  const ctx = makeToolsContext(sql, [schema])
  ensureCollectionTable(sql, schema)
  registerUser(sql, { userId: 'admin', name: 'Admin', email: 'admin@example.test', isAdmin: true, defaultRole: 'member' }, ctx.schemaRegistry)
  registerUser(sql, { userId: 'member', name: 'Member', email: 'member@example.test', isAdmin: false, defaultRole: 'member' }, ctx.schemaRegistry)
  sql.exec(`UPDATE c_users SET col_privatenote = ? WHERE _row_id = ?`, 'private', 'member')
  return { db, ctx }
}

describe('user.list', () => {
  it('gives a non-admin the public projection, never the directory of emails', async () => {
    const { db, ctx } = await seedRoster(usersSchemaWith())

    const out = await execToolAs(ctx, 'user.list', { 'X-User-Id': 'member' })

    expect(out.success).toBe(true)
    expect(out.data.users.map((u) => u.id).sort()).toEqual(['admin', 'member'])
    for (const user of out.data.users) {
      expect(user).not.toHaveProperty('email')
      expect(user).not.toHaveProperty('privateNote')
      // Presence is public — `usePresence()` needs it.
      expect(user.lastSeenAt).toEqual(expect.any(String))
    }
    expect(JSON.stringify(out.data.users)).not.toContain('@example.test')
    db.close()
  })

  it('gives an admin whole rows, still through the users read policy', async () => {
    const { db, ctx } = await seedRoster(usersSchemaWith())

    const out = await execToolAs(ctx, 'user.list', { 'X-User-Id': 'admin' })

    expect(out.data.users).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'member',
          email: 'member@example.test',
          privateNote: 'private',
        }),
      ]),
    )
    db.close()
  })

  it("honors roster: 'read-policy' and an explicit read: false, exactly as the socket does", async () => {
    const scoped = await seedRoster(
      usersSchemaWith({
        roster: 'read-policy',
        permissions: {
          '*': { read: 'own', create: false, update: false, delete: false },
          admin: BASE_USERS_SCHEMA.permissions.admin,
        },
      }),
    )
    const scopedOut = await execToolAs(scoped.ctx, 'user.list', { 'X-User-Id': 'member' })
    expect(scopedOut.data.users.map((u) => u.id)).toEqual(['member'])
    scoped.db.close()

    const closed = await seedRoster(
      usersSchemaWith({
        permissions: {
          '*': { read: false, create: false, update: false, delete: false },
          admin: BASE_USERS_SCHEMA.permissions.admin,
        },
      }),
    )
    const closedOut = await execToolAs(closed.ctx, 'user.list', { 'X-User-Id': 'member' })
    expect(closedOut.data.users).toEqual([])
    closed.db.close()
  })

  it('returns nothing to a caller with no identity', async () => {
    const { db, ctx } = await seedRoster(usersSchemaWith())

    const out = await execToolAs(ctx, 'user.list', {})

    expect(out).toMatchObject({ success: true, data: { users: [] } })
    db.close()
  })

  it('keeps whole rows for an app action, which is RBAC-off by contract', async () => {
    const { db, ctx } = await seedRoster(usersSchemaWith())

    const out = await execToolAs(ctx, 'user.list', { 'X-App-Action': 'true' })

    expect(out.data.users).toEqual(
      expect.arrayContaining([expect.objectContaining({ email: 'member@example.test' })]),
    )
    db.close()
  })
})

describe('records.update is an update, never an upsert', () => {
  // v0.27.0 r1 AX AX-7: putRecord creates absent ids, so a typo'd (or
  // stringified-undefined) recordId silently authored a phantom record and
  // reported success while the record the caller watched never changed —
  // five green no-op writes in one request.
  it('refuses an absent recordId instead of creating a phantom record', async () => {
    const db = new Database(':memory:')
    const sql = makeSql(db)
    const ctx = makeToolsContext(sql, [companies])
    ensureCollectionTable(sql, companies)
    const created = await execTool(ctx, 'records.create', {
      collection: 'companies',
      data: { name: 'acme', blob: 'x' },
    })
    expect(created.success).toBe(true)

    const miss = await execTool(ctx, 'records.update', {
      collection: 'companies',
      recordId: 'undefined',
      data: { name: 'ghost' },
    })
    expect(miss.success).toBe(false)
    expect(String(miss.error)).toContain('updates never create')
    // Nothing phantom was written.
    const all = await execTool(ctx, 'records.query', { collection: 'companies' })
    expect(all.data.records).toHaveLength(1)

    // A real id still updates.
    const id = (all.data.records[0] as { recordId: string }).recordId
    const hit = await execTool(ctx, 'records.update', {
      collection: 'companies',
      recordId: id,
      data: { name: 'acme-2' },
    })
    expect(hit.success).toBe(true)
  })
})

describe('records.update with ifMatch (compare-and-set)', () => {
  it('applies only when the fields still hold the expected values', async () => {
    const db = new Database(':memory:')
    const sql = makeSql(db)
    const ctx = makeToolsContext(sql, [companies])
    ensureCollectionTable(sql, companies)
    const created = await execTool(ctx, 'records.create', {
      collection: 'companies',
      data: { name: 'running', blob: 'x' },
    })
    const id = (created.data as unknown as { recordId: string }).recordId

    // First settle wins.
    const first = await execTool(ctx, 'records.update', {
      collection: 'companies',
      recordId: id,
      data: { name: 'failed' },
      ifMatch: { name: 'running' },
    })
    expect(first.success).toBe(true)

    // A second settle of the same job is refused, with the current value.
    const second = await execTool(ctx, 'records.update', {
      collection: 'companies',
      recordId: id,
      data: { name: 'failed' },
      ifMatch: { name: 'running' },
    })
    expect(second.success).toBe(false)
    expect(second.code).toBe('conflict')
    expect(second.details).toEqual({ current: { name: 'failed' } })
  })
})

describe('records.update ifMatch: permissions and stored values', () => {
  const jobs: CollectionSchema = {
    name: 'jobs',
    columns: [
      { name: 'status', storage: 'text', interpretation: { kind: 'plain' } },
      { name: 'salary', storage: 'text', interpretation: { kind: 'plain' } },
      { name: 'claimedBy', storage: 'text', interpretation: { kind: 'plain' } },
      { name: 'done', storage: 'number', interpretation: { kind: 'boolean' } },
      { name: 'meta', storage: 'text', interpretation: { kind: 'json' } },
    ],
    permissions: {
      // Can update any row (the claim pattern) but read only their own.
      member: { read: 'own', create: true, update: true, delete: false },
      viewer: { read: true, create: false, update: false, delete: false },
    },
  }

  // Failed results carry code/details; the union's success branch doesn't.
  type Outcome = { success: boolean; error?: string; code?: string; details?: unknown }
  const put = (...args: Parameters<typeof putRecord>) => putRecord(...args) as Outcome

  function setup() {
    const db = new Database(':memory:')
    const sql = makeSql(db)
    const ctx = makeToolsContext(sql, [jobs])
    ensureCollectionTable(sql, jobs)
    const created = put(
      ctx,
      { userId: 'owner', role: 'admin', rbac: false },
      {
        collection: 'jobs',
        recordId: 'j1',
        data: { status: 'running', salary: '250000', done: false, meta: { a: 1, b: [1, 2] } },
      },
    )
    expect(created.success).toBe(true)
    return ctx
  }

  it('lets a caller update a record it cannot read, blind: no record back, no ifMatch', () => {
    const ctx = setup()
    // The claim pattern still works, and the answer carries only the id.
    const claimed = put(
      ctx,
      { userId: 'mallory', role: 'member', rbac: true },
      { collection: 'jobs', recordId: 'j1', data: { claimedBy: 'mallory' }, mode: 'update' },
    )
    expect(claimed.success).toBe(true)
    expect(JSON.stringify(claimed)).not.toContain('250000')
    // ifMatch answers equality guesses, so it needs read access: wrong and right guesses read the same.
    for (const ifMatch of [{ salary: 'guess' }, { salary: '250000' }]) {
      const result = put(
        ctx,
        { userId: 'mallory', role: 'member', rbac: true },
        {
          collection: 'jobs',
          recordId: 'j1',
          data: { status: 'x' },
          mode: 'update',
          ifMatch: ifMatch,
        },
      )
      expect(result.success).toBe(false)
      expect(result.code).toBe('denied')
      expect(result.error).toMatch(/UPDATE DENIED: ifMatch/)
    }
  })

  it('answers a blind caller the same whether or not a guessed field value matches', () => {
    const db = new Database(':memory:')
    const sql = makeSql(db)
    const locked: CollectionSchema = {
      name: 'codes',
      columns: [
        { name: 'secret', storage: 'text', interpretation: { kind: 'plain' }, immutable: true },
        { name: 'note', storage: 'text', interpretation: { kind: 'plain' } },
      ],
      permissions: {
        member: {
          read: 'own',
          create: true,
          update: true,
          delete: false,
          writableFields: ['note'],
        },
        stranger: { read: false, create: false, update: false, delete: false },
      },
    }
    const ctx = makeToolsContext(sql, [locked])
    ensureCollectionTable(sql, locked)
    expect(
      put(
        ctx,
        { userId: 'owner', role: 'admin', rbac: false },
        { collection: 'codes', recordId: 'c1', data: { secret: 's3cret', note: 'n' } },
      ).success,
    ).toBe(true)
    // No update permission: refused before any comparison with stored values,
    // and the same answer as for an id that doesn't exist.
    const strangerWrong = put(
      ctx,
      { userId: 'x', role: 'stranger', rbac: true },
      { collection: 'codes', recordId: 'c1', data: { secret: 'guess' }, mode: 'update' },
    )
    const strangerRight = put(
      ctx,
      { userId: 'x', role: 'stranger', rbac: true },
      { collection: 'codes', recordId: 'c1', data: { secret: 's3cret' }, mode: 'update' },
    )
    const missing = put(
      ctx,
      { userId: 'x', role: 'stranger', rbac: true },
      { collection: 'codes', recordId: 'c9', data: { secret: 'guess' }, mode: 'update' },
    )
    expect(strangerWrong.error).toMatch(/has no record "c1" this caller may update/)
    expect(strangerRight.error).toBe(strangerWrong.error)
    expect(missing.error).toBe(strangerWrong.error!.replace('"c1"', '"c9"'))
    // Update without read: an immutable field is refused whatever its value.
    const blindWrong = put(
      ctx,
      { userId: 'm', role: 'member', rbac: true },
      { collection: 'codes', recordId: 'c1', data: { secret: 'guess' }, mode: 'update' },
    )
    const blindRight = put(
      ctx,
      { userId: 'm', role: 'member', rbac: true },
      { collection: 'codes', recordId: 'c1', data: { secret: 's3cret' }, mode: 'update' },
    )
    expect(blindRight.success).toBe(false)
    expect(blindRight.error).toMatch(/UPDATE REFUSED/)
    expect(blindRight.error).toBe(blindWrong.error)
  })

  it("never shows a blind caller stored values in a refusal (uniqueOn's duplicate message)", () => {
    const db = new Database(':memory:')
    const sql = makeSql(db)
    const claims: CollectionSchema = {
      name: 'claims',
      columns: [
        { name: 'code', storage: 'text', interpretation: { kind: 'plain' } },
        { name: 'holder', storage: 'text', interpretation: { kind: 'plain' } },
      ],
      uniqueOn: ['code', 'holder'],
      permissions: {
        member: { read: 'own', create: true, update: true, delete: false },
      },
    }
    const ctx = makeToolsContext(sql, [claims])
    ensureCollectionTable(sql, claims)
    expect(
      put(
        ctx,
        { userId: 'owner', role: 'admin', rbac: false },
        { collection: 'claims', recordId: 'a', data: { code: 'X', holder: 'secret-holder' } },
      ).success,
    ).toBe(true)
    expect(
      put(
        ctx,
        { userId: 'owner', role: 'admin', rbac: false },
        { collection: 'claims', recordId: 'b', data: { code: 'Y', holder: 'secret-holder' } },
      ).success,
    ).toBe(true)
    // A reader learns which values collide; a blind updater gets the constant refusal.
    const readable = put(
      ctx,
      { userId: 'owner', role: 'admin', rbac: false },
      { collection: 'claims', recordId: 'b', data: { code: 'X' }, mode: 'update' },
    )
    expect(readable.error).toMatch(/Duplicate: a record with code=X, holder=secret-holder/)
    const blind = put(
      ctx,
      { userId: 'm', role: 'member', rbac: true },
      { collection: 'claims', recordId: 'b', data: { code: 'X' }, mode: 'update' },
    )
    expect(blind.success).toBe(false)
    expect(blind.error).toMatch(/UPDATE REFUSED/)
    expect(blind.error).not.toContain('secret-holder')
  })

  it('checks permissions before the precondition', () => {
    const ctx = setup()
    const result = put(
      ctx,
      { userId: 'v', role: 'viewer', rbac: true },
      {
        collection: 'jobs',
        recordId: 'j1',
        data: { status: 'x' },
        mode: 'update',
        ifMatch: { salary: 'guess' },
      },
    )
    expect(result.success).toBe(false)
    expect(result.code).toBe('denied')
    expect(result.error).toMatch(/UPDATE DENIED/)
  })

  it('returns current values to a caller who can read them', () => {
    const ctx = setup()
    const result = put(
      ctx,
      { userId: 'owner', role: 'admin', rbac: false },
      {
        collection: 'jobs',
        recordId: 'j1',
        data: { status: 'failed' },
        mode: 'update',
        ifMatch: { status: 'done' },
      },
    )
    expect(result.code).toBe('conflict')
    expect(result.details).toEqual({ current: { status: 'running' } })
  })

  it('compares stored forms: false matches 0, null matches an empty column, JSON ignores key order', () => {
    const ctx = setup()
    expect(
      put(
        ctx,
        { userId: 'owner', role: 'admin', rbac: false },
        {
          collection: 'jobs',
          recordId: 'j1',
          data: { status: 'a' },
          mode: 'update',
          ifMatch: { done: false },
        },
      ).success,
    ).toBe(true)
    expect(
      put(
        ctx,
        { userId: 'owner', role: 'admin', rbac: false },
        {
          collection: 'jobs',
          recordId: 'j1',
          data: { claimedBy: 'u1' },
          mode: 'update',
          ifMatch: { claimedBy: null },
        },
      ).success,
    ).toBe(true)
    const second = put(
      ctx,
      { userId: 'owner', role: 'admin', rbac: false },
      {
        collection: 'jobs',
        recordId: 'j1',
        data: { claimedBy: 'u2' },
        mode: 'update',
        ifMatch: { claimedBy: null },
      },
    )
    expect(second.code).toBe('conflict')
    expect(second.details).toEqual({ current: { claimedBy: 'u1' } })
    expect(
      put(
        ctx,
        { userId: 'owner', role: 'admin', rbac: false },
        {
          collection: 'jobs',
          recordId: 'j1',
          data: { status: 'b' },
          mode: 'update',
          ifMatch: { meta: { b: [1, 2], a: 1 } },
        },
      ).success,
    ).toBe(true)
  })

  it('refuses an ifMatch that cannot be evaluated instead of applying unconditionally', () => {
    const ctx = setup()
    for (const ifMatch of [{}, [], 'running', null, { statuss: 'running' }]) {
      const result = put(
        ctx,
        { userId: 'owner', role: 'admin', rbac: false },
        {
          collection: 'jobs',
          recordId: 'j1',
          data: { status: 'z' },
          mode: 'update',
          ifMatch: ifMatch as Record<string, unknown>,
        },
      )
      expect(result.success).toBe(false)
      expect(result.code).toBe('invalid')
    }
    expect(
      put(
        ctx,
        { userId: 'owner', role: 'admin', rbac: false },
        {
          collection: 'jobs',
          recordId: 'missing',
          data: { status: 'z' },
          ifMatch: { status: 'running' },
        },
      ).success,
    ).toBe(false)
  })
})

describe('BUILT_IN_TOOLS returns', () => {
  /** Top-level keys of a `{ a, b?, c: ... }` shape string. */
  function documentedKeys(shape: string): string[] {
    const body = shape.slice(shape.indexOf('{') + 1)
    const keys: string[] = []
    let depth = 0
    let token = ''
    for (const ch of body) {
      if ('{[<('.includes(ch)) depth++
      if ('}]>)'.includes(ch)) depth--
      if (depth < 0) break
      if (depth === 0 && ch === ',') {
        keys.push(token)
        token = ''
      } else token += ch
    }
    keys.push(token)
    return keys.map((key) => key.split(':')[0].trim().replace(/\?$/, '')).filter(Boolean)
  }

  const documented = (name: string) =>
    documentedKeys(BUILT_IN_TOOLS.find((tool) => tool.name === name)!.returns!)

  it('lists every key the record and user tools actually return', async () => {
    const { db, ctx } = await seedRoster(usersSchemaWith())
    ensureCollectionTable(ctx.sql, companies)
    const ctxWithCompanies = makeToolsContext(ctx.sql, [usersSchemaWith(), companies])
    const created = await execTool(ctxWithCompanies, 'records.create', {
      collection: 'companies',
      data: { name: 'a' },
    })
    const id = (created.data as unknown as { recordId: string }).recordId
    const results: Record<string, unknown> = {
      'records.create': created.data,
      'records.get': (
        await execTool(ctxWithCompanies, 'records.get', { collection: 'companies', recordId: id })
      ).data,
      'records.update': (
        await execTool(ctxWithCompanies, 'records.update', {
          collection: 'companies',
          recordId: id,
          data: { name: 'b' },
        })
      ).data,
      'records.query': (
        await execTool(ctxWithCompanies, 'records.query', { collection: 'companies', limit: 1 })
      ).data,
      'user.current': (await execToolAs(ctx, 'user.current', { 'X-User-Id': 'member' })).data,
    }
    for (const [name, data] of Object.entries(results)) {
      const missing = Object.keys(data as object).filter((key) => !documented(name).includes(key))
      expect(missing, name).toEqual([])
    }
    const user = (results['user.current'] as { user: Record<string, unknown> }).user
    const userShape = BUILT_IN_TOOLS.find((tool) => tool.name === 'user.current')!.returns!
    const userKeys = documentedKeys(userShape.slice(userShape.indexOf('user:') + 5))
    expect(Object.keys(user).filter((key) => !userKeys.includes(key))).toEqual([])
    db.close()
  })
})

describe('operation receipts at the record owner', () => {
  let db: Database.Database
  let ctx: ToolsApiContext
  beforeEach(() => {
    db = new Database(':memory:')
    const sql = makeSql(db)
    ensureCollectionTable(sql, companies)
    ensureCollectionTable(sql, BASE_USERS_SCHEMA)
    ctx = makeToolsContext(sql, [companies], {
      getWebSockets: vi.fn(() => []),
      storage: { sql, transactionSync: (run: () => unknown) => db.transaction(run)() },
    } as unknown as DurableObjectState)
  })

  async function run(tool: string, params: Record<string, unknown>, user = 'user1', keyed = true) {
    const request = new Request('https://internal/api/tools/execute', {
      method: 'POST',
      headers: { 'x-user-id': user, 'x-app-action': 'true' },
      body: JSON.stringify({ tool: 'records.' + tool + (keyed ? 'Once' : ''), params: { collection: 'companies', ...params } }),
    })
    return (await handleToolsRequest(ctx, request, 'tools/execute')).json() as Promise<{
      success: boolean; code?: string; data: { recordId: string; updatedAt: string; deleted?: number }
    }>
  }

  it('replays one concurrent create and the exact update revision and delete after a lost response', async () => {
    const create = { operationId: 'new', data: { name: 'First', blob: 'sensitive' } }
    const [one, two] = await Promise.all([
      run('create', create), run('create', { ...create, data: { blob: 'sensitive', name: 'First' } }),
    ])
    expect(one).toEqual(two)
    expect(one.data).toEqual({ operationId: 'new', recordId: expect.any(String), updatedAt: expect.any(String) })
    expect(ctx.state.getWebSockets).toHaveBeenCalledTimes(1)
    const { recordId, updatedAt } = one.data
    const change = { operationId: 'edit', recordId, data: { name: 'Second' }, ifUpdatedAt: updatedAt }
    const saved = await run('update', change)
    expect(saved.data.updatedAt).not.toBe(updatedAt)
    const remove = { operationId: 'remove', recordId }
    expect((await run('delete', remove)).data).toEqual({ operationId: 'remove', recordId, deleted: true })
    expect(await run('update', change)).toEqual(saved)
    expect(await run('create', create)).toEqual(one)
    expect((await run('delete', remove)).success).toBe(true)
    expect(ctx.state.getWebSockets).toHaveBeenCalledTimes(3)
    expect(db.prepare('SELECT * FROM c_companies').all()).toEqual([])
    expect(JSON.stringify(db.prepare('SELECT * FROM _write_receipts').all())).not.toContain('sensitive')
  })

  it('rejects mismatched input and tool, isolates callers, and never silently drops a malformed key', async () => {
    const first = { operationId: 't1', data: { name: 'task' } }
    const saved = await run('create', first)
    expect((await run('create', { ...first, data: { name: 'other' } })).code).toBe('conflict')
    expect((await run('delete', { operationId: 't1', recordId: saved.data.recordId })).code).toBe('conflict')
    expect((await run('create', first, 'user2')).data.recordId).not.toBe(saved.data.recordId)
    expect((await run('create', first, '')).code).toBe('invalid')
    for (const operationId of ['', null, 'x'.repeat(129), 4])
      expect((await run('create', { ...first, operationId })).code).toBe('invalid')
    expect(db.prepare('SELECT * FROM c_companies').all()).toHaveLength(2)
  })

  it('refuses missing or misrouted keys and advances a full delete page only with a new ID', async () => {
    const data = { name: 'task' }
    expect((await run('create', { data })).code).toBe('invalid')
    expect((await run('create', { operationId: 'a', data }, 'user1', false)).code).toBe('invalid')
    expect(db.prepare('SELECT * FROM c_companies').all()).toHaveLength(0)
    for (const operationId of ['first', 'second'])
      expect((await run('create', { data, operationId })).success).toBe(true)
    const page = { where: data, limit: 1, operationId: 'page1' }
    expect((await run('deleteWhere', page)).data.deleted).toBe(1)
    expect((await run('deleteWhere', page)).data.deleted).toBe(1)
    expect(db.prepare('SELECT * FROM c_companies').all()).toHaveLength(1)
    expect((await run('deleteWhere', { ...page, operationId: 'page2' })).data.deleted).toBe(1)
    expect(db.prepare('SELECT * FROM c_companies').all()).toHaveLength(0)
  })

  it('rolls back when the receipt cannot be stored and never publishes a phantom change', async () => {
    const input = { operationId: 't2', recordId: 'x'.repeat(4200), data: { name: 'test' } }
    expect((await run('create', input)).code).toBe('invalid')
    expect(ctx.state.getWebSockets).not.toHaveBeenCalled()
    expect(db.prepare('SELECT * FROM c_companies').all()).toHaveLength(0)
    expect((await run('create', { ...input, recordId: 'ok' })).success).toBe(true)
  })
})
