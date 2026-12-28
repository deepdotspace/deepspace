// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

const location = window.location
const origin = window.origin

afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: location })
  Object.defineProperty(window, 'origin', { configurable: true, value: origin })
  vi.unstubAllGlobals()
  vi.resetModules()
})

it.each([
  ['null', 'https://app.test'],
  ['null', 'null'],
  ['https://app.test', 'null'],
])('imports without authenticating from an inline or opaque document (%s, %s)', async (urlOrigin, documentOrigin) => {
  const network = vi.fn()
  vi.stubGlobal('fetch', network)
  Object.defineProperty(window, 'location', { configurable: true, value: { origin: urlOrigin } })
  Object.defineProperty(window, 'origin', { configurable: true, value: documentOrigin })
  const { signIn, authClient, useSession } = await import('../client')
  const { getAuthToken } = await import('../token')
  expect(() => signIn.social({ provider: 'github' })).toThrow(/app origin/)
  expect(() => authClient.getSession()).toThrow(/app origin/)
  expect(() => useSession()).toThrow(/app origin/)
  expect(await getAuthToken()).toBeNull()
  expect(network).not.toHaveBeenCalled()
})
