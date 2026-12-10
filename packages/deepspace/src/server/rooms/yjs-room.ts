/**
 * YjsRoom — Lightweight Durable Object for collaborative Yjs documents.
 * Extends BaseRoom for WebSocket/connection infrastructure.
 *
 * Unlike RecordRoom (schemas, RBAC, queries, user state), YjsRoom is
 * purpose-built for Yjs: sync, relay, persist. One DO per document.
 *
 * - Auth is verified at the worker edge and the role passed to the DO;
 *   viewers can observe but not write.
 * - Every change (a client's update, a server edit) goes through `commit`:
 *   apply, persist what actually changed, then relay that to the other
 *   sockets. The Yjs `update` listener only collects bytes, so nothing that
 *   can fail runs inside a Yjs transaction (a throwing listener leaves Yjs
 *   unable to emit updates for that document again).
 * - Storage is a snapshot plus an append-only update log, written in one
 *   storage transaction. The log is folded into a new snapshot every
 *   COMPACT_UPDATES updates or COMPACT_BYTES bytes. A snapshot of at most
 *   CHUNK_BYTES is the one `yjs_state` row every SDK version reads; a larger
 *   one is split into `yjs_snapshot` rows of at most CHUNK_BYTES, so no stored
 *   value nears SQLite's 2 MB limit however large the document grows. (See
 *   docs/migrations/deployed-state-compatibility.md for what an older SDK
 *   sees after a rollback.) A failed write drops the
 *   in-memory copy (it is reloaded from storage) and closes sockets with
 *   1011 so clients resync.
 * - Server code (actions, agent tools, cron) reads and edits through
 *   `/internal/yjs/*` (see `readYjsDocument`, `editYjsDocument`,
 *   `clearYjsDocument` in `deepspace/worker`); subclasses use `readState()`,
 *   `applyServerUpdate()` and `editDoc()`.
 * - Clearing a document leaves a permanent tombstone: sockets are refused
 *   with YJS_DOCUMENT_DELETED_CLOSE_CODE and writes fail, so a tab that still
 *   holds a copy (offline, asleep, in backoff) can never push it back. To
 *   start over, use a new document id.
 */

/// <reference types="@cloudflare/workers-types" />

import * as Y from 'yjs'
import { isWriterRole } from '../../shared/roles'
import {
  YJS_DOCUMENT_DELETED_CLOSE_CODE,
  YjsDocumentDeletedError,
  YjsUpdateMissingDependenciesError,
  yjsRoomErrorStatus,
} from '../../shared/protocol/yjs'
import { BaseRoom, type UserAttachment } from './base-room'
import {
  MSG_SYNC,
  MSG_AWARENESS,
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

// ============================================================================
// Connection attachment (extends UserAttachment, survives hibernation)
// ============================================================================

interface YjsAttachment extends UserAttachment {
  role: string
  canWrite: boolean
  awarenessClientId: number | null
  /** Last awareness clock this socket sent; outlives hibernation, unlike the map below. */
  awarenessClock?: number
}

interface AwarenessEntry {
  clock: number
  stateBytes: Uint8Array
}

/** Update-log entries folded into a new snapshot. */
const COMPACT_UPDATES = 200
const COMPACT_BYTES = 512 * 1024
/** Largest stored value: half of SQLite's 2 MB string/BLOB/row limit. */
const CHUNK_BYTES = 1024 * 1024
/** Close code when a write could not be stored; clients reconnect and resync. */
const PERSIST_FAILED_CLOSE_CODE = 1011

/**
 * The answer to a WebSocket upgrade for a document that doesn't exist (any
 * more): the socket opens and closes at once with
 * YJS_DOCUMENT_DELETED_CLOSE_CODE, which `useYjsRoom` reports as `deleted`
 * and stops reconnecting on. A plain HTTP refusal can't say this: a browser
 * sees every failed upgrade as the same close (1006). Workers runtime only.
 */
export function yjsDocumentDeletedResponse(): Response {
  const [client, server] = Object.values(new WebSocketPair())
  server.accept()
  server.close(YJS_DOCUMENT_DELETED_CLOSE_CODE, 'document-deleted')
  return new Response(null, { status: 101, webSocket: client })
}

/**
 * Whether every insert and delete in `update` would integrate into `doc`.
 * Tried on a scratch copy, so the live document never holds a refused
 * update's pending parts. Judged by the state vector afterwards, which
 * covers exactly the integrated items, whatever the document already had
 * pending.
 */
function integratesFully(doc: Y.Doc, update: Uint8Array): boolean {
  const scratch = new Y.Doc()
  try {
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc))
    Y.applyUpdate(scratch, update)
    const integrated = Y.decodeStateVector(Y.encodeStateVector(scratch))
    const has = (client: number, clock: number) => (integrated.get(client) ?? 0) >= clock
    for (const [client, clock] of Y.parseUpdateMeta(update).to) if (!has(client, clock)) return false
    for (const [client, deletes] of Y.decodeUpdate(update).ds.clients) {
      for (const deleted of deletes) if (!has(client, deleted.clock + deleted.len)) return false
    }
    return true
  } finally {
    scratch.destroy()
  }
}


// ============================================================================
// YjsRoom Durable Object
// ============================================================================

export class YjsRoom<E = Record<string, unknown>> extends BaseRoom<E> {
  private doc: Y.Doc | null = null
  /** Effective updates of the change being committed (filled by the listener). */
  private collected: Uint8Array[] = []
  private initialized = false
  private deletedAt: number | null = null
  private awarenessStates = new Map<number, AwarenessEntry>()
  private loggedUpdates = 0
  private loggedBytes = 0

  constructor(state: DurableObjectState, env: unknown) {
    super(state, env)
  }

  // --------------------------------------------------------------------------
  // Storage
  // --------------------------------------------------------------------------

  private ensureInitialized(): void {
    if (this.initialized) return
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS yjs_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        doc BLOB NOT NULL,
        updated_at TEXT NOT NULL
      )
    `)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS yjs_snapshot (seq INTEGER PRIMARY KEY, data BLOB NOT NULL)`)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS yjs_updates (id INTEGER PRIMARY KEY AUTOINCREMENT, data BLOB NOT NULL)`)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS yjs_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    const tombstone = this.sql.exec(`SELECT value FROM yjs_meta WHERE key = 'deleted_at'`).toArray()[0]
    this.deletedAt = tombstone ? Number(tombstone.value) : null
    this.initialized = true
  }

  private isDeleted(): boolean {
    this.ensureInitialized()
    return this.deletedAt !== null
  }

  private getDoc(): Y.Doc {
    if (this.doc) return this.doc
    this.ensureInitialized()
    const doc = new Y.Doc()
    // The snapshot is in one of the two tables. Both can hold content only
    // after an older SDK, run between compactions, wrote its own `yjs_state`
    // next to an overflow snapshot; the two then merge like any updates.
    const single = this.sql.exec('SELECT doc FROM yjs_state WHERE id = 1').toArray()[0]
    if (single?.doc) Y.applyUpdate(doc, new Uint8Array(single.doc as ArrayBuffer))
    const chunks = this.sql.exec('SELECT data FROM yjs_snapshot ORDER BY seq').toArray()
    if (chunks.length > 0) Y.applyUpdate(doc, concat(chunks.map((row) => new Uint8Array(row.data as ArrayBuffer))))
    this.loggedUpdates = 0
    this.loggedBytes = 0
    for (const row of this.sql.exec('SELECT data FROM yjs_updates ORDER BY id').toArray()) {
      const update = new Uint8Array(row.data as ArrayBuffer)
      Y.applyUpdate(doc, update)
      this.loggedUpdates++
      this.loggedBytes += update.byteLength
    }
    doc.on('update', (update: Uint8Array) => {
      this.collected.push(update)
    })
    this.doc = doc
    return doc
  }

  /**
   * The one write path. Runs `change` on the document, stores what it
   * actually changed, and relays that to every socket except `sender`.
   * Throws when the document is deleted or the write could not be stored.
   */
  private commit(change: (doc: Y.Doc) => void, sender?: WebSocket): void {
    if (this.isDeleted()) throw new YjsDocumentDeletedError()
    const doc = this.getDoc()
    this.collected = []
    let changeError: unknown = null
    try {
      change(doc)
    } catch (error) {
      // Yjs may have integrated part of a malformed update; keep what it did.
      changeError = error
    }
    const updates = this.collected
    this.collected = []
    if (updates.length > 0) {
      const update = updates.length === 1 ? updates[0] : Y.mergeUpdates(updates)
      try {
        this.persist(update)
      } catch (error) {
        this.dropAfterFailedWrite(error)
        throw error
      }
      this.broadcastUpdate(update, sender)
    }
    if (changeError) throw changeError
  }

  private persist(update: Uint8Array): void {
    const compact =
      this.loggedUpdates + 1 >= COMPACT_UPDATES || this.loggedBytes + update.byteLength >= COMPACT_BYTES
    this.state.storage.transactionSync(() => {
      if (compact) this.writeSnapshot()
      else this.sql.exec('INSERT INTO yjs_updates (data) VALUES (?)', update)
    })
    if (compact) {
      this.loggedUpdates = 0
      this.loggedBytes = 0
    } else {
      this.loggedUpdates++
      this.loggedBytes += update.byteLength
    }
  }

  /**
   * Replaces the snapshot with the whole document and drops the log (inside a
   * transaction): in the one `yjs_state` row when it fits, which is also what
   * an older SDK reads after a rollback, otherwise in `yjs_snapshot` chunks.
   */
  private writeSnapshot(): void {
    const state = Y.encodeStateAsUpdate(this.getDoc())
    this.sql.exec('DELETE FROM yjs_snapshot')
    this.sql.exec('DELETE FROM yjs_updates')
    if (state.byteLength <= CHUNK_BYTES) {
      this.sql.exec(
        `INSERT INTO yjs_state (id, doc, updated_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`,
        state,
        new Date().toISOString(),
      )
      return
    }
    this.sql.exec('DELETE FROM yjs_state')
    for (let offset = 0, seq = 0; offset < state.byteLength; offset += CHUNK_BYTES, seq++) {
      this.sql.exec('INSERT INTO yjs_snapshot (seq, data) VALUES (?, ?)', seq, state.subarray(offset, offset + CHUNK_BYTES))
    }
  }

  /** Storage is the truth: forget the unsaved copy and make clients resync. */
  private dropAfterFailedWrite(error: unknown): void {
    console.error(`[YjsRoom] could not store an update, reloading from storage: ${(error as Error)?.message ?? error}`)
    this.doc?.destroy()
    this.doc = null
    this.disconnectAllSockets({ code: PERSIST_FAILED_CLOSE_CODE, reason: 'persist-failed' })
  }

  // --------------------------------------------------------------------------
  // Server-side access (actions, agent tools, cron)
  // --------------------------------------------------------------------------

  /** The whole document as one Yjs update (`Y.applyUpdate(new Y.Doc(), state)` to read it). */
  protected readState(): Uint8Array {
    if (this.isDeleted()) throw new YjsDocumentDeletedError()
    return Y.encodeStateAsUpdate(this.getDoc())
  }

  /**
   * Applies an update made outside any client (stored and sent to every
   * connected client). All or nothing: an update that depends on changes the
   * document doesn't have throws `YjsUpdateMissingDependenciesError` and
   * changes nothing, live or stored.
   */
  protected applyServerUpdate(update: Uint8Array): void {
    if (this.isDeleted()) throw new YjsDocumentDeletedError()
    if (!integratesFully(this.getDoc(), update)) throw new YjsUpdateMissingDependenciesError()
    this.commit((doc) => Y.applyUpdate(doc, update))
  }

  /** Edits the live document in one transaction; the change is stored and reaches every client. */
  protected editDoc(edit: (doc: Y.Doc) => void): void {
    this.commit((doc) => doc.transact(() => edit(doc)))
  }

  /**
   * Deletes the stored document, closes every socket with
   * YJS_DOCUMENT_DELETED_CLOSE_CODE and leaves a permanent tombstone: new
   * sockets are refused and writes fail, so a tab that still holds a copy
   * cannot push it back. There is no undo: a restored id would accept that
   * copy's next sync. Returns the number of sockets closed.
   */
  protected clearDocument(): number {
    this.ensureInitialized()
    const now = Date.now()
    this.state.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM yjs_snapshot')
      this.sql.exec('DELETE FROM yjs_updates')
      this.sql.exec('DELETE FROM yjs_state')
      this.sql.exec(
        `INSERT INTO yjs_meta (key, value) VALUES ('deleted_at', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        String(now),
      )
    })
    this.deletedAt = now
    this.doc?.destroy()
    this.doc = null
    this.loggedUpdates = 0
    this.loggedBytes = 0
    this.awarenessStates.clear()
    return this.disconnectAllSockets({ code: YJS_DOCUMENT_DELETED_CLOSE_CODE, reason: 'document-deleted' })
  }

  /**
   * `/internal/yjs/*`, reachable only through a DO stub from the app worker
   * (see the security note on `BaseRoom.fetch`):
   * - `GET  /internal/yjs/state`   → the document as one update (octet-stream)
   * - `POST /internal/yjs/update`  → apply the body (one update) as a server edit
   * - `POST /internal/yjs/clear`   → delete the document (see `clearDocument`)
   * A deleted document answers 410 `document_deleted`, an update missing its
   * dependencies 409 `missing_dependencies`, and a write that could not be
   * stored 503.
   */
  protected async handleInternalRequest(request: Request, url: URL): Promise<Response | null> {
    const route = `${request.method} ${url.pathname}`
    try {
      switch (route) {
        case 'GET /internal/yjs/state': {
          const state = this.readState()
          return new Response(state.slice().buffer as ArrayBuffer, { headers: { 'Content-Type': 'application/octet-stream' } })
        }
        case 'POST /internal/yjs/update': {
          const update = new Uint8Array(await request.arrayBuffer())
          if (update.byteLength === 0) return Response.json({ success: false, error: 'Empty update' }, { status: 400 })
          if (!isYjsUpdate(update)) return Response.json({ success: false, error: 'Not a Yjs update' }, { status: 400 })
          this.applyServerUpdate(update)
          return Response.json({ success: true })
        }
        case 'POST /internal/yjs/clear':
          return Response.json({ success: true, closed: this.clearDocument() })
      }
    } catch (error) {
      const status = yjsRoomErrorStatus(error)
      if (status !== undefined) {
        const { code, message } = error as YjsDocumentDeletedError | YjsUpdateMissingDependenciesError
        return Response.json({ success: false, code, error: message }, { status })
      }
      return Response.json({ success: false, code: 'persist_failed', error: `Could not store the change: ${(error as Error)?.message ?? error}` }, { status: 503 })
    }
    return super.handleInternalRequest(request, url)
  }

  /** A deleted document refuses new sockets with the deleted close code, before hibernation accepts them. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') === 'websocket' && this.isDeleted()) return yjsDocumentDeletedResponse()
    return super.fetch(request)
  }

  // --------------------------------------------------------------------------
  // BaseRoom Lifecycle Hooks
  // --------------------------------------------------------------------------

  protected onConnect(ws: WebSocket, user: UserAttachment): YjsAttachment {
    const role = ((user as Record<string, unknown>).role as string) ?? 'viewer'
    const attachment: YjsAttachment = {
      ...user,
      role,
      canWrite: isWriterRole(role),
      awarenessClientId: null,
    }

    // Initial sync: our state vector (STEP1) and the full state (STEP2).
    const doc = this.getDoc()
    const step1 = createEncoder()
    writeVarUint(step1, MSG_SYNC)
    writeVarUint(step1, MSG_SYNC_STEP1)
    writeVarUint8Array(step1, Y.encodeStateVector(doc))
    ws.send(toUint8Array(step1).buffer)

    const fullState = Y.encodeStateAsUpdate(doc)
    if (fullState.length > 1) {
      const step2 = createEncoder()
      writeVarUint(step2, MSG_SYNC)
      writeVarUint(step2, MSG_SYNC_STEP2)
      writeVarUint8Array(step2, fullState)
      ws.send(toUint8Array(step2).buffer)
    }

    ws.send(JSON.stringify({ type: 'auth', canWrite: attachment.canWrite }))
    this.sendAwarenessSnapshot(ws)
    return attachment
  }

  protected onMessage(
    _ws: WebSocket,
    _user: UserAttachment,
    _message: { type: string; [key: string]: unknown },
  ): void {
    // YjsRoom only handles binary messages; JSON messages are ignored
    // (ping/pong handled by auto-response)
  }

  protected onBinaryMessage(ws: WebSocket, _user: UserAttachment, data: ArrayBuffer): void {
    const bytes = new Uint8Array(data)
    const decoder = createDecoder(bytes)
    const messageType = readVarUint(decoder)

    if (messageType === MSG_SYNC) {
      this.handleSync(ws, decoder)
    } else if (messageType === MSG_AWARENESS) {
      this.handleAwareness(ws, decoder, bytes)
    }
  }

  protected onDisconnect(ws: WebSocket, _user: UserAttachment): void {
    const attachment = ws.deserializeAttachment() as YjsAttachment | null
    if (attachment?.awarenessClientId == null) return

    const clientId = attachment.awarenessClientId
    // The map is empty after hibernation; the attachment still has the clock.
    const prevClock = Math.max(this.awarenessStates.get(clientId)?.clock ?? 0, attachment.awarenessClock ?? 0)
    this.awarenessStates.delete(clientId)

    const msg = this.encodeAwarenessMessage([
      { clientId, clock: prevClock + 1, stateBytes: new TextEncoder().encode('null') },
    ])
    for (const peer of this.state.getWebSockets()) {
      if (peer === ws) continue
      try {
        peer.send(msg.buffer)
      } catch {
        /* dead socket */
      }
    }
  }

  // --------------------------------------------------------------------------
  // Sync protocol
  // --------------------------------------------------------------------------

  private handleSync(ws: WebSocket, decoder: { data: Uint8Array; pos: number }): void {
    if (this.isDeleted()) {
      ws.close(YJS_DOCUMENT_DELETED_CLOSE_CODE, 'document-deleted')
      return
    }
    const syncType = readVarUint(decoder)
    switch (syncType) {
      case MSG_SYNC_STEP1: {
        const diff = Y.encodeStateAsUpdate(this.getDoc(), readVarUint8Array(decoder))
        const enc = createEncoder()
        writeVarUint(enc, MSG_SYNC)
        writeVarUint(enc, MSG_SYNC_STEP2)
        writeVarUint8Array(enc, diff)
        ws.send(toUint8Array(enc).buffer)
        break
      }
      case MSG_SYNC_STEP2:
      case MSG_SYNC_UPDATE: {
        const attachment = ws.deserializeAttachment() as YjsAttachment | null
        if (!attachment?.canWrite) return
        const update = readVarUint8Array(decoder)
        // A failed write has already closed the sockets; the client resyncs.
        this.commit((doc) => Y.applyUpdate(doc, update), ws)
        break
      }
    }
  }

  private handleAwareness(
    ws: WebSocket,
    decoder: { data: Uint8Array; pos: number },
    rawMessage: Uint8Array,
  ): void {
    const updates = this.readAwarenessUpdates(decoder)
    if (updates.length === 0) return

    const attachment = ws.deserializeAttachment() as YjsAttachment | null
    if (attachment) {
      const own = updates.find((update) => update.clientId === (attachment.awarenessClientId ?? updates[0].clientId))
      if (own && (attachment.awarenessClientId === null || own.clock > (attachment.awarenessClock ?? 0))) {
        attachment.awarenessClientId = own.clientId
        attachment.awarenessClock = own.clock
        ws.serializeAttachment(attachment)
      }
    }

    for (const update of updates) {
      const existing = this.awarenessStates.get(update.clientId)
      if (existing && existing.clock >= update.clock) continue

      if (new TextDecoder().decode(update.stateBytes) === 'null') {
        this.awarenessStates.delete(update.clientId)
      } else {
        this.awarenessStates.set(update.clientId, {
          clock: update.clock,
          stateBytes: update.stateBytes,
        })
      }
    }

    this.broadcastRaw(ws, rawMessage)
  }

  private readAwarenessUpdates(decoder: {
    data: Uint8Array
    pos: number
  }): Array<AwarenessEntry & { clientId: number }> {
    const update = readVarUint8Array(decoder)
    const updateDecoder = createDecoder(update)
    const count = readVarUint(updateDecoder)
    const updates: Array<AwarenessEntry & { clientId: number }> = []

    for (let i = 0; i < count; i++) {
      const clientId = readVarUint(updateDecoder)
      const clock = readVarUint(updateDecoder)
      const stateBytes = readVarUint8Array(updateDecoder)
      updates.push({ clientId, clock, stateBytes })
    }

    return updates
  }

  private encodeAwarenessMessage(
    updates: Array<AwarenessEntry & { clientId: number }>,
  ): Uint8Array {
    const inner = createEncoder()
    writeVarUint(inner, updates.length)
    for (const update of updates) {
      writeVarUint(inner, update.clientId)
      writeVarUint(inner, update.clock)
      writeVarUint8Array(inner, update.stateBytes)
    }

    const outer = createEncoder()
    writeVarUint(outer, MSG_AWARENESS)
    writeVarUint8Array(outer, toUint8Array(inner))
    return toUint8Array(outer)
  }

  private sendAwarenessSnapshot(ws: WebSocket): void {
    if (this.awarenessStates.size === 0) return

    const updates = Array.from(this.awarenessStates, ([clientId, entry]) => ({
      clientId,
      clock: entry.clock,
      stateBytes: entry.stateBytes,
    }))
    const msg = this.encodeAwarenessMessage(updates)
    try {
      ws.send(msg.buffer)
    } catch {
      /* dead socket */
    }
  }

  // --------------------------------------------------------------------------
  // Broadcasting
  // --------------------------------------------------------------------------

  /** Sends one document update to every socket except `exclude` (its author). */
  private broadcastUpdate(update: Uint8Array, exclude?: WebSocket): void {
    const enc = createEncoder()
    writeVarUint(enc, MSG_SYNC)
    writeVarUint(enc, MSG_SYNC_UPDATE)
    writeVarUint8Array(enc, update)
    const message = toUint8Array(enc)
    for (const ws of this.state.getWebSockets()) {
      if (ws === exclude) continue
      try {
        ws.send(message.buffer)
      } catch {
        /* dead socket */
      }
    }
  }

  private broadcastRaw(sender: WebSocket, rawMessage: Uint8Array): void {
    for (const ws of this.state.getWebSockets()) {
      if (ws === sender) continue
      try {
        ws.send(rawMessage.buffer)
      } catch {
        /* dead socket */
      }
    }
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

/** Whether `bytes` decodes as a Yjs update, checked on a scratch document. */
function isYjsUpdate(bytes: Uint8Array): boolean {
  try {
    Y.applyUpdate(new Y.Doc(), bytes)
    return true
  } catch {
    return false
  }
}
