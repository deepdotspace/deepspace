/**
 * RecordRoom Durable Object
 *
 * SQLite-based storage with query-based real-time subscriptions.
 * Extends BaseRoom for WebSocket/connection infrastructure.
 *
 * Architecture:
 * - Data stored in SQLite (single `records` table)
 * - Clients subscribe to QUERIES, not collections
 * - On record change, server evaluates which subscriptions match
 * - Only matching subscribers receive updates
 *
 * Protocol:
 * - SUBSCRIBE { subscriptionId, query } → QUERY_RESULT { subscriptionId, records }
 * - UNSUBSCRIBE { subscriptionId }
 * - PUT { collection, recordId, data } → broadcasts RECORD_CHANGE to matching
 * - DELETE { collection, recordId } → broadcasts RECORD_CHANGE to matching
 */

/// <reference types="@cloudflare/workers-types" />

import * as Y from 'yjs'
import { expireAgentUpload, handleAgentUpload, isAgentUploadRoom } from './agent-upload'
import { BaseRoom, type UserAttachment } from './base-room'
import { loggableError } from '../../shared/log-events'
import type { ConnectionAttachment } from '../../shared/protocol/types'
import type {
  YjsDocKey,
  SubscribePayload,
  UnsubscribePayload,
  PutPayload,
  DeletePayload,
  SetRolePayload,
  YjsJoinPayload,
  YjsLeavePayload,
} from '../../shared/types'
import { ROLE_ANONYMOUS, MSG, isAnonymousUserId } from '../../shared/protocol/constants'
import type { ServerMessage } from '../../shared/protocol/messages'
import {
  type CollectionSchema,
  type PermissionContext,
  SchemaRegistry,
  BASE_USERS_SCHEMA,
} from '../schemas/registry'
import { ensureCollectionTable as ensureCollectionTableImpl } from './collection-table-migration'
import {
  handleSubscribe,
  handleUnsubscribe,
  handlePut,
  handleDelete,
  handleUserList,
  handleUserUpdate,
  handleSetRole,
  registerUser,
  getUser,
  broadcastUserList,
  handleYjsJoin,
  handleYjsLeave,
  handleYjsBinaryMessage,
  handleApiRequest,
} from '../handlers'
import { ensureWriteLedger } from '../handlers/records'
import { SYSTEM_COLLECTION_SCHEMAS, handleYjsDisconnect } from '../handlers/yjs'

/**
 * RecordRoom configuration options
 */
export interface RecordRoomConfig {
  /**
   * User ID of the app owner.
   * This user automatically gets 'admin' role on connect.
   */
  ownerUserId?: string
}

/**
 * RecordRoom Durable Object
 */
export class RecordRoom<E = Record<string, unknown>> extends BaseRoom<E> {
  private schemaRegistry: SchemaRegistry
  private initPromise: Promise<void> | null = null
  /** Yjs docs loaded in memory (key: collection:recordId:fieldName) */
  private yjsDocs: Map<YjsDocKey, Y.Doc> = new Map()
  /** Owner user ID — gets admin role automatically */
  private ownerUserId: string | null
  /** True until the first fetch() completes — detects hibernation wake-up */
  private freshConstruct = true

  /**
   * Per-connection `[DO Perf]` timing logs are noisy on every hot path, so
   * they're gated behind a `DEEPSPACE_DO_PERF` env binding (set it to any
   * truthy value on the worker to opt in). Off by default.
   */
  private get perfLogEnabled(): boolean {
    return !!(this.env as { DEEPSPACE_DO_PERF?: unknown })?.DEEPSPACE_DO_PERF
  }

  /**
   * Local dev/test routes run privileged queries. Enforce the local-runtime
   * boundary at the room itself, including calls from older app proxies.
   */
  protected get debugRoutesEnabled(): boolean {
    return (this.env as { DEEPSPACE_DEV?: unknown })?.DEEPSPACE_DEV === 'true'
  }

  constructor(
    state: DurableObjectState,
    env: unknown,
    schemas: CollectionSchema[] = [],
    config: RecordRoomConfig = {},
  ) {
    super(state, env)
    this.schemaRegistry = new SchemaRegistry([
      ...SYSTEM_COLLECTION_SCHEMAS,
      BASE_USERS_SCHEMA,
      ...schemas,
    ])
    this.ownerUserId = config.ownerUserId ?? null

    // Log hibernation wake-up (WebSockets preserved but memory cleared)
    const wsCount = this.state.getWebSockets().length
    if (wsCount > 0) {
      console.log('[DO] Woke from hibernation:', wsCount, 'connections')
    }
  }

  // ============================================================================
  // Permission Context
  // ============================================================================

  private getPermissionContext(): PermissionContext {
    const teamMembersSchema = this.schemaRegistry.get('team_members')
    const hasTeamMembers = !!teamMembersSchema?.columns?.length

    return {
      isTeamMember: (teamId: string, userId: string): boolean => {
        if (!hasTeamMembers) return false
        const cursor = this.sql.exec(
          `SELECT 1 FROM c_team_members WHERE col_teamid = ? AND col_userid = ? AND (col_status = 'active' OR col_status IS NULL) LIMIT 1`,
          teamId,
          userId,
        )
        return cursor.toArray().length > 0
      },
    }
  }

  // ============================================================================
  // HTTP Entry Point (overrides BaseRoom.fetch)
  // ============================================================================

  override async alarm(): Promise<void> {
    if (isAgentUploadRoom(this.state.id.name)) return expireAgentUpload(this.state.storage)
    return super.alarm()
  }

  async fetch(request: Request): Promise<Response> {
    if (isAgentUploadRoom(this.state.id.name)) return handleAgentUpload(this.state.storage, request)
    const url = new URL(request.url)

    // Internal control-plane endpoints (e.g. POST /internal/disconnect-sockets)
    // are shared by every room type via BaseRoom. Handle them first — before
    // the DB-init + WS path — since closing sockets needs no schema init.
    // Only reachable via DO stub fetch from the app worker (see BaseRoom.fetch).
    if (url.pathname.startsWith('/internal/')) {
      const internal = await this.handleInternalRequest(request, url)
      if (internal) return internal
    }

    const fetchStart = Date.now()
    const isColdStart = this.freshConstruct
    const needsInit = !this.initPromise
    this.freshConstruct = false

    await this.ensureInitialized()
    const initMs = Date.now() - fetchStart

    // Public, read-only acknowledgment after the real DO and schemas are ready.
    // No records, credentials, or internal configuration are exposed.
    if (
      request.method === 'GET' &&
      url.pathname.startsWith('/ws/') &&
      url.searchParams.get('_deepspace_probe') === 'readiness'
    ) {
      return Response.json(
        { ok: true, room: 'record', scopeId: this.state.id.name },
        {
          headers: { 'cache-control': 'no-store' },
        },
      )
    }

    // HTTP API endpoints (tools, debug, etc.)
    if (url.pathname.startsWith('/api/')) {
      if (url.pathname.startsWith('/api/debug/') && !this.debugRoutesEnabled) {
        return new Response('Not Found', { status: 404 })
      }
      return handleApiRequest(this.createHandlerContext(), request, url)
    }

    // WebSocket upgrade — delegate to BaseRoom
    if (request.headers.get('Upgrade') === 'websocket') {
      // Store timing info for logging in onConnect
      this._fetchTiming = { fetchStart, isColdStart, needsInit, initMs }
      return super.fetch(request)
    }

    return new Response('Not Found', { status: 404 })
  }

  /** Timing info from the current fetch(), used by onConnect for logging */
  private _fetchTiming: {
    fetchStart: number
    isColdStart: boolean
    needsInit: boolean
    initMs: number
  } | null = null

  // ============================================================================
  // Database
  // ============================================================================

  private ensureInitialized(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.initializeDatabase()
    }
    return this.initPromise
  }

  private async initializeDatabase(): Promise<void> {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS yjs_docs (
        doc_key TEXT PRIMARY KEY,
        state BLOB NOT NULL,
        updated_at TEXT NOT NULL
      );
    `)

    ensureWriteLedger(this.sql)
    this.ensureAllCollectionTables()
  }

  // ============================================================================
  // Table-Mode Schema Management
  // ============================================================================

  private ensureCollectionTable(schema: CollectionSchema): void {
    ensureCollectionTableImpl(this.sql, schema, console)
  }

  private ensureAllCollectionTables(): void {
    for (const schema of this.schemaRegistry.all()) {
      this.ensureCollectionTable(schema)
    }
  }

  // ============================================================================
  // BaseRoom Lifecycle Hooks
  // ============================================================================

  protected async onConnect(ws: WebSocket, user: UserAttachment): Promise<ConnectionAttachment> {
    await this.ensureInitialized()

    const timing = this._fetchTiming ?? {
      fetchStart: Date.now(),
      isColdStart: false,
      needsInit: false,
      initMs: 0,
    }

    const userId = user.userId
    const userName = user.userName
    const userEmail = user.userEmail
    const userImageUrl = user.userImageUrl
    const isAuthenticated = !isAnonymousUserId(userId)

    let attachment: ConnectionAttachment

    if (isAuthenticated) {
      const isOwner = this.ownerUserId != null && userId === this.ownerUserId
      const regStart = Date.now()
      const before = getUser(this.sql, userId, this.schemaRegistry)
      const registeredUser = registerUser(
        this.sql,
        { userId, name: userName, email: userEmail, imageUrl: userImageUrl, isAdmin: isOwner },
        this.schemaRegistry,
      )
      const regMs = Date.now() - regStart
      // A first registration (or a changed name/avatar/role — or email, which
      // admin roster rows carry) changes what every other tab's roster should
      // show — push it, or peers who joined after a tab connected render as
      // "Unknown" there until it reconnects.
      if (
        !before ||
        before.name !== registeredUser.name ||
        before.email !== registeredUser.email ||
        before.imageUrl !== registeredUser.imageUrl ||
        before.role !== registeredUser.role
      ) {
        broadcastUserList(this.createUserContext(), ws)
      }

      attachment = {
        userId: registeredUser.id,
        userName,
        userEmail,
        userImageUrl,
        role: registeredUser.role,
        subscriptions: [],
        yjsSubscriptions: [],
      }

      this.send(ws, { type: MSG.USER_INFO, payload: registeredUser })

      const totalMs = Date.now() - timing.fetchStart
      if (this.perfLogEnabled)
        console.log(
          `[DO Perf] cold=${timing.isColdStart} | init: ${timing.initMs}ms reg: ${regMs}ms | total: ${totalMs}ms`,
        )
    } else {
      attachment = {
        userId,
        userName: 'Anonymous',
        userEmail: '',
        role: ROLE_ANONYMOUS,
        subscriptions: [],
        yjsSubscriptions: [],
      }

      this.send(ws, {
        type: MSG.USER_INFO,
        payload: {
          id: userId,
          name: 'Anonymous',
          email: '',
          role: ROLE_ANONYMOUS,
          createdAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
        },
      })

      const totalMs = Date.now() - timing.fetchStart
      if (this.perfLogEnabled)
        console.log(`[DO Perf] cold=${timing.isColdStart} anon | total: ${totalMs}ms`)
    }

    this._fetchTiming = null
    return attachment
  }

  /**
   * Required to satisfy BaseRoom's abstract contract, but never invoked:
   * RecordRoom overrides `webSocketMessage`/`webSocketClose` directly (below),
   * so the BaseRoom dispatch path that would call this never runs. All real
   * message handling lives in `handleRecordMessage`.
   */
  protected onMessage(): void {
    throw new Error('RecordRoom.onMessage is unreachable; use webSocketMessage')
  }

  // ============================================================================
  // Hibernation API — RecordRoom overrides these directly (rather than using
  // BaseRoom's onMessage/onBinaryMessage/onDisconnect hooks) so it can run
  // ensureInitialized() before every message after a hibernation wake-up.
  // ============================================================================

  async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): Promise<void> {
    await this.ensureInitialized()

    const attachment = ws.deserializeAttachment() as ConnectionAttachment | null
    if (!attachment) {
      this.send(ws, { type: MSG.ERROR, payload: { error: 'Connection not found' } })
      return
    }

    // Handle binary messages (Yjs sync)
    if (message instanceof ArrayBuffer) {
      try {
        await handleYjsBinaryMessage(
          this.createYjsContext(),
          ws,
          attachment,
          new Uint8Array(message),
        )
      } catch (e) {
        console.error(`[RecordRoom] Yjs binary message error: ${loggableError(e)}`)
      }
      return
    }

    // Handle JSON messages
    try {
      const msg = JSON.parse(message)
      await this.handleRecordMessage(ws, attachment, msg)
    } catch (e) {
      // The log gets the full render (frames + causes); the client payload
      // keeps the bare message — frames don't belong on the socket.
      const errMsg = e instanceof Error ? e.message : String(e)
      const msgPreview = typeof message === 'string' ? message.slice(0, 200) : '(non-string)'
      console.error(`[RecordRoom] Message handler error: ${loggableError(e)}`, {
        message: msgPreview,
      })
      this.send(ws, { type: MSG.ERROR, payload: { error: `Invalid message: ${errMsg}` } })
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    console.log(`[RecordRoom] webSocketClose code=${code} reason=${reason}`)
    try {
      const attachment = ws.deserializeAttachment() as ConnectionAttachment | null
      if (attachment) {
        handleYjsDisconnect(this.createYjsContext(), ws, attachment)
      }
    } catch {
      /* best-effort */
    }
  }

  // ============================================================================
  // Message Routing
  // ============================================================================

  private async handleRecordMessage(
    ws: WebSocket,
    attachment: ConnectionAttachment,
    msg: { type: string; payload: unknown },
  ): Promise<void> {
    const { type, payload } = msg
    const ctx = this.createHandlerContext()
    const recordCtx = this.createRecordContext()
    const userCtx = this.createUserContext()
    const yjsCtx = this.createYjsContext()

    switch (type) {
      case MSG.SUBSCRIBE:
        handleSubscribe(ctx, ws, attachment, payload as SubscribePayload)
        break

      case MSG.UNSUBSCRIBE:
        handleUnsubscribe(ctx, ws, attachment, payload as UnsubscribePayload)
        break

      case MSG.PUT:
        await handlePut(recordCtx, ws, attachment, payload as PutPayload)
        break

      case MSG.DELETE:
        await handleDelete(recordCtx, ws, attachment, payload as DeletePayload)
        break

      case MSG.USER_LIST:
        handleUserList(userCtx, ws, attachment)
        break

      case MSG.USER_UPDATE:
        // The heartbeat carries no fields the server may take (see handleUserUpdate).
        handleUserUpdate(recordCtx, ws, attachment)
        break

      case MSG.SET_ROLE:
        await handleSetRole(userCtx, ws, attachment, payload as SetRolePayload)
        break

      case MSG.YJS_JOIN:
        await handleYjsJoin(yjsCtx, ws, attachment, payload as YjsJoinPayload)
        break

      case MSG.YJS_LEAVE:
        handleYjsLeave(yjsCtx, ws, attachment, payload as YjsLeavePayload)
        break

      case MSG.LIST_SCHEMAS:
        this.handleListSchemas(ws)
        break

      default:
        this.send(ws, { type: MSG.ERROR, payload: { error: `Unknown message type: ${type}` } })
    }
  }

  // ============================================================================
  // Schema Discovery
  // ============================================================================

  private handleListSchemas(ws: WebSocket): void {
    const schemas = this.schemaRegistry.all()
    this.send(ws, {
      type: MSG.LIST_SCHEMAS,
      payload: { schemas },
    })
  }

  // ============================================================================
  // Context Factory Methods
  // ============================================================================

  private createHandlerContext() {
    return {
      sql: this.sql,
      state: this.state,
      schemaRegistry: this.schemaRegistry,
      // Every record room stub is addressed with `idFromName(scopeId)`, so the
      // DO's own name is the scope. Handlers use it to name the room when a
      // caller asks it for a collection that lives in a different scope.
      scopeId: this.state.id.name,
      getPermissionContext: () => this.getPermissionContext(),
      send: (ws: WebSocket, msg: ServerMessage) => this.send(ws, msg),
      sendBinary: (ws: WebSocket, data: Uint8Array) => this.sendBinaryHelper(ws, data),
      yjsDocs: this.yjsDocs,
      ownerUserId: this.ownerUserId ?? undefined,
    }
  }

  private createRecordContext() {
    return {
      ...this.createHandlerContext(),
      state: this.state,
    }
  }

  private createUserContext() {
    return {
      sql: this.sql,
      state: this.state,
      schemaRegistry: this.schemaRegistry,
      getPermissionContext: () => this.getPermissionContext(),
      send: (ws: WebSocket, msg: ServerMessage) => this.send(ws, msg),
    }
  }

  private createYjsContext() {
    return {
      sql: this.sql,
      state: this.state,
      yjsDocs: this.yjsDocs,
      schemaRegistry: this.schemaRegistry,
      getPermissionContext: () => this.getPermissionContext(),
      send: (ws: WebSocket, msg: ServerMessage) => this.send(ws, msg),
      sendBinary: (ws: WebSocket, data: Uint8Array) => this.sendBinaryHelper(ws, data),
    }
  }

  // ============================================================================
  // Utilities (preserves original API that handlers expect)
  // ============================================================================

  private send(ws: WebSocket, message: ServerMessage): void {
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(message))
      }
    } catch {
      // Ignore send errors
    }
  }

  private sendBinaryHelper(ws: WebSocket, data: Uint8Array): void {
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(data)
      }
    } catch {
      // Ignore send errors
    }
  }
}
