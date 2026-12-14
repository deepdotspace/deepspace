/**
 * useCanvas — Connect to a CanvasRoom Durable Object.
 *
 * Opens a WebSocket to /ws/canvas/:roomId for collaborative spatial editing.
 *
 * @example
 * const { shapes, addShape, moveShape, deleteShape, viewports } = useCanvas('my-canvas')
 */

import { useState, useCallback } from 'react'
import type {
  CanvasShape as CanvasShapeClient,
  Viewport as ViewportClient,
} from '@/shared/types/rooms'
import { applyCanvasEdit, type CanvasEdit } from '@/shared/canvas'
import { useRoomSocket } from './useRoomSocket'
import { MSG } from '@/shared/protocol/constants'
import { clientBuild, type ClientMessage } from '@/shared/protocol/messages'

export type {
  CanvasShape as CanvasShapeClient,
  Viewport as ViewportClient,
} from '@/shared/types/rooms'

export interface UseCanvasResult {
  /** All shapes on the canvas */
  shapes: CanvasShapeClient[]
  /** Other users' viewports */
  viewports: ViewportClient[]
  /** Whether WebSocket is connected */
  connected: boolean
  /**
   * Whether this connection has write access (member/admin role). The
   * write callbacks below no-op when this is false; UIs should also use
   * it to disable controls so viewers see why their clicks do nothing.
   * Viewport reporting stays available regardless — it's presence info.
   */
  canWrite: boolean
  /** Add a shape (no-op when canWrite is false) */
  addShape: (shape: Partial<CanvasShapeClient>) => void
  /** Move a shape (no-op when canWrite is false) */
  moveShape: (shapeId: string, x: number, y: number) => void
  /** Resize a shape (no-op when canWrite is false) */
  resizeShape: (shapeId: string, width: number, height: number, x?: number, y?: number) => void
  /** Delete a shape (no-op when canWrite is false) */
  deleteShape: (shapeId: string) => void
  /** Update shape properties (no-op when canWrite is false) */
  updateShape: (shapeId: string, props: Record<string, unknown>) => void
  /** Report local viewport (allowed for viewers — presence-like) */
  setViewport: (viewport: Omit<ViewportClient, 'userId'>) => void
  /** Undo last action (no-op when canWrite is false) */
  undo: () => void
  /** Redo last undone action (no-op when canWrite is false) */
  redo: () => void
}

export function useCanvas(roomId: string): UseCanvasResult {
  const [shapes, setShapes] = useState<CanvasShapeClient[]>([])
  const [viewports, setViewports] = useState<ViewportClient[]>([])
  // Defaults to false: until the server's AUTH frame arrives, assume the
  // safer no-write posture so UIs don't briefly enable controls for a
  // viewer mid-handshake.
  const [canWrite, setCanWrite] = useState(false)

  function editShape(edit: CanvasEdit) {
    setShapes((prev) =>
      prev.map((shape) =>
        shape.id === edit.payload.shapeId ? applyCanvasEdit(shape, edit) : shape,
      ),
    )
  }

  const { connected, send } = useRoomSocket('canvas', roomId, {
    reset() {
      setShapes([])
      setViewports([])
      setCanWrite(false)
    },
    disconnect: () => setCanWrite(false),
    handlers: {
      [MSG.AUTH]: (p) => {
        setCanWrite(p.canWrite)
      },
      [MSG.CANVAS_SHAPES]: (p) => {
        setShapes(p.shapes as CanvasShapeClient[])
        setViewports(p.viewports as ViewportClient[])
      },
      [MSG.CANVAS_ADD]: (p) => {
        const shape = p.shape as CanvasShapeClient
        setShapes((prev) => [...prev.filter((s) => s.id !== shape.id), shape])
      },
      [MSG.CANVAS_MOVE]: (payload) => editShape({ type: MSG.CANVAS_MOVE, payload }),
      [MSG.CANVAS_RESIZE]: (payload) => editShape({ type: MSG.CANVAS_RESIZE, payload }),
      [MSG.CANVAS_UPDATE]: (payload) => editShape({ type: MSG.CANVAS_UPDATE, payload }),
      [MSG.CANVAS_DELETE]: (p) => {
        setShapes((prev) => prev.filter((s) => s.id !== p.shapeId))
      },
      [MSG.CANVAS_VIEWPORT]: (p) => {
        // The payload is a union of `{ viewport }` and
        // `{ userId, removed: true }` — narrow by presence.
        if ('removed' in p) {
          const removed = p
          setViewports((prev) => prev.filter((v) => v.userId !== removed.userId))
        } else {
          const viewport = p.viewport as ViewportClient
          setViewports((prev) => [...prev.filter((v) => v.userId !== viewport.userId), viewport])
        }
      },
    },
  })

  // Local write-gate: write callbacks short-circuit when canWrite is
  // false. The server enforces the same rule (see CanvasRoom.onMessage),
  // so this is a UX layer — viewers click a button and get instant
  // "nothing happened" instead of a round-trip ERROR.
  const sendWrite = useCallback(
    (message: ClientMessage) => {
      if (!canWrite) return
      send(message)
    },
    [send, canWrite],
  )

  const addShape = useCallback(
    (shape: Partial<CanvasShapeClient>) => sendWrite(clientBuild.canvasAdd(shape)),
    [sendWrite],
  )

  const moveShape = useCallback(
    (shapeId: string, x: number, y: number) => sendWrite(clientBuild.canvasMove(shapeId, x, y)),
    [sendWrite],
  )

  const resizeShape = useCallback(
    (shapeId: string, width: number, height: number, x?: number, y?: number) =>
      sendWrite(clientBuild.canvasResize(shapeId, width, height, x, y)),
    [sendWrite],
  )

  const deleteShape = useCallback(
    (shapeId: string) => sendWrite(clientBuild.canvasDelete(shapeId)),
    [sendWrite],
  )

  const updateShape = useCallback(
    (shapeId: string, props: Record<string, unknown>) =>
      sendWrite(clientBuild.canvasUpdate(shapeId, props)),
    [sendWrite],
  )

  // Viewport stays on send (not sendWrite): broadcasting "I'm
  // looking here" is presence-like and intentionally allowed for
  // viewers, matching the server's CanvasRoom gate.
  const setViewport = useCallback(
    (viewport: Omit<ViewportClient, 'userId'>) => {
      send(clientBuild.canvasViewport(viewport))
    },
    [send],
  )

  const undo = useCallback(() => sendWrite(clientBuild.canvasUndo()), [sendWrite])
  const redo = useCallback(() => sendWrite(clientBuild.canvasRedo()), [sendWrite])

  return {
    shapes,
    viewports,
    connected,
    canWrite,
    addShape,
    moveShape,
    resizeShape,
    deleteShape,
    updateShape,
    setViewport,
    undo,
    redo,
  }
}
