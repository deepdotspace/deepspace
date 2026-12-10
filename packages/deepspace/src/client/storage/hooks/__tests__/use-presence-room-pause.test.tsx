// @vitest-environment jsdom

/**
 * How a hook loop wires the dispatcher's hold (platform/app-availability.ts):
 * the hold, the resumed and not-found codes, and teardown. The five hooks
 * share this wiring; presence stands in for them.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRecordAuth } from '../../context'
import { usePresenceRoom } from '../usePresenceRoom'
import {
  APP_PAUSED_FRAME,
  CLOSE_APP_NOT_FOUND,
  CLOSE_APP_NOT_FOUND_REASON,
  CLOSE_APP_RESUMED,
} from '../../../../shared/protocol/app-availability'
import {
  RECHECK_FIRST_DELAYS_MS,
  getAppAvailability,
  markAppAvailable,
  resetAppAvailabilityForTests,
} from '../../../platform/app-availability'

vi.mock('../../../auth', () => ({ getAuthToken: vi.fn() }))
vi.mock('../../context', () => ({ useRecordAuth: vi.fn() }))
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const recordAuth = vi.mocked(useRecordAuth)
const fetchMock = vi.fn<typeof fetch>()

let container: HTMLDivElement
let root: Root
let sockets: FakeWebSocket[]

class FakeWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSED = 3
  readyState = FakeWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null
  onerror: (() => void) | null = null

  constructor(readonly url: string) {
    sockets.push(this)
  }

  send() {}
  close(code = 1000) {
    this.serverClose(code)
  }
  serverOpen() {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }
  serverClose(code: number, reason = '') {
    if (this.readyState === FakeWebSocket.CLOSED) return
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.({ code, reason })
  }
}

function Probe() {
  const { connected } = usePresenceRoom('paused-repro')
  return <output data-connected={String(connected)} />
}

const connected = () => container.querySelector('output')?.dataset.connected
const latest = () => sockets[sockets.length - 1]!

async function step(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

async function mountHeld() {
  await act(async () => {
    root.render(<Probe />)
    await vi.advanceTimersByTimeAsync(0)
  })
  await act(async () => {
    latest().serverOpen()
    latest().onmessage?.({ data: APP_PAUSED_FRAME })
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  sockets = []
  recordAuth.mockReturnValue({ getAuthToken: async () => null } as never)
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => new Response('No app configured', { status: 404 }))
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('WebSocket', FakeWebSocket)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  resetAppAvailabilityForTests()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('usePresenceRoom while the app cannot run', () => {
  it('reports a held socket not connected, retries nothing, and reconnects at once on resume', async () => {
    await mountHeld()
    expect(connected()).toBe('false')
    expect(getAppAvailability()).toBe('paused')

    await step(10 * 60_000)
    expect(sockets).toHaveLength(1)
    expect(fetchMock).not.toHaveBeenCalled()

    await act(async () => latest().serverClose(CLOSE_APP_RESUMED, 'app_resumed'))
    await step(0)
    expect(sockets).toHaveLength(2)
    expect(getAppAvailability()).toBe('available')
    await act(async () => latest().serverOpen())
    expect(connected()).toBe('true')
  })

  it('waits on the not-found code, and reconnects once the app is back', async () => {
    await act(async () => {
      root.render(<Probe />)
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => latest().serverClose(CLOSE_APP_NOT_FOUND, CLOSE_APP_NOT_FOUND_REASON))

    await step(60_000)
    expect(sockets).toHaveLength(1)
    expect(getAppAvailability()).toBe('gone')

    await act(async () => markAppAvailable())
    await step(0)
    expect(sockets).toHaveLength(2)
  })

  it('lets go of the hold and the wait on unmount', async () => {
    await mountHeld()
    await act(async () => root.unmount())

    // No socket is held any more, so the fallback re-check starts.
    await step(RECHECK_FIRST_DELAYS_MS[0] * 1.1)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // And nothing reconnects for the unmounted hook once the app is back.
    await act(async () => markAppAvailable())
    await step(1000)
    expect(sockets).toHaveLength(1)
    root = createRoot(container)
  })
})
