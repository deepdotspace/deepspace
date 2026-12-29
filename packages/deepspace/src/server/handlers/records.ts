/**
 * Record operation handlers for RecordRoom (PUT/DELETE)
 *
 * All collections use table-mode storage (c_* tables with typed columns).
 */

import { type ResolvedColumn, columnId, epochSeconds, queryColumn, resolveColumn } from '../../shared/record-columns'
import type { ConnectionAttachment } from '../../shared/protocol/types'
import type { RecordResult, PutPayload, DeletePayload } from '../../shared/types'
import type { RecordCaller } from './caller'
import type { ToolErrorCode, ToolResult } from '../utils/tools'
import { DEFAULT_DELETE_WHERE_LIMIT, MAX_DELETE_WHERE_LIMIT } from '../utils/tools'
import { serverBuild } from '../../shared/protocol/messages'
import {
  ANONYMOUS_USER_ID_PREFIX,
  CONFIRMED_WRITE_RETENTION_MS,
  RECORD_NOT_FOUND,
  isAnonymousUserId,
} from '../../shared/protocol/constants'
import {
  type CollectionSchema,
  type PermissionContext,
  canCreate,
  canUpdate,
  canDelete,
  canRead,
  checkFieldPermissions,
  checkUnclaimedOwnerTransition,
  SYSTEM_ASSIGNED_COLUMNS,
  SYSTEM_MANAGED_COLUMNS,
  sameStoredValue,
  collectionTableName,
  rowToData,
  dataToColumnValues,
  buildTableSelect,
} from '../schemas/registry'
import {
  broadcastChange,
  executeQuery,
  orderColumn,
  resolveCollection,
  type SubscriptionContext,
} from './subscriptions'

export interface RecordContext extends SubscriptionContext {
  /** A keyed tool defers socket changes until its receipt commits. */
  afterCommit?: (notify: () => void) => void
  state: DurableObjectState
}

/**
 * Get resolved columns for a schema.
 */
function getResolvedColumns(schema: CollectionSchema): ResolvedColumn[] {
  return (schema.columns ?? []).map(resolveColumn)
}

/**
 * "Now", in the representation this column's own `storage` declares: epoch
 * seconds for a `number` column, an ISO string for a `text` one.
 *
 * The trigger used to write ISO whatever the storage was, and `coerceValue`
 * then ran `parseFloat('2026-08-18T…')` over it — so a `storage: 'number'`
 * column silently stored the year, `2026`, with tsc, eslint and the schema
 * lint all clean. Writing the declared representation removes the failure
 * mode instead of warning about it.
 */
function triggerTimestamp(col: ResolvedColumn): string | number {
  return col.storage === 'number' ? epochSeconds() : new Date().toISOString()
}

/** Refusal text for a record write that tries to set a system-assigned column. */
function systemManagedColumnError(column: string, isUpdate: boolean): string {
  const roleHint =
    column === 'role' ? ', or the admin-gated useUsers().setRole() to change a role' : ''
  // On an update there is a current value to echo, and echoing it succeeds. On
  // a create there is none, and no value at all is accepted — pointing at a
  // "current value" would send the caller looking for something that does not
  // exist. The row itself is registration's to make.
  const remedy = isUpdate
    ? `Re-sending the current value of '${column}' unchanged is accepted and ignored.`
    : `A users row is created by registration, so no value for '${column}' is accepted here — omit it.`
  return (
    `FIELD ERROR: '${column}' is system-managed and cannot be set by a record write — ` +
    `nothing was written. Use tools.registerUser({ userId, isAdmin })${roleHint}. ${remedy}`
  )
}

// ============================================================================
// Team Membership Change Detection
// ============================================================================

/**
 * When a team_members record is created/updated/deleted, the affected user's
 * team-scoped subscriptions (teams, tasks, projects, etc.) are stale — the
 * initial query was filtered by their old team list. Send MSG.RESUBSCRIBE to
 * tell the client to re-subscribe all active queries with fresh team data.
 */
function notifyTeamMembershipChange(
  ctx: RecordContext,
  collection: string,
  record: RecordResult,
): void {
  if (collection !== 'team_members') return

  const affectedUserId = record.data.UserId as string
  if (!affectedUserId) return

  const webSockets = ctx.state.getWebSockets()
  for (const ws of webSockets) {
    const attachment = ws.deserializeAttachment() as ConnectionAttachment | null
    if (!attachment) continue
    if (attachment.userId === affectedUserId) {
      ctx.send(ws, serverBuild.resubscribe())
    }
  }
}

// ============================================================================
// Row ↔ Data Mapping
// ============================================================================

interface TableRow {
  _row_id: string
  _created_by: string
  _created_at: string
  _updated_at: string
  [key: string]: unknown
}

function tableRowToRecord(
  row: TableRow,
  columns: ResolvedColumn[],
): {
  data: Record<string, unknown>
  createdBy: string
  createdAt: string
  updatedAt: string
} {
  return {
    data: rowToData(row, columns),
    createdBy: row._created_by,
    createdAt: row._created_at,
    updatedAt: row._updated_at,
  }
}

// ============================================================================
// Get Record
// ============================================================================

/**
 * Get a single record from its c_* table.
 */
export function getRecord(
  sql: SqlStorage,
  collection: string,
  recordId: string,
  schema?: CollectionSchema,
): {
  data: Record<string, unknown>
  createdBy: string
  createdAt: string
  updatedAt: string
} | null {
  if (!schema || !schema.columns) {
    // System collections with empty columns — query with just system columns
    const tbl = collectionTableName(collection)
    try {
      const cursor = sql.exec(`SELECT * FROM "${tbl}" WHERE _row_id = ?`, recordId)
      const row = cursor.toArray()[0] as unknown as TableRow | undefined
      if (!row) return null
      return {
        data: {},
        createdBy: row._created_by,
        createdAt: row._created_at,
        updatedAt: row._updated_at,
      }
    } catch {
      return null
    }
  }

  const columns = getResolvedColumns(schema)
  const selectSql = buildTableSelect(collection, columns) + ` WHERE _row_id = ?`
  const cursor = sql.exec(selectSql, recordId)
  const row = cursor.toArray()[0] as unknown as TableRow | undefined
  if (!row) return null
  return tableRowToRecord(row, columns)
}

/**
 * The confirmed-write ledger: one row per (user, requestId) a confirmed write
 * was applied under, with its outcome.
 *
 * A client resends a confirmed write when its connection closed before the
 * ACK arrived (RecordSocket's outbox), so the first attempt may already have
 * landed. Applying the resend again would be wrong for anything that is not
 * a plain upsert: an append-only collection refuses the update, a delete finds
 * the record gone. The ledger makes a resend a lookup: the same requestId gets
 * the first attempt's answer and changes nothing. Rows outlive any realistic
 * reconnect and are pruned after a day.
 *
 * Rows are keyed by the writer, so one account can never read another's
 * outcome. An anonymous socket is minted a new id on every connection, so its
 * resend arrives under a different id than the first attempt; anonymous
 * writers therefore share one key, and only the requestId (random, and only
 * ever sent back to its own socket) tells their writes apart.
 */
function ledgerWriter(userId: string): string {
  return isAnonymousUserId(userId) ? ANONYMOUS_USER_ID_PREFIX : userId
}

export function ensureWriteLedger(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS _confirmed_writes (
      user_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      success INTEGER NOT NULL,
      error TEXT,
      record_id TEXT,
      at INTEGER NOT NULL,
      PRIMARY KEY (user_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS _confirmed_writes_at ON _confirmed_writes (at);
  `)
}

/**
 * Runs a write at most once per (user, requestId) and ACKs its outcome; a
 * repeated requestId gets the recorded outcome without running again.
 */
function applyConfirmed(
  ctx: RecordContext,
  ws: WebSocket,
  userId: string,
  requestId: string,
  write: () => { success: boolean; error?: string; recordId?: string },
): void {
  const writer = ledgerWriter(userId)
  const prior = ctx.sql
    .exec(
      `SELECT success, error, record_id FROM _confirmed_writes WHERE user_id = ? AND request_id = ?`,
      writer,
      requestId,
    )
    .toArray()[0] as { success: number; error: string | null; record_id: string | null } | undefined
  const outcome = prior
    ? {
        success: prior.success === 1,
        error: prior.error ?? undefined,
        recordId: prior.record_id ?? undefined,
      }
    : write()
  if (!prior) {
    const now = Date.now()
    ctx.sql.exec(
      `INSERT INTO _confirmed_writes (user_id, request_id, success, error, record_id, at) VALUES (?, ?, ?, ?, ?, ?)`,
      writer,
      requestId,
      outcome.success ? 1 : 0,
      outcome.error ?? null,
      outcome.recordId ?? null,
      now,
    )
    ctx.sql.exec(`DELETE FROM _confirmed_writes WHERE at < ?`, now - CONFIRMED_WRITE_RETENTION_MS)
  }
  ctx.send(
    ws,
    outcome.success
      ? serverBuild.ackSuccess(requestId, outcome.recordId)
      : serverBuild.ackFailure(requestId, outcome.error ?? 'Mutation rejected'),
  )
}

/** A socket's user, with the role checks on. */
function socketCaller(attachment: ConnectionAttachment): RecordCaller {
  return { userId: attachment.userId, role: attachment.role, rbac: true }
}

/**
 * Handle PUT (create/update) record request via WebSocket.
 * Thin wrapper around putRecord() — translates ToolResult errors to WS messages.
 */
export function handlePut(
  ctx: RecordContext,
  ws: WebSocket,
  attachment: ConnectionAttachment,
  payload: PutPayload,
): void {
  const { collection, recordId, data, requestId } = payload
  const put = () => putRecord(ctx, socketCaller(attachment), { collection, recordId, data })
  if (requestId) {
    applyConfirmed(ctx, ws, attachment.userId, requestId, () => {
      const result = put()
      return result.success ? { success: true, recordId } : { success: false, error: result.error }
    })
    return
  }
  const result = put()
  if (!result.success) ctx.send(ws, serverBuild.error(result.error))
}

/**
 * Handle DELETE record request via WebSocket.
 * Thin wrapper around deleteRecord() — translates ToolResult errors to WS messages.
 */
export function handleDelete(
  ctx: RecordContext,
  ws: WebSocket,
  attachment: ConnectionAttachment,
  payload: DeletePayload,
): void {
  const { collection, recordId, requestId } = payload
  const remove = () => deleteRecord(ctx, socketCaller(attachment), collection, recordId)
  if (requestId) {
    applyConfirmed(ctx, ws, attachment.userId, requestId, () => {
      const result = remove()
      return result.success ? { success: true } : { success: false, error: result.error }
    })
    return
  }
  const result = remove()
  if (!result.success) ctx.send(ws, serverBuild.error(result.error))
}

// ============================================================================
// Shared Record Operations (used by both WebSocket handlers and Tools API)
// ============================================================================

/**
 * Why an `ifMatch` can't be evaluated, or null. It must name at least one
 * declared field: an empty object (often `{ status: undefined }` after JSON)
 * would make the update unconditional, and an unknown name would always read
 * as a conflict.
 */
function ifMatchProblem(ifMatch: unknown, columns: ResolvedColumn[]): string | null {
  if (!ifMatch || typeof ifMatch !== 'object' || Array.isArray(ifMatch))
    return 'ifMatch must be an object of field values'
  const fields = Object.keys(ifMatch)
  if (fields.length === 0) return 'ifMatch must name at least one field'
  const unknown = fields.filter((field) => !columns.some((column) => column.name === field))
  if (unknown.length > 0)
    return `ifMatch names unknown field${unknown.length === 1 ? '' : 's'} ${unknown.map((field) => `'${field}'`).join(', ')}`
  return null
}

// ----------------------------------------------------------------------------
// Callers and refusals
// ----------------------------------------------------------------------------

export type { RecordCaller } from './caller'

/** The `code` on a failed record result (see ToolErrorCode; `refused` is a blind update, see `putRecord`). */
export type RecordFailureCode = ToolErrorCode

type ToolFailure = Extract<ToolResult, { success: false }>

/** Thrown by the steps of a record operation; `settle` turns it into the operation's result. */
class RecordRefusal extends Error {
  constructor(readonly failure: ToolFailure) {
    super(failure.error)
  }
}

function refuse(code: RecordFailureCode, error: string, details?: Record<string, unknown>): never {
  throw new RecordRefusal({ success: false, code, error, ...(details ? { details } : {}) })
}

/** Runs one record operation, answering a refusal from any of its steps as its result. */
function settle(operation: () => ToolResult): ToolResult {
  try {
    return operation()
  } catch (error) {
    if (error instanceof RecordRefusal) return error.failure
    throw error
  }
}

function requireCollection(
  ctx: RecordContext,
  collection: string,
): { schema: CollectionSchema | undefined } {
  const resolved = resolveCollection(ctx, collection)
  if (!resolved.ok) refuse('unknown_collection', resolved.error)
  return resolved
}

type StoredRecord = NonNullable<ReturnType<typeof getRecord>>

function requireRecord(
  ctx: RecordContext,
  collection: string,
  recordId: string,
  schema: CollectionSchema | undefined,
): StoredRecord {
  const existing = getRecord(ctx.sql, collection, recordId, schema)
  if (!existing) refuse('not_found', `${RECORD_NOT_FOUND}: ${collection}/${recordId}`)
  return existing
}

function toRecordResult(recordId: string, stored: StoredRecord): RecordResult {
  return {
    recordId,
    data: stored.data,
    createdBy: stored.createdBy,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
  }
}

// ----------------------------------------------------------------------------
// Writes
// ----------------------------------------------------------------------------

/** A record write for `putRecord`. */
export interface RecordWrite {
  collection: string
  recordId: string
  data: Record<string, unknown>
  /**
   * `update` refuses a missing record (`records.update`: updates never
   * create); `create` refuses an existing one with `conflict` (`records.create`
   * with `ifAbsent`, so a chosen id can be claimed in one call). Default:
   * create or update.
   */
  mode?: 'upsert' | 'update' | 'create'
  /** Compare-and-set: write only if these fields still hold these values. Implies `update`. */
  ifMatch?: Record<string, unknown>
  /**
   * Compare-and-set on the record's version: write only if its `updatedAt`
   * still equals this, so a read-modify-write detects a write that landed in
   * between. Applies to an existing record.
   */
  ifUpdatedAt?: string
  /** The room's own write to system-managed `users` columns (profile sync). */
  system?: boolean
}

interface WriteTarget {
  schema: CollectionSchema
  columns: ResolvedColumn[]
  /** The stored record an update changes; null for a create. */
  existing: StoredRecord | null
  /** The write is an update that must find its record. */
  mustExist: boolean
}

interface WriteAccess {
  /** Null when role checks are skipped (`rbac: false`). */
  permCtx: PermissionContext | null
  /** The caller may update this record but not read it. */
  blind: boolean
}

/** A write resolved to its target and authorized: what building and committing the row read. */
interface AuthorizedWrite {
  caller: RecordCaller
  write: RecordWrite
  target: WriteTarget
  access: WriteAccess
}

/**
 * Create or update a record: resolve what it writes to, authorize, build the
 * row, store it and broadcast the change.
 *
 * The update permission is checked before anything that compares the
 * caller's data with the stored record. A role that may update a record but
 * not read it (claim a code by its secret id: `read: 'own', update:
 * 'unclaimed-or-own'`) updates blind: it gets the record id back, can't use
 * `ifMatch` or `ifUpdatedAt`, and a refused change gets one constant answer,
 * because the reason (a duplicate's values, whether a guessed value matched)
 * could reveal what it can't read. Whether a change is refused never depends
 * on stored values for it either: every value it sends counts as a change.
 */
export function putRecord(
  ctx: RecordContext,
  caller: RecordCaller,
  write: RecordWrite,
): ToolResult {
  return settle(() => {
    const target = writeTarget(ctx, write)
    const plan: AuthorizedWrite = { caller, write, target, access: authorizeWrite(ctx, caller, write, target) }
    const written = settle(() => commitRow(ctx, plan, buildRow(plan)))
    if (written.success || !plan.access.blind) return written
    return {
      success: false,
      code: 'refused',
      error:
        `UPDATE REFUSED: this caller may update but not read the record in ${write.collection}, so a refused ` +
        'change gives no reason (it could reveal stored values). Check the change against the schema: ' +
        'writable and immutable fields, maxLength, uniqueOn.',
    }
  })
}

/**
 * A missing record and one the caller may neither update nor read get this
 * same answer, so updates can't probe which ids exist.
 */
function noUpdatableRecord(write: RecordWrite): never {
  refuse(
    'not_found',
    `records.update: ${write.collection} has no record "${write.recordId}" this caller may update (updates never create; use records.create).`,
  )
}

function writeTarget(ctx: RecordContext, write: RecordWrite): WriteTarget {
  const { schema } = requireCollection(ctx, write.collection)
  // A write needs declared columns, so a schema-less system collection is
  // not writable through this path even though it resolves.
  if (!schema) refuse('invalid', `Schema not registered for collection: ${write.collection}`)
  const columns = getResolvedColumns(schema)
  const physical = columns.find((col) => col.id !== col.name && Object.hasOwn(write.data, col.id))
  if (physical) {
    refuse(
      'invalid',
      `FIELD ERROR: physical column id '${physical.id}' is not a writable field; use '${physical.name}'`,
    )
  }
  if (write.ifMatch !== undefined) {
    const problem = ifMatchProblem(write.ifMatch, columns)
    if (problem) refuse('invalid', `records.update: ${problem}`)
  }
  const existing = getRecord(ctx.sql, write.collection, write.recordId, schema)
  if (write.mode === 'create' && existing) {
    refuse(
      'conflict',
      `records.create: a record "${write.recordId}" already exists in ${write.collection} (ifAbsent)`,
    )
  }
  const mustExist = write.mode === 'update' || write.ifMatch !== undefined
  if (mustExist && !existing) noUpdatableRecord(write)
  return { schema, columns, existing, mustExist }
}

function authorizeWrite(
  ctx: RecordContext,
  caller: RecordCaller,
  write: RecordWrite,
  target: WriteTarget,
): WriteAccess {
  if (!caller.rbac) return { permCtx: null, blind: false }
  const permCtx = ctx.getPermissionContext()
  const { schema, existing } = target
  const { role, userId } = caller
  if (!existing) {
    if (!canCreate(schema, role))
      refuse('denied', `CREATE DENIED: role=${role}, collection=${write.collection}`)
    return { permCtx, blind: false }
  }
  const record = { ...existing, recordId: write.recordId }
  const blind = !canRead(schema, role, record, userId, permCtx)
  if (!canUpdate(schema, role, record, userId, permCtx)) {
    if (target.mustExist && blind) noUpdatableRecord(write)
    refuse('denied', `UPDATE DENIED: role=${role}, collection=${write.collection}`)
  }
  if ((write.ifMatch !== undefined || write.ifUpdatedAt !== undefined) && blind) {
    refuse(
      'denied',
      `UPDATE DENIED: ifMatch and ifUpdatedAt compare stored values, so they need read access (role=${role}, collection=${write.collection})`,
    )
  }
  return { permCtx, blind }
}

/** The row to store: the caller's data over the stored record, with every column rule applied. */
function buildRow({ caller, write, target, access }: AuthorizedWrite): Record<string, unknown> {
  checkIfUpdatedAt(write, target)
  const row = mergeColumns(caller, write, target, access.blind)
  checkMaxLengths(write, target, row)
  if (access.permCtx) checkFieldWrites(caller, write, target, access.blind, row)
  checkIfMatch(write, target)
  keepSystemColumns(write, target, access.blind, row)
  return row
}

/**
 * After the record-level permission (the refusal names the record's current
 * updatedAt, which a writer the record refuses must not learn) and before the
 * field-level check (a stale copy differs from the current record and would
 * otherwise read as a forbidden field change instead of a conflict).
 */
function checkIfUpdatedAt(
  { collection, recordId, ifUpdatedAt }: RecordWrite,
  { existing }: WriteTarget,
): void {
  if (ifUpdatedAt === undefined || !existing || existing.updatedAt === ifUpdatedAt) return
  refuse(
    'conflict',
    `${collection}/${recordId} changed since ${ifUpdatedAt} (updatedAt is now ${existing.updatedAt}) — read it again and retry`,
  )
}

/** Defaults, required and user-bound fields on create; immutable and user-bound fields on update; timestamp triggers on both. */
function mergeColumns(
  caller: RecordCaller,
  { data }: RecordWrite,
  { columns, existing }: WriteTarget,
  blind: boolean,
): Record<string, unknown> {
  const row = existing ? { ...existing.data, ...data } : { ...data }
  for (const col of columns) {
    if (col.readonly) continue
    if (existing) keepProtectedColumn(col, existing, data, blind, row)
    else fillCreatedColumn(col, caller, row)
    if (col.timestampTrigger && triggerFires(col.timestampTrigger, columns, existing, row)) {
      row[col.name] = triggerTimestamp(col)
    }
  }
  return row
}

/** On update: an immutable field may only be resent as stored; a user-bound one keeps its owner. */
function keepProtectedColumn(
  col: ResolvedColumn,
  existing: StoredRecord,
  data: Record<string, unknown>,
  blind: boolean,
  row: Record<string, unknown>,
): void {
  if (data[col.name] === undefined) return
  // A blind caller can't resend the stored value, so any value is a change.
  if (col.immutable && (blind || !sameStoredValue(data[col.name], existing.data[col.name], col))) {
    refuse('invalid', `Cannot modify immutable field '${col.name}'`)
  }
  if (col.userBound) row[col.name] = existing.data[col.name]
}

/** On create: defaults fill gaps, a user-bound field is the caller, a required field must be present. */
function fillCreatedColumn(col: ResolvedColumn, caller: RecordCaller, row: Record<string, unknown>): void {
  if (col.default !== undefined && row[col.name] === undefined) row[col.name] = col.default
  if (col.userBound) row[col.name] = caller.userId
  const value = row[col.name]
  if (col.required && (value === undefined || value === null || value === '')) {
    refuse('invalid', `Required field '${col.name}' is missing`)
  }
}

/**
 * Whether a timestampTrigger column moves: on create when its field is set,
 * on update when its field changes (as stored); with a `value`, only when the
 * field is set to that value.
 */
function triggerFires(
  { field, value }: { field: string; value?: unknown },
  columns: ResolvedColumn[],
  existing: StoredRecord | null,
  row: Record<string, unknown>,
): boolean {
  const next = row[field]
  if (value !== undefined && next !== value) return false
  if (!existing) return next !== undefined && next !== null
  const trigger = columns.find((column) => column.name === field)
  return !sameStoredValue(next, existing.data[field], trigger)
}

function checkMaxLengths(
  { data }: RecordWrite,
  { columns, existing }: WriteTarget,
  row: Record<string, unknown>,
): void {
  for (const col of columns) {
    if (col.maxLength === undefined || col.readonly) continue
    if (col.storage !== 'text' || !Number.isSafeInteger(col.maxLength) || col.maxLength < 0) {
      refuse('invalid', `Invalid maxLength for '${col.name}'`)
    }
    // An update is checked only on the fields it writes, so a stored value
    // from before the limit doesn't block edits to other fields.
    if (existing && !Object.hasOwn(data, col.name)) continue
    const value = row[col.name]
    if (
      value !== undefined &&
      value !== null &&
      (typeof value !== 'string' || value.length > col.maxLength)
    ) {
      refuse('invalid', `Field '${col.name}' must be text of at most ${col.maxLength} characters`)
    }
  }
}

/**
 * writableFields and owner claims, on the fields the caller sent (defaults,
 * user-bound values and timestamps are the server's). Resending a stored
 * value is not a change, but only for a caller who can read it.
 */
function checkFieldWrites(
  caller: RecordCaller,
  { data }: RecordWrite,
  { schema, existing }: WriteTarget,
  blind: boolean,
  row: Record<string, unknown>,
): void {
  const fieldError = checkFieldPermissions(schema, caller.role, data, {
    existing: existing ?? undefined,
    userId: caller.userId,
    blind,
  })
  if (fieldError) refuse('denied', `FIELD ERROR: ${fieldError}`)
  const ownerError = checkUnclaimedOwnerTransition(schema, caller.role, row, caller.userId)
  if (ownerError) refuse('denied', `FIELD ERROR: ${ownerError}`)
}

/**
 * Compare-and-set, after every permission check (ifMatch needs read access),
 * so a failed precondition reveals nothing the caller couldn't read. The room
 * runs one write at a time, so this check and the write can't interleave.
 */
function checkIfMatch({ ifMatch }: RecordWrite, { columns, existing }: WriteTarget): void {
  if (ifMatch === undefined || !existing) return
  const conflicts = Object.keys(ifMatch).filter((field) => {
    const col = columns.find((column) => column.name === field)!
    return !sameStoredValue(ifMatch[field], existing.data[field], col)
  })
  if (conflicts.length === 0) return
  refuse(
    'conflict',
    `Not updated: ${conflicts.map((field) => `'${field}'`).join(', ')} no longer ${conflicts.length === 1 ? 'has' : 'have'} the expected value.`,
    {
      current: Object.fromEntries(conflicts.map((field) => [field, existing.data[field] ?? null])),
    },
  )
}

/**
 * System-managed `users` columns belong to registerUser, so an ordinary write
 * never sets them. A system-assigned one (email, name, imageUrl, role) given
 * a different value (as stored) is refused rather than silently dropped; a
 * system-maintained one (createdAt, lastSeenAt) moves on its own, so a stale
 * echo of it is kept quietly. A blind caller can't resend what is stored, so
 * any value it sends is a change.
 */
function keepSystemColumns(
  write: RecordWrite,
  { schema, columns, existing }: WriteTarget,
  blind: boolean,
  row: Record<string, unknown>,
): void {
  if (write.system || schema.name !== 'users') return
  for (const col of columns) {
    if (!SYSTEM_MANAGED_COLUMNS.has(col.name)) continue
    const current = existing?.data[col.name]
    const sent = Object.hasOwn(write.data, col.name)
    if (
      SYSTEM_ASSIGNED_COLUMNS.has(col.name) &&
      sent &&
      (blind || !sameStoredValue(write.data[col.name], current, col))
    ) {
      refuse('invalid', systemManagedColumnError(col.name, existing !== null))
    }
    if (current !== undefined) row[col.name] = current
    else delete row[col.name]
  }
}

function commitRow(
  ctx: RecordContext,
  { caller, write, target, access }: AuthorizedWrite,
  row: Record<string, unknown>,
): ToolResult {
  const { schema, columns, existing } = target
  const { collection, recordId } = write
  const values = dataToColumnValues(row, columns)
  refuseDuplicate(ctx, write, target, row, values)
  const table = collectionTableName(collection)
  if (existing) updateRow(ctx.sql, table, { recordId, updatedAt: existing.updatedAt }, values)
  else insertRow(ctx.sql, table, { recordId, createdBy: caller.userId }, values)

  // Read back for computed columns and canonical values.
  const record = toRecordResult(recordId, getRecord(ctx.sql, collection, recordId, schema)!)
  publishChange(ctx, {
    collection,
    record,
    changeType: existing ? 'update' : 'create',
    previous: existing ? { recordId, ...existing } : undefined,
  })
  // The saved record goes back only to a caller who may read it.
  const readable =
    !access.permCtx || canRead(schema, caller.role, record, caller.userId, access.permCtx)
  return { success: true, data: readable ? { recordId, record } : { recordId } }
}

/**
 * uniqueOn, checked on the same resolved columns and coerced values as the
 * UNIQUE index, so a duplicate is an answer instead of a SQLite constraint
 * exception. An update doesn't collide with itself.
 */
function refuseDuplicate(
  ctx: RecordContext,
  { collection, recordId }: RecordWrite,
  { schema, columns, existing }: WriteTarget,
  row: Record<string, unknown>,
  values: Record<string, unknown>,
): void {
  if (!schema.uniqueOn || schema.uniqueOn.length === 0) return
  const ids = schema.uniqueOn.map(
    (field) => columns.find((column) => column.name === field)?.id ?? columnId(field),
  )
  const where = ids.map((id) => `"${id}" = ?`).join(' AND ')
  const params = ids.map((id) => values[id] ?? null)
  const sql = `SELECT _row_id FROM "${collectionTableName(collection)}" WHERE ${where}${existing ? ' AND _row_id <> ?' : ''} LIMIT 1`
  if (ctx.sql.exec(sql, ...params, ...(existing ? [recordId] : [])).toArray().length === 0) return
  const fields = schema.uniqueOn.map((field) => `${field}=${row[field] ?? 'null'}`).join(', ')
  refuse('duplicate', `Duplicate: a record with ${fields} already exists in ${collection}`)
}

function updateRow(
  sql: SqlStorage,
  table: string,
  { recordId, updatedAt }: { recordId: string; updatedAt: string },
  values: Record<string, unknown>,
): void {
  const ids = Object.keys(values)
  const assignments = ['_updated_at = ?', ...ids.map((id) => `"${id}" = ?`)].join(', ')
  sql.exec(
    `UPDATE "${table}" SET ${assignments} WHERE _row_id = ?`,
    nextUpdatedAt(updatedAt),
    ...ids.map((id) => values[id]),
    recordId,
  )
}

/**
 * The `updatedAt` for a write: now, or one millisecond past the record's
 * previous `updatedAt` when the clock has not moved past it (two writes in
 * one millisecond, or a clock that is frozen between I/O as in production
 * Workers). Strictly increasing per record, so an `ifUpdatedAt` precondition
 * can never mistake a second write for the version it read.
 */
export function nextUpdatedAt(previous: string | undefined): string {
  const now = Date.now()
  const after = previous === undefined ? Number.NaN : Date.parse(previous)
  return new Date(Number.isFinite(after) && now <= after ? after + 1 : now).toISOString()
}

function insertRow(
  sql: SqlStorage,
  table: string,
  { recordId, createdBy }: { recordId: string; createdBy: string },
  values: Record<string, unknown>,
): void {
  const now = new Date().toISOString()
  const ids = Object.keys(values)
  const names = ['_row_id', '_created_by', '_created_at', '_updated_at', ...ids.map((id) => `"${id}"`)]
  sql.exec(
    `INSERT INTO "${table}" (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
    recordId,
    createdBy,
    now,
    now,
    ...ids.map((id) => values[id]),
  )
}

// ----------------------------------------------------------------------------
// Reads and deletes
// ----------------------------------------------------------------------------

/** Read one record the caller may read. */
export function readRecord(
  ctx: RecordContext,
  caller: RecordCaller,
  collection: string,
  recordId: string,
): ToolResult {
  return settle(() => {
    const { schema } = requireCollection(ctx, collection)
    const existing = requireRecord(ctx, collection, recordId, schema)
    if (
      caller.rbac &&
      schema &&
      !canRead(
        schema,
        caller.role,
        { ...existing, recordId },
        caller.userId,
        ctx.getPermissionContext(),
      )
    ) {
      refuse('denied', `READ DENIED: role=${caller.role}, collection=${collection}`)
    }
    return { success: true, data: { record: toRecordResult(recordId, existing) } }
  })
}

/** Delete one record the caller may delete, and broadcast it. */
export function deleteRecord(
  ctx: RecordContext,
  caller: RecordCaller,
  collection: string,
  recordId: string,
): ToolResult {
  return settle(() => {
    const { schema } = requireCollection(ctx, collection)
    const existing = requireRecord(ctx, collection, recordId, schema)
    if (
      caller.rbac &&
      schema &&
      !canDelete(
        schema,
        caller.role,
        { ...existing, recordId },
        caller.userId,
        ctx.getPermissionContext(),
      )
    ) {
      refuse('denied', `DELETE DENIED: role=${caller.role}, collection=${collection}`)
    }
    removeRow(ctx, collection, toRecordResult(recordId, existing))
    return { success: true, data: { deleted: true } }
  })
}

function removeRow(ctx: RecordContext, collection: string, record: RecordResult): void {
  ctx.sql.exec(
    `DELETE FROM "${collectionTableName(collection)}" WHERE _row_id = ?`,
    record.recordId,
  )
  publishChange(ctx, { collection, record, changeType: 'delete' })
}

function publishChange(ctx: RecordContext, change: Parameters<typeof broadcastChange>[1]) {
  const notify = () => {
    broadcastChange(ctx, change)
    notifyTeamMembershipChange(ctx, change.collection, change.record)
  }
  if (ctx.afterCommit) ctx.afterCommit(notify)
  else notify()
}

/**
 * The one `where` check for filtered reads and deletes. `executeQuery` is
 * lenient (a key that names no column is dropped, and a schema-less system
 * collection ignores `where`), which over-returns a read and truncates a
 * delete. So `where` must be a plain object whose keys are `recordId`,
 * `createdBy` or columns, with primitive values (equality only).
 */
function checkWhere(
  collection: string,
  schema: CollectionSchema | undefined,
  where: unknown,
): Record<string, unknown> {
  const columns = (schema?.columns ?? []).map(resolveColumn)
  const filterable = ['recordId', 'createdBy', ...columns.map((c) => c.name)]
  if (typeof where !== 'object' || where === null || Array.isArray(where)) {
    const got = where === null ? 'null' : Array.isArray(where) ? 'an array' : typeof where
    refuse(
      'invalid',
      `where for "${collection}" must be an object of field=value pairs, not ${got} — filterable fields: ${filterable.join(', ')}`,
    )
  }
  const keys = Object.keys(where)
  if (!schema && keys.length > 0) {
    refuse(
      'invalid',
      `"${collection}" has no schema, so it has no filterable fields — query it without \`where\``,
    )
  }
  const unknown = keys.filter(
    (key) =>
      key !== 'recordId' &&
      key !== 'createdBy' &&
      !queryColumn(columns, key),
  )
  if (unknown.length > 0) {
    refuse(
      'invalid',
      `Unknown field(s) in where for "${collection}": ${unknown.join(', ')} — filterable fields: ${filterable.join(', ')}`,
    )
  }
  const nonPrimitive = Object.entries(where).filter(([, v]) => v !== null && typeof v === 'object')
  if (nonPrimitive.length > 0) {
    refuse(
      'invalid',
      `where values must be primitives (equality only): ${nonPrimitive.map(([k]) => k).join(', ')}`,
    )
  }
  return where as Record<string, unknown>
}

/**
 * `records.query` paging it would otherwise misread: an `orderBy` naming no
 * field (silently the default order), an `orderDir` other than asc/desc, and
 * a `limit` or `offset` that isn't a whole number in range (`limit: 0` read
 * as "no limit").
 */
function checkPage(
  collection: string,
  schema: CollectionSchema | undefined,
  params: Record<string, unknown>,
): void {
  const { orderBy, orderDir, limit, offset } = params
  if (orderBy !== undefined && !orderColumn(schema, orderBy)) {
    const sortable = [
      'createdAt',
      'updatedAt',
      ...(schema?.columns ?? []).map((c) => resolveColumn(c).name),
    ]
    refuse(
      'invalid',
      `Unknown orderBy for "${collection}": ${JSON.stringify(orderBy)} — sortable fields: ${sortable.join(', ')}`,
    )
  }
  if (orderDir !== undefined && orderDir !== 'asc' && orderDir !== 'desc') {
    refuse('invalid', `orderDir must be "asc" or "desc", not ${JSON.stringify(orderDir)}`)
  }
  if (limit !== undefined && !(Number.isInteger(limit) && (limit as number) >= 1)) {
    refuse('invalid', `limit must be a whole number of at least 1, not ${JSON.stringify(limit)}`)
  }
  if (offset !== undefined && !(Number.isInteger(offset) && (offset as number) >= 0)) {
    refuse('invalid', `offset must be a whole number of at least 0, not ${JSON.stringify(offset)}`)
  }
}

/**
 * `records.query`: one page of the records the caller may read. Paged by
 * `offset`; `nextOffset` is set when there is more. No default `limit`: this
 * is also the SDK's general record read (chat history, cron, actions), which
 * must see every row; the assistant's page size is applied upstream
 * (`applyAiToolDefaults`).
 */
export function queryRecords(
  ctx: RecordContext,
  caller: RecordCaller,
  params: Record<string, unknown>,
): ToolResult {
  return settle(() => {
    const collection = params.collection as string
    // An unknown collection is a wrong-room mistake, not an empty table.
    const { schema } = requireCollection(ctx, collection)
    const where =
      params.where === undefined ? undefined : checkWhere(collection, schema, params.where)
    checkPage(collection, schema, params)
    const limit = params.limit as number | undefined
    const offset = (params.offset as number | undefined) ?? 0
    // One record past the page tells a full page from the last one.
    const query = {
      collection,
      where,
      orderBy: params.orderBy as string | undefined,
      orderDir: params.orderDir as 'asc' | 'desc' | undefined,
      limit: limit === undefined ? undefined : limit + 1,
    }
    const scan = { capped: false }
    const records = executeQuery(ctx, query, caller, {
      offset,
      scan,
    })
    const more = limit !== undefined && records.length > limit
    if (more) records.length = limit
    if (scan.capped && records.length === 0) {
      refuse(
        'invalid',
        `Scanned the most rows one call may scan in "${collection}" without reaching a record you can read past offset ${offset}; narrow the query with \`where\``,
      )
    }
    // A capped scan stopped early: the next page continues after what it found.
    const nextOffset = more || scan.capped ? offset + records.length : undefined
    return {
      success: true,
      data: {
        records,
        count: records.length,
        offset,
        ...(nextOffset === undefined ? {} : { nextOffset }),
      },
    }
  })
}

/**
 * Delete every record matching `where`, at most one page (`limit`, default
 * DEFAULT_DELETE_WHERE_LIMIT, at most MAX_DELETE_WHERE_LIMIT): the batch step
 * of a cascading delete, one subrequest per page. Callers repeat it while
 * `deleted` equals the page size. Every matched record is authorized with
 * `canDelete` before any is removed, so a denied row refuses the whole page.
 * `where` must name at least one real field, so this never truncates a
 * collection.
 */
export function deleteWhere(
  ctx: RecordContext,
  caller: RecordCaller,
  { collection, where, limit }: { collection: string; where: unknown; limit?: unknown },
): ToolResult {
  return settle(() => {
    const { schema } = requireCollection(ctx, collection)
    if (!schema) {
      refuse(
        'invalid',
        `records.deleteWhere: collection "${collection}" has no schema, so it has no filterable fields — delete its rows by recordId with records.delete`,
      )
    }
    const filter = checkWhere(collection, schema, where)
    if (Object.keys(filter).length === 0)
      refuse('invalid', 'Missing required param: where (must match at least one field)')
    if (limit !== undefined && !(typeof limit === 'number' && Number.isFinite(limit))) {
      refuse('invalid', 'limit must be a finite number')
    }
    const page = Math.min(
      Math.max(1, Math.floor((limit as number | undefined) ?? DEFAULT_DELETE_WHERE_LIMIT)),
      MAX_DELETE_WHERE_LIMIT,
    )
    // Selection reads storage only: a delete permission must not inherit the
    // role's read permission; each candidate is authorized by canDelete.
    const matched = executeQuery(ctx, { collection, where: filter, limit: page }, { ...caller, rbac: false })
    if (caller.rbac) {
      const permCtx = ctx.getPermissionContext()
      if (
        matched.some((record) => !canDelete(schema, caller.role, record, caller.userId, permCtx))
      ) {
        refuse('denied', `DELETE DENIED: role=${caller.role}, collection=${collection}`)
      }
    }
    for (const record of matched) removeRow(ctx, collection, record)
    return { success: true, data: { deleted: matched.length } }
  })
}
