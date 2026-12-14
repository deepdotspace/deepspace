/**
 * CanvasRoom — Spatial canvas Durable Object (tldraw-style).
 *
 * Extends BaseRoom with Yjs-backed spatial operations.
 * Each shape is a Y.Map entry, enabling multi-user concurrent editing.
 *
 * Features:
 * - Shape CRUD (add, move, resize, delete, update properties)
 * - Viewport awareness (each user's visible region)
 * - Per-user undo/redo stacks
 *
 * Message types: canvas.*
 */

/// <reference types="@cloudflare/workers-types" />

import * as Y from 'yjs'
import type { CanvasShape, Viewport } from '../../shared/types/rooms'
import { BaseRoom, type UserAttachment } from './base-room'
import { applyCanvasEdit, type CanvasEdit } from '../../shared/canvas'
import { serverBuild, type ClientMessage } from '../../shared/protocol/messages'
import { MSG } from '../../shared/protocol/constants'
import { isWriterRole } from '../../shared/roles'

// ============================================================================
// Types
// ============================================================================

export type { CanvasShape, Viewport } from '../../shared/types/rooms'

interface CanvasAttachment extends UserAttachment {
  viewport: Viewport | null
  /** True for member/admin roles; false for viewers and unauthenticated anon. */
  canWrite: boolean
}

// Message types that mutate shared canvas state. Anything not in this set
// (viewport broadcasts, the implicit shape snapshot on connect) is
// presence-like and intentionally open to viewers.
const CANVAS_WRITE_TYPES: ReadonlySet<string> = new Set([
  MSG.CANVAS_ADD,
  MSG.CANVAS_MOVE,
  MSG.CANVAS_RESIZE,
  MSG.CANVAS_DELETE,
  MSG.CANVAS_UPDATE,
  MSG.CANVAS_UNDO,
  MSG.CANVAS_REDO,
])

interface UndoEntry {
  shapeId: string
  before?: CanvasShape
  after?: CanvasShape
}

// ============================================================================
// CanvasRoom
// ============================================================================

export class CanvasRoom<E = Record<string, unknown>> extends BaseRoom<E> {
  private doc: Y.Doc | null = null
  private initialized = false
  private viewports: Map<string, Viewport> = new Map()
  private history = new Map<string, { undo: UndoEntry[]; redo: UndoEntry[] }>()

  constructor(state: DurableObjectState, env: unknown) {
    super(state, env)
  }

  // --------------------------------------------------------------------------
  // Initialization & persistence
  // --------------------------------------------------------------------------

  private ensureInitialized(): void {
    if (this.initialized) return
    this.initialized = true
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS canvas_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        doc BLOB NOT NULL,
        updated_at TEXT NOT NULL
      )
    `)
  }

  private getDoc(): Y.Doc {
    if (this.doc) return this.doc

    this.ensureInitialized()
    this.doc = new Y.Doc()

    const rows = this.sql.exec('SELECT doc FROM canvas_state WHERE id = 1').toArray()
    if (rows.length > 0 && rows[0].doc) {
      Y.applyUpdate(this.doc, new Uint8Array(rows[0].doc as ArrayBuffer))
    }

    this.doc.on('update', () => this.persistDoc())
    return this.doc
  }

  private persistDoc(): void {
    if (!this.doc) return
    const state = Y.encodeStateAsUpdate(this.doc)
    const now = new Date().toISOString()
    this.sql.exec(
      `INSERT INTO canvas_state (id, doc, updated_at) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET doc = ?, updated_at = ?`,
      state,
      now,
      state,
      now,
    )
  }

  private getShapesMap(): Y.Map<CanvasShape> {
    return this.getDoc().getMap<CanvasShape>('shapes')
  }

  private snapshot() {
    const shapes: CanvasShape[] = []
    this.getShapesMap().forEach((shape, key) => {
      shapes.push({ ...shape, id: shape.id ?? key })
    })
    return serverBuild.canvasShapes(shapes, Array.from(this.viewports.values()))
  }

  // --------------------------------------------------------------------------
  // BaseRoom Lifecycle
  // --------------------------------------------------------------------------

  async fetch(request: Request): Promise<Response> {
    this.ensureInitialized()
    return super.fetch(request)
  }

  protected onConnect(ws: WebSocket, user: UserAttachment): CanvasAttachment {
    this.ensureInitialized()

    const canWrite = isWriterRole(user.role)

    const attachment: CanvasAttachment = {
      ...user,
      viewport: null,
      canWrite,
    }

    // Tell the client whether their role grants write access, so the hook
    // can short-circuit local writes and the UI can render disabled
    // controls instead of bouncing every click off the server.
    this.sendTo(ws, { type: MSG.AUTH, payload: { canWrite } })

    this.sendTo(ws, this.snapshot())

    return attachment
  }

  protected async onMessage(
    ws: WebSocket,
    user: UserAttachment,
    message: { type: string; [key: string]: unknown },
  ): Promise<void> {
    this.ensureInitialized()
    const { type, payload } = message as ClientMessage

    // Viewers and unauthenticated anon connections can observe but not
    // mutate. Reject write attempts at the gate so a bug in any single
    // handler can't accidentally re-open the hole.
    if (CANVAS_WRITE_TYPES.has(type) && !(user as CanvasAttachment).canWrite) {
      this.sendTo(ws, {
        type: MSG.ERROR,
        payload: { error: 'Write access denied: viewer role cannot modify the canvas' },
      })
      return
    }

    switch (type) {
      case MSG.CANVAS_ADD: {
        const shape = payload as Partial<CanvasShape>
        const id = shape.id ?? crypto.randomUUID()
        const now = new Date().toISOString()

        const newShape: CanvasShape = {
          id,
          type: shape.type ?? 'rect',
          x: shape.x ?? 0,
          y: shape.y ?? 0,
          width: shape.width ?? 100,
          height: shape.height ?? 100,
          rotation: shape.rotation,
          props: shape.props ?? {},
          createdBy: user.userId,
          createdAt: now,
          updatedAt: now,
        }

        const shapes = this.getShapesMap()
        const before = shapes.get(id)
        shapes.set(id, newShape)
        this.remember(user.userId, { shapeId: id, before, after: newShape })
        this.broadcast(serverBuild.canvasAdd(newShape))
        break
      }

      case MSG.CANVAS_MOVE: {
        const { shapeId, x, y } = payload
        this.edit(user.userId, serverBuild.canvasMove(shapeId, x, y))
        break
      }

      case MSG.CANVAS_RESIZE: {
        const { shapeId, width, height, x, y } = payload
        this.edit(user.userId, serverBuild.canvasResize(shapeId, width, height, x, y))
        break
      }

      case MSG.CANVAS_UPDATE: {
        const { shapeId, props } = payload
        this.edit(user.userId, serverBuild.canvasUpdate(shapeId, props))
        break
      }

      case MSG.CANVAS_DELETE: {
        const { shapeId } = payload
        const shapes = this.getShapesMap()
        const before = shapes.get(shapeId)
        if (!before) break
        shapes.delete(shapeId)
        this.remember(user.userId, { shapeId, before })
        this.broadcast(serverBuild.canvasDelete(shapeId))
        break
      }

      case MSG.CANVAS_VIEWPORT: {
        const viewport = payload as Viewport
        viewport.userId = user.userId
        this.viewports.set(user.userId, viewport)
        this.broadcast({ type: MSG.CANVAS_VIEWPORT, payload: { viewport } }, ws)
        break
      }

      case MSG.CANVAS_UNDO: {
        this.restore(user.userId, 'undo')
        break
      }

      case MSG.CANVAS_REDO: {
        this.restore(user.userId, 'redo')
        break
      }

      default:
        this.sendTo(ws, {
          type: MSG.ERROR,
          payload: { error: `Unknown canvas message type: ${type}` },
        })
    }
  }

  protected onDisconnect(_ws: WebSocket, user: UserAttachment): void {
    this.viewports.delete(user.userId)
    this.history.delete(user.userId)
    this.broadcast({ type: MSG.CANVAS_VIEWPORT, payload: { userId: user.userId, removed: true } })
  }

  private edit(userId: string, edit: CanvasEdit): void {
    const { shapeId } = edit.payload
    const shapes = this.getShapesMap()
    const before = shapes.get(shapeId)
    if (!before) return
    const after = applyCanvasEdit(before, edit)
    after.updatedAt = new Date().toISOString()
    shapes.set(shapeId, after)
    this.remember(userId, { shapeId, before, after })
    // useCanvas applies accepted edits from the room, including the author's own edits.
    this.broadcast(edit)
  }

  private remember(userId: string, entry: UndoEntry): void {
    const history = this.history.get(userId) ?? { undo: [], redo: [] }
    history.undo.push(entry)
    if (history.undo.length > 100) history.undo.shift()
    history.redo.length = 0
    this.history.set(userId, history)
  }

  /** Missing before means an add. Missing after means a delete. */
  private restore(userId: string, direction: 'undo' | 'redo'): void {
    const history = this.history.get(userId)
    if (!history) return
    const entry = history[direction].pop()
    if (!entry) return
    history[direction === 'undo' ? 'redo' : 'undo'].push(entry)
    const shape = direction === 'undo' ? entry.before : entry.after
    const shapes = this.getShapesMap()
    if (!shape) {
      shapes.delete(entry.shapeId)
      this.broadcast(serverBuild.canvasDelete(entry.shapeId))
      return
    }
    shapes.set(entry.shapeId, shape)
    this.broadcast(entry.before && entry.after ? this.snapshot() : serverBuild.canvasAdd(shape))
  }
}
