/**
 * Tools API Types and Definitions
 * 
 * MCP-like interface for agent tool calls.
 * Built-in tools for records, schemas, users, and Yjs documents.
 */

export interface ToolSchema {
  name: string
  description: string
  params: Record<string, {
    type: 'string' | 'number' | 'boolean' | 'object' | 'array'
    description: string
    required?: boolean
    default?: unknown
  }>
  /**
   * The `data` of a successful result (`{ success: true, data }`), written as
   * a TypeScript-like shape. A record is
   * `{ recordId, data, createdBy, createdAt, updatedAt }`.
   */
  returns?: string
}

const RECORD_SHAPE = '{ recordId, data: { ...columns }, createdBy, createdAt, updatedAt }'
const OPERATION_ID = {
  type: 'string',
  description: 'Fresh UUID for each intended write. Reuse only for an identical retry within 24 hours.',
  required: true,
} as const
const WRITE_RESULT = `{ recordId, record?: ${RECORD_SHAPE}, truncated?: true } (truncated: true means the write succeeded but the readback was too large)`

/**
 * Discriminated union so callers don't have to guard on `error` being
 * defined when `success` is false — TS enforces the invariant.
 *
 * `code` names the refusals a caller is expected to branch on, so nobody
 * has to match the prose (see ToolErrorCode).
 */
export type ToolResult =
  | { success: true; data?: unknown }
  | { success: false; error: string; code?: ToolErrorCode; details?: Record<string, unknown> }

/**
 * Why a tool call failed: `unknown_collection` (this room doesn't serve it),
 * `not_found` (no record with that id), `denied` (role, field or owner
 * rules), `invalid` (the request itself), `duplicate` (uniqueOn), `conflict`
 * (a create-only write found the id taken, or an `ifMatch` / `ifUpdatedAt`
 * precondition no longer holds; `details.current` for `ifMatch`), and
 * `refused` (an update by a caller who may not read the record, which gets
 * no reason).
 */
export type ToolErrorCode =
  | 'unknown_collection'
  | 'not_found'
  | 'denied'
  | 'invalid'
  | 'duplicate'
  | 'conflict'
  | 'refused'

/**
 * Page size the assistant defaults to for `records.query` when it omits
 * `limit`. Keeps a model-issued unbounded scan from blowing the tool-result
 * byte cap and gives the model a usable first page; the result's `nextOffset`
 * pages through the rest (each page still subject to the cap; see
 * `DEFAULT_CONTEXT_CONFIG.toolResultCap` / `capToolResultSize`, which trims
 * an oversized page and moves `nextOffset` back to match).
 *
 * Applied by the AI tool layer via `applyAiToolDefaults`, never by the shared
 * tools-api dispatch, so internal record readers (chat history, cron, app
 * `actions.query`) stay unbounded.
 */
export const DEFAULT_QUERY_LIMIT = 50

/**
 * Page size `records.deleteWhere` uses when the caller omits `limit`, and the
 * ceiling it clamps any larger `limit` to.
 *
 * The tool exists so a cascade costs one subrequest per *page* instead of one
 * per row (see `deleteChatCascade`); the ceiling keeps a single call's SQL and
 * delete broadcasts bounded, and callers page by repeating the call until it
 * reports fewer deletions than the page size.
 */
export const DEFAULT_DELETE_WHERE_LIMIT = 100
export const MAX_DELETE_WHERE_LIMIT = 500

/**
 * Fill in assistant-only parameter defaults for a built-in tool call.
 *
 * Applied by the AI tool layer (`buildTools`) before a model-issued tool call
 * is dispatched, so the default only affects calls the assistant makes.
 * `records.query` doubles as the SDK's general record-read primitive (chat
 * history, cron, app `actions.query`); those callers reach the tools dispatch
 * directly and must return every row, so this default must not live in the
 * dispatch itself. Pure and non-mutating.
 */
export function applyAiToolDefaults(
  toolName: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  if (toolName === 'records.query' && params.limit === undefined) {
    return { ...params, limit: DEFAULT_QUERY_LIMIT }
  }
  return params
}

/**
 * What a model is told about a tool: its description and the shape of a
 * successful result, so it can read the result without guessing field names.
 */
export function toolDescriptionForModel(def: Pick<ToolSchema, 'description' | 'returns'>): string {
  return def.returns ? `${def.description} Result data: ${def.returns}` : def.description
}

// Same operation, distinct wire name. An older app or room must reject
// keyed writes before mutation instead of stripping an unfamiliar field.
function withReceipt(tool: ToolSchema, returns: string): ToolSchema[] {
  return [tool, {
    name: tool.name + 'Once',
    description: tool.description + ' Returns a compact receipt. Retry the same operation ID only with identical input within 24 hours. Never fall back to an unkeyed write.',
    params: { ...tool.params, operationId: OPERATION_ID },
    returns,
  }]
}

/**
 * Built-in tool definitions for record, schema, user, and Yjs operations.
 */
export const BUILT_IN_TOOLS: ToolSchema[] = [
  // Record tools (structured collections with RBAC)
  {
    name: 'records.query',
    description:
      'Query records from a collection with optional filtering, ordering, and pagination. ' +
      `Returns at most \`limit\` records (default ${DEFAULT_QUERY_LIMIT}) starting at \`offset\`, ` +
      'plus `nextOffset` when more match: pass it as `offset` with the same filter and order for the next page. ' +
      'A page is capped at ~30KB: an oversized page is truncated to the leading records that fit, flagged with ' +
      '`{ truncated, returned, total }`, and its `nextOffset` continues after the last record returned.',
    params: {
      collection: { type: 'string', description: 'Collection name to query', required: true },
      where: { type: 'object', description: 'Filter object with field=value equality conditions; every key must be recordId, createdBy, or a schema column (an unknown key is refused, not ignored)', required: false },
      orderBy: { type: 'string', description: 'Field to order by: a schema column, "createdAt", or "updatedAt" (default: createdAt; an unknown field is refused)', required: false },
      orderDir: { type: 'string', description: 'Order direction: "asc" or "desc" (default: "desc")', required: false },
      limit: { type: 'number', description: `Maximum number of records to return, at least 1 (default: ${DEFAULT_QUERY_LIMIT}). Oversized pages are still capped at ~30KB and truncated with returned/total flags.`, required: false },
      offset: { type: 'number', description: 'Matching records to skip, in this order (default: 0). Use the previous page\'s nextOffset.', required: false },
    },
    returns: `{ records: Array<${RECORD_SHAPE}>, count, offset, nextOffset? } (to the model, an oversized page also carries truncated, returned, total)`,
  },
  {
    name: 'records.get',
    description: 'Get a single record by ID from a collection',
    params: {
      collection: { type: 'string', description: 'Collection name', required: true },
      recordId: { type: 'string', description: 'Record ID to retrieve', required: true },
    },
    returns: `{ record: ${RECORD_SHAPE} }`,
  },
  ...withReceipt({
    name: 'records.create',
    description:
      'Create a new record in a collection. With a `recordId` and no `ifAbsent`, the given fields are merged into an existing record with that id (upsert).',
    params: {
      collection: { type: 'string', description: 'Collection name', required: true },
      data: { type: 'object', description: 'Record data matching the collection schema', required: true },
      recordId: { type: 'string', description: 'Custom record ID (auto-generated if omitted)', required: false },
      ifAbsent: { type: 'boolean', description: 'Only create: refuse with code "conflict" when a record with this recordId already exists', required: false },
    },
    returns: WRITE_RESULT,
  }, '{ operationId, recordId, updatedAt? }'),
  ...withReceipt({
    name: 'records.update',
    description: 'Update an existing record in a collection',
    params: {
      collection: { type: 'string', description: 'Collection name', required: true },
      recordId: { type: 'string', description: 'Record ID to update', required: true },
      data: { type: 'object', description: 'Fields to update (merged with existing data)', required: true },
      ifMatch: { type: 'object', description: 'Only update when these fields currently hold these values (compare-and-set); otherwise refuse with code "conflict" and the current values', required: false },
      ifUpdatedAt: { type: 'string', description: 'Only update if the record\'s updatedAt still equals this value (from a previous read); otherwise refuse with code "conflict"', required: false },
    },
    returns: WRITE_RESULT,
  }, '{ operationId, recordId, updatedAt? }'),
  ...withReceipt({
    name: 'records.delete',
    description: 'Delete a record from a collection',
    params: {
      collection: { type: 'string', description: 'Collection name', required: true },
      recordId: { type: 'string', description: 'Record ID to delete', required: true },
    },
    returns: '{ deleted: true }',
  }, '{ operationId, recordId, deleted: true }'),
  ...withReceipt({
    name: 'records.deleteWhere',
    description:
      'Delete every record matching a filter, in one bounded batch. ' +
      `Deletes at most \`limit\` records (default ${DEFAULT_DELETE_WHERE_LIMIT}, max ${MAX_DELETE_WHERE_LIMIT}) and returns ` +
      '`{ deleted }`; take another batch until `deleted` is less than the limit. Use a new operation ID per intentional batch when keyed. ' +
      'A non-empty `where` whose every key names a real field (`recordId`, `createdBy`, or a schema column) is required — ' +
      'an unknown key is refused rather than ignored, so this tool never deletes a whole collection. ' +
      'Every matched record goes through the same delete permission check as `records.delete`; ' +
      'if any of them is denied, nothing in the batch is deleted.',
    params: {
      collection: { type: 'string', description: 'Collection name (must have a schema)', required: true },
      where: { type: 'object', description: 'Filter object with field=value equality conditions; every key must be recordId, createdBy, or a schema column', required: true },
      limit: { type: 'number', description: `Maximum number of records to delete in this call (default: ${DEFAULT_DELETE_WHERE_LIMIT}, max: ${MAX_DELETE_WHERE_LIMIT})`, required: false },
    },
    returns: '{ deleted: number }',
  }, '{ operationId, deleted: number }'),
  // Schema tools
  {
    name: 'schema.list',
    description: 'List all registered collection schemas with their fields and permissions',
    params: {},
    returns: '{ schemas: Array<{ name, columns, permissions, ownerField?, collaboratorsField?, teamField? }> }',
  },
  {
    name: 'schema.describe',
    description: 'Get the full schema for a specific collection including field types and role permissions',
    params: {
      collection: { type: 'string', description: 'Collection name to describe', required: true },
    },
    returns: '{ schema }',
  },
  // User tools
  {
    name: 'user.current',
    description: 'Get the current user\'s profile (ID, name, email, role)',
    params: {},
    returns: '{ user: { id, name, email, imageUrl?, role, createdAt, lastSeenAt } }',
  },
  {
    name: 'user.list',
    description:
      'List the users this caller may see, exactly as the room\'s roster does: an admin gets whole rows ' +
      '(including email and any app-defined column) through the users collection\'s read policy; everyone ' +
      'else gets the public identity projection (id, name, imageUrl, role, lastSeenAt) of the roster the ' +
      'users policy allows them — nothing if that policy denies reads, and only their own scope if the ' +
      'schema sets `roster: \'read-policy\'`. A caller with no identity gets an empty list. ' +
      'Called from a server action (X-App-Action), it returns whole rows like the other RBAC-off tools.',
    params: {},
    returns: '{ users: Array<{ id, name, imageUrl?, role, lastSeenAt? } | full row for admins and actions> }',
  },
  // Yjs tools (collaborative document access)
  {
    name: 'yjs.list',
    description: 'List all Yjs documents stored in this room, showing collection, recordId, fieldName, and last update time',
    params: {},
    returns: '{ docs: Array<{ docKey, collection, recordId, fieldName, updatedAt }>, count }',
  },
  {
    name: 'yjs.getText',
    description: 'Read text content from a Yjs document (for fields using useYjsText)',
    params: {
      collection: { type: 'string', description: 'Collection name', required: true },
      recordId: { type: 'string', description: 'Record ID', required: true },
      fieldName: { type: 'string', description: 'Field name (e.g., "content")', required: true },
    },
    returns: '{ docKey, text, sharedTypes }',
  },
  {
    name: 'yjs.setText',
    description: 'Write text content to a Yjs document (replaces existing text, broadcasts to connected clients)',
    params: {
      collection: { type: 'string', description: 'Collection name', required: true },
      recordId: { type: 'string', description: 'Record ID', required: true },
      fieldName: { type: 'string', description: 'Field name (e.g., "content")', required: true },
      text: { type: 'string', description: 'The text content to set', required: true },
    },
    returns: '{ docKey, length }',
  },
]
