/**
 * Server-side access to `YjsRoom` documents from the app worker: actions,
 * agent tools, cron and HTTP routes can read a collaborative document, apply
 * an edit that every connected client receives, or delete it.
 *
 * Each helper talks to the room's internal `/internal/yjs/*` routes through a
 * Durable Object stub, the same server-only path as `disconnect-sockets`.
 * Authorize the caller first: these bypass the role check `/ws/yjs/:docId`
 * does for browsers.
 *
 * @example
 * import * as Y from 'yjs'
 * import { editYjsDocument, readYjsDocument } from 'deepspace/worker'
 *
 * const doc = await readYjsDocument(env.YJS_ROOMS, docId)
 * const title = doc.getMap('meta').get('title')
 * await editYjsDocument(env.YJS_ROOMS, docId, (d) => d.getMap('meta').set('title', 'Renamed'))
 */
import * as Y from 'yjs'
import { yjsRoomErrorFromStatus } from '../../shared/protocol/yjs'

/** The Durable Object namespace bound to `YjsRoom` (`env.YJS_ROOMS` in the scaffold). */
export type YjsRoomNamespace = Pick<DurableObjectNamespace, 'idFromName' | 'get'>

function stub(namespace: YjsRoomNamespace, docId: string): DurableObjectStub {
  return namespace.get(namespace.idFromName(docId))
}

async function expectOk(response: Response, what: string): Promise<Response> {
  if (response.ok) return response
  // The same errors the room's own server API throws.
  const roomError = yjsRoomErrorFromStatus(response.status)
  if (roomError) throw roomError
  const text = await response.text().catch(() => '')
  throw new Error(`${what} failed (${response.status})${text ? `: ${text.slice(0, 300)}` : ''}`)
}

/** The document's current state as one Yjs update (to apply to a `Y.Doc`, or store). */
export async function readYjsState(namespace: YjsRoomNamespace, docId: string): Promise<Uint8Array> {
  const response = await expectOk(await stub(namespace, docId).fetch('https://yjs-room/internal/yjs/state'), 'Reading the Yjs document')
  return new Uint8Array(await response.arrayBuffer())
}

/** A detached copy of the document; changes to it do not reach the room (use `editYjsDocument`). */
export async function readYjsDocument(namespace: YjsRoomNamespace, docId: string): Promise<Y.Doc> {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, await readYjsState(namespace, docId))
  return doc
}

/**
 * Applies a Yjs update to the room; it is persisted and sent to every
 * connected client. An update built on changes the room doesn't have throws
 * `YjsUpdateMissingDependenciesError` (it was not saved).
 */
export async function applyYjsUpdate(namespace: YjsRoomNamespace, docId: string, update: Uint8Array): Promise<void> {
  await expectOk(
    await stub(namespace, docId).fetch('https://yjs-room/internal/yjs/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: update.slice().buffer as ArrayBuffer,
    }),
    'Applying the Yjs update',
  )
}

/**
 * Reads the document, runs `edit` on a copy in one transaction, and applies
 * exactly the update that edit produced (nothing, if it changed nothing).
 * Concurrent client edits merge as usual (Yjs CRDT semantics), but the copy
 * is a snapshot: an edit computed from it (incrementing a counter, inserting
 * at the current length) can race a client making the same kind of change.
 * Each call edits as a new Yjs client, which adds a few bytes to the
 * document's state vector.
 */
export async function editYjsDocument(namespace: YjsRoomNamespace, docId: string, edit: (doc: Y.Doc) => void): Promise<void> {
  const doc = await readYjsDocument(namespace, docId)
  const updates: Uint8Array[] = []
  doc.on('update', (update: Uint8Array) => updates.push(update))
  doc.transact(() => edit(doc))
  if (updates.length > 0) await applyYjsUpdate(namespace, docId, updates.length === 1 ? updates[0] : Y.mergeUpdates(updates))
}

/**
 * Deletes the stored document for good and disconnects its clients
 * (`useYjsRoom` reports `deleted` and stops reconnecting). The room keeps a
 * permanent tombstone, so a tab that still holds a copy cannot push it back:
 * new sockets are refused and reads and writes fail with
 * `YjsDocumentDeletedError`. To empty a document but keep using it, delete
 * its content with `editYjsDocument` instead; to start over, use a new id.
 * Returns the number of sockets closed.
 */
export async function clearYjsDocument(namespace: YjsRoomNamespace, docId: string): Promise<number> {
  const response = await expectOk(await stub(namespace, docId).fetch('https://yjs-room/internal/yjs/clear', { method: 'POST' }), 'Deleting the Yjs document')
  return ((await response.json()) as { closed?: number }).closed ?? 0
}

/**
 * Closes every socket so clients reconnect and the app worker checks their
 * role again. Roles are only checked when a socket connects: call this after
 * removing someone's access (for example from a `documents` record's editors).
 */
export async function refreshYjsDocumentAccess(namespace: YjsRoomNamespace, docId: string): Promise<number> {
  const response = await expectOk(
    await stub(namespace, docId).fetch('https://yjs-room/internal/disconnect-sockets', {
      method: 'POST',
      body: JSON.stringify({ code: 1012, reason: 'access-changed' }),
    }),
    'Refreshing Yjs access',
  )
  return ((await response.json()) as { closed?: number }).closed ?? 0
}
