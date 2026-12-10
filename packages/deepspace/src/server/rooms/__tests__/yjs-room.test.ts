/**
 * YjsRoom persistence (snapshot + update log) and server-side access
 * (internal routes, editDoc, clear).
 */
import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import * as Y from 'yjs'
import { YjsRoom } from '../yjs-room'
import { YJS_DOCUMENT_DELETED_CLOSE_CODE, YjsDocumentDeletedError, YjsUpdateMissingDependenciesError } from '../../../shared/protocol/yjs'
import {
  createDecoder,
  createEncoder,
  readVarUint,
  readVarUint8Array,
  toUint8Array,
  writeVarUint,
  writeVarUint8Array,
  MSG_AWARENESS,
  MSG_SYNC,
  MSG_SYNC_UPDATE,
} from '../../../shared/protocol/yjs'
import { applyYjsUpdate, editYjsDocument, readYjsDocument, clearYjsDocument } from '../../utils/yjs-documents'

;(globalThis as { WebSocketRequestResponsePair?: unknown }).WebSocketRequestResponsePair ??= class {
  constructor(_req: string, _resp: string) {}
}

/** Cloudflare's documented limit for one stored string or BLOB. */
const SQLITE_VALUE_LIMIT = 2 * 1024 * 1024

function makeSql(db: Database.Database, faults: { failNextWrite?: boolean } = {}): SqlStorage {
  return {
    exec(query: string, ...bindings: unknown[]) {
      if (/^(INSERT|UPDATE)/i.test(query.trim())) {
        if (faults.failNextWrite) {
          faults.failNextWrite = false
          throw new Error('SQLITE_IOERR: injected')
        }
        if (bindings.some((b) => b instanceof Uint8Array && b.byteLength > SQLITE_VALUE_LIMIT))
          throw new Error('SQLITE_TOOBIG: string or blob too big')
      }
      const isSelect = /^(SELECT|PRAGMA)/i.test(query.trim())
      if (bindings.length === 0 && !isSelect) {
        db.exec(query)
        return { toArray: () => [] }
      }
      const stmt = db.prepare(query)
      if (isSelect) {
        const rows = (stmt.all(...(bindings as never[])) as Array<Record<string, unknown>>).map((row) =>
          Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Buffer.isBuffer(v) ? new Uint8Array(v).buffer : v])),
        )
        return { toArray: () => rows }
      }
      stmt.run(...(bindings.map((b) => (b instanceof Uint8Array ? Buffer.from(b) : b)) as never[]))
      return { toArray: () => [] }
    },
    get databaseSize() {
      return 0
    },
  } as unknown as SqlStorage
}

class FakeSocket {
  sent: Uint8Array[] = []
  closed: { code: number; reason: string } | null = null
  attachment: Record<string, unknown> | null = null
  send(data: ArrayBuffer | string) {
    if (typeof data !== 'string') this.sent.push(new Uint8Array(data))
  }
  close(code: number, reason: string) {
    this.closed = { code, reason }
  }
  serializeAttachment(value: Record<string, unknown>) {
    this.attachment = value
  }
  deserializeAttachment() {
    return this.attachment
  }
}

function makeRoom(db = new Database(':memory:'), sockets: FakeSocket[] = [], faults: { failNextWrite?: boolean } = {}) {
  const state = {
    storage: {
      sql: makeSql(db, faults),
      setAlarm() {},
      // better-sqlite3 rolls the whole callback back if it throws, like the DO.
      transactionSync: <T>(fn: () => T): T => db.transaction(fn)(),
    },
    setWebSocketAutoResponse() {},
    getWebSockets: () => sockets as unknown as WebSocket[],
    acceptWebSocket() {},
  } as unknown as DurableObjectState
  class TestRoom extends YjsRoom {
    edit(fn: (doc: Y.Doc) => void) {
      this.editDoc(fn)
    }
    state_() {
      return this.readState()
    }
    connect(socket: FakeSocket, role = 'member') {
      socket.attachment = this.onConnect(socket as unknown as WebSocket, {
        userId: 'u',
        userName: 'U',
        userEmail: 'u@example.test',
        role,
      }) as unknown as Record<string, unknown>
    }
    receive(socket: FakeSocket, bytes: Uint8Array) {
      this.onBinaryMessage(socket as unknown as WebSocket, socket.attachment as never, bytes.slice().buffer)
    }
    leave(socket: FakeSocket) {
      this.onDisconnect(socket as unknown as WebSocket, socket.attachment as never)
    }
  }
  return { room: new TestRoom(state, {}), db, sockets }
}

const namespaceFor = (room: YjsRoom) => ({
  idFromName: (name: string) => name as unknown as DurableObjectId,
  get: () => ({ fetch: (input: RequestInfo, init?: RequestInit) => room.fetch(new Request(input, init)) }) as unknown as DurableObjectStub,
})

const textOf = (state: Uint8Array) => {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, state)
  return doc.getText('t').toString()
}

describe('YjsRoom', () => {
  it('appends updates to a log and restores snapshot + log after a restart', () => {
    const { room, db } = makeRoom()
    for (let i = 0; i < 5; i++) room.edit((doc) => doc.getText('t').insert(doc.getText('t').length, String(i)))
    const logged = db.prepare('SELECT COUNT(*) AS n FROM yjs_updates').get() as { n: number }
    expect(logged.n).toBe(5)
    const { room: restarted } = makeRoom(db)
    expect(textOf(restarted.state_())).toBe('01234')
  })

  it('compacts the log into the one yjs_state row every SDK version reads', () => {
    const { room, db } = makeRoom()
    for (let i = 0; i < 205; i++) room.edit((doc) => doc.getText('t').insert(0, 'x'))
    const logged = db.prepare('SELECT COUNT(*) AS n FROM yjs_updates').get() as { n: number }
    expect(logged.n).toBeLessThan(200)
    // Written once: the snapshot fits in one row, so no chunk copy of it.
    expect((db.prepare('SELECT COUNT(*) AS n FROM yjs_snapshot').get() as { n: number }).n).toBe(0)
    const single = db.prepare('SELECT doc FROM yjs_state WHERE id = 1').get() as { doc: Buffer } | undefined
    expect(textOf(new Uint8Array(single!.doc)).length).toBeGreaterThanOrEqual(200)
    expect(textOf(makeRoom(db).room.state_()).length).toBe(205)
  })

  it('refuses a server update whose dependencies the document lacks, instead of reporting it saved', async () => {
    const { room, db } = makeRoom()
    const source = new Y.Doc()
    const updates: Uint8Array[] = []
    source.on('update', (update: Uint8Array) => updates.push(update))
    source.getText('t').insert(0, 'a')
    source.getText('t').insert(1, 'b')
    // Only the second edit: it builds on the first, which the room never saw.
    await expect(applyYjsUpdate(namespaceFor(room), 'doc', updates[1])).rejects.toBeInstanceOf(YjsUpdateMissingDependenciesError)
    expect(textOf(makeRoom(db).room.state_())).toBe('')
    // Refused means refused: the dependency arriving later does not bring it back.
    await applyYjsUpdate(namespaceFor(room), 'doc', updates[0])
    expect(textOf(room.state_())).toBe('a')
    expect(textOf(makeRoom(db).room.state_())).toBe('a')
  })

  it('refuses a partly applicable server update whole, even while the room holds pending items', async () => {
    const socket = new FakeSocket()
    const { room, db } = makeRoom(undefined, [socket])
    room.connect(socket)
    const a = new Y.Doc()
    const fromA: Uint8Array[] = []
    a.on('update', (update: Uint8Array) => fromA.push(update))
    a.getText('t').insert(0, 'a')
    a.getText('t').insert(1, 'b')
    // A client sends A's second edit without the first: the live document now holds pending items.
    room.receive(socket, syncUpdate(fromA[1]))
    const b = new Y.Doc()
    b.getText('t').insert(0, 'x')
    const c = new Y.Doc()
    const fromC: Uint8Array[] = []
    c.on('update', (update: Uint8Array) => fromC.push(update))
    c.getText('u').insert(0, 'p')
    c.getText('u').insert(1, 'q')
    // B's insert would apply; C's second edit can't. Nothing of it may land.
    const partial = Y.mergeUpdates([Y.encodeStateAsUpdate(b), fromC[1]])
    await expect(applyYjsUpdate(namespaceFor(room), 'doc', partial)).rejects.toBeInstanceOf(YjsUpdateMissingDependenciesError)
    const read = (state: Uint8Array) => {
      const doc = new Y.Doc()
      Y.applyUpdate(doc, state)
      return `${doc.getText('t').toString()}|${doc.getText('u').toString()}`
    }
    expect(read(room.state_())).toBe('|')
    // A complete update still applies with pending items around.
    await applyYjsUpdate(namespaceFor(room), 'doc', Y.encodeStateAsUpdate(b))
    expect(read(makeRoom(db).room.state_())).toBe('x|')
  })

  it('sends server edits to every connected client as sync updates', () => {
    const socket = new FakeSocket()
    const { room } = makeRoom(undefined, [socket])
    room.edit((doc) => doc.getText('t').insert(0, 'hi'))
    expect(socket.sent).toHaveLength(1)
    const decoder = createDecoder(socket.sent[0])
    expect(readVarUint(decoder)).toBe(MSG_SYNC)
    expect(readVarUint(decoder)).toBe(MSG_SYNC_UPDATE)
    const client = new Y.Doc()
    Y.applyUpdate(client, readVarUint8Array(decoder))
    expect(client.getText('t').toString()).toBe('hi')
  })

  it('reads and edits through the worker helpers', async () => {
    const socket = new FakeSocket()
    const { room } = makeRoom(undefined, [socket])
    room.edit((doc) => doc.getMap('meta').set('title', 'One'))
    const ns = namespaceFor(room)
    expect((await readYjsDocument(ns, 'doc')).getMap('meta').get('title')).toBe('One')
    await editYjsDocument(ns, 'doc', (doc) => doc.getMap('meta').set('title', 'Two'))
    expect((await readYjsDocument(ns, 'doc')).getMap('meta').get('title')).toBe('Two')
    // No change, no update sent.
    const before = socket.sent.length
    await editYjsDocument(ns, 'doc', () => {})
    expect(socket.sent.length).toBe(before)
  })

  it('clears the stored document and closes sockets with the deleted code', async () => {
    const socket = new FakeSocket()
    const { room, db } = makeRoom(undefined, [socket])
    room.edit((doc) => doc.getText('t').insert(0, 'secret'))
    expect(await clearYjsDocument(namespaceFor(room), 'doc')).toBe(1)
    expect(socket.closed?.code).toBe(YJS_DOCUMENT_DELETED_CLOSE_CODE)
    for (const table of ['yjs_snapshot', 'yjs_updates', 'yjs_state'])
      expect((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, table).toBe(0)
  })

  it('refuses a body that is not a Yjs update', async () => {
    const { room } = makeRoom()
    const res = await room.fetch(new Request('https://x/internal/yjs/update', { method: 'POST', body: new Uint8Array([255, 255, 255]) }))
    expect(res.status).toBe(400)
  })

  it('sends nothing for a server edit that changes nothing', async () => {
    const { room, db } = makeRoom()
    room.edit((doc) => doc.getText('t').insert(0, 'abc'))
    room.edit((doc) => doc.getText('t').delete(0, 1))
    const ns = namespaceFor(room)
    const before = (db.prepare('SELECT COUNT(*) AS n FROM yjs_updates').get() as { n: number }).n
    for (let i = 0; i < 10; i++) await editYjsDocument(ns, 'doc', () => {})
    expect((db.prepare('SELECT COUNT(*) AS n FROM yjs_updates').get() as { n: number }).n).toBe(before)
    expect(textOf(room.state_())).toBe('bc')
  })

  it('stores a document larger than one SQLite value, and reloads it', () => {
    const { room, db } = makeRoom()
    // ~3 MB of text in one edit: the snapshot must be split across rows.
    room.edit((doc) => doc.getText('t').insert(0, 'x'.repeat(3 * 1024 * 1024)))
    const chunks = db.prepare('SELECT COUNT(*) AS n FROM yjs_snapshot').get() as { n: number }
    expect(chunks.n).toBeGreaterThan(1)
    expect((db.prepare('SELECT COUNT(*) AS n FROM yjs_state').get() as { n: number }).n).toBe(0)
    expect(textOf(makeRoom(db).room.state_()).length).toBe(3 * 1024 * 1024)
  })

  it('keeps saving after a failed write instead of freezing the document', () => {
    const socket = new FakeSocket()
    const faults = { failNextWrite: false }
    const { room, db } = makeRoom(undefined, [socket], faults)
    room.edit((doc) => doc.getText('t').insert(0, 'a'))
    faults.failNextWrite = true
    expect(() => room.edit((doc) => doc.getText('t').insert(1, 'b'))).toThrow(/injected/)
    // Clients are told to resync, and the unsaved change is not served.
    expect(socket.closed?.code).toBe(1011)
    expect(textOf(room.state_())).toBe('a')
    // The next change is stored and relayed as usual.
    socket.sent = []
    room.edit((doc) => doc.getText('t').insert(1, 'c'))
    expect(socket.sent).toHaveLength(1)
    expect(textOf(makeRoom(db).room.state_())).toBe('ac')
  })

  it('relays only the effective change, to everyone but its author', () => {
    const author = new FakeSocket()
    const peer = new FakeSocket()
    const { room, db } = makeRoom(undefined, [author, peer])
    room.connect(author)
    room.connect(peer)
    author.sent = []
    peer.sent = []
    const clientDoc = new Y.Doc()
    clientDoc.getText('t').insert(0, 'hello')
    const update = Y.encodeStateAsUpdate(clientDoc)
    room.receive(author, syncUpdate(update))
    expect(author.sent).toHaveLength(0)
    expect(peer.sent).toHaveLength(1)
    // The same update again changes nothing: not stored, not relayed.
    room.receive(author, syncUpdate(update))
    expect(peer.sent).toHaveLength(1)
    expect((db.prepare('SELECT COUNT(*) AS n FROM yjs_updates').get() as { n: number }).n).toBe(1)
  })

  it('ignores writes from viewers', () => {
    const viewer = new FakeSocket()
    const { room } = makeRoom(undefined, [viewer])
    room.connect(viewer, 'viewer')
    const clientDoc = new Y.Doc()
    clientDoc.getText('t').insert(0, 'nope')
    room.receive(viewer, syncUpdate(Y.encodeStateAsUpdate(clientDoc)))
    expect(textOf(room.state_())).toBe('')
  })

  it('reads a snapshot written by an older version', () => {
    const db = new Database(':memory:')
    const old = new Y.Doc()
    old.getText('t').insert(0, 'legacy')
    db.exec('CREATE TABLE yjs_state (id INTEGER PRIMARY KEY CHECK (id = 1), doc BLOB NOT NULL, updated_at TEXT NOT NULL)')
    db.prepare('INSERT INTO yjs_state (id, doc, updated_at) VALUES (1, ?, ?)').run(Buffer.from(Y.encodeStateAsUpdate(old)), 'x')
    expect(textOf(makeRoom(db).room.state_())).toBe('legacy')
  })

  it('keeps a cleared document deleted for good', async () => {
    const socket = new FakeSocket()
    const { room, db } = makeRoom(undefined, [socket])
    room.edit((doc) => doc.getText('t').insert(0, 'secret'))
    const ns = namespaceFor(room)
    await clearYjsDocument(ns, 'doc')
    // A tab that still holds a copy cannot push it back...
    socket.closed = null
    const stale = new Y.Doc()
    stale.getText('t').insert(0, 'secret')
    room.receive(socket, syncUpdate(Y.encodeStateAsUpdate(stale)))
    expect((socket.closed as { code: number } | null)?.code).toBe(YJS_DOCUMENT_DELETED_CLOSE_CODE)
    // ...and server reads and writes fail, also after a restart.
    expect(() => room.edit((doc) => doc.getText('t').insert(0, 'x'))).toThrow(YjsDocumentDeletedError)
    await expect(readYjsDocument(namespaceFor(makeRoom(db).room), 'doc')).rejects.toBeInstanceOf(YjsDocumentDeletedError)
    await expect(editYjsDocument(ns, 'doc', (doc) => doc.getText('t').insert(0, 'x'))).rejects.toBeInstanceOf(YjsDocumentDeletedError)
  })

  it('refuses a new socket for a deleted document with the deleted code', async () => {
    const { room } = makeRoom()
    await clearYjsDocument(namespaceFor(room), 'doc')
    const closes: number[] = []
    const previous = (globalThis as { WebSocketPair?: unknown }).WebSocketPair
    ;(globalThis as { WebSocketPair?: unknown }).WebSocketPair = class {
      0 = { accept() {} }
      1 = { accept() {}, close: (code: number) => closes.push(code) }
    }
    try {
      const upgrade = room.fetch(new Request('https://x/ws/yjs/doc', { headers: { Upgrade: 'websocket' } }))
      await upgrade.catch(() => undefined) // Node's Response refuses status 101; the close is what matters.
      expect(closes).toEqual([YJS_DOCUMENT_DELETED_CLOSE_CODE])
    } finally {
      ;(globalThis as { WebSocketPair?: unknown }).WebSocketPair = previous
    }
  })

  it('answers 410 for a deleted document on the internal routes', async () => {
    const { room } = makeRoom()
    await room.fetch(new Request('https://x/internal/yjs/clear', { method: 'POST' }))
    const res = await room.fetch(new Request('https://x/internal/yjs/state'))
    expect(res.status).toBe(410)
    expect(await res.json()).toMatchObject({ code: 'document_deleted' })
  })

  it('sends a leave newer than the last awareness state, even after hibernation', () => {
    const leaving = new FakeSocket()
    const peer = new FakeSocket()
    const sockets = [leaving, peer]
    const db = new Database(':memory:')
    const { room } = makeRoom(db, sockets)
    room.connect(leaving)
    room.connect(peer)
    room.receive(leaving, awarenessMessage(42, 7, '{"name":"A"}'))
    // A new instance stands for the woken DO: in-memory awareness is gone.
    const { room: woken } = makeRoom(db, sockets)
    peer.sent = []
    woken.leave(leaving)
    const [clientId, clock, state] = decodeAwareness(peer.sent[0])
    expect([clientId, state]).toEqual([42, 'null'])
    expect(clock).toBe(8)
  })
})

function syncUpdate(update: Uint8Array): Uint8Array {
  const enc = createEncoder()
  writeVarUint(enc, MSG_SYNC)
  writeVarUint(enc, MSG_SYNC_UPDATE)
  writeVarUint8Array(enc, update)
  return toUint8Array(enc)
}

function awarenessMessage(clientId: number, clock: number, state: string): Uint8Array {
  const inner = createEncoder()
  writeVarUint(inner, 1)
  writeVarUint(inner, clientId)
  writeVarUint(inner, clock)
  writeVarUint8Array(inner, new TextEncoder().encode(state))
  const outer = createEncoder()
  writeVarUint(outer, MSG_AWARENESS)
  writeVarUint8Array(outer, toUint8Array(inner))
  return toUint8Array(outer)
}

function decodeAwareness(bytes: Uint8Array): [number, number, string] {
  const decoder = createDecoder(bytes)
  expect(readVarUint(decoder)).toBe(MSG_AWARENESS)
  const inner = createDecoder(readVarUint8Array(decoder))
  readVarUint(inner)
  return [readVarUint(inner), readVarUint(inner), new TextDecoder().decode(readVarUint8Array(inner))]
}
