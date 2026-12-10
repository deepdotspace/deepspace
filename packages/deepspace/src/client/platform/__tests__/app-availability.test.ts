import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  APP_PAUSED_FRAME,
  APP_WAIT_PARAM,
  CLOSE_APP_NOT_FOUND,
  CLOSE_APP_NOT_FOUND_REASON,
  CLOSE_APP_RESUMED,
  CLOSE_APP_RESUMED_REASON,
} from '../../../shared/protocol/app-availability'

const foreground = vi.hoisted(() => ({ listeners: new Set<() => void>() }))
vi.mock('../foreground', () => ({
  subscribeToForeground: (listener: () => void) => {
    foreground.listeners.add(listener)
    return () => foreground.listeners.delete(listener)
  },
}))
vi.mock('../origin', () => ({ appOrigin: () => 'https://my-app.app.space' }))

import {
  HELD_LONG_ENOUGH_MS,
  RECHECK_EVERY_MS,
  RECHECK_FIRST_DELAYS_MS,
  RECHECK_TIMEOUT_MS,
  createAppHold,
  getAppAvailability,
  holdStarted,
  isAppPausedFrame,
  markAppAvailable,
  markAppGone,
  markAppPaused,
  resetAppAvailabilityForTests,
  subscribeAppAvailability,
  withAppWaitFlag,
} from '../app-availability'

const fetchMock = vi.fn<typeof fetch>()
const noClose = () => {}
const resumed = { code: CLOSE_APP_RESUMED, reason: CLOSE_APP_RESUMED_REASON }
const notFound = { code: CLOSE_APP_NOT_FOUND, reason: CLOSE_APP_NOT_FOUND_REASON }
const dropped = { code: 1006, reason: '' }

function paused503(): Response {
  return Response.json({ error: 'This app is paused.', code: 'app_paused' }, { status: 503 })
}

beforeEach(() => {
  vi.useFakeTimers()
  // No jitter: each re-check lands exactly on its base delay.
  vi.spyOn(Math, 'random').mockReturnValue(0)
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
})

afterEach(() => {
  resetAppAvailabilityForTests()
  foreground.listeners.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('availability state', () => {
  it('starts available and tells subscribers about each change once', () => {
    const seen: string[] = []
    subscribeAppAvailability((state) => seen.push(state))
    expect(getAppAvailability()).toBe('available')

    markAppPaused()
    markAppPaused()
    markAppGone()
    markAppAvailable()

    expect(seen).toEqual(['paused', 'gone', 'available'])
  })

  it('adds the wait flag to a socket URL', () => {
    const url = withAppWaitFlag(new URL('wss://my-app.app.space/ws/app:x?token=t'))
    expect(url.searchParams.get(APP_WAIT_PARAM)).toBe('1')
    expect(url.searchParams.get('token')).toBe('t')
  })

  it('recognizes only the paused frame', () => {
    expect(isAppPausedFrame(APP_PAUSED_FRAME)).toBe(true)
    expect(isAppPausedFrame('pong')).toBe(false)
    expect(isAppPausedFrame('{"type":"core.query_result","payload":{"note":"app_paused"}}')).toBe(false)
    expect(isAppPausedFrame(new ArrayBuffer(2))).toBe(false)
  })
})

describe('createAppHold', () => {
  it('treats the paused frame as a hold and reports it paused', () => {
    const hold = createAppHold()
    expect(hold.frame('{"type":"core.user_info"}', noClose)).toBe(false)
    expect(hold.frame(APP_PAUSED_FRAME, noClose)).toBe(true)
    expect(getAppAvailability()).toBe('paused')
  })

  it('reconnects now on the resumed code', () => {
    const hold = createAppHold()
    hold.frame(APP_PAUSED_FRAME, noClose)
    expect(hold.closed(resumed)).toBe('now')
    expect(getAppAvailability()).toBe('available')
  })

  it("waits on the not-found code, on a held socket or with the dispatcher's reason", () => {
    expect(createAppHold().closed(notFound)).toBe('wait')
    expect(getAppAvailability()).toBe('gone')

    markAppPaused()
    const held = createAppHold()
    held.frame(APP_PAUSED_FRAME, noClose)
    expect(held.closed({ code: CLOSE_APP_NOT_FOUND, reason: '' })).toBe('wait')
    expect(getAppAvailability()).toBe('gone')
  })

  it("treats the dispatcher's codes from the app itself as ordinary closes", () => {
    expect(createAppHold().closed(resumed)).toBe('backoff')
    expect(createAppHold().closed({ code: CLOSE_APP_NOT_FOUND, reason: 'no such doc' })).toBe('backoff')
    expect(getAppAvailability()).toBe('available')

    markAppPaused()
    expect(createAppHold().closed(resumed)).toBe('backoff')
    expect(getAppAvailability()).toBe('paused')
  })

  it('keeps the usual backoff for a socket that was never held', () => {
    expect(createAppHold().closed(dropped)).toBe('backoff')
    expect(createAppHold().closed(undefined)).toBe('backoff')
  })

  it('reconnects the usual way after a long hold, and waits after a short one', () => {
    const long = createAppHold()
    long.frame(APP_PAUSED_FRAME, noClose)
    vi.advanceTimersByTime(HELD_LONG_ENOUGH_MS)
    expect(long.closed(dropped)).toBe('backoff')

    const short = createAppHold()
    short.frame(APP_PAUSED_FRAME, noClose)
    vi.advanceTimersByTime(HELD_LONG_ENOUGH_MS - 1)
    expect(short.closed(dropped)).toBe('wait')
  })

  it('closes every held socket as soon as anything learns the app is back', () => {
    const closeA = vi.fn()
    const closeB = vi.fn()
    const a = createAppHold()
    const b = createAppHold()
    a.frame(APP_PAUSED_FRAME, closeA)
    b.frame(APP_PAUSED_FRAME, closeB)

    expect(a.closed(resumed)).toBe('now')

    expect(closeA).not.toHaveBeenCalled()
    expect(closeB).toHaveBeenCalledWith(CLOSE_APP_RESUMED)
    // The dispatcher answers the client's own close with the same code.
    expect(b.closed({ code: CLOSE_APP_RESUMED, reason: '' })).toBe('now')
  })

  it('reconnects now after a short hold if the app came back meanwhile', () => {
    const hold = createAppHold()
    hold.frame(APP_PAUSED_FRAME, noClose)
    markAppAvailable()
    expect(hold.closed(dropped)).toBe('now')
  })

  it('waits for the app to be back, or paused again after it was gone', () => {
    markAppGone()
    const reconnect = vi.fn()
    createAppHold().wait(reconnect)

    markAppGone()
    expect(reconnect).not.toHaveBeenCalled()
    markAppPaused()
    expect(reconnect).toHaveBeenCalledTimes(1)
    markAppAvailable()
    expect(reconnect).toHaveBeenCalledTimes(1)
  })

  it('keeps one wait per loop, and drops it on a connect or a teardown', () => {
    markAppGone()
    const first = vi.fn()
    const second = vi.fn()
    const hold = createAppHold()
    hold.wait(first)
    hold.wait(second)
    markAppAvailable()
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)

    markAppGone()
    const connecting = vi.fn()
    hold.wait(connecting)
    hold.stopWaiting()
    markAppAvailable()
    expect(connecting).not.toHaveBeenCalled()

    markAppGone()
    const torn = vi.fn()
    hold.wait(torn)
    hold.end()
    markAppAvailable()
    expect(torn).not.toHaveBeenCalled()
  })

  it('lets go of a held socket on teardown, so the re-check starts', async () => {
    fetchMock.mockImplementation(async () => paused503())
    const hold = createAppHold()
    hold.frame(APP_PAUSED_FRAME, noClose)
    await vi.advanceTimersByTimeAsync(RECHECK_EVERY_MS)
    expect(fetchMock).not.toHaveBeenCalled()

    hold.end()
    await vi.advanceTimersByTimeAsync(RECHECK_FIRST_DELAYS_MS[0])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('fallback re-check', () => {
  it('asks the app after 5 s and 30 s, then every five minutes, while nothing is held', async () => {
    fetchMock.mockImplementation(async () => paused503())
    markAppPaused()

    const [first, second] = RECHECK_FIRST_DELAYS_MS
    await vi.advanceTimersByTimeAsync(first - 1)
    expect(fetchMock).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]![0]).toBe('https://my-app.app.space/api/auth/token')
    expect(getAppAvailability()).toBe('paused')

    await vi.advanceTimersByTimeAsync(second)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(RECHECK_EVERY_MS - 1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(3)

    fetchMock.mockImplementation(async () => Response.json({ token: null }))
    await vi.advanceTimersByTimeAsync(RECHECK_EVERY_MS)
    expect(getAppAvailability()).toBe('available')

    await vi.advanceTimersByTimeAsync(3 * RECHECK_EVERY_MS)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('finds an app behind a "no app" that was only the route table catching up', async () => {
    fetchMock.mockImplementation(async () => Response.json({ token: null }))
    const reconnect = vi.fn()
    const hold = createAppHold()
    expect(hold.closed(notFound)).toBe('wait')
    hold.wait(reconnect)

    await vi.advanceTimersByTimeAsync(RECHECK_FIRST_DELAYS_MS[0])
    expect(getAppAvailability()).toBe('available')
    expect(reconnect).toHaveBeenCalledTimes(1)
  })

  it('starts over at 5 s each time the app is lost again', async () => {
    fetchMock.mockImplementation(async () => Response.json({ token: null }))
    markAppGone()
    await vi.advanceTimersByTimeAsync(RECHECK_FIRST_DELAYS_MS[0])
    expect(getAppAvailability()).toBe('available')

    fetchMock.mockImplementation(async () => new Response('No app configured', { status: 404 }))
    markAppGone()
    await vi.advanceTimersByTimeAsync(RECHECK_FIRST_DELAYS_MS[0])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('asks at once when the app comes back to the foreground', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 401 }))
    markAppGone()

    for (const listener of foreground.listeners) listener()
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(getAppAvailability()).toBe('available')
  })

  it('reads a 404 as gone and an app 503 as available', async () => {
    markAppPaused()
    fetchMock.mockResolvedValueOnce(new Response('No app configured', { status: 404 }))
    for (const listener of foreground.listeners) listener()
    await vi.advanceTimersByTimeAsync(0)
    expect(getAppAvailability()).toBe('gone')

    fetchMock.mockResolvedValueOnce(Response.json({ error: 'overloaded' }, { status: 503 }))
    for (const listener of foreground.listeners) listener()
    await vi.advanceTimersByTimeAsync(0)
    expect(getAppAvailability()).toBe('available')
  })

  it('drops a re-check that never answers, and keeps to the schedule', async () => {
    fetchMock.mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError')),
          )
        }),
    )
    markAppPaused()
    const [first, second] = RECHECK_FIRST_DELAYS_MS

    await vi.advanceTimersByTimeAsync(first)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    // While it hangs, a foreground trigger has nothing to add.
    for (const listener of foreground.listeners) listener()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(RECHECK_TIMEOUT_MS + second)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(getAppAvailability()).toBe('paused')

    // Dropped: the next trigger asks at once.
    await vi.advanceTimersByTimeAsync(RECHECK_TIMEOUT_MS)
    fetchMock.mockImplementation(async () => Response.json({ token: null }))
    for (const listener of foreground.listeners) listener()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(getAppAvailability()).toBe('available')
  })

  it('learns nothing from a network failure', async () => {
    markAppPaused()
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    for (const listener of foreground.listeners) listener()
    await vi.advanceTimersByTimeAsync(0)
    expect(getAppAvailability()).toBe('paused')
  })

  it('waits while a socket is held, since the dispatcher says when the app is back', async () => {
    fetchMock.mockImplementation(async () => paused503())
    const release = holdStarted()
    markAppPaused()

    await vi.advanceTimersByTimeAsync(2 * RECHECK_EVERY_MS)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(foreground.listeners.size).toBe(0)

    release()
    await vi.advanceTimersByTimeAsync(RECHECK_FIRST_DELAYS_MS[0])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
