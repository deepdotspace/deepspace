// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authClient, signIn } from '../client'

const realLocation = window.location
let assign: ReturnType<typeof vi.fn>
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  assign = vi.fn()
  // jsdom cannot navigate; stand in for the page sign-in starts on.
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      origin: 'https://example.app.space',
      pathname: '/projects/1',
      search: '?tab=files',
      hash: '#notes',
      assign,
    },
  })
  fetchMock = vi.fn(async () => Response.json({ token: 't', user: { id: 'u' } }))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation })
  vi.unstubAllGlobals()
})

const redirect = (provider: string, next: string) =>
  `/api/auth/social-redirect?provider=${provider}&next=${encodeURIComponent(next)}`

describe('signIn.social', () => {
  it("navigates to the app's redirect route with the current page, without posting to Better Auth", async () => {
    const result = await signIn.social({ provider: 'github' })

    const url = redirect('github', '/projects/1?tab=files#notes')
    expect(assign).toHaveBeenCalledWith(url)
    expect(result).toEqual({ data: { url, redirect: true }, error: null })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns to callbackURL when it is on this app, and ignores it otherwise', async () => {
    await signIn.social({ provider: 'google', callbackURL: 'https://example.app.space/settings?x=1' })
    expect(assign).toHaveBeenLastCalledWith(redirect('google', '/settings?x=1'))

    await signIn.social({ provider: 'google', callbackURL: '/inbox' })
    expect(assign).toHaveBeenLastCalledWith(redirect('google', '/inbox'))

    await signIn.social({ provider: 'google', callbackURL: 'https://evil.example/' })
    expect(assign).toHaveBeenLastCalledWith(redirect('google', '/projects/1?tab=files#notes'))
  })

  it('returns the URL without navigating when disableRedirect is set', async () => {
    const result = await signIn.social({ provider: 'github', disableRedirect: true })
    expect(assign).not.toHaveBeenCalled()
    expect(result.data).toEqual({ url: redirect('github', '/projects/1?tab=files#notes'), redirect: false })
  })

  it('is also what authClient.signIn.social runs', async () => {
    await authClient.signIn.social({ provider: 'github' })
    expect(assign).toHaveBeenCalledWith(redirect('github', '/projects/1?tab=files#notes'))
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('signIn.email', () => {
  it("still posts to Better Auth through the app's proxy", async () => {
    await signIn.email(
      { email: 'a@example.test', password: 'pw-123456' },
      { customFetchImpl: fetchMock as unknown as typeof fetch },
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [input] = fetchMock.mock.calls[0] as [RequestInfo | URL]
    const url = input instanceof Request ? input.url : String(input)
    expect(new URL(url).pathname).toBe('/api/auth/sign-in/email')
  })
})
