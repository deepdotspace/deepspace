// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearAuthToken, getAuthToken } from '../token'
import {
  getAppAvailability,
  markAppPaused,
  resetAppAvailabilityForTests,
} from '../../platform/app-availability'

const fetchMock = vi.fn<typeof fetch>()

function jwt(expSec: number): string {
  const payload = btoa(JSON.stringify({ sub: 'u1', exp: expSec }))
  return `h.${payload}.s`
}

function paused503(): Response {
  return Response.json({ error: 'This app is paused.', code: 'app_paused' }, { status: 503 })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-08T12:00:00Z'))
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  clearAuthToken()
})

afterEach(() => {
  resetAppAvailabilityForTests()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('getAuthToken while the app is paused', () => {
  it('marks the app paused on the platform 503 and keeps the token while it lasts', async () => {
    const nowSec = Date.now() / 1000
    const token = jwt(nowSec + 60)
    fetchMock.mockResolvedValueOnce(Response.json({ token }))
    expect(await getAuthToken()).toBe(token)

    // Inside the 30 s refresh margin: the refresh meets the pause.
    vi.advanceTimersByTime(40_000)
    fetchMock.mockResolvedValueOnce(paused503())
    expect(await getAuthToken()).toBe(token)
    expect(getAppAvailability()).toBe('paused')

    // Still paused: the token is used until it expires, then there is none.
    vi.advanceTimersByTime(20_000)
    fetchMock.mockResolvedValueOnce(paused503())
    expect(await getAuthToken()).toBeNull()
    expect(getAppAvailability()).toBe('paused')
  })

  it("takes the app's own answer as the app running again", async () => {
    markAppPaused()
    const token = jwt(Date.now() / 1000 + 300)
    fetchMock.mockResolvedValueOnce(Response.json({ token }))

    expect(await getAuthToken()).toBe(token)
    expect(getAppAvailability()).toBe('available')
  })

  it('still drops the token on an ordinary failure', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ token: jwt(Date.now() / 1000 + 40) }))
    await getAuthToken()
    vi.advanceTimersByTime(15_000)
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'boom' }, { status: 500 }))

    expect(await getAuthToken()).toBeNull()
    expect(getAppAvailability()).toBe('available')
  })
})

it('does not cache a token that arrives after switching accounts', async () => {
  let finish!: (response: Response) => void
  fetchMock.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve
    }),
  )
  const previous = getAuthToken()
  clearAuthToken()
  const now = Date.now() / 1000
  const current = jwt(now + 300)
  fetchMock.mockResolvedValueOnce(Response.json({ token: current }))
  expect(await getAuthToken()).toBe(current)
  finish(Response.json({ token: jwt(now + 500) }))
  expect(await previous).toBeNull()
  expect(await getAuthToken()).toBe(current)
  expect(fetchMock).toHaveBeenCalledTimes(2)
})
