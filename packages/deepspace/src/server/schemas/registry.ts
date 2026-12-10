/**
 * Collection Schema Definitions & Validation
 *
 * All collections use typed SQL columns. No document-mode / fields-based storage.
 */

import type {
  CollectionSchema,
  ColumnDefinition,
  ColumnInterpretation,
  PermissionLevel,
  RolePermissions,
} from '../../shared/types'

export type {
  CollectionSchema,
  ColumnDefinition,
  ColumnInterpretation,
  PermissionLevel,
  RolePermissions,
  WritableFieldsByRelationship,
} from '../../shared/types'

// ============================================================================
// Column Definitions
// ============================================================================

export interface ResolvedColumn {
  id: string
  name: string
  storage: 'number' | 'text'
  interpretation: ColumnInterpretation
  expression?: string
  readonly: boolean
  userBound?: boolean
  immutable?: boolean
  required?: boolean
  maxLength?: number
  default?: unknown
  timestampTrigger?: { field: string; value?: unknown }
}

// ============================================================================
// Column Helpers
// ============================================================================

export function collectionTableName(name: string): string {
  return `c_${name.replace(/[^a-zA-Z0-9_]/g, '_')}`
}

export function columnId(name: string): string {
  return `col_${name.toLowerCase().replace(/[^a-z0-9]/g, '_')}`
}

export function resolveColumn(col: ColumnDefinition): ResolvedColumn {
  const interp: ColumnInterpretation =
    typeof col.interpretation === 'string'
      ? ({ kind: col.interpretation } as ColumnInterpretation)
      : col.interpretation
  return {
    id: col.id ?? columnId(col.name),
    name: col.name,
    storage: col.storage,
    interpretation: interp,
    expression: col.expression,
    readonly: !!col.expression,
    userBound: col.userBound,
    immutable: col.immutable,
    required: col.required,
    maxLength: col.maxLength,
    default: col.default,
    timestampTrigger: col.timestampTrigger,
  }
}

export function rowToData(
  row: Record<string, unknown>,
  columns: ResolvedColumn[],
): Record<string, unknown> {
  const data: Record<string, unknown> = {}
  for (const col of columns) {
    if (row[col.id] !== undefined && row[col.id] !== null) {
      data[col.name] = decodeColumnValue(row[col.id], col)
    }
  }
  return data
}

/**
 * Turn one stored column value back into what reads return — the inverse of
 * `coerceValue` for the encodings it applies to JavaScript values.
 *
 * A boolean is stored as the 1/0 (or `'true'`/`'false'` on a text column)
 * `coerceValue` wrote, and reads return the `true`/`false` the schema
 * declares, so `enabled === true` holds and `{row.pinned && <Icon />}`
 * never renders a stray `0`. A stored value that is not
 * one of those encodings (a free-form string `coerceValue` could not parse)
 * is returned unchanged.
 */
function decodeColumnValue(value: unknown, col: ResolvedColumn): unknown {
  if (col.interpretation.kind === 'json' && typeof value === 'string') {
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }
  if (col.interpretation.kind === 'boolean') {
    if (value === 1 || value === 'true') return true
    if (value === 0 || value === 'false') return false
  }
  return value
}

/**
 * Whether a stored record value satisfies one `where` equality, compared in
 * stored form — the same comparison the SQL query makes after
 * `coerceValue` encodes the filter value. So `where: { done: true }` and the
 * legacy `where: { done: 1 }` select the same rows on the initial query and
 * on live updates. A `null` filter keeps plain equality, as SQL's `= NULL`
 * matches nothing.
 */
export function matchesWhereValue(
  stored: unknown,
  wanted: unknown,
  col: ResolvedColumn | undefined,
): boolean {
  if (!col || wanted === null || wanted === undefined) return stored === wanted
  return (
    coerceValue(stored, col.storage, col.interpretation) ===
    coerceValue(wanted, col.storage, col.interpretation)
  )
}

/**
 * Whether writing `next` over `current` leaves the column unchanged — the
 * values are compared as they would be stored. Reads decode a boolean to
 * `true`/`false`, but code written while they returned 1/0 still sends
 * those; both spellings store the same byte, so neither is a change for
 * `writableFields`, `immutable`, a `timestampTrigger` or an `ifMatch`. JSON
 * values match regardless of key order. Without a column (a key the schema
 * does not define) it is plain equality.
 */
export function sameStoredValue(
  next: unknown,
  current: unknown,
  col: ResolvedColumn | undefined,
): boolean {
  if (next === current) return true
  if (!col) return false
  return storedForm(next, col) === storedForm(current, col)
}

function storedForm(value: unknown, col: ResolvedColumn): unknown {
  const stored = coerceValue(value, col.storage, col.interpretation)
  if (col.interpretation.kind !== 'json' || typeof stored !== 'string') return stored
  try {
    return canonicalJson(JSON.parse(stored))
  } catch {
    return stored
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .map(
        (key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
      )
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

export function dataToColumnValues(
  data: Record<string, unknown>,
  columns: ResolvedColumn[],
): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  for (const col of columns) {
    if (col.expression || col.readonly) continue
    // Record mutations use public schema names only. Accepting physical column
    // ids here lets a second key bypass name-based RBAC/userBound checks.
    const val = data[col.name]
    if (val !== undefined) {
      values[col.id] = coerceValue(val, col.storage, col.interpretation)
    }
  }
  return values
}

export function coerceValue(
  value: unknown,
  storage: 'number' | 'text',
  interpretation: ColumnInterpretation,
): unknown {
  if (value === null || value === undefined) return null
  // An empty string is a value on a text column, not an absence (folding it
  // into NULL lost a field written as `''` and a `column.default = ''`). A
  // `number` column has nothing to store for it, so there it is NULL.
  if (value === '') return storage === 'text' ? '' : null
  return storage === 'text' ? coerceText(value, interpretation) : coerceNumber(value, interpretation)
}

function coerceText(value: unknown, interpretation: ColumnInterpretation): unknown {
  if (typeof value === 'string') return value
  if (interpretation.kind !== 'json') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return null
  }
}

/**
 * A number column's value. Strings are read per interpretation (a boolean
 * word, a percentage, a currency amount, a date); one that doesn't parse is
 * stored as given, so nothing the caller sent is silently lost.
 */
function coerceNumber(value: unknown, interpretation: ColumnInterpretation): unknown {
  if (typeof value === 'number') return isFinite(value) ? value : null
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value !== 'string') return String(value)
  const text = value.trim()
  const parse = Object.hasOwn(NUMBER_PARSERS, interpretation.kind) ? NUMBER_PARSERS[interpretation.kind] : undefined
  return parse?.(text) ?? parseLooseNumber(text) ?? text
}

const BOOLEAN_WORDS: Record<string, 0 | 1> = { true: 1, '1': 1, yes: 1, false: 0, '0': 0, no: 0 }

/** Per-interpretation readings of a string; undefined falls through to a plain number, then the string itself. */
const NUMBER_PARSERS: Partial<Record<ColumnInterpretation['kind'], (text: string) => unknown>> = {
  boolean: (text) => (Object.hasOwn(BOOLEAN_WORDS, text.toLowerCase()) ? BOOLEAN_WORDS[text.toLowerCase()] : text),
  percent: (text) => {
    const match = /^(-?\d+(?:\.\d+)?)\s*%$/.exec(text)
    return match ? parseFloat(match[1]) / 100 : undefined
  },
  currency: (text) => {
    const amount = parseFloat(text.replace(/[^0-9.-]/g, ''))
    return isNaN(amount) ? text : amount
  },
  date: parseDateSeconds,
  datetime: parseDateSeconds,
}

function parseDateSeconds(text: string): unknown {
  const date = new Date(text)
  return isNaN(date.getTime()) ? text : epochSeconds(date)
}

function parseLooseNumber(text: string): number | undefined {
  const n = parseFloat(text.replace(/[$€£¥,\s]/g, ''))
  return !isNaN(n) && isFinite(n) ? n : undefined
}

/** Canonical numeric representation for date/datetime storage and triggers. */
export function epochSeconds(date: Date = new Date()): number {
  return Math.floor(date.getTime() / 1000)
}

export function buildTableSelect(collectionName: string, columns: ResolvedColumn[]): string {
  const tbl = collectionTableName(collectionName)
  const parts: string[] = ['_row_id', '_created_by', '_created_at', '_updated_at']
  for (const col of columns) {
    if (col.expression) {
      parts.push(`(${col.expression}) AS "${col.id}"`)
    } else {
      parts.push(`"${col.id}"`)
    }
  }
  return `SELECT ${parts.join(', ')} FROM "${tbl}"`
}

export interface User {
  id: string
  email: string
  name: string
  imageUrl?: string
  role: string
  createdAt: string
  lastSeenAt: string
}

export interface StoredRecord {
  collection: string
  recordId: string
  data: Record<string, unknown>
  createdBy: string
  createdAt: string
  updatedAt: string
}

// ============================================================================
// Permission Checking
// ============================================================================

export interface PermissionContext {
  isTeamMember: (teamId: string, userId: string) => boolean
}

export const noopPermissionContext: PermissionContext = {
  isTeamMember: () => false,
}

export function getRolePermissions(schema: CollectionSchema, role: string): RolePermissions {
  if (schema.permissions[role]) return schema.permissions[role]
  if (schema.permissions['*']) return schema.permissions['*']
  return { read: false, create: false, update: false, delete: false }
}

export function isOwner(
  schema: CollectionSchema,
  record: { data: Record<string, unknown>; createdBy: string },
  userId: string,
): boolean {
  // An empty id is a caller with no identity (an HTTP request without one),
  // so it owns nothing, including records other identity-less callers wrote.
  if (!userId) return false
  if (schema.ownerField) return record.data[schema.ownerField] === userId
  return record.createdBy === userId
}

function isCollaborator(
  schema: CollectionSchema,
  record: { data: Record<string, unknown> },
  userId: string,
): boolean {
  if (!schema.collaboratorsField || !userId) return false
  const collab = record.data[schema.collaboratorsField]
  if (typeof collab === 'string') {
    try {
      return (JSON.parse(collab) as string[]).includes(userId)
    } catch {
      return false
    }
  }
  if (Array.isArray(collab)) return collab.includes(userId)
  return false
}

function passesVisibilityCheck(
  schema: CollectionSchema,
  record: { data: Record<string, unknown> },
): boolean {
  if (!schema.visibilityField) return false
  if (typeof schema.visibilityField === 'string') {
    return record.data[schema.visibilityField] === 'public'
  }
  return record.data[schema.visibilityField.field] === schema.visibilityField.value
}

type RecordForPermission = { data: Record<string, unknown>; createdBy: string; recordId?: string }
type Grant = (schema: CollectionSchema, record: RecordForPermission, userId: string, ctx: PermissionContext) => boolean

const owns: Grant = (schema, record, userId) => isOwner(schema, record, userId)
const collaborates: Grant = (schema, record, userId) => isCollaborator(schema, record, userId)
const isVisible: Grant = (schema, record) => passesVisibilityCheck(schema, record)
const inTeam: Grant = (schema, record, userId, ctx) => {
  const teamId = schema.teamField ? record.data[schema.teamField] : undefined
  return Boolean(userId) && typeof teamId === 'string' && ctx.isTeamMember(teamId, userId)
}
const unclaimed: Grant = (schema, record) => Boolean(schema.ownerField) && !record.data[schema.ownerField!]
const anyOf =
  (...grants: Grant[]): Grant =>
  (...args) =>
    grants.some((grant) => grant(...args))

/** Who each permission level admits, beyond plain `true` and `false`. */
const LEVEL_GRANTS: Record<Exclude<PermissionLevel, boolean>, Grant> = {
  own: owns,
  'unclaimed-or-own': anyOf(unclaimed, owns),
  collaborator: anyOf(owns, collaborates),
  team: anyOf(owns, collaborates, inTeam),
  access: anyOf(owns, collaborates, inTeam),
  published: anyOf(owns, isVisible),
  shared: anyOf(owns, collaborates, isVisible),
}

function checkPermissionLevel(
  level: PermissionLevel,
  schema: CollectionSchema,
  record: RecordForPermission,
  userId: string,
  ctx: PermissionContext = noopPermissionContext,
): boolean {
  if (typeof level === 'boolean') return level
  const grant = Object.hasOwn(LEVEL_GRANTS, level) ? LEVEL_GRANTS[level] : undefined
  return grant ? grant(schema, record, userId, ctx) : false
}

export function canRead(
  schema: CollectionSchema,
  role: string,
  record: { data: Record<string, unknown>; createdBy: string; recordId?: string },
  userId: string,
  ctx: PermissionContext = noopPermissionContext,
): boolean {
  return checkPermissionLevel(getRolePermissions(schema, role).read, schema, record, userId, ctx)
}

export function canCreate(schema: CollectionSchema, role: string): boolean {
  return getRolePermissions(schema, role).create === true
}

export function canUpdate(
  schema: CollectionSchema,
  role: string,
  record: { data: Record<string, unknown>; createdBy: string; recordId?: string },
  userId: string,
  ctx: PermissionContext = noopPermissionContext,
): boolean {
  return checkPermissionLevel(getRolePermissions(schema, role).update, schema, record, userId, ctx)
}

export function canDelete(
  schema: CollectionSchema,
  role: string,
  record: { data: Record<string, unknown>; createdBy: string; recordId?: string },
  userId: string,
  ctx: PermissionContext = noopPermissionContext,
): boolean {
  return checkPermissionLevel(getRolePermissions(schema, role).delete, schema, record, userId, ctx)
}

/**
 * Who writes a change, for `checkFieldPermissions`: the record it changes
 * decides the writer's relationship (relationship-keyed `writableFields`),
 * and a value resent as stored is not a modification, except for a `blind`
 * writer, who may update the record but not read it: whether a guess matched
 * the stored value must not decide the answer.
 */
export interface FieldWriter {
  /** The stored record an update changes; absent for a create. */
  existing?: { data: Record<string, unknown>; createdBy: string }
  userId?: string
  blind?: boolean
}

/**
 * Check if a caller-supplied field write violates writableFields restrictions.
 */
export function checkFieldPermissions(
  schema: CollectionSchema,
  role: string,
  newData: Record<string, unknown>,
  { existing, userId = '', blind = false }: FieldWriter = {},
): string | null {
  const perms = getRolePermissions(schema, role)
  if (!perms.writableFields) return null // no restrictions

  const existingData = blind ? undefined : existing?.data
  const columns = existingData ? (schema.columns ?? []).map(resolveColumn) : []
  let allowedFields: Set<string>
  let as = ''
  if (Array.isArray(perms.writableFields)) {
    allowedFields = new Set(perms.writableFields)
  } else {
    // A create has no record yet: its writer is about to own it.
    const relationship = !existing
      ? 'own'
      : isOwner(schema, existing, userId)
        ? 'own'
        : isCollaborator(schema, existing, userId)
          ? 'collaborator'
          : 'other'
    allowedFields = new Set(perms.writableFields[relationship] ?? [])
    as = ` as ${RELATIONSHIP_LABEL[relationship]}`
  }
  for (const key of Object.keys(newData)) {
    if (
      existingData &&
      sameStoredValue(newData[key], existingData[key], columns.find((c) => c.name === key))
    )
      continue
    if (!allowedFields.has(key)) {
      return `Role '${role}' cannot modify field '${key}'${as}`
    }
  }
  return null
}

const RELATIONSHIP_LABEL = {
  own: 'the owner',
  collaborator: 'a collaborator',
  other: 'neither owner nor collaborator',
} as const

/**
 * `unclaimed-or-own` lets a client claim an empty owner field, but never lets
 * them choose another user's id. Check the post-write record so the invariant
 * covers both creation and updates while still allowing an owner to unclaim.
 */
export function checkUnclaimedOwnerTransition(
  schema: CollectionSchema,
  role: string,
  nextData: Record<string, unknown>,
  userId: string,
): string | null {
  const permissions = getRolePermissions(schema, role)
  if (permissions.update !== 'unclaimed-or-own' || !schema.ownerField) return null

  const nextOwner = nextData[schema.ownerField]
  if (nextOwner === undefined || nextOwner === null || nextOwner === '' || nextOwner === userId) {
    return null
  }

  return `Role '${role}' can set '${schema.ownerField}' only to their own user id or leave it unclaimed`
}

// ============================================================================
// System-Managed Columns (users collection)
// ============================================================================

/**
 * Columns the system *assigns* — from the identity provider at registration,
 * or from an admin action. A caller who sends one of these has chosen a value
 * and means it, so a record write that would change one is refused loudly
 * rather than silently dropped.
 */
export const SYSTEM_ASSIGNED_COLUMNS = new Set(['email', 'name', 'imageUrl', 'role'])

/**
 * Columns the system *maintains* on its own schedule, without telling anyone.
 * `registerUser` bumps `lastSeenAt` on every WS connect and `handleUserUpdate`
 * rewrites it on every 60s presence heartbeat; neither broadcasts, so every
 * client's copy goes stale silently and there is no heal path short of a
 * refetch. Read-modify-write echo (`put(id, { ...rec.data, field })`) is the
 * SDK's own house style, so refusing these would refuse writes over a value the
 * caller never chose and cannot keep current. They are preserved silently.
 */
export const SYSTEM_MAINTAINED_COLUMNS = new Set(['createdAt', 'lastSeenAt'])

/** Every `users` column owned by the system rather than by record writes. */
export const SYSTEM_MANAGED_COLUMNS = new Set([
  ...SYSTEM_ASSIGNED_COLUMNS,
  ...SYSTEM_MAINTAINED_COLUMNS,
])

/** Standard user columns. Apps spread these into their users schema. */
export const USERS_COLUMNS: ColumnDefinition[] = [
  { name: 'email', storage: 'text', interpretation: 'plain' },
  { name: 'name', storage: 'text', interpretation: 'plain' },
  { name: 'imageUrl', storage: 'text', interpretation: 'plain' },
  { name: 'role', storage: 'text', interpretation: 'plain' },
  { name: 'createdAt', storage: 'text', interpretation: { kind: 'datetime' } },
  { name: 'lastSeenAt', storage: 'text', interpretation: { kind: 'datetime' } },
]

export const BASE_USERS_SCHEMA: CollectionSchema = {
  name: 'users',
  columns: [...USERS_COLUMNS],
  permissions: {
    '*': { read: 'own', create: false, update: false, delete: false },
    admin: { read: true, create: false, update: true, delete: true },
  },
}

// ============================================================================
// Schema Registry
// ============================================================================

/**
 * Lint a CollectionSchema for declarations that look like they should
 * enforce something but don't, due to interactions between top-level
 * fields (visibilityField, ownerField) and per-role permission levels.
 *
 * The SDK has historically silently accepted schemas that imply more
 * enforcement than they actually deliver — e.g., `visibilityField` set
 * but every role's `read: true` means "anyone can read everything"
 * regardless of `visibility`. Warn loudly at registration so app
 * authors notice before shipping a privacy bug.
 *
 * Returns an array of warning messages. Empty = clean.
 */
export function lintSchema(schema: CollectionSchema): string[] {
  const warnings: string[] = []
  const VISIBILITY_AWARE: ReadonlyArray<PermissionLevel> = ['published', 'shared']

  // Roles that grant unconditional read despite visibilityField being declared.
  if (schema.visibilityField) {
    const offendingRoles = Object.entries(schema.permissions)
      .filter(([, perms]) => perms.read === true)
      .map(([role]) => role)
    if (offendingRoles.length > 0) {
      const usesAware = Object.values(schema.permissions).some(
        (p) => typeof p.read === 'string' && VISIBILITY_AWARE.includes(p.read as PermissionLevel),
      )
      if (!usesAware) {
        warnings.push(
          `[${schema.name}] visibilityField is declared but no role uses read: 'published' or 'shared'. ` +
            `Roles with read: true (${offendingRoles.join(', ')}) will see every row regardless of visibility. ` +
            `Change those to read: 'published' (owner OR public) or 'shared' (owner OR collaborator OR public) ` +
            `to actually enforce the filter, or remove visibilityField if you don't intend to gate reads by it.`,
        )
      }
    }
  }

  // An ordinary client role that can create rows must not be able to claim
  // someone else's ownership. Server-written collections legitimately carry
  // a recipient/subject id instead: their non-privileged roles all have
  // create:false, while owner/admin writes are already fully trusted.
  if (schema.ownerField) {
    const col = schema.columns.find((c) => c.name === schema.ownerField)
    const spoofableRoles = Object.entries(schema.permissions)
      .filter(
        ([role, permissions]) =>
          role !== 'owner' &&
          role !== 'admin' &&
          permissions.create === true &&
          permissions.update !== 'unclaimed-or-own',
      )
      .map(([role]) => role)
    if (col && !col.userBound && spoofableRoles.length > 0) {
      warnings.push(
        `[${schema.name}] ownerField is '${schema.ownerField}' but that column is not marked userBound: true. ` +
          `Client role(s) ${spoofableRoles.join(', ')} can create a row with someone else's id in this field, bypassing 'own' permission checks. ` +
          `Add userBound: true (and ideally immutable: true) to the column.`,
      )
    }
  }

  // userBound columns that aren't text storage — userBound sets the
  // field to the caller's userId (a string), so non-text storage is a
  // schema mistake that will surface as a coercion error at write time.
  for (const col of schema.columns) {
    if (col.userBound && col.storage !== 'text') {
      warnings.push(
        `[${schema.name}] column '${col.name}' is userBound but storage is '${col.storage}'. ` +
          `userBound stamps the user id (a string); use storage: 'text'.`,
      )
    }
  }

  return warnings
}

/**
 * Lint a whole schema set: every per-schema warning, plus the rules that
 * need to see the set. The `'team'` permission level resolves membership from
 * a `team_members` collection (`teamId`, `userId`, `status`); without one it
 * denies everything, silently — a mistake that presents as a sync bug, not
 * as a schema error, so name it here.
 */
export function lintSchemas(schemas: CollectionSchema[]): string[] {
  return [...schemas.flatMap((schema) => lintSchema(schema)), ...lintSchemaSet(schemas)]
}

/** The rules that need to see the whole schema set (per-schema rules live in
 *  `lintSchema`; `lintSchemas` composes both). */
export function lintSchemaSet(schemas: CollectionSchema[]): string[] {
  const warnings: string[] = []
  if (!schemas.some((schema) => schema.name === 'team_members')) {
    for (const schema of schemas) {
      const teamRoles = Object.entries(schema.permissions)
        .filter(([, p]) => [p.read, p.update, p.delete].includes('team'))
        .map(([role]) => role)
      if (teamRoles.length > 0) {
        warnings.push(
          `[${schema.name}] role(s) ${teamRoles.join(', ')} use the 'team' permission level, but no ` +
            `'team_members' collection is registered. 'team' resolves membership from team_members ` +
            `(teamId, userId, status), so without it those roles are denied everything — silently. ` +
            `Register a team_members schema or use another level.`,
        )
      }
    }
  }
  return warnings
}

export class SchemaRegistry {
  private trusted: Map<string, CollectionSchema> = new Map()

  constructor(schemas: CollectionSchema[] = []) {
    // registerTrusted runs the per-schema lint; only the set-level rules are
    // this loop's to add.
    for (const w of lintSchemaSet(schemas)) console.warn(`[schema-lint] ${w}`)
    for (const schema of schemas) this.registerTrusted(schema)
  }

  registerTrusted(schema: CollectionSchema): void {
    for (const w of lintSchema(schema)) {
      console.warn(`[schema-lint] ${w}`)
    }
    this.trusted.set(schema.name, schema)
  }

  get(name: string): CollectionSchema | undefined {
    return this.trusted.get(name)
  }

  has(name: string): boolean {
    return this.trusted.has(name)
  }

  all(): CollectionSchema[] {
    return Array.from(this.trusted.values())
  }

  names(): string[] {
    return Array.from(this.trusted.keys())
  }
}
