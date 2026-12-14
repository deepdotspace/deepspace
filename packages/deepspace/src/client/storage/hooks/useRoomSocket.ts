import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getAuthToken } from '../../auth'
import { useRecordAuth } from '../context'
import { connectRoom, type JsonRoom } from '../room-socket'
import {
  dispatch,
  encode,
  type ClientMessage,
  type MessageHandlers,
  type ServerMessage,
} from '@/shared/protocol/messages'

interface RoomEvents {
  handlers: MessageHandlers<ServerMessage>
  /** Clear snapshots only on a room or reader change. */
  reset(): void
  /** Settle requests and revoke local write access whenever the socket goes away. */
  disconnect?(unmounted: boolean): void
}

/** The JSON rooms share transport and auth. Each hook owns its snapshots and receipts. */
export function useRoomSocket(kind: JsonRoom, roomId: string, events: RoomEvents) {
  const auth = useRecordAuth()
  const tokenProvider = auth?.getAuthToken ?? getAuthToken
  const reader = auth?.userProfile?.id
  const loading = auth?.userProfileLoading ?? false
  const [connected, setConnected] = useState(false)
  // Callbacks retained by an old render must never follow a ref into another room.
  const connection = useMemo(
    () => ({ kind, roomId, reader, tokenProvider, loading, socket: null as WebSocket | null }),
    [kind, roomId, reader, tokenProvider, loading],
  )
  const [current, setCurrent] = useState(connection)
  if (current !== connection) {
    setCurrent(connection)
    setConnected(false)
    events.reset()
  }
  const eventsRef = useRef(events)
  eventsRef.current = events

  useEffect(() => {
    if (connection.loading) return
    const { kind, roomId, tokenProvider } = connection
    const stop = connectRoom(kind, roomId, tokenProvider, {
      open(socket) {
        connection.socket = socket
        setConnected(true)
      },
      message(_, data) {
        dispatch<ServerMessage>(data, eventsRef.current.handlers)
      },
      disconnect() {
        connection.socket = null
        setConnected(false)
        eventsRef.current.disconnect?.(false)
      },
    })
    return () => {
      stop()
      connection.socket = null
      eventsRef.current.disconnect?.(true)
    }
  }, [connection])

  const send = useCallback(
    (message: ClientMessage): boolean => {
      const ws = connection.socket
      if (!ws || ws.readyState !== WebSocket.OPEN) return false
      ws.send(encode(message))
      return true
    },
    [connection],
  )

  return { connected, send }
}
