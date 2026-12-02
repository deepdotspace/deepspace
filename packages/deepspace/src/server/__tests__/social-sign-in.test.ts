import { afterEach, describe, expect, it, vi } from 'vitest'
import { socialSignInComplete, socialSignInStart } from '../social-sign-in'
import { SESSION_COOKIE } from '../../shared/auth-session'
import { SIGN_IN_RETURN_COOKIE } from '../../shared/sign-in-return'

const APP = 'https://example.app.space'
const env = { AUTH_WORKER_URL: 'https://auth.example.test' }

afterEach(() => {
  vi.unstubAllGlobals()
})

function setCookies(response: Response): string[] {
  return response.headers.getSetCookie()
}

function exchangeAnswers(response: Response | Error) {
  const fetch = vi.fn(async () => {
    if (response instanceof Error) throw response
    return response
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

describe('socialSignInStart', () => {
  it('sends the browser to the auth worker and keeps the starting page for the completion route', () => {
    const response = socialSignInStart(
      new Request(`${APP}/api/auth/social-redirect?provider=github&next=${encodeURIComponent('/projects/1?tab=files')}`),
      env,
    )
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(
      'https://auth.example.test/login/social?provider=github&returnTo=https%3A%2F%2Fexample.app.space',
    )
    expect(setCookies(response)).toEqual([
      `${SIGN_IN_RETURN_COOKIE}=%2Fprojects%2F1%3Ftab%3Dfiles; Path=/api/auth/oauth-complete; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
    ])
  })

  it('clears a stale starting page when next is missing or not on this origin', () => {
    for (const next of [
      '',
      '&next=%2F%2Fevil.example',
      '&next=https%3A%2F%2Fevil.example%2F',
      `&next=${encodeURIComponent('/.//evil.example')}`,
    ]) {
      const response = socialSignInStart(new Request(`${APP}/api/auth/social-redirect?provider=google${next}`), env)
      expect(response.status).toBe(302)
      expect(setCookies(response)).toEqual([
        `${SIGN_IN_RETURN_COOKIE}=; Path=/api/auth/oauth-complete; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
      ])
    }
  })

  it('requires a provider and a configured auth worker', () => {
    expect(socialSignInStart(new Request(`${APP}/api/auth/social-redirect`), env).status).toBe(400)
    expect(socialSignInStart(new Request(`${APP}/api/auth/social-redirect?provider=github`), {}).status).toBe(503)
  })
})

describe('socialSignInComplete', () => {
  const complete = (cookie: string | null, options?: { home?: string }) =>
    socialSignInComplete(
      new Request(`${APP}/api/auth/oauth-complete?code=one-time-code`, {
        headers: cookie ? { cookie } : {},
      }),
      env,
      options,
    )

  it('signs the person in and returns to the page sign-in started on', async () => {
    const fetch = exchangeAnswers(Response.json({ sessionToken: 'session-token' }))
    const response = await complete(`other=1; ${SIGN_IN_RETURN_COOKIE}=%2Fprojects%2F1%3Ftab%3Dfiles`, { home: '/home' })

    expect(fetch).toHaveBeenCalledWith('https://auth.example.test/api/auth/exchange-code', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ code: 'one-time-code' }),
    }))
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(`${APP}/projects/1?tab=files`)
    expect(setCookies(response)).toEqual([
      `${SIGN_IN_RETURN_COOKIE}=; Path=/api/auth/oauth-complete; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
      `${SESSION_COOKIE}=session-token; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`,
    ])
  })

  it('lands on home without a starting page, or with one that is not on this origin', async () => {
    exchangeAnswers(Response.json({ sessionToken: 'session-token' }))
    expect((await complete(null, { home: '/home' })).headers.get('location')).toBe(`${APP}/home`)
    expect((await complete(`${SIGN_IN_RETURN_COOKIE}=%2F%2Fevil.example`, { home: '/home' })).headers.get('location'))
      .toBe(`${APP}/home`)
    expect((await complete(null)).headers.get('location')).toBe(`${APP}/`)
  })

  it('still lands, signed out, when the code cannot be exchanged', async () => {
    for (const answer of [new Response('no', { status: 400 }), Response.json({}), new Error('offline')]) {
      exchangeAnswers(answer)
      const response = await complete(`${SIGN_IN_RETURN_COOKIE}=%2Fdocs`)
      expect(response.headers.get('location')).toBe(`${APP}/docs`)
      expect(setCookies(response).some((cookie) => cookie.startsWith(SESSION_COOKIE))).toBe(false)
    }
  })

  it('does not call the auth worker without a code', async () => {
    const fetch = exchangeAnswers(Response.json({ sessionToken: 'session-token' }))
    const response = await socialSignInComplete(new Request(`${APP}/api/auth/oauth-complete`), env, { home: '/home' })
    expect(fetch).not.toHaveBeenCalled()
    expect(response.headers.get('location')).toBe(`${APP}/home`)
  })
})
