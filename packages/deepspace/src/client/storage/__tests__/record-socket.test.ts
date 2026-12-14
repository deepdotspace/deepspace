/**
 * RecordSocket lifecycle — the race-sensitive engine both providers share.
 *
 * These tests pin the behavior that used to live (duplicated and drifted) in
 * context.tsx and RecordScope.tsx: the connect-token guard around the async
 * auth-token fetch, resubscribe-on-open, reset-to-loading on close, the
 * confirmed-write outbox, exponential backoff, identity-change reconnects,
 * zombie-reconnect prevention on teardown, and the message dispatch.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { MAX_UNANSWERED_SENDS, RecordSocket } from '../record-socket'
import { WriteUnconfirmedError } from '../errors'
import { CONFIRMED_WRITE_RETRY_MS, MSG } from '../../../shared/protocol/constants'
import { RecordStore } from '../store'
import { reconnectDelay, STABLE_CONNECTION_MS } from '../record-matching'
import type { Query } from '../types'
import {
  APP_PAUSED_FRAME,
  CLOSE_APP_NOT_FOUND,
  CLOSE_APP_NOT_FOUND_REASON,
  CLOSE_APP_RESUMED,
} from '../../../shared/protocol/app-availability'
import {
  HELD_LONG_ENOUGH_MS,
  RECHECK_FIRST_DELAYS_MS,
  getAppAvailability,
  markAppAvailable,
  resetAppAvailabilityForTests,
} from '../../platform/app-availability'
import { FakeWebSocket } from './fake-record-socket'

function fakeStore() {
  return Object.assign(new RecordStore(), {
    setQueryResult: vi.fn(),
    applyChange: vi.fn(),
    hasRecord: vi.fn(() => false),
    setError: vi.fn(),
    resetToLoading: vi.fn(),
  })
}

function fakeListeners() {
  return {
    onStatus: vi.fn(),
    onReady: vi.fn(),
    onRole: vi.fn(),
    onUsers: vi.fn(),
    onSchemas: vi.fn(),
    onPermissionError: vi.fn(),
    onValidationError: vi.fn(),
  }
}

interface Harness {
  socket: RecordSocket
  store: ReturnType<typeof fakeStore>
  listeners: ReturnType<typeof fakeListeners>
  getToken: ReturnType<typeof vi.fn>
  /** The most recently created socket instance. */
  ws(): FakeWebSocket
}

function makeSocket(over: { getToken?: () => Promise<string | null> } = {}): Harness {
  const store = fakeStore()
  const listeners = fakeListeners()
  const getToken = vi.fn(over.getToken ?? (async () => 'jwt-token'))
  const socket = new RecordSocket({
    roomId: 'app:test',
    store,
    getToken,
    listeners,
    wsUrl: 'https://example.test',
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
  })
  return {
    socket,
    store,
    listeners,
    getToken,
    ws: () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1],
  }
}

const QUERY_KEY = JSON.stringify({ collection: 'todos', where: { done: false } })

describe('access removal with an ID-only delete', () => {
  it.each<{ name: string; query: Query }>([
    { name: 'ordinary', query: { collection: 'todos' } },
    { name: 'filtered', query: { collection: 'todos', where: { done: false } } },
    { name: 'ordered', query: { collection: 'todos', orderBy: 'title' } },
    { name: 'limited', query: { collection: 'todos', limit: 2 } },
  ])('removes the cached row from a $name query', async ({ query }) => {
    const store = new RecordStore()
    const queryKey = JSON.stringify(query)
    store.initQuery(queryKey)
    const socket = new RecordSocket({
      roomId: 'app:test',
      store,
      getToken: async () => 'jwt-token',
      listeners: fakeListeners(),
      wsUrl: 'https://example.test',
      WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
    })
    await socket.connect()
    const ws = FakeWebSocket.instances[0]
    ws.serverOpen()
    const records = ['revoked', 'retained'].map((recordId) => ({
      recordId,
      data: { title: recordId, done: false },
      createdBy: 'owner',
      createdAt: '2026-10-15',
      updatedAt: '2026-10-15',
    }))
    ws.serverMessage(MSG.QUERY_RESULT, { subscriptionId: 'sub-1', records })
    expect(store.getSnapshot(queryKey).records).toHaveLength(2)
    const subscriptionsBefore = ws.sentOfType(MSG.SUBSCRIBE).length

    ws.serverMessage(MSG.RECORD_CHANGE, {
      collection: 'todos',
      record: { recordId: 'revoked' },
      changeType: 'delete',
    })

    if (query.orderBy !== undefined || query.limit !== undefined) {
      expect(ws.sentOfType(MSG.SUBSCRIBE)).toHaveLength(subscriptionsBefore + 1)
      ws.serverMessage(MSG.QUERY_RESULT, { subscriptionId: 'sub-1', records: [records[1]] })
    }
    expect(store.getSnapshot(queryKey).records).toEqual([records[1]])
    socket.destroy()
  })
})

beforeEach(() => {
  vi.useFakeTimers()
  // The reconnect jitter's midpoint, so backoff delays are exact (1s, 2s, 4s...).
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  FakeWebSocket.instances = []
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ── connect / token race ─────────────────────────────────────────────────────

describe('connect', () => {
  it('builds the URL from wsUrl + path prefix + token', async () => {
    const h = makeSocket()
    await h.socket.connect()
    expect(h.ws().url).toBe('wss://example.test/ws/app:test?token=jwt-token&ds_wait=1')
  })

  it('connects tokenless when the token fetch fails (server decides)', async () => {
    const h = makeSocket({
      getToken: async () => {
        throw new Error('auth down')
      },
    })
    await h.socket.connect()
    expect(h.ws().url).not.toContain('token=')
  })

  it('a disconnect() during the token await wins — no socket is created', async () => {
    let release!: (v: string) => void
    const h = makeSocket({ getToken: () => new Promise((r) => (release = r)) })
    const pending = h.socket.connect()
    h.socket.disconnect() // races in while connect awaits the token
    release('late-token')
    await pending
    expect(FakeWebSocket.instances).toHaveLength(0)
  })

  it('a newer connect() supersedes an older one still awaiting its token', async () => {
    const releases: Array<(v: string) => void> = []
    const h = makeSocket({ getToken: () => new Promise((r) => releases.push(r)) })
    const first = h.socket.connect()
    const second = h.socket.connect()
    releases[0]('token-one') // the superseded connect resolves late…
    releases[1]('token-two')
    await Promise.all([first, second])
    // …and must NOT have opened a second socket.
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(h.ws().url).toContain('token=token-two')
  })

  it('is a no-op while a socket is OPEN or CONNECTING with the same identity', async () => {
    const h = makeSocket()
    await h.socket.connect('user-1')
    expect(FakeWebSocket.instances).toHaveLength(1)
    await h.socket.connect('user-1') // CONNECTING → no-op
    h.ws().serverOpen()
    await h.socket.connect('user-1') // OPEN, same identity → no-op
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('an identity change on an OPEN socket forces a reconnect', async () => {
    const h = makeSocket()
    await h.socket.connect('') // anonymous
    h.ws().serverOpen()
    const anonWs = h.ws()

    await h.socket.connect('user-1') // signed in mid-connection
    expect(FakeWebSocket.instances).toHaveLength(2)
    expect(h.ws()).not.toBe(anonWs)
    // the old socket was torn down silently — no disconnected status, no
    // zombie reconnect from ITS onclose
    expect(anonWs.onclose).toBeNull()
    expect(h.listeners.onStatus).not.toHaveBeenCalledWith('disconnected')
  })
})

describe('registry persistence across socket swaps', () => {
  it('a replacement socket sharing the registries resubscribes the old subscriptions', async () => {
    const store = fakeStore()
    const listeners = fakeListeners()
    const config = {
      roomId: 'app:test',
      store,
      getToken: async () => 'jwt',
      listeners,
      wsUrl: 'https://example.test',
      WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
    }
    const first = new RecordSocket(config)
    store.registerSubscription('sub-1', QUERY_KEY)
    await first.connect('')
    first.destroy()

    // Auth changed → the provider recreates the socket with the same
    // registries; hook-registered subscriptions must survive the swap.
    const second = new RecordSocket(config)
    await second.connect('user-1')
    FakeWebSocket.instances.at(-1)!.serverOpen()
    expect(FakeWebSocket.instances.at(-1)!.sentOfType(MSG.SUBSCRIBE)).toHaveLength(1)
  })
})

// ── open: resubscribe ────────────────────────────────────────────────────────

describe('open', () => {
  it('reports connected and re-subscribes every registered query', async () => {
    const h = makeSocket()
    h.store.registerSubscription('sub-1', QUERY_KEY)
    await h.socket.connect()
    h.ws().serverOpen()

    expect(h.listeners.onStatus).toHaveBeenCalledWith('connected')
    const subs = h.ws().sentOfType(MSG.SUBSCRIBE)
    expect(subs).toHaveLength(1)
    expect(subs[0].payload).toEqual({ subscriptionId: 'sub-1', query: JSON.parse(QUERY_KEY) })
  })

  it('USER_INFO marks ready, reports the role, and auto-requests the user list', async () => {
    const h = makeSocket()
    await h.socket.connect()
    h.ws().serverOpen()
    h.ws().serverMessage(MSG.USER_INFO, { role: 'admin' })

    expect(h.listeners.onRole).toHaveBeenCalledWith('admin')
    expect(h.listeners.onReady).toHaveBeenCalledWith(true)
    expect(h.ws().sentOfType(MSG.USER_LIST)).toHaveLength(1)
  })
})

// ── close: settlement + backoff ──────────────────────────────────────────────

describe('close', () => {
  it('closes a connection whose peer stopped answering, and leaves a quiet healthy one alone', async () => {
    // A peer that stops answering without closing leaves the socket
    // ESTABLISHED: nothing is lost, so nothing retransmits, so no close event
    // is ever coming. Measured against a frozen peer, an unprobed socket
    // stayed open indefinitely — so every mechanism below (stale queries,
    // 'disconnected', backoff reconnect) simply never ran.
    const h = makeSocket()
    h.store.registerSubscription('sub-1', QUERY_KEY)
    await h.socket.connect()
    h.ws().serverOpen()

    // Quiet but healthy: the runtime answers each probe. Nothing should fire.
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(15_000)
      h.ws().onmessage?.({ data: 'pong' })
    }
    expect(h.ws().sent.filter((s) => s === 'ping').length).toBeGreaterThan(0)
    expect(h.ws().readyState).toBe(1)
    expect(h.store.resetToLoading).not.toHaveBeenCalled()

    // The peer goes silent. The connection is still perfectly fine.
    const silentWs = h.ws()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(silentWs.readyState).toBe(3)
    expect(h.listeners.onStatus).toHaveBeenCalledWith('disconnected')
    expect(h.store.resetToLoading).toHaveBeenCalledWith(QUERY_KEY)
  })

  it('does not probe a connection that is already carrying traffic', async () => {
    // Live updates already prove the peer is answering; a probe on top of
    // them would be pure noise.
    const h = makeSocket()
    await h.socket.connect()
    h.ws().serverOpen()

    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(14_000)
      h.ws().serverMessage('CHANGE', { collection: 'todos' })
    }
    expect(h.ws().sent.filter((s) => s === 'ping')).toEqual([])
    expect(h.ws().readyState).toBe(1)
  })

  it('probes before closing when the first heartbeat callback resumes late', async () => {
    let monotonicNow = 0
    vi.spyOn(performance, 'now').mockImplementation(() => monotonicNow)
    const h = makeSocket()
    await h.socket.connect()
    h.ws().serverOpen()

    // Model a throttled/backgrounded event loop: wall/monotonic time advances,
    // but only the first queued interval callback is allowed to run.
    monotonicNow = 60_000
    await vi.advanceTimersToNextTimerAsync()
    expect(h.ws().sent.filter((message) => message === 'ping')).toHaveLength(1)
    expect(h.ws().readyState).toBe(1)

    monotonicNow = 75_000
    await vi.advanceTimersToNextTimerAsync()
    expect(h.ws().readyState).toBe(1)

    monotonicNow = 90_000
    await vi.advanceTimersToNextTimerAsync()
    expect(h.ws().readyState).toBe(3)
  })

  it('reprobes when the scheduler resumes with a pre-suspension ping outstanding', async () => {
    let monotonicNow = 0
    vi.spyOn(performance, 'now').mockImplementation(() => monotonicNow)
    const h = makeSocket()
    await h.socket.connect()
    h.ws().serverOpen()

    monotonicNow = 15_000
    await vi.advanceTimersToNextTimerAsync()
    expect(h.ws().sent.filter((message) => message === 'ping')).toHaveLength(1)

    // The runtime may already have queued a pong, but its message task cannot
    // run while the event loop is suspended. The first resumed timer must not
    // win that task-source race by closing the socket.
    monotonicNow = 90_000
    await vi.advanceTimersToNextTimerAsync()
    expect(h.ws().sent.filter((message) => message === 'ping')).toHaveLength(2)
    expect(h.ws().readyState).toBe(1)

    monotonicNow = 105_000
    await vi.advanceTimersToNextTimerAsync()
    expect(h.ws().readyState).toBe(1)

    monotonicNow = 120_000
    await vi.advanceTimersToNextTimerAsync()
    expect(h.ws().readyState).toBe(3)
  })

  it('clears an outstanding probe on any inbound frame', async () => {
    const h = makeSocket()
    await h.socket.connect()
    h.ws().serverOpen()

    await vi.advanceTimersByTimeAsync(15_000)
    expect(h.ws().sent.at(-1)).toBe('ping')
    h.ws().serverMessage('CHANGE', { collection: 'todos' })
    await vi.advanceTimersByTimeAsync(29_999)
    expect(h.ws().readyState).toBe(1)
  })

  it('resets queries to loading and schedules backoff', async () => {
    const h = makeSocket()
    h.store.registerSubscription('sub-1', QUERY_KEY)
    await h.socket.connect()
    h.ws().serverOpen()

    h.ws().serverDrop()
    expect(h.listeners.onStatus).toHaveBeenCalledWith('disconnected')
    expect(h.listeners.onReady).toHaveBeenCalledWith(false)
    expect(h.store.resetToLoading).toHaveBeenCalledWith(QUERY_KEY)

    // Backoff: first retry at 1s.
    expect(FakeWebSocket.instances).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('backs off exponentially, and resets only after a connection stayed up', async () => {
    const h = makeSocket()
    await h.socket.connect()
    h.ws().serverOpen()

    // Drop repeatedly: delays 1s, 2s, 4s…
    h.ws().serverDrop()
    await vi.advanceTimersByTimeAsync(999)
    expect(FakeWebSocket.instances).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeWebSocket.instances).toHaveLength(2)

    h.ws().serverDrop()
    await vi.advanceTimersByTimeAsync(1999)
    expect(FakeWebSocket.instances).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeWebSocket.instances).toHaveLength(3)

    // A room that accepts the socket and drops it at once is still failing:
    // the next delay keeps doubling (4s), so it isn't retried every second.
    h.ws().serverOpen()
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
    h.ws().serverDrop()
    await vi.advanceTimersByTimeAsync(3999)
    expect(FakeWebSocket.instances).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeWebSocket.instances).toHaveLength(4)

    // A connection that stayed up resets the counter → next delay is 1s.
    h.ws().serverOpen()
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
    await vi.advanceTimersByTimeAsync(STABLE_CONNECTION_MS)
    h.ws().serverDrop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeWebSocket.instances).toHaveLength(5)
  })

  it('jitters the delay so a room that drops every tab is not hit in one instant', () => {
    expect(reconnectDelay(0, () => 0)).toBe(800)
    expect(reconnectDelay(0, () => 1)).toBe(1200)
    expect(reconnectDelay(10, () => 0.5)).toBe(30_000)
  })

  it('server-initiated 1012 close reconnects and fully resubscribes (state-refresh)', async () => {
    // Mirrors BaseRoom.disconnectAllSockets kicking a client after an
    // out-of-band write: the close code must NOT be treated as terminal — the
    // client reconnects and re-subscribes so fresh QUERY_RESULTs replace the
    // stale store contents.
    const h = makeSocket()
    h.store.registerSubscription('sub-1', QUERY_KEY)
    await h.socket.connect()
    h.ws().serverOpen()
    // Complete the handshake so the backoff counter is at 0 (next delay = 1s).
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })

    h.ws().serverClose(1012, 'state-refresh')
    expect(h.store.resetToLoading).toHaveBeenCalledWith(QUERY_KEY)
    expect(FakeWebSocket.instances).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeWebSocket.instances).toHaveLength(2) // reconnected

    // The reconnected socket re-subscribes every active query on open.
    h.ws().serverOpen()
    expect(h.ws().sentOfType(MSG.SUBSCRIBE)).toHaveLength(1)
  })

  it('a clean 1000 close is NOT terminal — it still reconnects', async () => {
    // Guards against a future regression where someone special-cases
    // wasClean/1000 as "do not reconnect": a server that closes cleanly to
    // force a resync must still bring the client back.
    const h = makeSocket()
    await h.socket.connect()
    h.ws().serverOpen()

    h.ws().serverClose(1000, 'normal')
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('disconnect() cancels the scheduled reconnect and resets backoff', async () => {
    const h = makeSocket()
    await h.socket.connect()
    h.ws().serverOpen()
    h.ws().serverDrop() // schedules the 1s retry

    h.socket.disconnect()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(FakeWebSocket.instances).toHaveLength(1) // no zombie reconnect
    expect(h.listeners.onStatus).toHaveBeenLastCalledWith('connecting')
  })

  it('destroy() tears down without touching listeners (owner unmounted)', async () => {
    const h = makeSocket()
    await h.socket.connect()
    h.ws().serverOpen()
    h.listeners.onStatus.mockClear()

    h.socket.destroy()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(h.listeners.onStatus).not.toHaveBeenCalled()
    // and it stays dead
    await h.socket.connect()
    expect(FakeWebSocket.instances).toHaveLength(1)
  })
})

// ── confirmations ────────────────────────────────────────────────────────────

describe('sendConfirmed', () => {
  async function readySocket() {
    const h = makeSocket()
    await h.socket.connect()
    h.ws().serverOpen()
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
    return h
  }

  function writes(h: Harness, type = 'mutate') {
    return h.ws().sentOfType(type) as unknown as Array<{ payload: { requestId: string; n?: number } }>
  }

  function lastWrite(h: Harness, type = 'mutate') {
    return writes(h, type).at(-1)!
  }

  function ack(h: Harness, requestId: string, success: boolean, extra: Record<string, unknown> = {}) {
    h.ws().serverMessage(MSG.ACK, { requestId, success, ...extra })
  }

  it('resolves on ACK success with the extra payload', async () => {
    const h = await readySocket()
    const promise = h.socket.sendConfirmed({ type: 'mutate', payload: { a: 1 } })
    ack(h, lastWrite(h).payload.requestId, true, { recordId: 'r1' })
    await expect(promise).resolves.toEqual({ recordId: 'r1' })
  })

  it('rejects on ACK failure with the server error', async () => {
    const h = await readySocket()
    const promise = h.socket.sendConfirmed({ type: 'mutate', payload: {} })
    ack(h, lastWrite(h).payload.requestId, false, { error: 'denied' })
    await expect(promise).rejects.toThrow('denied')
  })

  it('rejects with not_ready before the room has ever been ready', async () => {
    const h = makeSocket()
    await expect(h.socket.sendConfirmed({ type: 'mutate', payload: {} })).rejects.toMatchObject({
      name: 'RecordRoomNotReadyError',
      code: 'not_ready',
    })
  })

  it('with waitForReadyMs, holds a write made before the first connection and sends it once ready', async () => {
    const h = makeSocket()
    const write = h.socket.sendConfirmed({ type: 'mutate', payload: { n: 1 } }, 10000, 5000)
    await h.socket.connect()
    h.ws().serverOpen()
    expect(writes(h)).toHaveLength(0)
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
    ack(h, lastWrite(h).payload.requestId, true)
    await expect(write).resolves.toEqual({})
  })

  it('with waitForReadyMs, rejects not_ready when the room is not ready in time', async () => {
    const h = makeSocket()
    const write = h.socket.sendConfirmed({ type: 'mutate', payload: {} }, 10000, 2000)
    const assertion = expect(write).rejects.toMatchObject({ code: 'not_ready' })
    await vi.advanceTimersByTimeAsync(2001)
    await assertion
  })

  it('holds writes through a dropped connection and resends them in order after the handshake', async () => {
    const h = await readySocket()
    const first = h.socket.sendConfirmed({ type: 'mutate', payload: { n: 1 } })
    h.ws().serverDrop()
    const second = h.socket.sendConfirmed({ type: 'mutate', payload: { n: 2 } })

    await vi.advanceTimersByTimeAsync(1000)
    h.ws().serverOpen()
    expect(h.ws().sentOfType('mutate')).toHaveLength(0)
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })

    const resent = writes(h)
    expect(resent.map((m) => m.payload.n)).toEqual([1, 2])
    ack(h, resent[0].payload.requestId, true)
    ack(h, resent[1].payload.requestId, true)
    await expect(first).resolves.toEqual({})
    await expect(second).resolves.toEqual({})
  })

  it('resends under the same requestId, so the room can answer a repeat with the first outcome', async () => {
    const h = await readySocket()
    const write = h.socket.sendConfirmed({ type: MSG.DELETE, payload: {} })
    const first = lastWrite(h, MSG.DELETE).payload.requestId
    h.ws().serverDrop()
    await vi.advanceTimersByTimeAsync(1000)
    h.ws().serverOpen()
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
    expect(lastWrite(h, MSG.DELETE).payload.requestId).toBe(first)
    ack(h, first, true)
    await expect(write).resolves.toEqual({})
  })

  it('reports the server refusing a resent write as a refusal', async () => {
    const h = await readySocket()
    const write = h.socket.sendConfirmed({ type: MSG.PUT, payload: {} })
    h.ws().serverDrop()
    await vi.advanceTimersByTimeAsync(1000)
    h.ws().serverOpen()
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
    ack(h, lastWrite(h, MSG.PUT).payload.requestId, false, { error: "Required field 'title' is missing" })
    await expect(write).rejects.toThrow("Required field 'title' is missing")
  })

  it('fails a write the room leaves unanswered on every one of MAX_UNANSWERED_SENDS connections', async () => {
    const h = await readySocket()
    const write = h.socket.sendConfirmed({ type: 'mutate', payload: {} }, 5000)
    const rejection = expect(write).rejects.toBeInstanceOf(WriteUnconfirmedError)
    for (let attempt = 1; attempt < MAX_UNANSWERED_SENDS; attempt++) {
      await vi.advanceTimersByTimeAsync(5000)
      await vi.advanceTimersByTimeAsync(30_000)
      h.ws().serverOpen()
      h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
    }
    await vi.advanceTimersByTimeAsync(5000)
    await rejection
  })

  it('never fails a write for waiting offline, however long', async () => {
    const h = await readySocket()
    h.ws().serverDrop()
    const write = h.socket.sendConfirmed({ type: 'mutate', payload: {} }, 5000)
    let settled = false
    write.then(() => (settled = true), () => (settled = true))
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(settled).toBe(false)
    h.ws().serverOpen()
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
    ack(h, lastWrite(h).payload.requestId, true)
    await expect(write).resolves.toEqual({})
  })

  it('treats a missing ACK as a dead connection: closes, reconnects, resends', async () => {
    const h = await readySocket()
    const write = h.socket.sendConfirmed({ type: 'mutate', payload: {} }, 5000)
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.listeners.onStatus).toHaveBeenCalledWith('disconnected')

    await vi.advanceTimersByTimeAsync(1000)
    h.ws().serverOpen()
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
    ack(h, lastWrite(h).payload.requestId, true)
    await expect(write).resolves.toEqual({})
  })

  it('rejects waiting writes when the identity changes or the socket is torn down', async () => {
    const h = await readySocket()
    h.ws().serverDrop()
    const held = h.socket.sendConfirmed({ type: 'mutate', payload: {} })
    h.socket.disconnect()
    await expect(held).rejects.toMatchObject({ name: 'WriteCancelledError', code: 'cancelled' })
    // A new identity starts over: no queueing until it has been ready.
    await expect(h.socket.sendConfirmed({ type: 'mutate', payload: {} })).rejects.toMatchObject({ code: 'not_ready' })

    const other = await readySocket()
    const pending = other.socket.sendConfirmed({ type: 'mutate', payload: {} })
    other.socket.destroy()
    // Already sent: closing the scope cannot tell whether the server saved it.
    await expect(pending).rejects.toMatchObject({ code: 'unconfirmed' })
    // Nor can a torn-down socket take new writes.
    await expect(other.socket.sendConfirmed({ type: 'mutate', payload: {} })).rejects.toMatchObject({ code: 'cancelled' })
  })

  it('drops held writes when a reconnect brings a new identity', async () => {
    const h = makeSocket()
    await h.socket.connect('user-1')
    h.ws().serverOpen()
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
    h.ws().serverDrop()
    const held = h.socket.sendConfirmed({ type: 'mutate', payload: {} })

    await h.socket.connect('user-2')
    await expect(held).rejects.toMatchObject({ code: 'cancelled' })
    h.ws().serverOpen()
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
    expect(writes(h)).toHaveLength(0)
  })
})

// ── message dispatch ─────────────────────────────────────────────────────────

describe('dispatch', () => {
  async function openSocket() {
    const h = makeSocket()
    h.store.registerSubscription('sub-1', QUERY_KEY)
    await h.socket.connect()
    h.ws().serverOpen()
    return h
  }

  it('ignores malformed envelopes and inherited keys before accepting a valid frame', async () => {
    const h = await openSocket()
    for (const data of ['null', '{', '{}', '{"type":"__proto__"}', '{"type":"hasOwnProperty"}']) {
      h.ws().onmessage?.({ data })
    }
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
    expect(h.listeners.onRole).toHaveBeenCalledExactlyOnceWith('member')
  })

  it('QUERY_RESULT lands in the store under the subscription queryKey', async () => {
    const h = await openSocket()
    h.ws().serverMessage(MSG.QUERY_RESULT, {
      subscriptionId: 'sub-1',
      records: [{ recordId: 'r1' }],
    })
    expect(h.store.setQueryResult).toHaveBeenCalledWith(QUERY_KEY, [{ recordId: 'r1' }])
  })

  it('RECORD_CHANGE: an update that stops matching the where becomes a delete', async () => {
    const h = await openSocket()
    h.store.hasRecord.mockReturnValue(true)
    h.ws().serverMessage(MSG.RECORD_CHANGE, {
      collection: 'todos',
      record: { recordId: 'r1', data: { done: true } }, // where is { done: false }
      changeType: 'update',
    })
    expect(h.store.applyChange).toHaveBeenCalledWith(
      QUERY_KEY,
      { recordId: 'r1', data: { done: true } },
      'delete',
    )
  })

  it.each([
    ['ordered', { collection: 'todos', orderBy: 'title' }],
    ['limited', { collection: 'todos', limit: 10 }],
  ])(
    'RECORD_CHANGE refreshes a %s query instead of incrementally patching it',
    async (_name, query) => {
      const h = makeSocket()
      const queryKey = JSON.stringify(query)
      h.store.registerSubscription('windowed-sub', queryKey)
      await h.socket.connect()
      h.ws().serverOpen()
      h.ws().serverMessage(MSG.QUERY_RESULT, { subscriptionId: 'windowed-sub', records: [] })
      const before = h.ws().sentOfType(MSG.SUBSCRIBE).length

      h.ws().serverMessage(MSG.RECORD_CHANGE, {
        collection: 'todos',
        record: { recordId: 'r1', data: { title: 'A' } },
        changeType: 'create',
      })

      expect(h.store.applyChange).not.toHaveBeenCalledWith(
        queryKey,
        expect.anything(),
        expect.anything(),
      )
      expect(h.ws().sentOfType(MSG.SUBSCRIBE)).toHaveLength(before + 1)
      expect(h.ws().sentOfType(MSG.SUBSCRIBE).at(-1)?.payload).toEqual({
        subscriptionId: 'windowed-sub',
        query,
      })
    },
  )

  it('ERROR with a subscriptionId sets the query error; a bare permission error hits the callback', async () => {
    const h = await openSocket()
    h.ws().serverMessage(MSG.ERROR, { subscriptionId: 'sub-1', error: 'boom' })
    expect(h.store.setError).toHaveBeenCalledWith(QUERY_KEY, 'boom')

    h.ws().serverMessage(MSG.ERROR, { error: 'CREATE DENIED: role=viewer, collection=todos' })
    expect(h.listeners.onPermissionError).toHaveBeenCalled()
  })

  it('RESUBSCRIBE re-sends every active subscription', async () => {
    const h = await openSocket()
    const before = h.ws().sentOfType(MSG.SUBSCRIBE).length
    h.ws().serverMessage(MSG.RESUBSCRIBE, {})
    expect(h.ws().sentOfType(MSG.SUBSCRIBE).length).toBe(before + 1)
  })

  it('LIST_SCHEMAS reaches the onSchemas listener', async () => {
    const h = await openSocket()
    h.ws().serverMessage(MSG.LIST_SCHEMAS, { schemas: [{ name: 'todos' }] })
    expect(h.listeners.onSchemas).toHaveBeenCalledWith([{ name: 'todos' }])
  })

  it('binary frames fan out to binary handlers; YJS_JOIN reaches its doc handler', async () => {
    const h = await openSocket()
    const binary = vi.fn()
    h.socket.onBinaryMessage(binary)
    const buffer = new ArrayBuffer(4)
    h.ws().onmessage?.({ data: buffer })
    expect(binary).toHaveBeenCalledWith(buffer)

    const join = vi.fn()
    h.socket.registerYjsJoinHandler('todos:r1:body', join)
    h.ws().serverMessage(MSG.YJS_JOIN, {
      collection: 'todos',
      recordId: 'r1',
      fieldName: 'body',
      canWrite: true,
    })
    expect(join).toHaveBeenCalledWith(true)
  })

  it('unregistered subscriptions receive nothing', async () => {
    const h = await openSocket()
    h.store.unregisterSubscription('sub-1')
    h.ws().serverMessage(MSG.QUERY_RESULT, { subscriptionId: 'sub-1', records: [] })
    expect(h.store.setQueryResult).not.toHaveBeenCalled()
  })
})

it('a sent write must not be replayed past the server deduplication horizon', async () => {
  const h = makeSocket()
  await h.socket.connect('alice')
  h.ws().serverOpen()
  h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
  const pending = h.socket
    .sendConfirmed({
      type: MSG.PUT,
      payload: { collection: 'todos', recordId: 'one', data: { title: 'old' } },
    })
    .catch((error) => error)
  const first = h.ws().sentOfType(MSG.PUT)[0]
  h.ws().serverDrop()
  vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000)
  await h.socket.connect('alice')
  h.ws().serverOpen()
  h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
  const resent = h.ws().sentOfType(MSG.PUT)
  expect(await pending).toMatchObject({ code: 'unconfirmed' })
  h.socket.destroy()
  expect(resent.some((message) => message.payload.requestId === first.payload.requestId)).toBe(
    false,
  )
})

it('keeps never-sent offline writes eligible after the retry horizon', async () => {
  const h = makeSocket()
  await h.socket.connect('alice')
  h.ws().serverOpen()
  h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
  h.ws().serverDrop()
  const pending = h.socket.sendConfirmed({
    type: MSG.PUT,
    payload: { collection: 'todos', recordId: 'one', data: { title: 'new' } },
  })
  vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000)
  await h.socket.connect('alice')
  h.ws().serverOpen()
  h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
  const [sent] = h.ws().sentOfType(MSG.PUT)
  expect(sent).toBeDefined()
  h.ws().serverMessage(MSG.ACK, { requestId: sent.payload.requestId, success: true })
  await pending
  h.socket.destroy()
})

it('does not extend the retry horizon when the system clock moves backward', async () => {
  const monotonic = vi.spyOn(performance, 'now').mockReturnValue(0)
  const h = makeSocket()
  try {
    await h.socket.connect('alice')
    h.ws().serverOpen()
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
    const pending = h.socket
      .sendConfirmed({ type: MSG.PUT, payload: { collection: 'todos', data: { title: 'old' } } })
      .catch((error) => error)
    h.ws().serverDrop()

    // More than a day elapsed, but an OS clock correction hides it from Date.now().
    monotonic.mockReturnValue(25 * 60 * 60 * 1000)
    vi.setSystemTime(Date.now() - 60_000)
    await h.socket.connect('alice')
    h.ws().serverOpen()
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
    expect(h.ws().sentOfType(MSG.PUT)).toHaveLength(0)
    expect(await pending).toMatchObject({ code: 'unconfirmed' })
  } finally {
    h.socket.destroy()
    monotonic.mockRestore()
  }
})

it.each([
  [CONFIRMED_WRITE_RETRY_MS - 1, true],
  [CONFIRMED_WRITE_RETRY_MS, false],
])('resends after %i ms only while the retry window is open', async (elapsed, allowed) => {
  const h = makeSocket()
  await h.socket.connect('alice')
  h.ws().serverOpen()
  h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
  const pending = h.socket
    .sendConfirmed({ type: MSG.DELETE, payload: { collection: 'todos', recordId: 'one' } })
    .catch((error) => error)
  const requestId = h.ws().sentOfType(MSG.DELETE)[0].payload.requestId
  h.ws().serverDrop()
  vi.setSystemTime(Date.now() + elapsed)
  await h.socket.connect('alice')
  h.ws().serverOpen()
  h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
  if (allowed) {
    expect(h.ws().sentOfType(MSG.DELETE)[0].payload.requestId).toBe(requestId)
    h.ws().serverMessage(MSG.ACK, { requestId, success: true })
    expect(await pending).toEqual({})
  } else {
    expect(h.ws().sentOfType(MSG.DELETE)).toHaveLength(0)
    expect(await pending).toMatchObject({ code: 'unconfirmed' })
  }
  h.socket.destroy()
})

// ── paused or missing app (platform/app-availability.ts) ────────────────────

describe('an app that cannot run', () => {
  const pausedAnswer = async () => Response.json({ error: 'paused', code: 'app_paused' }, { status: 503 })
  const fetchMock = vi.fn(pausedAnswer)

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockClear().mockImplementation(pausedAnswer)
  })
  afterEach(() => {
    resetAppAvailabilityForTests()
    vi.unstubAllGlobals()
  })

  async function heldSocket() {
    const h = makeSocket()
    await h.socket.connect()
    h.ws().serverOpen()
    h.ws().onmessage?.({ data: APP_PAUSED_FRAME })
    return h
  }

  /** Let `ms` pass the way the dispatcher holds a socket: the paused frame
   *  again every 20 s, which also answers the heartbeat. */
  async function hold(h: Harness, ms: number) {
    for (let t = 0; t < ms; t += 20_000) {
      await vi.advanceTimersByTimeAsync(Math.min(20_000, ms - t))
      h.ws().onmessage?.({ data: APP_PAUSED_FRAME })
    }
  }

  it('reports a held socket not connected and schedules no retries', async () => {
    const h = await heldSocket()

    expect(h.listeners.onStatus).toHaveBeenLastCalledWith('disconnected')
    expect(getAppAvailability()).toBe('paused')
    await hold(h, 10 * 60_000)
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(fetchMock).not.toHaveBeenCalled()
    h.socket.destroy()
  })

  it('reconnects at once when the dispatcher says the app runs again', async () => {
    const h = await heldSocket()

    h.ws().serverClose(CLOSE_APP_RESUMED)
    await vi.advanceTimersByTimeAsync(0)

    expect(FakeWebSocket.instances).toHaveLength(2)
    expect(getAppAvailability()).toBe('available')
    h.socket.destroy()
  })

  it('stops on the not-found code until the app is reachable again', async () => {
    fetchMock.mockImplementation(async () => new Response('No app configured', { status: 404 }))
    const h = makeSocket()
    await h.socket.connect()
    h.ws().serverOpen()
    h.ws().serverClose(CLOSE_APP_NOT_FOUND, CLOSE_APP_NOT_FOUND_REASON)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(FakeWebSocket.instances).toHaveLength(1)

    expect(fetchMock).toHaveBeenCalledTimes(2)

    markAppAvailable()
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeWebSocket.instances).toHaveLength(2)
    h.socket.destroy()
  })

  it('reconnects the usual way after a long hold drops, and waits after a short one', async () => {
    const long = await heldSocket()
    await hold(long, HELD_LONG_ENOUGH_MS)
    long.ws().serverDrop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeWebSocket.instances).toHaveLength(2)
    long.socket.destroy()

    FakeWebSocket.instances = []
    const short = await heldSocket()
    await hold(short, 20_000)
    short.ws().serverDrop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(FakeWebSocket.instances).toHaveLength(1)
    markAppAvailable()
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeWebSocket.instances).toHaveLength(2)
    short.socket.destroy()
  })

  it('keeps writes made while paused and sends them once the app is back', async () => {
    const h = makeSocket()
    await h.socket.connect()
    h.ws().serverOpen()
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
    // The pause closes the room's sockets; the reconnect is held.
    h.ws().serverClose(1013)
    await vi.advanceTimersByTimeAsync(1000)
    h.ws().serverOpen()
    h.ws().onmessage?.({ data: APP_PAUSED_FRAME })

    const write = h.socket.sendConfirmed({ type: 'mutate', payload: { n: 1 } })
    expect(h.ws().sentOfType('mutate')).toHaveLength(0)

    h.ws().serverClose(CLOSE_APP_RESUMED)
    await vi.advanceTimersByTimeAsync(0)
    h.ws().serverOpen()
    h.ws().serverMessage(MSG.USER_INFO, { role: 'member' })
    const sent = h.ws().sentOfType('mutate') as unknown as Array<{ payload: { requestId: string } }>
    expect(sent).toHaveLength(1)
    h.ws().serverMessage(MSG.ACK, { requestId: sent[0]!.payload.requestId, success: true })
    await expect(write).resolves.toBeDefined()
    h.socket.destroy()
  })

  it("treats the dispatcher's codes from the app itself as ordinary closes", async () => {
    const h = makeSocket()
    await h.socket.connect()
    h.ws().serverOpen()
    h.ws().serverClose(CLOSE_APP_NOT_FOUND, 'no such record')
    expect(getAppAvailability()).toBe('available')
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeWebSocket.instances).toHaveLength(2)

    h.ws().serverOpen()
    h.ws().serverClose(CLOSE_APP_RESUMED)
    expect(getAppAvailability()).toBe('available')
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeWebSocket.instances).toHaveLength(2)
    h.socket.destroy()
  })

  it('lets go of the hold on teardown, so the fallback re-check takes over', async () => {
    const h = await heldSocket()
    h.socket.destroy()

    await vi.advanceTimersByTimeAsync(RECHECK_FIRST_DELAYS_MS[0] * 1.1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('live query refreshes', () => {
  it('tracks a query added after open, including an error and a late response after release', async () => {
    const h = makeSocket()
    await h.socket.connect()
    h.ws().serverOpen()
    const key = JSON.stringify({ collection: 'todos', limit: 5 })
    const release = h.store.subscribe(key, () => {}, h.socket.sendMessage)
    const subscriptionId = h.store.getSubscriptionId(key)
    h.ws().serverMessage(MSG.RESUBSCRIBE, {})
    h.ws().serverMessage(MSG.RESUBSCRIBE, {})
    expect(h.ws().sentOfType(MSG.SUBSCRIBE)).toHaveLength(1)
    h.ws().serverMessage(MSG.ERROR, { subscriptionId, error: 'retry' })
    expect(h.store.setError).toHaveBeenCalledWith(key, 'retry')
    expect(h.ws().sentOfType(MSG.SUBSCRIBE)).toHaveLength(2)
    h.ws().serverMessage(MSG.RESUBSCRIBE, {})
    release()
    expect(h.ws().sentOfType(MSG.UNSUBSCRIBE)).toHaveLength(1)
    h.ws().serverMessage(MSG.QUERY_RESULT, { subscriptionId, records: [] })
    expect(h.store.setQueryResult).not.toHaveBeenCalled()
    expect(h.ws().sentOfType(MSG.SUBSCRIBE)).toHaveLength(2)
    h.socket.destroy()
  })

  it('uses the discovered schema for changes to an existing subscription', async () => {
    const h = makeSocket()
    const key = JSON.stringify({ collection: 'todos', where: { done: '1' } })
    h.store.initQuery(key)
    await h.socket.connect()
    h.ws().serverOpen()
    h.ws().serverMessage(MSG.LIST_SCHEMAS, {
      schemas: [
        {
          name: 'todos',
          columns: [{ name: 'done', storage: 'number', interpretation: 'boolean' }],
        },
      ],
    })
    const record = { recordId: 'one', data: { done: true } }
    h.ws().serverMessage(MSG.RECORD_CHANGE, { collection: 'todos', record, changeType: 'create' })
    expect(h.store.applyChange).toHaveBeenCalledWith(key, record, 'create')
    h.socket.destroy()
  })

  it('coalesces 100 updates while three initial queries are outstanding', async () => {
    const h = makeSocket()
    for (let i = 1; i <= 3; i++)
      h.store.registerSubscription('s' + i, JSON.stringify({ collection: 'todos', limit: i * 10 }))
    await h.socket.connect()
    h.ws().serverOpen()
    const before = h.ws().sentOfType(MSG.SUBSCRIBE).length
    for (let i = 0; i < 100; i++)
      h.ws().serverMessage(MSG.RECORD_CHANGE, {
        collection: 'todos',
        record: { recordId: 'r' + i, data: {} },
        changeType: 'create',
      })
    const delta = h.ws().sentOfType(MSG.SUBSCRIBE).length - before
    expect(delta).toBe(0)
    for (const subscriptionId of ['s1', 's2', 's3']) {
      h.ws().serverMessage(MSG.QUERY_RESULT, { subscriptionId, records: [] })
      h.ws().serverMessage(MSG.QUERY_RESULT, { subscriptionId, records: [{ recordId: 'latest' }] })
    }
    expect(h.ws().sentOfType(MSG.SUBSCRIBE)).toHaveLength(before + 3)
    expect(h.store.setQueryResult).toHaveBeenLastCalledWith(
      JSON.stringify({ collection: 'todos', limit: 30 }),
      [{ recordId: 'latest' }],
    )
    h.socket.destroy()
  })
})
