/**
 * Tools API HTTP handlers for RecordRoom
 *
 * Provides an HTTP interface for agent tool calls (records, schemas, users).
 *
 * Caller identity is supplied via HTTP headers:
 *
 *   X-User-Id:    <userId>     — identifies the caller (required for any
 *                                 tool that touches user-bound data).
 *   X-App-Action: 'true'       — bypass user RBAC because the app's
 *                                 server-side code is already the trust
 *                                 boundary. Used by server actions and
 *                                 cron jobs; unsafe to pass from clients.
 *
 * The userId is looked up in the users collection to derive the caller's
 * role. All operations go through the same RBAC checks as the WebSocket
 * path unless flagged as an app action.
 */

import * as Y from 'yjs'
import type { ToolResult } from '../utils/tools'
import { BUILT_IN_TOOLS } from '../utils/tools'
import type { YjsDocKey } from '../../shared/types'
import { RECORD_NOT_FOUND } from '../../shared/protocol/constants'
import { executeQuery, resolveCollection, type SubscriptionContext } from './subscriptions'
import {
  getRecord,
  putRecord,
  deleteRecord,
  deleteWhere,
  refuseUnknownWhere,
  refuseInvalidPage,
  readRecord,
  type RecordContext,
} from './records'
import { applyRoleChange, getUser, getAllUsers, registerUser, rosterForCaller } from './users'
import {
  getOrCreateYjsDoc,
  unloadYjsDocIfUnused,
  broadcastYjsUpdate,
  getYjsDocKey,
  SYSTEM_COLLECTIONS,
  type YjsContext,
} from './yjs'
import { canRead, canUpdate } from '../schemas/registry'

export interface ToolsApiContext extends SubscriptionContext {
  state: DurableObjectState
  yjsDocs: Map<YjsDocKey, Y.Doc>
  sendBinary: (ws: WebSocket, data: Uint8Array) => void
  ownerUserId?: string
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-User-Id, X-App-Action',
  'Content-Type': 'application/json',
}

/**
 * Handle /tools/ API requests.
 * Called from handleApiRequest when path starts with 'tools/'.
 */
export async function handleToolsRequest(
  ctx: ToolsApiContext,
  request: Request,
  path: string,
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: CORS_HEADERS })
  }

  // GET /tools/list — return all tool schemas
  if (path === 'tools/list') {
    return Response.json({ tools: BUILT_IN_TOOLS }, { headers: CORS_HEADERS })
  }

  // GET /tools/describe/:toolName — return single tool schema
  if (path.startsWith('tools/describe/')) {
    const toolName = path.replace('tools/describe/', '')
    const tool = BUILT_IN_TOOLS.find((t) => t.name === toolName)
    if (!tool) {
      return Response.json(
        { error: `Tool not found: ${toolName}` },
        { status: 404, headers: CORS_HEADERS },
      )
    }
    return Response.json({ tool }, { headers: CORS_HEADERS })
  }

  // POST /tools/execute — execute a tool
  // Path may include a trailing roomId (e.g., tools/execute/{roomId}) from the call script,
  // but the DO doesn't need it since the outer worker already routed to the correct DO.
  if (path.startsWith('tools/execute') && request.method === 'POST') {
    return handleToolExecute(ctx, request)
  }

  return Response.json({ error: 'Not found' }, { status: 404, headers: CORS_HEADERS })
}

/**
 * POST /tools/execute
 *
 * Body:    { tool: string, params: Record<string, unknown> }
 * Headers: X-User-Id (required for identity-bound tools)
 *          X-App-Action: 'true' (optional, bypasses user RBAC)
 */
async function handleToolExecute(ctx: ToolsApiContext, request: Request): Promise<Response> {
  let body: { tool: string; params: Record<string, unknown> }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return Response.json(
      { success: false, error: 'Invalid JSON body' },
      { status: 400, headers: CORS_HEADERS },
    )
  }

  const { tool, params = {} } = body

  if (!tool) {
    return Response.json(
      { success: false, error: 'Missing "tool" in request body' },
      { status: 400, headers: CORS_HEADERS },
    )
  }

  // Caller identity is an HTTP header. Missing header ⇒ anonymous viewer.
  const userId = request.headers.get('x-user-id') ?? ''
  const isAppAction = request.headers.get('x-app-action')?.toLowerCase() === 'true'

  // Look up user role for RBAC. If the caller is the deploy-time owner, grant
  // admin — mirrors the WebSocket path which registers the owner explicitly.
  // The HTTP tools API doesn't go through WebSocket, so the owner may not
  // exist in the users table yet.
  let userRole = 'viewer'
  if (userId && ctx.ownerUserId && userId === ctx.ownerUserId) {
    userRole = 'admin'
  } else if (userId) {
    const user = getUser(ctx.sql, userId, ctx.schemaRegistry)
    if (user) {
      userRole = user.role
    }
  }

  // Yjs tools have a dedicated dispatcher because they need Yjs-specific context.
  if (tool.startsWith('yjs.')) {
    const result = executeYjsTool(ctx, tool, params, userId, userRole)
    const status = result.success ? 200 : result.error?.includes('not found') ? 404 : 400
    return Response.json(result, { status, headers: CORS_HEADERS })
  }

  const recordCtx: RecordContext = {
    sql: ctx.sql,
    schemaRegistry: ctx.schemaRegistry,
    scopeId: ctx.scopeId,
    state: ctx.state,
    getPermissionContext: ctx.getPermissionContext,
    send: ctx.send,
  }

  const result = await executeTool(recordCtx, tool, params, userId, userRole, isAppAction)
  const status = result.success ? 200 : failureStatus(result)
  return Response.json(result, { status, headers: CORS_HEADERS })
}

function failureStatus(result: Extract<ToolResult, { success: false }>): number {
  if (result.code === 'not_found') return 404
  if (result.code === 'conflict') return 409
  return result.error.includes('not found') ? 404 : 400
}

/**
 * Dispatch a tool call to the appropriate handler.
 */
async function executeTool(
  ctx: RecordContext,
  toolName: string,
  params: Record<string, unknown>,
  userId: string,
  userRole: string,
  skipUserRbac: boolean,
): Promise<ToolResult> {
  switch (toolName) {
    // ---- Records ----
    case 'records.query': {
      const collection = params.collection as string
      if (!collection) return { success: false, error: 'Missing required param: collection' }
      // An unknown collection is a wrong-room mistake, not an empty table. The
      // other `records.*` tools inherit this from putRecord/readRecord/
      // deleteRecord; the query path is row-returning, so it asks directly.
      const resolved = resolveCollection(ctx, collection)
      if (!resolved.ok) return { success: false, error: resolved.error }
      // A `where` key that names no field is refused, not dropped: dropped, it
      // returned the whole readable collection as if filtered (the same class
      // `records.deleteWhere` refuses). `refuseUnknownWhere` is the one place
      // that decides what a `where` may be — shape included.
      if (params.where !== undefined) {
        const refusal = refuseUnknownWhere(collection, resolved.schema, params.where)
        if (refusal) return refusal
      }
      // Validated above: a plain object of field=value pairs, or absent.
      const where = params.where as Record<string, unknown> | undefined
      const pageRefusal = refuseInvalidPage(collection, resolved.schema, params)
      if (pageRefusal) return pageRefusal
      const limit = params.limit as number | undefined
      const offset = (params.offset as number | undefined) ?? 0
      // No default `limit` here: this dispatch is the SDK's general record-read
      // path (chat history, cron, app `actions.query`), which must return every
      // row. The assistant's page-size default is applied upstream in the AI
      // tool layer (`applyAiToolDefaults` in `buildTools`).
      // One record past the page answers "is there more?", so a full page and
      // the last page are distinguishable and `nextOffset` is exact.
      const query = {
        collection,
        where,
        orderBy: params.orderBy as string | undefined,
        orderDir: params.orderDir as 'asc' | 'desc' | undefined,
        limit: limit === undefined ? undefined : limit + 1,
      }
      const scan = { capped: false }
      const records = executeQuery(ctx, query, userId, userRole, skipUserRbac, { offset, scan })
      const more = limit !== undefined && records.length > limit
      if (more) records.length = limit
      if (scan.capped && records.length === 0) {
        return {
          success: false,
          error:
            `Scanned the most rows one call may scan in "${collection}" without reaching a record ` +
            `you can read past offset ${offset}; narrow the query with \`where\``,
        }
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
    }

    case 'records.get': {
      const collection = params.collection as string
      const recordId = params.recordId as string
      if (!collection) return { success: false, error: 'Missing required param: collection' }
      if (!recordId) return { success: false, error: 'Missing required param: recordId' }
      return readRecord(ctx, collection, recordId, userId, userRole, skipUserRbac)
    }

    case 'records.create': {
      const collection = params.collection as string
      const data = params.data as Record<string, unknown>
      if (!collection) return { success: false, error: 'Missing required param: collection' }
      if (!data) return { success: false, error: 'Missing required param: data' }
      if (params.ifAbsent !== undefined && typeof params.ifAbsent !== 'boolean') {
        return { success: false, error: 'records.create: ifAbsent must be a boolean' }
      }
      const recordId = (params.recordId as string) || generateId()
      return putRecord(ctx, collection, recordId, data, userId, userRole, skipUserRbac, false, {
        mode: params.ifAbsent === true ? 'create' : 'upsert',
      })
    }

    case 'records.update': {
      const collection = params.collection as string
      const recordId = params.recordId as string
      const data = params.data as Record<string, unknown>
      if (!collection) return { success: false, error: 'Missing required param: collection' }
      if (!recordId) return { success: false, error: 'Missing required param: recordId' }
      if (!data) return { success: false, error: 'Missing required param: data' }
      if (params.ifUpdatedAt !== undefined && typeof params.ifUpdatedAt !== 'string') {
        return {
          success: false,
          error: 'records.update: ifUpdatedAt must be the updatedAt string of a previous read',
        }
      }
      // UPDATE is not upsert: a typo'd or stringified-undefined recordId used
      // to silently author a phantom record and report success while the
      // record the caller watched never changed (v0.27.0 r1 AX AX-7 — five
      // green no-ops in one request). `updateOnly` makes putRecord's own
      // existence read the decision point, so the RBAC posture stays
      // canUpdate's (a read-denied but update-allowed role — the
      // `unclaimed-or-own` claim pattern — can still update) and the record
      // is read once; `records.create` remains the spelling that creates.
      return putRecord(ctx, collection, recordId, data, userId, userRole, skipUserRbac, false, {
        mode: 'update',
        ...(params.ifUpdatedAt === undefined ? {} : { ifUpdatedAt: params.ifUpdatedAt as string }),
      })
    }

    case 'records.delete': {
      const collection = params.collection as string
      const recordId = params.recordId as string
      if (!collection) return { success: false, error: 'Missing required param: collection' }
      if (!recordId) return { success: false, error: 'Missing required param: recordId' }
      return deleteRecord(ctx, collection, recordId, userId, userRole, skipUserRbac)
    }

    // Bounded batch delete — one subrequest per page instead of one per row.
    // Same authorization posture as `records.delete`; `deleteWhere` itself
    // validates `where` (every key must name a real field) and `limit`, so no
    // dispatch path can reach a collection-wide truncation.
    case 'records.deleteWhere': {
      const collection = params.collection as string
      if (!collection) return { success: false, error: 'Missing required param: collection' }
      return deleteWhere(ctx, collection, params.where, params.limit, userId, userRole, skipUserRbac)
    }

    // ---- Users ----
    // Bootstrap or refresh the `users` row for a given userId. Same path
    // the SDK uses on WS connect via registerUser, exposed for server
    // contexts (CLI-only callers, action handlers) where there's no WS
    // connection to trigger the natural registration. System-managed
    // columns (email, name, imageUrl, role) are written through
    // registerUser's privileged path, bypassing the SYSTEM_MANAGED
    // stripping that blocks naive tools.create / tools.update.
    case 'users.register': {
      // Registration writes the role (`isAdmin`) and another user's email
      // and name, so it is gated like users.setRole below: an app action or
      // an admin caller. Tools that enforce a member's permissions
      // (`createActionTools(env, { enforcePermissions: true })`) cannot use it.
      if (!skipUserRbac && userRole !== 'admin') {
        return { success: false, error: 'users.register: admin access required' }
      }
      const targetUserId = (params.userId as string) || userId
      if (!targetUserId) return { success: false, error: 'Missing userId' }
      const name = typeof params.name === 'string' ? params.name : ''
      const email = typeof params.email === 'string' ? params.email : ''
      const imageUrl = typeof params.imageUrl === 'string' ? params.imageUrl : undefined
      const isAdmin = params.isAdmin === true
      const user = await registerUser(
        ctx.sql,
        targetUserId,
        name,
        email,
        imageUrl,
        isAdmin,
        'member',
        ctx.schemaRegistry,
      )
      return { success: true, data: { user } }
    }

    // Change a member's app role from server code. `role` is system-managed,
    // so `records.update('users', …)` refuses it; this is the same write the
    // admin socket's `setRole` makes, gated the same way: an app action (the
    // app's own server code, already the trust boundary) or an admin caller.
    case 'users.setRole': {
      if (!skipUserRbac && userRole !== 'admin') {
        return { success: false, error: 'users.setRole: admin access required' }
      }
      const targetUserId = params.userId
      const role = params.role
      if (typeof targetUserId !== 'string' || !targetUserId) {
        return { success: false, error: 'users.setRole: userId must be a non-empty string' }
      }
      if (typeof role !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/u.test(role)) {
        return {
          success: false,
          error: `users.setRole: role must be a role name such as "viewer", "member" or "admin", not ${JSON.stringify(role)}`,
        }
      }
      if (!applyRoleChange(ctx, targetUserId, role)) {
        return {
          success: false,
          code: 'not_found',
          error: `users.setRole: no users row for "${targetUserId}" — the row is created when they first sign in (or by users.register)`,
        }
      }
      const user = getUser(ctx.sql, targetUserId, ctx.schemaRegistry)
      return { success: true, data: { user } }
    }

    // ---- Schema ----
    case 'schema.list': {
      const schemas = ctx.schemaRegistry.all()
      return {
        success: true,
        data: {
          schemas: schemas.map((s) => ({
            name: s.name,
            columns: s.columns,
            permissions: s.permissions,
            ...(s.ownerField ? { ownerField: s.ownerField } : {}),
            ...(s.collaboratorsField ? { collaboratorsField: s.collaboratorsField } : {}),
            ...(s.teamField ? { teamField: s.teamField } : {}),
          })),
        },
      }
    }

    case 'schema.describe': {
      const collection = params.collection as string
      if (!collection) return { success: false, error: 'Missing required param: collection' }
      const schema = ctx.schemaRegistry.get(collection)
      if (!schema) return { success: false, error: `Schema not found: ${collection}` }
      return { success: true, data: { schema } }
    }

    // ---- Users ----
    case 'user.current': {
      if (!userId) return { success: false, error: 'No userId provided' }
      const user = getUser(ctx.sql, userId, ctx.schemaRegistry)
      if (!user) {
        // A coherent state, not a contradiction: the app owner (and any
        // access-granted caller) is admitted to tools WITHOUT a users row —
        // the row is created by a signed-in app visit. Say so, or this
        // four-word miss lands right after a successful records call and
        // reads as one (2026-08-28 agent-tools AX F6).
        return {
          success: false,
          error:
            'No users row for this identity yet — it is created by signing in to the app in a ' +
            'browser. Tool access does not require one, so other tools keep working.',
        }
      }
      return { success: true, data: { user } }
    }

    // The same roster the socket's `user.list` returns, for the same caller.
    // Reading the users table directly here handed any member every peer's
    // email regardless of the room's users policy, while their own socket
    // roster and `useQuery('users')` obeyed it.
    //
    // An app action (`X-App-Action`) is the app's own server-side code, which
    // is already the trust boundary and reads every other collection RBAC-off;
    // it keeps the full rows.
    case 'user.list': {
      const users = skipUserRbac
        ? getAllUsers(ctx.sql, ctx.schemaRegistry)
        : rosterForCaller(ctx, userId, userRole)
      return { success: true, data: { users } }
    }

    default:
      return { success: false, error: `Unknown tool: ${toolName}` }
  }
}

// ============================================================================
// Yjs Tool Execution
// ============================================================================

/**
 * Check RBAC permission for Yjs doc access.
 * System collections are permissive (same as handleYjsJoin).
 * Returns null if permitted, or an error ToolResult if denied.
 */
function checkYjsPermission(
  ctx: ToolsApiContext,
  collection: string,
  recordId: string,
  userId: string,
  userRole: string,
  action: 'read' | 'write',
): ToolResult | null {
  if (SYSTEM_COLLECTIONS.has(collection)) return null

  const resolution = resolveCollection(ctx, collection)
  if (!resolution.ok) return { success: false, error: resolution.error }
  const schema = resolution.schema
  if (!schema)
    return { success: false, error: `Schema not registered for collection: ${collection}` }

  const record = getRecord(ctx.sql, collection, recordId, schema)
  if (!record) return { success: false, error: `${RECORD_NOT_FOUND}: ${collection}/${recordId}` }

  const recordWithId = { ...record, recordId }
  const permCtx = ctx.getPermissionContext()
  if (action === 'read' && !canRead(schema, userRole, recordWithId, userId, permCtx)) {
    return { success: false, error: 'Permission denied: cannot read this record' }
  }
  if (action === 'write' && !canUpdate(schema, userRole, recordWithId, userId, permCtx)) {
    return { success: false, error: 'Permission denied: cannot update this record' }
  }

  return null
}

/**
 * Build a YjsContext from ToolsApiContext for calling Yjs helpers.
 */
function buildYjsCtx(ctx: ToolsApiContext): YjsContext {
  return {
    sql: ctx.sql,
    state: ctx.state,
    yjsDocs: ctx.yjsDocs,
    schemaRegistry: ctx.schemaRegistry,
    getPermissionContext: ctx.getPermissionContext,
    send: ctx.send,
    sendBinary: ctx.sendBinary,
  }
}

/** Use a cached document for one synchronous operation, then release it if idle. */
function withYjsDoc<T>(ctx: YjsContext, docKey: YjsDocKey, operation: (doc: Y.Doc) => T): T {
  const doc = getOrCreateYjsDoc(ctx, docKey)
  try {
    return operation(doc)
  } finally {
    unloadYjsDocIfUnused(ctx, docKey)
  }
}

/** Execute a Yjs tool (yjs.list, yjs.getText, yjs.setText). */
function executeYjsTool(
  ctx: ToolsApiContext,
  toolName: string,
  params: Record<string, unknown>,
  userId: string,
  userRole: string,
): ToolResult {
  switch (toolName) {
    case 'yjs.list': {
      const rows = ctx.sql
        .exec(`SELECT doc_key, updated_at FROM yjs_docs ORDER BY updated_at DESC`)
        .toArray() as Array<{ doc_key: string; updated_at: string }>

      const docs = rows.map((row) => {
        const firstColon = row.doc_key.indexOf(':')
        const lastColon = row.doc_key.lastIndexOf(':')
        return {
          docKey: row.doc_key,
          collection: row.doc_key.slice(0, firstColon),
          recordId: row.doc_key.slice(firstColon + 1, lastColon),
          fieldName: row.doc_key.slice(lastColon + 1),
          updatedAt: row.updated_at,
        }
      })
      return { success: true, data: { docs, count: docs.length } }
    }

    case 'yjs.getText': {
      const { collection, recordId, fieldName } = params as {
        collection: string
        recordId: string
        fieldName: string
      }
      if (!collection || !recordId || !fieldName) {
        return { success: false, error: 'Missing required params: collection, recordId, fieldName' }
      }

      const permError = checkYjsPermission(ctx, collection, recordId, userId, userRole, 'read')
      if (permError) return permError

      const docKey = getYjsDocKey(collection, recordId, fieldName)
      const yjsCtx = buildYjsCtx(ctx)
      return withYjsDoc(yjsCtx, docKey, (doc) => {
        const ytext = doc.getText(fieldName)
        const text = ytext.toString()

        const sharedTypes: Record<string, string> = {}
        for (const [key, type] of doc.share) {
          if (type instanceof Y.Text) {
            sharedTypes[key || '(default)'] = `Y.Text (${type.length} chars)`
          } else if (type instanceof Y.Map) {
            sharedTypes[key] = `Y.Map (${(type as Y.Map<unknown>).size} entries)`
          } else if (type instanceof Y.Array) {
            sharedTypes[key] = `Y.Array (${(type as Y.Array<unknown>).length} items)`
          }
        }

        return { success: true, data: { docKey, text, sharedTypes } }
      })
    }

    case 'yjs.setText': {
      const { collection, recordId, fieldName, text } = params as {
        collection: string
        recordId: string
        fieldName: string
        text: string
      }
      if (!collection || !recordId || !fieldName) {
        return { success: false, error: 'Missing required params: collection, recordId, fieldName' }
      }
      if (text === undefined || text === null) {
        return { success: false, error: 'Missing required param: text' }
      }

      const permError = checkYjsPermission(ctx, collection, recordId, userId, userRole, 'write')
      if (permError) return permError

      const docKey = getYjsDocKey(collection, recordId, fieldName)
      const yjsCtx = buildYjsCtx(ctx)
      return withYjsDoc(yjsCtx, docKey, (doc) => {
        const ytext = doc.getText(fieldName)
        let capturedUpdate: Uint8Array | null = null
        const updateHandler = (update: Uint8Array) => {
          capturedUpdate = update
        }
        doc.on('update', updateHandler)

        try {
          doc.transact(() => {
            ytext.delete(0, ytext.length)
            ytext.insert(0, text)
          })
        } finally {
          doc.off('update', updateHandler)
        }

        if (capturedUpdate) {
          broadcastYjsUpdate(yjsCtx, docKey, capturedUpdate, null)
        }

        return { success: true, data: { docKey, length: text.length } }
      })
    }

    default:
      return { success: false, error: `Unknown Yjs tool: ${toolName}` }
  }
}

function generateId(): string {
  return `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}
