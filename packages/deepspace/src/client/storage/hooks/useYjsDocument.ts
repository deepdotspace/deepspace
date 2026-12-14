import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as Y from 'yjs'
import { MSG_YJS_SYNC, MSG_YJS_AWARENESS } from '@/shared/protocol/constants'
import {
  Awareness,
  type AwarenessOrigin,
  MSG_AWARENESS,
  MSG_SYNC,
  awarenessFrame,
  createDecoder,
  readSyncStep,
  readVarUint,
  readVarUint8Array,
} from '@/shared/protocol/yjs'

/** Never answer a new document's handshake with another document or reader's state. */
export function useYjsDocument(key: string, scope: string | object | undefined) {
  const resource = useMemo(() => {
    const doc = new Y.Doc()
    return { doc, awareness: new Awareness(doc) }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- these keys own the resource lifetime
  }, [key, scope])

  useEffect(
    () => () => {
      resource.awareness.destroy()
      resource.doc.destroy()
    },
    [resource],
  )
  return resource
}

/** A delayed editor callback belongs to the field and permission it captured. */
export function useYjsTextBinding(doc: Y.Doc, fieldName: string, canWrite: boolean) {
  const field = useMemo(() => doc.getText(fieldName), [doc, fieldName])
  const [draft, setDraft] = useState(() => ({ field, text: field.toString() }))
  if (draft.field !== field) setDraft({ field, text: field.toString() })

  const current = useRef<{ field: Y.Text; canWrite: boolean } | null>(null)
  useLayoutEffect(() => {
    current.current = { field, canWrite }
    return () => {
      current.current = null
    }
  }, [field, canWrite])

  const syncText = useCallback(() => {
    const text = field.toString()
    setDraft((prev) => (prev.field !== field || prev.text === text ? prev : { field, text }))
  }, [field])

  const setText = useCallback(
    (text: string) => {
      if (current.current?.field !== field || current.current.canWrite !== canWrite) return
      setDraft({ field, text })
      if (!canWrite) return
      doc.transact(() => {
        field.delete(0, field.length)
        field.insert(0, text)
      })
    },
    [doc, field, canWrite],
  )

  return { field, text: draft.text, setText, syncText }
}

/** Fields share the record socket, so ignore frames addressed to another field. */
export function receiveYjsFrame(awareness: Awareness, data: ArrayBuffer, docKey?: string) {
  const decoder = createDecoder(new Uint8Array(data))
  const type = readVarUint(decoder)
  const sync = docKey === undefined ? MSG_SYNC : MSG_YJS_SYNC
  const presence = docKey === undefined ? MSG_AWARENESS : MSG_YJS_AWARENESS
  if (type !== sync && type !== presence) return
  if (docKey !== undefined && new TextDecoder().decode(readVarUint8Array(decoder)) !== docKey)
    return
  if (type === sync) {
    const syncType = readVarUint(decoder)
    return readSyncStep(awareness.doc, decoder, syncType, 'server', docKey)
  }
  try {
    awareness.applyUpdate(readVarUint8Array(decoder))
  } catch {
    // A malformed ephemeral peer update must not interrupt document sync.
  }
}

export function relayLocalAwareness(
  awareness: Awareness,
  send: (frame: Uint8Array) => void,
  docKey?: string,
) {
  function relay(
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin?: AwarenessOrigin,
  ) {
    if (origin === 'remote' || origin === 'timeout') return
    const clients = added.concat(updated, removed)
    if (clients.length) send(awarenessFrame(docKey, awareness.encodeUpdate(clients)))
  }
  awareness.on('update', relay)
  return () => awareness.off('update', relay)
}
