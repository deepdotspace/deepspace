import { MSG } from './protocol/constants'
import type { CanvasShape } from './types/rooms'

/** These edits carry the same fields in both directions. */
export type CanvasEdit =
  | { type: typeof MSG.CANVAS_MOVE; payload: { shapeId: string; x: number; y: number } }
  | {
      type: typeof MSG.CANVAS_RESIZE
      payload: { shapeId: string; width: number; height: number; x?: number; y?: number }
    }
  | { type: typeof MSG.CANVAS_UPDATE; payload: { shapeId: string; props: Record<string, unknown> } }

/** Never spread client fields into the stored shape. Only the room stamps updatedAt. */
export function applyCanvasEdit(shape: CanvasShape, edit: CanvasEdit): CanvasShape {
  const { type, payload } = edit
  switch (type) {
    case MSG.CANVAS_MOVE:
      return { ...shape, x: payload.x, y: payload.y }
    case MSG.CANVAS_RESIZE: {
      const resized = { ...shape, width: payload.width, height: payload.height }
      if (payload.x !== undefined) resized.x = payload.x
      if (payload.y !== undefined) resized.y = payload.y
      return resized
    }
    case MSG.CANVAS_UPDATE:
      return { ...shape, props: { ...shape.props, ...payload.props } }
  }
}
