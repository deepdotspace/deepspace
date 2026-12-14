/**
 * Yjs Collaborative Editing Hooks
 *
 * Real-time collaborative editing using Yjs.
 */

import { useState, useEffect, useLayoutEffect, useRef } from 'react'
import * as Y from 'yjs'
import { useCollectionScope } from './useCollectionScope'
import { debugLog } from '../../debug'
import { getYjsDocKey } from '@/shared/protocol/yjs-doc-key'
import { MSG } from '@/shared/protocol/constants'
import { type Awareness, MSG_SYNC_UPDATE, syncFrame } from '@/shared/protocol/yjs'
import {
  receiveYjsFrame,
  relayLocalAwareness,
  useYjsDocument,
  useYjsTextBinding,
} from './useYjsDocument'

// ============================================================================
// useYjsField
// ============================================================================

export interface UseYjsFieldResult {
  /** The Yjs document for this field */
  doc: Y.Doc
  /** Awareness instance for cursor/presence sync */
  awareness: Awareness
  /** Whether initial sync is complete */
  synced: boolean
  /** Whether user has write access */
  canWrite: boolean
  /** Force re-render counter (changes when doc updates) */
  updateCount: number
}

/**
 * Hook for collaborative editing of a Yjs field.
 *
 * @param collection - Collection name
 * @param recordId - Record ID
 * @param fieldName - Field name (must be type: 'yjs' in schema)
 *
 * @example
 * const { doc, synced, canWrite } = useYjsField('documents', docId, 'content')
 * const text = doc.getText('content')
 */
export function useYjsField(
  collection: string,
  recordId: string,
  fieldName: string,
): UseYjsFieldResult {
  const { store, sendMessage, sendBinary, onBinaryMessage, registerYjsJoinHandler, ready } =
    useCollectionScope(collection, 'useYjsField')
  const [synced, setSynced] = useState(false)
  const [canWrite, setCanWrite] = useState(false)
  const [updateCount, setUpdateCount] = useState(0)
  const canWriteRef = useRef(false)
  const docKey = getYjsDocKey(collection, recordId, fieldName)

  const { doc, awareness } = useYjsDocument(docKey, store)

  const [currentDoc, setCurrentDoc] = useState(doc)
  if (currentDoc !== doc) {
    setCurrentDoc(doc)
    setSynced(false)
    setCanWrite(false)
    setUpdateCount(0)
  }

  useLayoutEffect(() => {
    canWriteRef.current = ready && canWrite
  }, [ready, canWrite])

  // Handle join response from server
  useEffect(() => {
    return registerYjsJoinHandler(docKey, setCanWrite)
  }, [docKey, registerYjsJoinHandler])

  useEffect(() => {
    return onBinaryMessage((data) => {
      const result = receiveYjsFrame(awareness, data, docKey)
      if (!result) return
      if (result.response) sendBinary(result.response)
      if (result.type !== 'update') setSynced(true)
    })
  }, [awareness, docKey, sendBinary, onBinaryMessage])

  useEffect(() => {
    if (ready) return relayLocalAwareness(awareness, sendBinary, docKey)
  }, [awareness, docKey, sendBinary, ready])

  // Join channel when ready - re-join on reconnect
  useEffect(() => {
    if (!ready) {
      // Reset state when disconnected
      debugLog('[YJS] Not ready, resetting:', docKey)
      setSynced(false)
      setCanWrite(false)
      return
    }

    debugLog('[YJS] Joining:', docKey)
    sendMessage({ type: MSG.YJS_JOIN, payload: { collection, recordId, fieldName } })

    return () => {
      // Clear local awareness state before leaving
      awareness.setLocalState(null)
      debugLog('[YJS] Leaving:', docKey)
      sendMessage({ type: MSG.YJS_LEAVE, payload: { collection, recordId, fieldName } })
    }
  }, [ready, collection, recordId, fieldName, sendMessage, docKey, awareness])

  // Send local updates to server
  useEffect(() => {
    const handleUpdate = (update: Uint8Array, origin: unknown) => {
      setUpdateCount((c) => c + 1)

      // Only send local updates when we have write permission
      if (origin === 'server' || !canWriteRef.current) return

      sendBinary(syncFrame(docKey, MSG_SYNC_UPDATE, update))
    }

    doc.on('update', handleUpdate)
    return () => {
      doc.off('update', handleUpdate)
    }
  }, [doc, docKey, sendBinary])

  // synced is only true when WebSocket is connected AND initial sync is complete
  return { doc, awareness, synced: ready && synced, canWrite: ready && canWrite, updateCount }
}

// ============================================================================
// useYjsText
// ============================================================================

export interface UseYjsTextResult {
  /** Current text content */
  text: string
  /** Set text content (replaces entire content) */
  setText: (value: string) => void
  /** Whether initial sync is complete */
  synced: boolean
  /** Whether user has write access */
  canWrite: boolean
}

/**
 * Simplified hook for collaborative text editing.
 *
 * Provides a string-based API instead of raw Yjs doc access.
 * Perfect for textarea/input fields.
 *
 * @param collection - Collection name
 * @param recordId - Record ID
 * @param fieldName - Field name (must be type: 'yjs' in schema)
 *
 * @example
 * const { text, setText, synced, canWrite } = useYjsText('documents', docId, 'content')
 *
 * <textarea
 *   value={text}
 *   onChange={(e) => setText(e.target.value)}
 *   disabled={!synced || !canWrite}
 * />
 */
export function useYjsText(
  collection: string,
  recordId: string,
  fieldName: string,
): UseYjsTextResult {
  const { doc, synced, canWrite, updateCount } = useYjsField(collection, recordId, fieldName)
  const { text, setText, syncText } = useYjsTextBinding(doc, fieldName, canWrite)
  useEffect(() => {
    if (synced) syncText()
  }, [syncText, synced, updateCount])

  return { text, setText, synced, canWrite }
}
