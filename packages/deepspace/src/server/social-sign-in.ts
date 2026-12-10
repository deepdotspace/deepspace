/**
 * Browser social sign-in, app-worker side.
 *
 * `socialSignInStart` answers `GET /api/auth/social-redirect`. It sends the
 * browser to the auth worker's `/login/social`, which runs the OAuth flow on
 * its own origin, where the provider calls back. It also keeps the page
 * sign-in started on (`next`) in a short-lived cookie that only the
 * completion route sees. `socialSignInComplete` answers
 * `GET /api/auth/oauth-complete`. It trades the one-time code for the
 * session cookie and lands on that page, or on `home` when there is none.
 * Native callbacks (`redirect_uri`) go to `nativeAuthCallback` instead.
 */
import { authWorkerFetch, type AuthWorkerEnv } from './utils/proxies'
import { SESSION_COOKIE } from '../shared/auth-session'
import { SIGN_IN_RETURN_COOKIE, signInReturnPath } from '../shared/sign-in-return'

export interface SocialSignInCompleteOptions {
  /** Where a signed-in person lands when sign-in named no page to return to. Defaults to `/`. */
  home?: string
}

// `__Host-` cookies must be `Path=/` (see SIGN_IN_RETURN_COOKIE).
const RETURN_COOKIE_PATH = '/'
const RETURN_COOKIE_MAX_AGE = 600
const SESSION_MAX_AGE = 2592000

function returnCookie(value: string, maxAge: number): string {
  return `${SIGN_IN_RETURN_COOKIE}=${encodeURIComponent(value)}; Path=${RETURN_COOKIE_PATH}; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`
}

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1 || part.slice(0, eq).trim() !== name) continue
    try {
      return decodeURIComponent(part.slice(eq + 1).trim())
    } catch {
      return null
    }
  }
  return null
}

export function socialSignInStart(request: Request, env: AuthWorkerEnv): Response {
  const url = new URL(request.url)
  const provider = url.searchParams.get('provider')
  if (!provider) return Response.json({ error: 'Missing provider' }, { status: 400 })
  if (!env.AUTH_WORKER_URL) {
    return Response.json({ error: 'The authentication service is not configured.' }, { status: 503 })
  }

  const authUrl = new URL('/login/social', env.AUTH_WORKER_URL)
  authUrl.searchParams.set('provider', provider)
  authUrl.searchParams.set('returnTo', url.origin)
  const next = signInReturnPath(url.searchParams.get('next'), url.origin)
  return new Response(null, {
    status: 302,
    headers: {
      Location: authUrl.toString(),
      // Without `next`, clear any page left by an abandoned earlier attempt.
      'Set-Cookie': next ? returnCookie(next, RETURN_COOKIE_MAX_AGE) : returnCookie('', 0),
    },
  })
}

async function exchangeCode(env: AuthWorkerEnv, code: string | null): Promise<string | null> {
  if (!code || code.length > 4096) return null
  try {
    const response = await authWorkerFetch(env, '/api/auth/exchange-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    })
    if (!response.ok) return null
    const data = (await response.json().catch(() => null)) as { sessionToken?: unknown } | null
    return typeof data?.sessionToken === 'string' && data.sessionToken ? data.sessionToken : null
  } catch {
    return null
  }
}

export async function socialSignInComplete(
  request: Request,
  env: AuthWorkerEnv,
  options: SocialSignInCompleteOptions = {},
): Promise<Response> {
  const url = new URL(request.url)
  const landing =
    signInReturnPath(readCookie(request, SIGN_IN_RETURN_COOKIE), url.origin) ??
    signInReturnPath(options.home ?? '/', url.origin) ??
    '/'
  const headers = new Headers({ Location: new URL(landing, url.origin).toString() })
  headers.append('Set-Cookie', returnCookie('', 0))
  // A failed exchange still lands on the page, which shows it signed out.
  const sessionToken = await exchangeCode(env, url.searchParams.get('code'))
  if (sessionToken) {
    headers.append(
      'Set-Cookie',
      `${SESSION_COOKIE}=${encodeURIComponent(sessionToken)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}`,
    )
  }
  return new Response(null, { status: 302, headers })
}
