/**
 * Subscription handlers for RecordRoom
 *
 * All collections use table-mode storage (c_* tables with typed columns).
 */

import type { RecordCaller } from './caller'
import type { ConnectionAttachment } from '../../shared/protocol/types'
import type { Query, RecordResult, SubscribePayload, UnsubscribePayload } from '../../shared/types'
import { MSG } from '../../shared/protocol/constants'
import type { ServerMessage } from '../../shared/protocol/messages'
import {
  type CollectionSchema,
  type PermissionContext,
  type ResolvedColumn,
  SchemaRegistry,
  canRead,
  coerceValue,
  getRolePermissions,
  matchesWhereValue,
  resolveColumn,
  buildTableSelect,
  rowToData,
  columnId,
  collectionTableName,
} from '../schemas/registry'
import { SYSTEM_COLLECTIONS } from './yjs'

export interface SubscriptionContext {
  sql: SqlStorage
  schemaRegistry: SchemaRegistry
  state: DurableObjectState // Needed to get all connected WebSockets
  /**
   * The app-owned scope this room was addressed by — for example
   * `app:{appId}` or `chat:{channelId}`. Records are sharded across rooms
   * by scope, so the scope is what names the room in an unknown-collection
   * failure. Undefined only for rooms addressed by a unique id rather than a
   * name (`idFromName` populates `DurableObjectId.name`).
   */
  scopeId?: string
  getPermissionContext(): PermissionContext
  /** Typed against `ServerMessage` so outbound broadcasts are
   *  compile-checked against the wire contract. */
  send(ws: WebSocket, message: ServerMessage): void
}

/**
 * Outcome of resolving a collection name against the room's schema set.
 * `schema` is undefined only for a system collection registered without
 * columns, which the query path serves from system columns alone.
 */
export type CollectionResolution =
  | { ok: true; schema: CollectionSchema | undefined; isSystem: boolean }
  | { ok: false; code: 'unknown_collection'; error: string }

/**
 * Resolve a collection name against the collections this room actually knows.
 *
 * The single place that decides whether a room can serve a collection at all.
 * Records are sharded across Durable Object rooms by scope, so asking a room
 * for a collection it was never given is a routing mistake, not an empty
 * result — the failure names the collection, the room, and what that room
 * does serve so the caller can fix the scope instead of debugging silence.
 * Callers tell this failure apart by `code: 'unknown_collection'`.
 */
export function resolveCollection(
  ctx: SubscriptionContext,
  collection: string,
): CollectionResolution {
  const isSystem = SYSTEM_COLLECTIONS.has(collection)
  const schema = ctx.schemaRegistry.get(collection)

  if (!schema && !isSystem) {
    const known = ctx.schemaRegistry.names().sort().join(', ') || '(none)'
    const room = ctx.scopeId ? `Room '${ctx.scopeId}'` : 'This room'
    return {
      ok: false,
      code: 'unknown_collection',
      error:
        `Schema not registered for collection: ${collection} — ` +
        `${room} serves only: ${known}. Records are sharded by scope, so ` +
        `address the room that owns '${collection}', or add it to the ` +
        `schemas this room is constructed with.`,
    }
  }

  return { ok: true, schema, isSystem }
}

/**
 * Handle a new subscription request.
 *
 * We no longer store subscriptions server-side - broadcasts go to all clients
 * and they filter locally. This avoids hibernation issues.
 */
export function handleSubscribe(
  ctx: SubscriptionContext,
  ws: WebSocket,
  attachment: ConnectionAttachment,
  payload: SubscribePayload
): void {
  const { subscriptionId, query } = payload

  // Execute query and send initial results
  const records = executeQuery(ctx, query, { userId: attachment.userId, role: attachment.role, rbac: true })
  ctx.send(ws, { type: MSG.QUERY_RESULT, payload: { subscriptionId, records } })
}

/**
 * Handle unsubscribe request.
 *
 * Since we no longer store subscriptions server-side, this is a no-op.
 * The client handles unsubscription locally.
 */
export function handleUnsubscribe(
  _ctx: SubscriptionContext,
  _ws: WebSocket,
  _attachment: ConnectionAttachment,
  _payload: UnsubscribePayload
): void {
  // No-op - we don't store subscriptions server-side anymore
}

/**
 * Execute a query and return matching records.
 * All collections use table-mode (c_* tables).
 *
 * `skipUserRbac` lets a server-action caller (i.e. the app itself, via
 * `X-App-Action`) bypass the per-user read filter for parity with the other
 * `tools.*` operations (`get`, `create`, `update`, `remove`).
 */
/** The scan budget for one limited, row-filtered query call — the bound that
 *  keeps `limit` a bound on work when unreadable rows dominate a table. The
 *  scan stops on the first batch boundary at or past this, so the exact worst
 *  case is `MAX + batch − 1` rows where `batch = max(limit, 200)` — i.e.
 *  O(cap + limit), and a `limit` above the cap is honored as asked. */
export const MAX_FILTERED_SCAN_ROWS = 5_000

/** Out-param for {@link executeQuery}: `capped` is set when a limited,
 *  row-filtered scan stopped on {@link MAX_FILTERED_SCAN_ROWS} rather than on
 *  exhausting the rows — the one case a short result does NOT mean "no more
 *  matches". */
export interface QueryScanState {
  capped: boolean
}

/** How {@link executeQuery} reads beyond the query itself. */
export interface QueryReadOptions {
  /** Readable records to skip before the first one returned, in query order.
   *  Set by the `records.query` tool; deliberately not part of `Query`, which
   *  clients also send for subscriptions. */
  offset?: number
  /** Out-param: see {@link QueryScanState}. */
  scan?: QueryScanState
}

export function executeQuery(
  ctx: SubscriptionContext,
  query: Query,
  reader: RecordCaller,
  options: QueryReadOptions = {},
): RecordResult[] {
  const resolved = resolveCollection(ctx, query.collection)

  // Row-returning callers (WS subscribe, the debug query view) contract on an
  // array, so an unknown collection degrades to "no rows" here. The surfaces
  // that report success/failure to a caller — the `records.*` tools and the
  // record write/read operations — reject it at `resolveCollection` first, so
  // no tool call reaches this line with a collection the room does not know.
  if (!resolved.ok) return []

  if (!resolved.schema) {
    // System collection without schema — query the c_* table directly
    return executeSystemQuery(ctx, query, options.offset ?? 0)
  }

  return executeTableQuery(ctx, query, { schema: resolved.schema, isSystem: resolved.isSystem }, reader, options)
}

/**
 * Query a system collection (no schema, just system columns).
 */
function executeSystemQuery(
  ctx: SubscriptionContext,
  query: Query,
  offset: number,
): RecordResult[] {
  const tbl = collectionTableName(query.collection)
  let sql = `SELECT _row_id, _created_by, _created_at, _updated_at FROM "${tbl}"`
  const params: unknown[] = []

  sql += ` ORDER BY _created_at DESC, _row_id DESC`

  if (query.limit || offset) {
    // SQLite reads LIMIT -1 as "no limit", the only way to write OFFSET alone.
    sql += ` LIMIT ? OFFSET ?`
    params.push(query.limit || -1, offset)
  }

  try {
    const cursor = ctx.sql.exec(sql, ...params)
    return cursor.toArray().map((row: unknown) => {
      const r = row as { _row_id: string; _created_by: string; _created_at: string; _updated_at: string }
      return {
        recordId: r._row_id,
        data: {},
        createdBy: r._created_by,
        createdAt: r._created_at,
        updatedAt: r._updated_at,
      }
    })
  } catch {
    return []
  }
}

/**
 * Preload the current user's team IDs from the c_team_members collection table.
 * Returns null if no team_members collection schema is registered (rooms without teams).
 */
function preloadUserTeamIds(ctx: SubscriptionContext, userId: string): string[] | null {
  const tmSchema = ctx.schemaRegistry.get('team_members')
  if (!tmSchema?.columns?.length) return null

  const cursor = ctx.sql.exec(
    `SELECT col_teamid FROM c_team_members WHERE col_userid = ? AND (col_status = 'active' OR col_status IS NULL)`,
    userId
  )
  return cursor.toArray().map(r => (r as Record<string, unknown>).col_teamid as string)
}

/**
 * The SQL column a query's `orderBy` sorts on: `createdAt`, `updatedAt`, or a
 * schema column by name or id. `undefined` for anything else, which the
 * `records.query` tool refuses and a subscription reads as the default order.
 */
export function orderColumn(schema: CollectionSchema | undefined, orderBy: unknown): string | undefined {
  if (orderBy === 'createdAt') return '_created_at'
  if (orderBy === 'updatedAt') return '_updated_at'
  if (typeof orderBy !== 'string' || !orderBy) return undefined
  return (schema?.columns ?? [])
    .map(resolveColumn)
    .find(c => c.id === columnId(orderBy) || c.name === orderBy)?.id
}

function executeTableQuery(
  ctx: SubscriptionContext,
  query: Query,
  { schema, isSystem }: { schema: CollectionSchema; isSystem: boolean },
  reader: RecordCaller,
  options: QueryReadOptions = {},
): RecordResult[] {
  const columns = (schema.columns ?? []).map(resolveColumn)
  const access = readAccessFilter(ctx, schema, columns, reader)
  const filter = whereFilter(query.where, columns)
  const clauses = [...access.clauses, ...filter.clauses]
  const sql =
    buildTableSelect(query.collection, columns) +
    (clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '') +
    orderClause(schema, query)
  const params = [...access.params, ...filter.params]
  const checkRows = !isSystem && access.checkRows
  const readPage = (limitClause: string, limitParams: number[]) => {
    const rows = ctx.sql.exec(sql + limitClause, ...params, ...limitParams).toArray() as TableRow[]
    const records = rows.map((row) => tableRowToResult(row, columns))
    const readable = checkRows
      ? records.filter((record) => canRead(schema, reader.role, record, reader.userId, ctx.getPermissionContext()))
      : records
    return { records: readable, scanned: rows.length }
  }
  return pagedRead(readPage, query.limit, options.offset ?? 0, checkRows, options.scan)
}

interface TableRow {
  _row_id: string
  _created_by: string
  _created_at: string
  _updated_at: string
  [key: string]: unknown
}

function tableRowToResult(row: TableRow, columns: ResolvedColumn[]): RecordResult {
  return {
    recordId: row._row_id,
    data: rowToData(row, columns),
    createdBy: row._created_by,
    createdAt: row._created_at,
    updatedAt: row._updated_at,
  }
}

/**
 * The role's read rule as SQL where it can be: team and own reads become
 * predicates (so a page counts only rows the caller may read), and an
 * unconditional read needs no check. `checkRows` is set when every row must
 * still pass `canRead`. A caller with no identity belongs to no team and
 * owns nothing. A team or owner field that names no real column is left to
 * the per-row check, which matches nothing, instead of failing in SQL.
 */
function readAccessFilter(
  ctx: SubscriptionContext,
  schema: CollectionSchema,
  columns: ResolvedColumn[],
  reader: RecordCaller,
): { clauses: string[]; params: unknown[]; checkRows: boolean } {
  if (!reader.rbac) return { clauses: [], params: [], checkRows: false }
  const read = getRolePermissions(schema, reader.role).read
  if (read === true) return { clauses: [], params: [], checkRows: false }
  const { userId } = reader
  if (read === 'team' && schema.teamField) {
    // '_rowId' is a sentinel: the record's own id is the team id (the teams table).
    const teamColumn = schema.teamField === '_rowId' ? '_row_id' : columns.find((c) => c.name === schema.teamField)?.id
    if (!teamColumn) return { clauses: [], params: [], checkRows: true }
    if (!userId) return { clauses: ['0'], params: [], checkRows: false }
    const teamIds = preloadUserTeamIds(ctx, userId) ?? []
    if (teamIds.length === 0) return { clauses: ['_created_by = ?'], params: [userId], checkRows: false }
    return {
      clauses: [`("${teamColumn}" IN (${teamIds.map(() => '?').join(', ')}) OR _created_by = ?)`],
      params: [...teamIds, userId],
      checkRows: false,
    }
  }
  if (read === 'own') {
    // 'own' is exactly `isOwner`: the declared ownerField, else the creator.
    const ownerColumn = schema.ownerField ? columns.find((c) => c.name === schema.ownerField)?.id : '_created_by'
    if (!ownerColumn) return { clauses: [], params: [], checkRows: true }
    return userId ? { clauses: [`"${ownerColumn}" = ?`], params: [userId], checkRows: false } : { clauses: ['0'], params: [], checkRows: false }
  }
  return { clauses: [], params: [], checkRows: true }
}

/**
 * Equality on columns, `recordId` and `createdBy`; other keys are dropped
 * (the records.query tool refuses them first). Column values bind in stored
 * form: a boolean column holds 1/0, so the filter `true` binds as 1 (SQLite
 * cannot bind a JS boolean at all).
 */
function whereFilter(where: Query['where'], columns: ResolvedColumn[]): { clauses: string[]; params: unknown[] } {
  const clauses: string[] = []
  const params: unknown[] = []
  for (const [field, value] of Object.entries(where ?? {})) {
    const column = columns.find((c) => c.id === columnId(field) || c.name === field)
    const target = column ? `"${column.id}"` : field === 'recordId' ? '_row_id' : field === 'createdBy' ? '_created_by' : null
    if (!target) continue
    clauses.push(`${target} = ?`)
    params.push(
      column && value !== null && value !== undefined
        ? coerceValue(value, column.storage, column.interpretation)
        : value,
    )
  }
  return { clauses, params }
}

/**
 * The order, made total by the record id: equal sort keys would otherwise
 * come back in any order, and consecutive `offset` pages could repeat or skip
 * a record. An unknown `orderBy` falls back to the default order.
 */
function orderClause(schema: CollectionSchema, query: Query): string {
  const dir = query.orderBy && query.orderDir === 'asc' ? 'ASC' : 'DESC'
  const column = orderColumn(schema, query.orderBy)
  return column ? ` ORDER BY "${column}" ${dir}, _row_id ${dir}` : ` ORDER BY _created_at DESC, _row_id DESC`
}

/**
 * `limit` and `offset` count the records the caller receives. When SQL holds
 * the whole read rule they go straight into SQL. When rows still need
 * `canRead`, SQL would count unreadable rows (a page of them reads as "no
 * more"), so this scans in bounded batches, skipping `offset` readable
 * records, until the limit is met, the rows run out, or the scan cap is hit;
 * skipped and unreadable rows spend the same budget. `scan.capped` makes
 * hitting the cap observable, so a drain loop can't read it as exhaustion.
 */
function pagedRead(
  readPage: (limitClause: string, limitParams: number[]) => { records: RecordResult[]; scanned: number },
  limit: number | undefined,
  offset: number,
  checkRows: boolean,
  scan: QueryScanState | undefined,
): RecordResult[] {
  if (!checkRows) {
    // SQLite reads LIMIT -1 as "no limit", the only way to write OFFSET alone.
    if (offset) return readPage(' LIMIT ? OFFSET ?', [limit || -1, offset]).records
    return limit ? readPage(' LIMIT ?', [limit]).records : readPage('', []).records
  }
  if (!limit) return readPage('', []).records.slice(offset)
  const results: RecordResult[] = []
  const batch = Math.max(limit, 200)
  let skipped = 0
  for (let at = 0; ; at += batch) {
    const { records, scanned } = readPage(' LIMIT ? OFFSET ?', [batch, at])
    for (const record of records) {
      if (skipped < offset) {
        skipped++
        continue
      }
      results.push(record)
      if (results.length >= limit) return results
    }
    if (scanned < batch) return results
    if (at + batch >= MAX_FILTERED_SCAN_ROWS) {
      // A full final page leaves "capped" and "ended exactly on the boundary"
      // indistinguishable; one single-row probe settles it.
      if (scan && readPage(' LIMIT ? OFFSET ?', [1, at + batch]).scanned > 0) scan.capped = true
      return results
    }
  }
}

/** The fields a read check needs from a record. */
type ReadableRecord = { recordId: string; data: Record<string, unknown>; createdBy: string }

/**
 * Whether a record in `collection` belongs to a subscription's results: the
 * same collection, readable by the subscriber, and equal on every `where`
 * field (subscriptions filter by equality only), compared in stored form like
 * the SQL query.
 */
export function recordMatchesSubscription(
  change: { collection: string; record: ReadableRecord },
  query: Query,
  reader: Pick<RecordCaller, 'userId' | 'role'>,
  schema: CollectionSchema,
  permissions: PermissionContext,
): boolean {
  const { collection, record } = change
  const columns = (schema.columns ?? []).map(resolveColumn)
  return (
    query.collection === collection &&
    canRead(schema, reader.role, record, reader.userId, permissions) &&
    Object.entries(query.where ?? {}).every(([field, value]) =>
      matchesWhereValue(record.data[field], value, columns.find((c) => c.name === field)),
    )
  )
}

/** A stored record change, with the record as it was before an update. */
export interface RecordChange {
  collection: string
  record: RecordResult
  changeType: 'create' | 'update' | 'delete'
  previous?: RecordResult
}

/**
 * Broadcast a record change to all connected clients who can read it.
 *
 * Instead of matching subscriptions (which are lost on hibernation),
 * we broadcast to ALL clients and include the collection name.
 * The client filters based on its local subscriptions.
 * Readers who lose access on an update receive an ID-only delete so their
 * cached copy is removed without sending the newly private contents.
 */
export function broadcastChange(ctx: SubscriptionContext, change: RecordChange): void {
  const { collection, record, changeType, previous } = change
  const isSystem = SYSTEM_COLLECTIONS.has(collection)
  const schema = ctx.schemaRegistry.get(collection)
  if (!schema && !isSystem) return // Schema not loaded yet

  // System collections broadcast to everyone; others to whoever may read.
  const permissions = ctx.getPermissionContext()
  const visible = (reader: ConnectionAttachment, shown: ReadableRecord) =>
    isSystem || (schema !== undefined && canRead(schema, reader.role, shown, reader.userId, permissions))
  const payloadFor = (reader: ConnectionAttachment) => {
    if (visible(reader, record)) return { collection, record, changeType }
    if (changeType === 'update' && previous && visible(reader, previous)) {
      return { collection, record: { recordId: record.recordId }, changeType: 'delete' as const }
    }
    return null
  }

  for (const ws of ctx.state.getWebSockets()) {
    const reader = ws.deserializeAttachment() as ConnectionAttachment | null
    const payload = reader ? payloadFor(reader) : null
    if (payload) ctx.send(ws, { type: MSG.RECORD_CHANGE, payload })
  }
}
