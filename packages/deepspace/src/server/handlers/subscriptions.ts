/**
 * Subscription handlers for RecordRoom
 *
 * All collections use table-mode storage (c_* tables with typed columns).
 */

import type { ConnectionAttachment } from '../../shared/protocol/types'
import type { Query, RecordResult, SubscribePayload, UnsubscribePayload } from '../../shared/types'
import { MSG } from '../../shared/protocol/constants'
import type { ServerMessage } from '../../shared/protocol/messages'
import {
  type CollectionSchema,
  type PermissionContext,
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
  | { ok: false; error: string }

/**
 * Resolve a collection name against the collections this room actually knows.
 *
 * The single place that decides whether a room can serve a collection at all.
 * Records are sharded across Durable Object rooms by scope, so asking a room
 * for a collection it was never given is a routing mistake, not an empty
 * result — the failure names the collection, the room, and what that room
 * does serve so the caller can fix the scope instead of debugging silence.
 *
 * The `Schema not registered for collection: <name>` prefix is load-bearing:
 * the scaffolded Yjs route probes for an optional `documents` collection with
 * `startsWith` on it. Extend the message, never reword the prefix.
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
  const records = executeQuery(ctx, query, attachment.userId, attachment.role)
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
  userId: string,
  userRole: string,
  skipUserRbac: boolean = false,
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

  return executeTableQuery(
    ctx,
    query,
    resolved.schema,
    userId,
    userRole,
    resolved.isSystem,
    skipUserRbac,
    options,
  )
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
  schema: CollectionSchema,
  userId: string,
  userRole: string,
  isSystem: boolean,
  skipUserRbac: boolean = false,
  options: QueryReadOptions = {},
): RecordResult[] {
  const offset = options.offset ?? 0
  const columns = (schema.columns ?? []).map(resolveColumn)
  const perms = getRolePermissions(schema, userRole)

  let sql = buildTableSelect(query.collection, columns)
  const params: unknown[] = []
  const whereClauses: string[] = []

  // SQL pushdown for team-scoped reads: filter at the SQL level instead
  // of fetching all rows and checking team membership per-record.
  // Skipped entirely when the caller is an app action bypassing user RBAC.
  let skipPerRecordCheck = skipUserRbac
  if (!skipUserRbac && schema.teamField && perms.read === 'team') {
    // '_rowId' is a sentinel: the record's own ID is the team ID (e.g. teams table)
    // Push down only when the field resolves to a real column — a synthesized
    // id for a misdeclared field would throw `no such column` out of SQL,
    // where the per-row check merely (and correctly) matches nothing.
    const filterCol = schema.teamField === '_rowId'
      ? '_row_id'
      : columns.find(c => c.name === schema.teamField)?.id
    const teamIds = filterCol && userId ? preloadUserTeamIds(ctx, userId) : null

    if (filterCol) {
      // A caller with no identity belongs to no team and owns nothing.
      if (!userId) {
        whereClauses.push('0')
      } else if (teamIds && teamIds.length > 0) {
        const placeholders = teamIds.map(() => '?').join(', ')
        whereClauses.push(`("${filterCol}" IN (${placeholders}) OR _created_by = ?)`)
        params.push(...teamIds, userId)
      } else {
        whereClauses.push(`_created_by = ?`)
        params.push(userId)
      }
      skipPerRecordCheck = true
    }
  } else if (!skipUserRbac && perms.read === 'own') {
    // Same shape as the team pushdown. 'own' is exactly `isOwner`: the
    // declared ownerField when there is one, else the row's creator — so the
    // SQL predicate is the whole check and the per-row pass can be skipped.
    const ownerCol = schema.ownerField
      ? columns.find(c => c.name === schema.ownerField)?.id
      : '_created_by'
    if (ownerCol) {
      // A caller with no identity owns nothing, matching `isOwner`.
      if (userId) {
        whereClauses.push(`"${ownerCol}" = ?`)
        params.push(userId)
      } else {
        whereClauses.push('0')
      }
      skipPerRecordCheck = true
    }
  } else if (!skipUserRbac && perms.read === true) {
    // Unconditional read: the per-row check cannot refuse anything, and
    // skipping it makes `limit` safe to push into SQL.
    skipPerRecordCheck = true
  }

  if (query.where) {
    for (const [fieldName, value] of Object.entries(query.where)) {
      const colId = columnId(fieldName)
      const col = columns.find(c => c.id === colId || c.name === fieldName)
      if (col) {
        whereClauses.push(`"${col.id}" = ?`)
        // Compare in stored form: a boolean column holds 1/0, so the filter
        // `true` must bind as 1 (SQLite cannot bind a JS boolean at all).
        params.push(
          value === null || value === undefined
            ? value
            : coerceValue(value, col.storage, col.interpretation),
        )
      } else if (fieldName === 'recordId') {
        whereClauses.push(`_row_id = ?`)
        params.push(value)
      } else if (fieldName === 'createdBy') {
        whereClauses.push(`_created_by = ?`)
        params.push(value)
      }
    }
  }

  if (whereClauses.length > 0) {
    sql += ` WHERE ${whereClauses.join(' AND ')}`
  }

  // The record id breaks ties, so the order is total: equal sort keys would
  // otherwise come back in any order, and consecutive `offset` pages could
  // repeat or skip a record. An unknown `orderBy` (refused by the
  // `records.query` tool) falls back to the default order.
  const dir = query.orderBy && query.orderDir === 'asc' ? 'ASC' : 'DESC'
  const orderCol = orderColumn(schema, query.orderBy)
  sql += orderCol
    ? ` ORDER BY "${orderCol}" ${dir}, _row_id ${dir}`
    : ` ORDER BY _created_at DESC, _row_id DESC`

  const readPage = (limitClause: string, limitParams: number[]): { records: RecordResult[]; scanned: number } => {
    const cursor = ctx.sql.exec(sql + limitClause, ...params, ...limitParams)
    const rows = cursor.toArray()
    const records: RecordResult[] = []
    for (const row of rows) {
      const r = row as { _row_id: string; _created_by: string; _created_at: string; _updated_at: string; [key: string]: unknown }
      const record: RecordResult = {
        recordId: r._row_id,
        data: rowToData(r, columns),
        createdBy: r._created_by,
        createdAt: r._created_at,
        updatedAt: r._updated_at,
      }
      if (isSystem || skipPerRecordCheck || canRead(schema, userRole, { data: record.data, createdBy: record.createdBy, recordId: record.recordId }, userId, ctx.getPermissionContext())) {
        records.push(record)
      }
    }
    return { records, scanned: rows.length }
  }

  // `limit` and `offset` count the records the caller receives. When the SQL
  // predicates are the whole check they push straight into SQL; when a
  // per-row read filter still applies, SQL would count unreadable rows (a
  // page of them reads as "no more matches"), so scan in bounded batches,
  // skipping `offset` readable records, until the limit is met, the rows run
  // out, or the scan cap is hit. Skipped and unreadable rows count toward
  // the same budget: an unreachable offset must not scan the whole room.
  // `scan.capped` makes hitting it observable so a caller's drain loop cannot
  // read a capped short page as exhaustion.
  const rowFiltered = !isSystem && !skipPerRecordCheck
  if (!rowFiltered) {
    // SQLite reads LIMIT -1 as "no limit", the only way to write OFFSET alone.
    if (offset) return readPage(' LIMIT ? OFFSET ?', [query.limit || -1, offset]).records
    return query.limit ? readPage(' LIMIT ?', [query.limit]).records : readPage('', []).records
  }
  if (!query.limit) return readPage('', []).records.slice(offset)

  const results: RecordResult[] = []
  const batch = Math.max(query.limit, 200)
  let skipped = 0
  for (let at = 0; ; at += batch) {
    const { records, scanned } = readPage(' LIMIT ? OFFSET ?', [batch, at])
    for (const record of records) {
      if (skipped < offset) {
        skipped++
        continue
      }
      results.push(record)
      if (results.length >= query.limit) return results
    }
    if (scanned < batch) return results
    if (at + batch >= MAX_FILTERED_SCAN_ROWS) {
      // A full final page leaves "capped" and "exhausted exactly on the
      // boundary" indistinguishable; one single-row probe settles it, so
      // `capped` never fires on a table that simply ended here.
      if (options.scan && readPage(' LIMIT ? OFFSET ?', [1, at + batch]).scanned > 0) {
        options.scan.capped = true
      }
      return results
    }
  }
}

/**
 * Check if a record matches a subscription's query and permissions
 */
export function recordMatchesSubscription(
  record: { recordId: string; data: Record<string, unknown>; createdBy: string },
  collection: string,
  query: Query,
  userId: string,
  userRole: string,
  schema: CollectionSchema,
  ctx: PermissionContext
): boolean {
  // Collection must match
  if (query.collection !== collection) return false

  // Permission check (includes collaborator/team)
  if (!canRead(schema, userRole, { data: record.data, createdBy: record.createdBy, recordId: record.recordId }, userId, ctx)) {
    return false
  }

  // Filter check (equality only), in stored form like the SQL query above.
  if (query.where) {
    const columns = (schema.columns ?? []).map(resolveColumn)
    for (const [field, value] of Object.entries(query.where)) {
      const col = columns.find((c) => c.name === field)
      if (!matchesWhereValue(record.data[field], value, col)) return false
    }
  }

  return true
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
export function broadcastChange(
  ctx: SubscriptionContext,
  state: DurableObjectState,
  collection: string,
  record: RecordResult,
  changeType: 'create' | 'update' | 'delete',
  previousRecord?: RecordResult,
): void {
  const isSystem = SYSTEM_COLLECTIONS.has(collection)
  const schema = ctx.schemaRegistry.get(collection)

  if (!schema && !isSystem) return // Schema not loaded yet

  const webSockets = state.getWebSockets()

  for (const ws of webSockets) {
    const attachment = ws.deserializeAttachment() as ConnectionAttachment | null
    if (!attachment) continue

    // System collections broadcast to all; others check permissions
    const canBroadcast = isSystem || recordMatchesSubscription(
      record, collection, { collection }, attachment.userId, attachment.role, schema!, ctx.getPermissionContext()
    )

    if (canBroadcast) {
      ctx.send(ws, { type: MSG.RECORD_CHANGE, payload: { collection, record, changeType } })
    } else if (
      changeType === 'update' &&
      previousRecord &&
      recordMatchesSubscription(
        previousRecord,
        collection,
        { collection },
        attachment.userId,
        attachment.role,
        schema!,
        ctx.getPermissionContext(),
      )
    ) {
      ctx.send(ws, {
        type: MSG.RECORD_CHANGE,
        payload: { collection, record: { recordId: record.recordId }, changeType: 'delete' },
      })
    }
  }
}
