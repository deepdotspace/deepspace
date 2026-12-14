// @vitest-environment jsdom
/**
 * Provider-layer wiring tests for the onWriteError pipeline.
 *
 * The socket → parseServerError → listener edge was always covered by
 * record-socket.test.ts, but the seam ABOVE it — public RecordProvider prop
 * → context/refs → socket listeners — shipped as dead code for months
 * because nothing rendered the provider and asserted the prop actually
 * received an error. These tests pin that seam through RecordScope, plus the
 * signed-out diagnostic and the deduplicated console.error default.
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { RecordProvider, __resetDevWarningsForTests } from '../context'
import { RecordScope } from '../RecordScope'
import { RecordRoomNotReadyError, WriteCancelledError } from '../errors'
import { useMutations } from '../hooks/useMutations'
import type { WriteError } from '../types'
import type { CollectionSchema } from '../../../shared/types'
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

// ── Mocks ────────────────────────────────────────────────────────────────

const authState = vi.hoisted(() => ({ isLoaded: true, isSignedIn: false }))
vi.mock('../../auth', () => ({
  useAuth: () => ({
    isLoaded: authState.isLoaded,
    isSignedIn: authState.isSignedIn,
    userId: null,
    sessionId: null,
  }),
  getAuthToken: async () => null,
}))

interface SocketListeners {
  onPermissionError?: (title: string, detail: string) => void
  onValidationError?: (title: string, detail: string) => void
}
const sockets = vi.hoisted(() => ({
  all: [] as Array<{ listeners: SocketListeners }>,
  /** What sendConfirmed rejects with; null means not_ready. */
  confirmError: null as Error | null,
  /** Sockets created while this is set hold waiting writes, and accept them once it says so. */
  holdWaiting: false,
  acceptOnRoom: null as string | null,
}))
vi.mock('../record-socket', async () => {
  const { RecordRoomNotReadyError } = await import('../errors')
  // Never connects, so like the real socket it refuses confirmed writes.
  const { WriteCancelledError } = await import('../errors')
  class RecordSocket {
    listeners: SocketListeners
    roomId: string
    held: Array<(error: Error) => void> = []
    constructor(opts: { listeners: SocketListeners; roomId: string }) {
      this.listeners = opts.listeners
      this.roomId = opts.roomId
      sockets.all.push(this)
    }
    connect = async () => {}
    // Like the real socket: waiting writes are cancelled on teardown.
    destroy = () => this.held.splice(0).forEach((reject) => reject(new WriteCancelledError()))
    resetBackoff = () => {}
    sendMessage = () => {}
    sendBinary = () => {}
    sendConfirmed = (_message: unknown, _timeout: number, waitMs = 0) => {
      if (sockets.acceptOnRoom === this.roomId) return Promise.resolve({ ok: true })
      if (sockets.holdWaiting && waitMs > 0) return new Promise((_resolve, reject) => this.held.push(reject))
      return Promise.reject(sockets.confirmError ?? new RecordRoomNotReadyError())
    }
    get isOpen() {
      return false
    }
  }
  return { RecordSocket }
})

// ── Harness ──────────────────────────────────────────────────────────────

let container: HTMLDivElement
let root: Root

async function render(ui: React.ReactElement): Promise<void> {
  await act(async () => {
    root.render(ui)
  })
  // Flush the fetchUser promise so userProfileLoading settles and the
  // socket-creating effect re-runs.
  await act(async () => {})
}

beforeEach(() => {
  __resetDevWarningsForTests()
  sockets.all.length = 0
  authState.isLoaded = true
  authState.isSignedIn = false
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
  delete (globalThis as Record<string, unknown>).DEEPSPACE_DEV
  vi.restoreAllMocks()
})

const tasksSchema: CollectionSchema = {
  name: 'tasks',
  columns: [{ name: 'title', storage: 'text', interpretation: 'text' }],
  permissions: {},
}

let mutations: ReturnType<typeof useMutations<{ title: string }>> | null = null
function MutationProbe(): null {
  mutations = useMutations<{ title: string }>('tasks')
  return null
}

// ── Tests ────────────────────────────────────────────────────────────────

describe('RecordProvider onWriteError wiring', () => {
  it('a RecordScope socket error reaches the provider prop', async () => {
    const spy = vi.fn<(e: WriteError) => void>()
    await render(
      <RecordProvider allowAnonymous onWriteError={spy}>
        <RecordScope roomId="app:test" schemas={[]}>
          <div />
        </RecordScope>
      </RecordProvider>,
    )
    expect(sockets.all.length).toBeGreaterThan(0)

    sockets.all[0].listeners.onValidationError?.('Error', 'raw server string')
    expect(spy).toHaveBeenCalledWith({
      kind: 'validation',
      title: 'Error',
      detail: 'raw server string',
    })

    sockets.all[0].listeners.onPermissionError?.("Viewers can't edit Tasks", '')
    expect(spy).toHaveBeenCalledWith({
      kind: 'permission',
      title: "Viewers can't edit Tasks",
      detail: '',
    })
  })

  it('default handler console.errors once per unique error (deduped)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await render(
      <RecordProvider allowAnonymous>
        <RecordScope roomId="app:test" schemas={[]}>
          <div />
        </RecordScope>
      </RecordProvider>,
    )
    const fire = () => sockets.all[0].listeners.onPermissionError?.('Denied', 'same detail')
    fire()
    fire()
    fire()
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(String(errorSpy.mock.calls[0][0])).toContain('Pass onWriteError to <RecordProvider>')

    sockets.all[0].listeners.onPermissionError?.('Denied', 'different detail')
    expect(errorSpy).toHaveBeenCalledTimes(2)
  })
})

describe('not-ready writes reach onWriteError', () => {
  /**
   * The hole this pins: a mutation fired before the room accepts writes fails
   * entirely client-side (no socket involved), so before the fix it reached
   * `onWriteError` — the documented surface for write failures — never.
   */
  it('a write attempted before the room is ready reaches the provider prop', async () => {
    const spy = vi.fn<(e: WriteError) => void>()
    mutations = null
    await render(
      <RecordProvider allowAnonymous onWriteError={spy}>
        <RecordScope roomId="app:test" schemas={[tasksSchema]}>
          <MutationProbe />
        </RecordScope>
      </RecordProvider>,
    )
    expect(mutations!.ready).toBe(false)

    // Still rejects: callers that await keep their existing contract.
    await expect(mutations!.create({ title: 'too soon' })).rejects.toBeInstanceOf(
      RecordRoomNotReadyError,
    )

    expect(spy).toHaveBeenCalledTimes(1)
    const error = spy.mock.calls[0][0]
    expect(error.kind).toBe('not_ready')
    expect(error.detail).toContain('tasks')
    expect(error.detail).toContain('ready')
  })

  it('every mutation entry point dispatches, including the confirmed variants', async () => {
    const spy = vi.fn<(e: WriteError) => void>()
    mutations = null
    await render(
      <RecordProvider allowAnonymous onWriteError={spy}>
        <RecordScope roomId="app:test" schemas={[tasksSchema]}>
          <MutationProbe />
        </RecordScope>
      </RecordProvider>,
    )

    const attempts = [
      mutations!.create({ title: 'a' }),
      mutations!.put('t1', { title: 'b' }),
      mutations!.remove('t1'),
      mutations!.createConfirmed({ title: 'c' }),
      mutations!.putConfirmed('t1', { title: 'd' }),
      mutations!.removeConfirmed('t1'),
    ]
    for (const attempt of attempts) {
      await expect(attempt).rejects.toBeInstanceOf(RecordRoomNotReadyError)
    }
    expect(spy).toHaveBeenCalledTimes(attempts.length)
    expect(spy.mock.calls.every(([e]) => e.kind === 'not_ready')).toBe(true)
  })

  it('a queued write dropped by an account change says so, not "still connecting"', async () => {
    const spy = vi.fn<(e: WriteError) => void>()
    mutations = null
    sockets.confirmError = new WriteCancelledError()
    try {
      await render(
        <RecordProvider allowAnonymous onWriteError={spy}>
          <RecordScope roomId="app:test" schemas={[tasksSchema]}>
            <MutationProbe />
          </RecordScope>
        </RecordProvider>,
      )
      await expect(mutations!.putConfirmed('t1', { title: 'x' })).rejects.toBeInstanceOf(WriteCancelledError)
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0][0].title).toBe('Not saved — signed out or closed first')
      expect(spy.mock.calls[0][0].detail).not.toContain('ready')
    } finally {
      sockets.confirmError = null
    }
  })

  it('a write waiting for its room is cancelled, not moved, when the scope changes room', async () => {
    mutations = null
    sockets.holdWaiting = true
    sockets.acceptOnRoom = 'app:second'
    try {
      const app = (roomId: string) => (
        <RecordProvider allowAnonymous>
          <RecordScope roomId={roomId} schemas={[tasksSchema]}>
            <MutationProbe />
          </RecordScope>
        </RecordProvider>
      )
      await render(app('app:first'))
      const write = mutations!.putConfirmed('t1', { title: 'x' }, { waitForReady: 5000 })
      const outcome = expect(write).rejects.toBeInstanceOf(WriteCancelledError)
      // The room changes before the first socket was ever ready: a write made
      // for app:first must not land in app:second.
      await render(app('app:second'))
      await outcome
    } finally {
      sockets.holdWaiting = false
      sockets.acceptOnRoom = null
    }
  })

  it('a write waiting for its room moves to the next socket when the same room reconnects', async () => {
    mutations = null
    sockets.holdWaiting = true
    try {
      const app = (wsUrl: string) => (
        <RecordProvider allowAnonymous>
          <RecordScope roomId="app:first" wsUrl={wsUrl} schemas={[tasksSchema]}>
            <MutationProbe />
          </RecordScope>
        </RecordProvider>
      )
      await render(app('ws://one.test'))
      const write = mutations!.putConfirmed('t1', { title: 'x' }, { waitForReady: 5000 })
      // Same user, same room, new socket: the unsent write is not lost.
      sockets.acceptOnRoom = 'app:first'
      await render(app('ws://two.test'))
      await expect(write).resolves.toBeUndefined()
    } finally {
      sockets.holdWaiting = false
      sockets.acceptOnRoom = null
    }
  })

  it('never sends a new room’s layout effect write through the old socket', async () => {
    let result: Promise<unknown> | undefined
    function WriteOnChange({ room }: { room: string }) {
      const { removeConfirmed } = useMutations('tasks')
      React.useLayoutEffect(() => {
        if (room === 'second') result = removeConfirmed('r1').catch((error) => error)
      }, [room, removeConfirmed])
      return null
    }
    const app = (roomId: string) => (
      <RecordProvider allowAnonymous onWriteError={vi.fn()}>
        <RecordScope roomId={roomId} schemas={[tasksSchema]}>
          <WriteOnChange room={roomId} />
        </RecordScope>
      </RecordProvider>
    )
    sockets.acceptOnRoom = 'first'
    try {
      await render(app('first'))
      await render(app('second'))
      await expect(result).resolves.toBeInstanceOf(RecordRoomNotReadyError)
    } finally {
      sockets.acceptOnRoom = null
    }
  })

  it('cancels a retained mutation callback after switching rooms', async () => {
    const app = (roomId: string) => (
      <RecordProvider allowAnonymous onWriteError={vi.fn()}>
        <RecordScope roomId={roomId} schemas={[tasksSchema]}>
          <MutationProbe />
        </RecordScope>
      </RecordProvider>
    )
    await render(app('first'))
    const previous = mutations!
    await render(app('second'))
    sockets.acceptOnRoom = 'second'
    try {
      await expect(previous.removeConfirmed('r1')).rejects.toBeInstanceOf(WriteCancelledError)
      await expect(mutations!.removeConfirmed('r1')).resolves.toBeUndefined()
    } finally {
      sockets.acceptOnRoom = null
    }
  })

  it('a write made after its scope unmounted is cancelled, not "still connecting"', async () => {
    const spy = vi.fn<(e: WriteError) => void>()
    mutations = null
    const app = (scoped: boolean) => (
      <RecordProvider allowAnonymous onWriteError={spy}>
        {scoped ? (
          <RecordScope roomId="app:test" schemas={[tasksSchema]}>
            <MutationProbe />
          </RecordScope>
        ) : null}
      </RecordProvider>
    )
    await render(app(true))
    const stale = mutations!
    await render(app(false))
    await expect(stale.putConfirmed('t1', { title: 'x' })).rejects.toBeInstanceOf(WriteCancelledError)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0].title).toBe('Not saved — signed out or closed first')
  })

  it('the default handler covers not-ready writes when no onWriteError is passed', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mutations = null
    await render(
      <RecordProvider allowAnonymous>
        <RecordScope roomId="app:test" schemas={[tasksSchema]}>
          <MutationProbe />
        </RecordScope>
      </RecordProvider>,
    )

    await expect(mutations!.create({ title: 'too soon' })).rejects.toBeInstanceOf(
      RecordRoomNotReadyError,
    )
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(String(errorSpy.mock.calls[0][0])).toContain('Pass onWriteError to <RecordProvider>')
  })
})

describe('signed-out diagnostic', () => {
  it('renders the diagnostic instead of children when signed out without allowAnonymous (local dev)', async () => {
    ;(globalThis as Record<string, unknown>).DEEPSPACE_DEV = true
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await render(
      <RecordProvider>
        <div data-testid="child" />
      </RecordProvider>,
    )
    expect(container.querySelector('[data-deepspace-diagnostic="signed-out"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="child"]')).toBeNull()
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })

  it('DEEPSPACE_DEV=false suppresses the diagnostic (renders nothing, as in production)', async () => {
    // jsdom serves from localhost, so this specifically proves the escape hatch.
    ;(globalThis as Record<string, unknown>).DEEPSPACE_DEV = false
    await render(
      <RecordProvider>
        <div data-testid="child" />
      </RecordProvider>,
    )
    expect(container.querySelector('[data-deepspace-diagnostic="signed-out"]')).toBeNull()
    expect(container.querySelector('[data-testid="child"]')).toBeNull()
    expect(container.textContent).toBe('')
  })
})
