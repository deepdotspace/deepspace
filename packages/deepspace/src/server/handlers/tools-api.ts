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
import { commitOnce, WriteReceiptError } from '../rooms/write-receipts'
import { isAnonymousUserId } from '../../shared/protocol/constants'
import type { ToolResult } from '../utils/tools'
import { BUILT_IN_TOOLS } from '../utils/tools'
import type { YjsDocKey } from '../../shared/types'
import { RECORD_NOT_FOUND } from '../../shared/protocol/constants'
import { lookupOwn } from '../../shared/lookup-own'
import { resolveCollection, type SubscriptionContext } from './subscriptions'
import {
  getRecord,
  putRecord,
  deleteRecord,
  deleteWhere,
  queryRecords,
  readRecord,
  type RecordCaller,
} from './records'
import { applyRoleChange, getUser, getAllUsers, registerUser, rosterForCaller } from './users'
import {
  changeYjsDoc,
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
    return toolResponse({ success: false, code: 'invalid', error: 'Invalid JSON body' })
  }
  const { tool, params = {} } = body ?? {}
  if (!tool)
    return toolResponse({
      success: false,
      code: 'invalid',
      error: 'Missing "tool" in request body',
    })
  if (!params || typeof params !== 'object' || Array.isArray(params))
    return toolResponse({ success: false, code: 'invalid', error: 'Expected object params' })
  const keyed = typeof tool === 'string' && tool.endsWith('Once') ? tool.slice(0, -4) : ''
  if (Object.hasOwn(RECORD_WRITES, keyed)) {
    return toolResponse(await keyedWrite(ctx, request, keyed, params))
  }
  const handler = typeof tool === 'string' ? lookupOwn(TOOLS, tool) : undefined
  if (!handler)
    return toolResponse({ success: false, code: 'invalid', error: `Unknown tool: ${tool}` })
  if (Object.hasOwn(params, 'operationId'))
    return toolResponse({ success: false, code: 'invalid', error: 'This tool does not support operationId. Discover the corresponding Once tool.' })
  return toolResponse(await handler(ctx, toolCaller(ctx, request), params))
}

/** Not found answers 404, a failed precondition 409, any other failure 400. */
function toolResponse(result: ToolResult): Response {
  const status = result.success ? 200 : failureStatus(result.code)
  return Response.json(result, { status, headers: CORS_HEADERS })
}

function failureStatus(code: string | undefined): number {
  if (code === 'not_found') return 404
  if (code === 'conflict') return 409
  return 400
}

/**
 * The caller, from headers (the outer worker sets them). No `X-User-Id` is an
 * anonymous viewer. The deploy-time owner is admin even before they have a
 * users row (the WebSocket path registers them; this one doesn't).
 */
function toolCaller(ctx: ToolsApiContext, request: Request): RecordCaller {
  const userId = request.headers.get('x-user-id') ?? ''
  const rbac = request.headers.get('x-app-action')?.toLowerCase() !== 'true'
  if (userId && ctx.ownerUserId && userId === ctx.ownerUserId)
    return { userId, role: 'admin', rbac }
  const role = userId ? (getUser(ctx.sql, userId, ctx.schemaRegistry)?.role ?? 'viewer') : 'viewer'
  return { userId, role, rbac }
}

type ToolParams = Record<string, unknown>
type ToolHandler = (
  ctx: ToolsApiContext,
  caller: RecordCaller,
  params: ToolParams,
) => ToolResult | Promise<ToolResult>

/** The first of `names` the call left out, as a refusal; null when all are there. */
function missing(params: ToolParams, ...names: string[]): ToolResult | null {
  const name = names.find(
    (candidate) =>
      params[candidate] === undefined || params[candidate] === null || params[candidate] === '',
  )
  return name ? { success: false, code: 'invalid', error: `Missing required param: ${name}` } : null
}

const text = (params: ToolParams, name: string) => params[name] as string

const RECORD_WRITES: Record<string, (
  ctx: ToolsApiContext, caller: RecordCaller, params: ToolParams,
) => ToolResult> = {
  'records.create': (ctx, caller, params) =>
    missing(params, 'collection', 'data') ??
    (params.ifAbsent !== undefined && typeof params.ifAbsent !== 'boolean'
      ? { success: false, code: 'invalid', error: 'records.create: ifAbsent must be a boolean' }
      : null) ??
    putRecord(ctx, caller, {
      collection: text(params, 'collection'),
      recordId: text(params, 'recordId') || generateId(),
      data: params.data as Record<string, unknown>,
      mode: params.ifAbsent === true ? 'create' : 'upsert',
    }),

  // An update, never an upsert: a typo'd or stringified-undefined recordId
  // used to create a phantom record and report success. A malformed ifMatch
  // is refused by putRecord, never dropped (that would make it unconditional).
  'records.update': (ctx, caller, params) =>
    missing(params, 'collection', 'recordId', 'data') ??
    (params.ifUpdatedAt !== undefined && typeof params.ifUpdatedAt !== 'string'
      ? {
          success: false,
          code: 'invalid',
          error: 'records.update: ifUpdatedAt must be the updatedAt string of a previous read',
        }
      : null) ??
    putRecord(ctx, caller, {
      collection: text(params, 'collection'),
      recordId: text(params, 'recordId'),
      data: params.data as Record<string, unknown>,
      mode: 'update',
      ifMatch: params.ifMatch as Record<string, unknown> | undefined,
      ifUpdatedAt: params.ifUpdatedAt as string | undefined,
    }),

  'records.delete': (ctx, caller, params) =>
    missing(params, 'collection', 'recordId') ??
    deleteRecord(ctx, caller, text(params, 'collection'), text(params, 'recordId')),

  'records.deleteWhere': (ctx, caller, params) =>
    missing(params, 'collection') ??
    deleteWhere(ctx, caller, {
      collection: text(params, 'collection'),
      where: params.where,
      limit: params.limit,
    }),
}

class RefusedWrite extends Error {
  constructor(readonly result: ToolResult) { super('Record write refused') }
}

/** Keep record bodies and permission-dependent readbacks out of durable receipts. */
async function keyedWrite(
  ctx: ToolsApiContext, request: Request, tool: string, params: ToolParams,
): Promise<ToolResult> {
  const userId = request.headers.get('x-user-id') ?? ''
  const { operationId } = params
  if (!userId || isAnonymousUserId(userId) || typeof operationId !== 'string')
    return { success: false, code: 'invalid', error: 'A signed-in caller and string operationId are required' }
  if (params.recordId !== undefined && typeof params.recordId !== 'string')
    return { success: false, code: 'invalid', error: 'Expected a string recordId' }
  const notifications: Array<() => void> = []
  const deferred = { ...ctx, afterCommit: (notify: () => void) => notifications.push(notify) }
  const action = request.headers.get('x-app-action')?.toLowerCase() === 'true'
  let data
  try {
    data = await commitOnce(ctx.state.storage, {
      userId, operationId, operation: tool, input: { action, params },
    }, ({ params }) => {
      const result = RECORD_WRITES[tool]!(deferred, toolCaller(ctx, request), params)
      if (!result.success) throw new RefusedWrite(result)
      const saved = result.data as {
        recordId?: string; record?: { updatedAt: string }; deleted?: true | number
      }
      const receipt: Record<string, string | number | boolean> = { operationId }
      if (saved.recordId) receipt.recordId = saved.recordId
      if (saved.record) receipt.updatedAt = saved.record.updatedAt
      if (saved.deleted !== undefined) {
        receipt.deleted = saved.deleted
        if (tool === 'records.delete') receipt.recordId = params.recordId as string
      }
      return receipt
    })
  } catch (error) {
    if (error instanceof RefusedWrite) return error.result
    if (error instanceof WriteReceiptError)
      return { success: false, code: error.code, error: error.message }
    throw error
  }
  for (const notify of notifications) notify()
  return { success: true, data }
}

/** Every built-in tool (BUILT_IN_TOOLS describes them), looked up by own key. */
const TOOLS: Record<string, ToolHandler> = {
  'records.query': (ctx, caller, params) =>
    missing(params, 'collection') ?? queryRecords(ctx, caller, params),

  'records.get': (ctx, caller, params) =>
    missing(params, 'collection', 'recordId') ??
    readRecord(ctx, caller, text(params, 'collection'), text(params, 'recordId')),

  ...RECORD_WRITES,

  // Bootstrap or refresh a `users` row through registerUser's privileged path
  // (system-managed columns included), for server callers with no socket.
  // It writes the role (`isAdmin`) and another user's email and name, so it
  // is gated like users.setRole: an app action or an admin caller. Tools that
  // enforce a member's permissions (`enforcePermissions: true`) cannot use it.
  'users.register': async (ctx, caller, params) => {
    if (caller.rbac && caller.role !== 'admin')
      return { success: false, code: 'denied', error: 'users.register: admin access required' }
    const userId = text(params, 'userId') || caller.userId
    if (!userId) return { success: false, code: 'invalid', error: 'Missing userId' }
    const field = (name: string) =>
      typeof params[name] === 'string' ? (params[name] as string) : undefined
    const user = registerUser(
      ctx.sql,
      {
        userId,
        name: field('name') ?? '',
        email: field('email') ?? '',
        imageUrl: field('imageUrl'),
        isAdmin: params.isAdmin === true,
      },
      ctx.schemaRegistry,
    )
    return { success: true, data: { user } }
  },

  // Change a member's app role from server code. `role` is system-managed, so
  // `records.update('users', …)` refuses it; this is the same write the admin
  // socket's `setRole` makes, gated the same way: an app action (the app's own
  // server code, already the trust boundary) or an admin caller.
  'users.setRole': (ctx, caller, params) => {
    if (caller.rbac && caller.role !== 'admin')
      return { success: false, code: 'denied', error: 'users.setRole: admin access required' }
    const { userId, role } = params
    if (typeof userId !== 'string' || !userId)
      return { success: false, code: 'invalid', error: 'users.setRole: userId must be a non-empty string' }
    if (typeof role !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/u.test(role)) {
      return {
        success: false,
        code: 'invalid',
        error: `users.setRole: role must be a role name such as "viewer", "member" or "admin", not ${JSON.stringify(role)}`,
      }
    }
    if (!applyRoleChange(ctx, userId, role)) {
      return {
        success: false,
        code: 'not_found',
        error: `users.setRole: no users row for "${userId}" — the row is created when they first sign in (or by users.register)`,
      }
    }
    return { success: true, data: { user: getUser(ctx.sql, userId, ctx.schemaRegistry) } }
  },

  'schema.list': (ctx) => ({
    success: true,
    data: {
      schemas: ctx.schemaRegistry.all().map((s) => ({
        name: s.name,
        columns: s.columns,
        permissions: s.permissions,
        ...(s.ownerField ? { ownerField: s.ownerField } : {}),
        ...(s.collaboratorsField ? { collaboratorsField: s.collaboratorsField } : {}),
        ...(s.teamField ? { teamField: s.teamField } : {}),
      })),
    },
  }),

  'schema.describe': (ctx, _caller, params) => {
    const refusal = missing(params, 'collection')
    if (refusal) return refusal
    const schema = ctx.schemaRegistry.get(text(params, 'collection'))
    if (!schema)
      return {
        success: false,
        code: 'not_found',
        error: `Schema not found: ${text(params, 'collection')}`,
      }
    return { success: true, data: { schema } }
  },

  'user.current': (ctx, caller) => {
    if (!caller.userId) return { success: false, code: 'invalid', error: 'No userId provided' }
    const user = getUser(ctx.sql, caller.userId, ctx.schemaRegistry)
    // The owner (and any access-granted caller) is admitted without a users
    // row, which a signed-in app visit creates; say so rather than "not found".
    if (!user) {
      return {
        success: false,
        code: 'not_found',
        error:
          'No users row for this identity yet — it is created by signing in to the app in a ' +
          'browser. Tool access does not require one, so other tools keep working.',
      }
    }
    return { success: true, data: { user } }
  },

  // The roster the socket's `user.list` returns, for the same caller, so the
  // room's users policy holds here too. An app action keeps full rows.
  'user.list': (ctx, caller) => ({
    success: true,
    data: {
      users: caller.rbac
        ? rosterForCaller(ctx, caller.userId, caller.role)
        : getAllUsers(ctx.sql, ctx.schemaRegistry),
    },
  }),

  'yjs.list': (ctx) => {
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
  },

  'yjs.getText': (ctx, caller, params) => {
    const refusal =
      missing(params, 'collection', 'recordId', 'fieldName') ??
      yjsFieldAccess(ctx, caller, params, 'read')
    if (refusal) return refusal
    const docKey = getYjsDocKey(
      text(params, 'collection'),
      text(params, 'recordId'),
      text(params, 'fieldName'),
    )
    const yjsCtx = yjsContext(ctx)
    return withYjsDoc(yjsCtx, docKey, (doc) => {
      const sharedTypes: Record<string, string> = {}
      for (const [key, type] of doc.share) {
        if (type instanceof Y.Text)
          sharedTypes[key || '(default)'] = `Y.Text (${type.length} chars)`
        else if (type instanceof Y.Map)
          sharedTypes[key] = `Y.Map (${(type as Y.Map<unknown>).size} entries)`
        else if (type instanceof Y.Array)
          sharedTypes[key] = `Y.Array (${(type as Y.Array<unknown>).length} items)`
      }
      return {
        success: true,
        data: { docKey, text: doc.getText(text(params, 'fieldName')).toString(), sharedTypes },
      }
    })
  },

  'yjs.setText': (ctx, caller, params) => {
    // `text` may be empty (that clears the field), so it is checked apart.
    const refusal =
      missing(params, 'collection', 'recordId', 'fieldName') ??
      (params.text === undefined || params.text === null
        ? { success: false, code: 'invalid', error: 'Missing required param: text' }
        : yjsFieldAccess(ctx, caller, params, 'write'))
    if (refusal) return refusal
    const fieldName = text(params, 'fieldName')
    const value = String(params.text)
    const docKey = getYjsDocKey(text(params, 'collection'), text(params, 'recordId'), fieldName)
    const yjsCtx = yjsContext(ctx)
    return withYjsDoc(yjsCtx, docKey, () => {
      let update: Uint8Array | null
      try {
        update = changeYjsDoc(yjsCtx, docKey, (doc) =>
          doc.transact(() => {
            const field = doc.getText(fieldName)
            field.delete(0, field.length)
            field.insert(0, value)
          }),
        )
      } catch {
        return { success: false, error: `Could not save ${docKey}; nothing was changed.` }
      }
      if (update) broadcastYjsUpdate(yjsCtx, docKey, update, null)
      return { success: true, data: { docKey, length: value.length } }
    })
  },
}

/**
 * Whether the caller may read or write a record's Yjs field. System
 * collections are open, as on the socket (`handleYjsJoin`). Null when allowed.
 */
function yjsFieldAccess(
  ctx: ToolsApiContext,
  caller: RecordCaller,
  params: ToolParams,
  action: 'read' | 'write',
): ToolResult | null {
  const collection = text(params, 'collection')
  const recordId = text(params, 'recordId')
  if (SYSTEM_COLLECTIONS.has(collection)) return null
  const resolution = resolveCollection(ctx, collection)
  if (!resolution.ok) return { success: false, code: resolution.code, error: resolution.error }
  const schema = resolution.schema
  if (!schema)
    return {
      success: false,
      code: 'invalid',
      error: `Schema not registered for collection: ${collection}`,
    }
  const record = getRecord(ctx.sql, collection, recordId, schema)
  if (!record)
    return {
      success: false,
      code: 'not_found',
      error: `${RECORD_NOT_FOUND}: ${collection}/${recordId}`,
    }
  const target = { ...record, recordId }
  const permCtx = ctx.getPermissionContext()
  const allowed =
    action === 'read'
      ? canRead(schema, caller.role, target, caller.userId, permCtx)
      : canUpdate(schema, caller.role, target, caller.userId, permCtx)
  if (allowed) return null
  return {
    success: false,
    code: 'denied',
    error: `Permission denied: cannot ${action === 'read' ? 'read' : 'update'} this record`,
  }
}

function yjsContext(ctx: ToolsApiContext): YjsContext {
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

/** A record id: creation time (so ids sort by age), then random characters. */
function generateId(): string {
  return `${Date.now()}_${crypto.randomUUID().slice(0, 8)}`
}
