/**
 * Yjs collaborative editing handlers for RecordRoom
 */

import * as Y from 'yjs'
import { resolveCollection } from './subscriptions'
import { loggableError } from '../../shared/log-events'
import type { ConnectionAttachment } from '../../shared/protocol/types'
import type {
  YjsDocKey,
  YjsJoinPayload,
  YjsLeavePayload,
  YjsSubscription,
} from '../../shared/types'
import {
  MSG_YJS_SYNC,
  MSG_YJS_AWARENESS,
  MSG,
  RECORD_NOT_FOUND,
} from '../../shared/protocol/constants'
import {
  MSG_SYNC_STEP1,
  MSG_SYNC_STEP2,
  MSG_SYNC_UPDATE,
  createEncoder,
  createDecoder,
  toUint8Array,
  writeVarUint,
  writeVarUint8Array,
  readVarUint,
  readVarUint8Array,
} from '../../shared/protocol/yjs'
import {
  type CollectionSchema,
  type PermissionContext,
  SchemaRegistry,
  canRead,
  canUpdate,
  collectionTableName,
} from '../schemas/registry'
import { getRecord } from './records'

/** Parse a Yjs doc key (collection:recordId:fieldName). recordId may contain colons. */
function parseYjsDocKey(
  docKey: YjsDocKey,
): { collection: string; recordId: string; fieldName: string } | null {
  const firstColon = docKey.indexOf(':')
  const lastColon = docKey.lastIndexOf(':')
  if (firstColon === -1 || lastColon === -1 || firstColon === lastColon) return null
  return {
    collection: docKey.slice(0, firstColon),
    recordId: docKey.slice(firstColon + 1, lastColon),
    fieldName: docKey.slice(lastColon + 1),
  }
}

function hasYjsSubscription(attachment: ConnectionAttachment, target: YjsSubscription): boolean {
  return attachment.yjsSubscriptions.some(
    (subscription) =>
      subscription.collection === target.collection &&
      subscription.recordId === target.recordId &&
      subscription.fieldName === target.fieldName,
  )
}

// ============================================================================
// System Collections (permissive, no schema required)
// ============================================================================

/** Collections that bypass schema checks (permissive access) */
export const SYSTEM_COLLECTIONS = new Set(['canvas-settings'])

/**
 * Schemas for system collections.
 * These have empty columns arrays — they only use system columns
 * (_row_id, _created_by, _created_at, _updated_at).
 * Yjs data is stored in the yjs_docs table, not in the record itself.
 */
export const SYSTEM_COLLECTION_SCHEMAS: CollectionSchema[] = [
  {
    name: 'canvas-settings',
    columns: [],
    permissions: {
      '*': { read: true, create: true, update: true, delete: true },
    },
  },
]

export interface YjsContext {
  sql: SqlStorage
  state: DurableObjectState
  yjsDocs: Map<YjsDocKey, Y.Doc>
  schemaRegistry: SchemaRegistry
  getPermissionContext(): PermissionContext
  send(ws: WebSocket, message: { type: string; payload: unknown }): void
  sendBinary(ws: WebSocket, data: Uint8Array): void
}

/**
 * Create a Yjs doc key from collection, recordId, and fieldName
 */
export function getYjsDocKey(collection: string, recordId: string, fieldName: string): YjsDocKey {
  return `${collection}:${recordId}:${fieldName}`
}

/**
 * Get or create a Y.Doc for a record field.
 * Loads from database if exists, creates new if not.
 *
 * For reading. Changes made directly on the returned doc are not saved (it
 * has no `update` listener); change a field document with `changeYjsDoc`.
 */
export function getOrCreateYjsDoc(ctx: YjsContext, docKey: YjsDocKey): Y.Doc {
  // Return cached doc if available
  let doc = ctx.yjsDocs.get(docKey)
  if (doc) return doc

  // Create new doc
  doc = new Y.Doc()

  // Try to load from database
  const row = ctx.sql.exec(`SELECT state FROM yjs_docs WHERE doc_key = ?`, docKey).toArray()[0] as
    | { state: ArrayBuffer }
    | undefined

  if (row?.state) {
    try {
      Y.applyUpdate(doc, new Uint8Array(row.state))
    } catch (e) {
      console.error(`Failed to load Yjs doc ${docKey}: ${loggableError(e)}`)
    }
  }

  ctx.yjsDocs.set(docKey, doc)
  return doc
}

/**
 * The one way to change a field document: runs `change` on it, stores the
 * result, and returns the update it made for the caller to relay (null when
 * nothing changed). Saving happens here, never in a Yjs `update` listener: a
 * listener that throws leaves Yjs unable to emit updates for that document
 * again. When the save fails the in-memory copy is dropped (the next access
 * reloads what storage holds) and this throws, so nothing unsaved is relayed
 * or reported saved.
 */
export function changeYjsDoc(
  ctx: YjsContext,
  docKey: YjsDocKey,
  change: (doc: Y.Doc) => void,
): Uint8Array | null {
  const doc = getOrCreateYjsDoc(ctx, docKey)
  const updates: Uint8Array[] = []
  const collect = (update: Uint8Array) => updates.push(update)
  doc.on('update', collect)
  try {
    change(doc)
  } finally {
    doc.off('update', collect)
  }
  if (updates.length === 0) return null
  try {
    saveYjsDoc(ctx.sql, docKey, doc)
  } catch (error) {
    console.error(`Failed to save Yjs doc ${docKey}: ${loggableError(error)}`)
    ctx.yjsDocs.delete(docKey)
    doc.destroy()
    throw error
  }
  return updates.length === 1 ? updates[0] : Y.mergeUpdates(updates)
}

/** Destroy and evict a document once no live connection subscribes to it. */
export function unloadYjsDocIfUnused(
  ctx: YjsContext,
  docKey: YjsDocKey,
  excludeWs: WebSocket | null = null,
): boolean {
  const target = parseYjsDocKey(docKey)
  if (!target) return false

  for (const ws of ctx.state.getWebSockets()) {
    if (ws === excludeWs) continue
    const attachment = ws.deserializeAttachment() as ConnectionAttachment | null
    if (attachment && hasYjsSubscription(attachment, target)) return false
  }

  const doc = ctx.yjsDocs.get(docKey)
  if (!doc) return false

  ctx.yjsDocs.delete(docKey)
  doc.destroy()
  return true
}

/**
 * Save Yjs doc state to database.
 */
export function saveYjsDoc(sql: SqlStorage, docKey: YjsDocKey, doc: Y.Doc): void {
  const state = Y.encodeStateAsUpdate(doc)
  const now = new Date().toISOString()
  sql.exec(
    `INSERT INTO yjs_docs (doc_key, state, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(doc_key) DO UPDATE SET state = ?, updated_at = ?`,
    docKey,
    state,
    now,
    state,
    now,
  )
}

/**
 * Handle request to join Yjs sync for a record field.
 * System collections (see SYSTEM_COLLECTIONS) are permissive; others require schema.
 */
export function handleYjsJoin(
  ctx: YjsContext,
  ws: WebSocket,
  attachment: ConnectionAttachment,
  payload: YjsJoinPayload,
): void {
  const { collection, recordId, fieldName } = payload
  const isSystem = SYSTEM_COLLECTIONS.has(collection)

  const schema = ctx.schemaRegistry.get(collection)
  let record = getRecord(ctx.sql, collection, recordId, schema)
  let hasWriteAccess = isSystem // System collections always have write access

  if (isSystem) {
    // Auto-create record for system collections (table-mode)
    if (!record) {
      const now = new Date().toISOString()
      if (schema) {
        const tbl = collectionTableName(collection)
        ctx.sql.exec(
          `INSERT OR IGNORE INTO "${tbl}" (_row_id, _created_by, _created_at, _updated_at) VALUES (?, ?, ?, ?)`,
          recordId,
          attachment.userId,
          now,
          now,
        )
      }
      record = getRecord(ctx.sql, collection, recordId, schema)
    }
  } else {
    // Regular collections: require schema and record
    if (!schema) {
      const resolution = resolveCollection(ctx, collection)
      ctx.send(ws, {
        type: MSG.ERROR,
        payload: {
          error: resolution.ok
            ? `Schema not registered for collection: ${collection}`
            : resolution.error,
        },
      })
      return
    }
    if (!record) {
      ctx.send(ws, { type: MSG.ERROR, payload: { error: RECORD_NOT_FOUND } })
      return
    }
    const permCtx = ctx.getPermissionContext()
    const recordWithId = { ...record, recordId }
    if (!canRead(schema, attachment.role, recordWithId, attachment.userId, permCtx)) {
      ctx.send(ws, { type: MSG.ERROR, payload: { error: 'Permission denied' } })
      return
    }
    hasWriteAccess = canUpdate(schema, attachment.role, recordWithId, attachment.userId, permCtx)
  }

  // Get or create Yjs doc and subscribe
  const docKey = getYjsDocKey(collection, recordId, fieldName)
  const doc = getOrCreateYjsDoc(ctx, docKey)

  if (!hasYjsSubscription(attachment, payload)) {
    attachment.yjsSubscriptions.push({ collection, recordId, fieldName })
    ws.serializeAttachment(attachment)
  }

  // Ask for what the client has, and send what the server has.
  ctx.sendBinary(ws, syncFrame(docKey, MSG_SYNC_STEP1, Y.encodeStateVector(doc)))
  const fullState = Y.encodeStateAsUpdate(doc)
  if (fullState.length > 1) ctx.sendBinary(ws, syncFrame(docKey, MSG_SYNC_STEP2, fullState))

  ctx.send(ws, {
    type: MSG.YJS_JOIN,
    payload: { collection, recordId, fieldName, canWrite: hasWriteAccess },
  })
}

/**
 * Handle request to leave Yjs sync for a record field.
 */
export function handleYjsLeave(
  ctx: YjsContext,
  ws: WebSocket,
  attachment: ConnectionAttachment,
  payload: YjsLeavePayload,
): void {
  const { collection, recordId, fieldName } = payload
  const docKey = getYjsDocKey(collection, recordId, fieldName)

  const clientId = attachment.awarenessClientIds?.[docKey]
  if (clientId !== undefined) {
    broadcastAwarenessClientRemoval(ctx, docKey, clientId)
    delete attachment.awarenessClientIds![docKey]
  }

  // Remove from subscriptions
  attachment.yjsSubscriptions = attachment.yjsSubscriptions.filter(
    (s) => !(s.collection === collection && s.recordId === recordId && s.fieldName === fieldName),
  )
  ws.serializeAttachment(attachment)
  unloadYjsDocIfUnused(ctx, docKey, ws)
}

/**
 * Handle binary Yjs sync messages from clients.
 *
 * Protocol:
 * - MSG_SYNC_STEP1: Client sends state vector → Server responds with SYNC_STEP2 (diff)
 * - MSG_SYNC_STEP2/UPDATE: Client sends update → Server applies and broadcasts
 */
export function handleYjsBinaryMessage(
  ctx: YjsContext,
  ws: WebSocket,
  attachment: ConnectionAttachment,
  data: Uint8Array,
): void {
  const decoder = createDecoder(data)
  const messageType = readVarUint(decoder)
  if (messageType !== MSG_YJS_AWARENESS && messageType !== MSG_YJS_SYNC) return
  // The doc key is `collection:recordId:fieldName`; a recordId may contain colons.
  const docKey = new TextDecoder().decode(readVarUint8Array(decoder)) as YjsDocKey
  const target = parseYjsDocKey(docKey)
  if (!target || !hasYjsSubscription(attachment, target)) return
  if (messageType === MSG_YJS_AWARENESS) relayYjsAwareness(ctx, ws, attachment, docKey, readVarUint8Array(decoder))
  else handleYjsSync(ctx, ws, attachment, { key: docKey, ...target }, decoder)
}

/** Awareness is ephemeral: relayed, never stored. */
function relayYjsAwareness(
  ctx: YjsContext,
  ws: WebSocket,
  attachment: ConnectionAttachment,
  docKey: YjsDocKey,
  payload: Uint8Array,
): void {
  // Remember this document's awareness clientId for leave/disconnect cleanup.
  if (attachment.awarenessClientIds?.[docKey] === undefined) {
    try {
      const peek = createDecoder(payload)
      if (readVarUint(peek) > 0) {
        attachment.awarenessClientIds ??= {}
        attachment.awarenessClientIds[docKey] = readVarUint(peek)
        ws.serializeAttachment(attachment)
      }
    } catch {
      /* best-effort */
    }
  }
  broadcastAwareness(ctx, docKey, payload, ws)
}

/**
 * Sync step 1 answers with what the client lacks; step 2 and updates are the
 * client's changes, applied and relayed when it may write the record.
 */
function handleYjsSync(
  ctx: YjsContext,
  ws: WebSocket,
  attachment: ConnectionAttachment,
  doc: { key: YjsDocKey; collection: string; recordId: string },
  decoder: ReturnType<typeof createDecoder>,
): void {
  const syncType = readVarUint(decoder)
  if (syncType === MSG_SYNC_STEP1) {
    // Loaded from storage if not in memory (a hibernation wake-up).
    const diff = Y.encodeStateAsUpdate(getOrCreateYjsDoc(ctx, doc.key), readVarUint8Array(decoder))
    ctx.sendBinary(ws, syncFrame(doc.key, MSG_SYNC_STEP2, diff))
    return
  }
  if (syncType !== MSG_SYNC_STEP2 && syncType !== MSG_SYNC_UPDATE) return
  if (!mayWriteYjsField(ctx, attachment, doc)) return
  const update = readVarUint8Array(decoder)
  let applied: Uint8Array | null
  try {
    applied = changeYjsDoc(ctx, doc.key, (yDoc) => Y.applyUpdate(yDoc, update, 'client'))
  } catch {
    ctx.send(ws, { type: MSG.ERROR, payload: { error: 'This change could not be saved; reload to resync.' } })
    return
  }
  if (applied) broadcastYjsUpdate(ctx, doc.key, applied, ws)
}

/** System collections are open to every member; others need update permission on the record. */
function mayWriteYjsField(
  ctx: YjsContext,
  attachment: ConnectionAttachment,
  { collection, recordId }: { collection: string; recordId: string },
): boolean {
  if (SYSTEM_COLLECTIONS.has(collection)) return true
  const schema = ctx.schemaRegistry.get(collection)
  const record = schema ? getRecord(ctx.sql, collection, recordId, schema) : null
  return (
    schema !== undefined &&
    record !== null &&
    canUpdate(schema, attachment.role, { ...record, recordId }, attachment.userId, ctx.getPermissionContext())
  )
}

/**
 * Broadcast a Yjs update to all subscribers of a doc, except the sender.
 */
export function broadcastYjsUpdate(
  ctx: YjsContext,
  docKey: YjsDocKey,
  update: Uint8Array,
  excludeWs: WebSocket | null,
): void {
  sendToSubscribers(ctx, docKey, syncFrame(docKey, MSG_SYNC_UPDATE, update), excludeWs)
}

/**
 * Broadcast an awareness update to all subscribers of a doc, except the sender.
 * Awareness is ephemeral (cursors, presence) — NOT persisted to SQLite.
 */
export function broadcastAwareness(
  ctx: YjsContext,
  docKey: YjsDocKey,
  payload: Uint8Array,
  excludeWs: WebSocket | null,
): void {
  const encoder = createEncoder()
  writeVarUint(encoder, MSG_YJS_AWARENESS)
  writeVarUint8Array(encoder, new TextEncoder().encode(docKey))
  writeVarUint8Array(encoder, payload)
  sendToSubscribers(ctx, docKey, toUint8Array(encoder), excludeWs)
}

/** A sync frame: the message type, the doc key, the sync step and its payload. */
function syncFrame(docKey: YjsDocKey, syncType: number, payload: Uint8Array): Uint8Array {
  const encoder = createEncoder()
  writeVarUint(encoder, MSG_YJS_SYNC)
  writeVarUint8Array(encoder, new TextEncoder().encode(docKey))
  writeVarUint(encoder, syncType)
  writeVarUint8Array(encoder, payload)
  return toUint8Array(encoder)
}

/** Send one frame to every subscriber of a doc except `excludeWs`. */
function sendToSubscribers(
  ctx: YjsContext,
  docKey: YjsDocKey,
  frame: Uint8Array,
  excludeWs: WebSocket | null,
): void {
  const target = parseYjsDocKey(docKey)
  if (!target) return
  for (const ws of ctx.state.getWebSockets()) {
    if (ws === excludeWs) continue
    const attachment = ws.deserializeAttachment() as ConnectionAttachment | null
    if (attachment && hasYjsSubscription(attachment, target)) ctx.sendBinary(ws, frame)
  }
}

/**
 * Broadcast awareness removal for a disconnected client.
 *
 * When a WebSocket closes without a clean leave, other clients still
 * show the disconnected user's cursor. This constructs a null-state
 * awareness update and broadcasts it to remaining subscribers.
 */
export function broadcastAwarenessRemoval(ctx: YjsContext, attachment: ConnectionAttachment): void {
  if (!attachment.awarenessClientIds) return

  for (const sub of attachment.yjsSubscriptions) {
    const docKey = getYjsDocKey(sub.collection, sub.recordId, sub.fieldName)
    const clientId = attachment.awarenessClientIds[docKey]
    if (clientId !== undefined) broadcastAwarenessClientRemoval(ctx, docKey, clientId)
  }
}

function broadcastAwarenessClientRemoval(
  ctx: YjsContext,
  docKey: YjsDocKey,
  clientId: number,
): void {
  const payloadEncoder = createEncoder()
  writeVarUint(payloadEncoder, 1)
  writeVarUint(payloadEncoder, clientId)
  writeVarUint(payloadEncoder, 0xffffff) // high clock to override any prior state
  writeVarUint8Array(payloadEncoder, new TextEncoder().encode('null'))
  const removalPayload = toUint8Array(payloadEncoder)
  broadcastAwareness(ctx, docKey, removalPayload, null)
}

/** Clean up ephemeral awareness and cached documents for a closed connection. */
export function handleYjsDisconnect(
  ctx: YjsContext,
  ws: WebSocket,
  attachment: ConnectionAttachment,
): void {
  broadcastAwarenessRemoval(ctx, attachment)

  const docKeys = new Set(
    attachment.yjsSubscriptions.map((subscription) =>
      getYjsDocKey(subscription.collection, subscription.recordId, subscription.fieldName),
    ),
  )
  for (const docKey of docKeys) {
    unloadYjsDocIfUnused(ctx, docKey, ws)
  }
}
