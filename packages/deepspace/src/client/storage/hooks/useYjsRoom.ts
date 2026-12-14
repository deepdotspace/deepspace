/**
 * useYjsRoom — Connect to a dedicated YjsRoom Durable Object.
 *
 * Unlike useYjsField (which piggybacks on RecordRoom's WebSocket),
 * this hook opens a direct WebSocket to a YjsRoom DO at /ws/yjs/:docId.
 * Each document gets its own DO for horizontal scaling.
 *
 * @example
 * const { doc, text, setText, connected, synced, canWrite } = useYjsRoom(docId, 'content')
 */

import { useState, useEffect, useCallback, useRef } from 'react'
import * as Y from 'yjs'
import { getAuthToken } from '../../auth'
import { useRecordAuth } from '../context'
import { connectRoom } from '../room-socket'
import {
  receiveYjsFrame,
  relayLocalAwareness,
  useYjsDocument,
  useYjsTextBinding,
} from './useYjsDocument'
import {
  YJS_DOCUMENT_DELETED_CLOSE_CODE,
  type Awareness,
  encodeUpdate,
} from '@/shared/protocol/yjs'

const UPDATE_BATCH_DELAY_MS = 16

// ============================================================================
// Hook
// ============================================================================

export interface UseYjsRoomResult {
  /** The Yjs document */
  doc: Y.Doc
  /** Awareness instance for presence/typing state */
  awareness: Awareness
  /** Current text content (for the specified field) */
  text: string
  /** Set text (replaces full content) */
  setText: (value: string) => void
  /** Whether the current WebSocket transport is open */
  connected: boolean
  /** Whether initial sync is complete */
  synced: boolean
  /** Whether user has write access */
  canWrite: boolean
  /** Whether the server has resolved this connection's write permission */
  writeAuthResolved: boolean
  /** The document was deleted on the server (`clearYjsDocument`); the hook no longer reconnects. */
  deleted: boolean
}

/**
 * Connect to a YjsRoom DO for collaborative editing.
 *
 * @param docId - Document identifier (maps to DO name)
 * @param fieldName - Y.Text field name within the Y.Doc
 */
export function useYjsRoom(docId: string, fieldName: string): UseYjsRoomResult {
  const [connected, setConnected] = useState(false)
  const [syncedDocId, setSyncedDocId] = useState<string | null>(null)
  const [canWrite, setCanWrite] = useState(false)
  const [writeAuthResolved, setWriteAuthResolved] = useState(false)
  const [deletedDocId, setDeletedDocId] = useState<string | null>(null)
  const [, setUpdateCount] = useState(0)
  const synced = syncedDocId === docId

  const auth = useRecordAuth()
  const tokenProvider = auth?.getAuthToken ?? getAuthToken
  const loading = auth?.userProfileLoading ?? false
  const { doc, awareness } = useYjsDocument(docId, auth?.userProfile?.id)

  const wsRef = useRef<WebSocket | null>(null)
  /** The docId the server deleted. Checked by every connect, whatever triggers it. */
  const deletedRef = useRef<string | null>(null)
  const pendingUpdateRef = useRef<Uint8Array | null>(null)
  const updateBatchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const { field: yText, text, setText, syncText } = useYjsTextBinding(doc, fieldName, canWrite)

  const flushPendingUpdate = useCallback(() => {
    const socket = wsRef.current
    if (updateBatchTimerRef.current) clearTimeout(updateBatchTimerRef.current)
    updateBatchTimerRef.current = null
    const update = pendingUpdateRef.current
    pendingUpdateRef.current = null
    if (!update || !socket || socket.readyState !== WebSocket.OPEN) return

    socket.send(encodeUpdate(update).buffer)
  }, [])

  // Switch text and permissions together, before effects in the new field can run.
  const [field, setField] = useState(yText)
  if (field !== yText) {
    setField(yText)
    setConnected(false)
    setSyncedDocId(null)
    setCanWrite(false)
    setWriteAuthResolved(false)
  }

  useEffect(() => {
    yText.observe(syncText)
    return () => yText.unobserve(syncText)
  }, [yText, syncText])

  useEffect(() => {
    if (deletedRef.current === docId || loading) return
    function disconnect() {
      wsRef.current = null
      setConnected(false)
      setSyncedDocId(null)
      setCanWrite(false)
      setWriteAuthResolved(false)
    }
    // Advance the local clock past the server's disconnect tombstone before
    // replaying our state. Only the renewal on the open socket is transmitted.
    function renewLocalAwareness() {
      const local = awareness.getLocalState()
      if (local) awareness.setLocalState(local)
    }

    disconnect()
    const stop = connectRoom('yjs', docId, tokenProvider, {
      beforeConnect: renewLocalAwareness,
      open(socket) {
        wsRef.current = socket
        setConnected(true)
        renewLocalAwareness()
      },
      message(socket, data, ready) {
        if (typeof data === 'string') {
          try {
            const msg = JSON.parse(data)
            if (msg?.type === 'auth' && typeof msg.canWrite === 'boolean') {
              ready()
              setCanWrite(msg.canWrite)
              setWriteAuthResolved(true)
            }
          } catch {
            // Ignore malformed control frames.
          }
          return
        }
        const result = receiveYjsFrame(awareness, data)
        if (!result) return
        if (result.response) socket.send(result.response.buffer)
        if (result.type === 'step2') syncText()
        if (result.type === 'update') setUpdateCount((c) => c + 1)
        else setSyncedDocId(docId)
      },
      disconnect,
      terminal(event) {
        if (event?.code !== YJS_DOCUMENT_DELETED_CLOSE_CODE) return false
        deletedRef.current = docId
        setDeletedDocId(docId)
        return true
      },
    })

    return () => {
      // Drain this document's batch before closing its socket.
      flushPendingUpdate()
      stop()
      wsRef.current = null
    }
  }, [awareness, docId, flushPendingUpdate, loading, tokenProvider, syncText])

  useEffect(() => {
    const stop = relayLocalAwareness(awareness, (frame) => {
      const socket = wsRef.current
      if (socket?.readyState === WebSocket.OPEN) socket.send(frame.buffer)
    })
    return () => {
      stop()
      awareness.setLocalState(null)
    }
  }, [awareness])

  // Send local Y.Doc updates to server
  useEffect(() => {
    const handler = (update: Uint8Array, origin: unknown) => {
      if (origin === 'server') return
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return

      pendingUpdateRef.current = pendingUpdateRef.current
        ? Y.mergeUpdates([pendingUpdateRef.current, update])
        : update
      updateBatchTimerRef.current ??= setTimeout(flushPendingUpdate, UPDATE_BATCH_DELAY_MS)
    }

    doc.on('update', handler)
    return () => {
      doc.off('update', handler)
      flushPendingUpdate()
    }
  }, [doc, flushPendingUpdate])

  return {
    doc,
    awareness,
    text,
    setText,
    connected,
    synced,
    canWrite,
    writeAuthResolved,
    deleted: deletedDocId === docId,
  }
}
