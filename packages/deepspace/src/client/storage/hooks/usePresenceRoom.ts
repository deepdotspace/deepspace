/**
 * usePresenceRoom — Connect to a PresenceRoom Durable Object.
 *
 * Opens a WebSocket to /ws/presence/:scopeId for real-time presence tracking.
 * Use with any scope: canvas, doc, thread, page, etc.
 *
 * Peers can share small ephemeral state (cursor position, typing indicator,
 * viewport, selection) via updateState().
 *
 * @example
 * // Track who's on a canvas
 * const { peers, connected, updateState } = usePresenceRoom(`canvas:${canvasId}`)
 *
 * // Share cursor position
 * updateState({ cursor: { x: 100, y: 200 } })
 *
 * // Track who's viewing a thread
 * const { peers } = usePresenceRoom(`thread:${channelId}`)
 *
 * // Show typing indicator
 * updateState({ typing: true })
 */

import { useState, useCallback } from 'react'
import type { PresencePeer as PresencePeerClient } from '@/shared/types/rooms'
import { useRoomSocket } from './useRoomSocket'
import { MSG } from '@/shared/protocol/constants'
import { clientBuild } from '@/shared/protocol/messages'

// ============================================================================
// Types
// ============================================================================

export type { PresencePeer as PresencePeerClient } from '@/shared/types/rooms'

export interface UsePresenceRoomResult {
  /** All peers currently present in this scope (excludes self) */
  peers: PresencePeerClient[]
  /** Whether the WebSocket is connected */
  connected: boolean
  /** Send a state update (cursor, typing, viewport, etc.) — merges with existing state */
  updateState: (state: Record<string, unknown>) => void
}

// ============================================================================
// Hook
// ============================================================================

export function usePresenceRoom(scopeId: string): UsePresenceRoomResult {
  const [peers, setPeers] = useState<PresencePeerClient[]>([])

  const { connected, send } = useRoomSocket('presence', scopeId, {
    reset: () => setPeers([]),
    handlers: {
      [MSG.PRESENCE_SYNC]: (p) => {
        setPeers(p.peers as PresencePeerClient[])
      },
      [MSG.PRESENCE_JOIN]: (p) => {
        const peer = p.peer as PresencePeerClient
        setPeers((prev) => [...prev.filter((x) => x.userId !== peer.userId), peer])
      },
      [MSG.PRESENCE_LEAVE]: (p) => {
        setPeers((prev) => prev.filter((x) => x.userId !== p.userId))
      },
      [MSG.PRESENCE_UPDATE]: (p) => {
        setPeers((prev) =>
          prev.map((x) =>
            x.userId === p.userId ? { ...x, state: { ...x.state, ...p.state } } : x,
          ),
        )
      },
    },
  })

  const updateState = useCallback(
    (state: Record<string, unknown>) => {
      send(clientBuild.presenceUpdate(state))
    },
    [send],
  )

  return { peers, connected, updateState }
}
