/**
 * Short-lived JWT provider for WebSocket and API authentication.
 *
 * Fetches an ES256 token from the same-origin `/api/auth/token` endpoint
 * (routed through to the auth-worker), caches it in module scope, and
 * refreshes ~30s before expiry by reading `exp` out of the payload.
 */

// Token is fetched via same-origin /api/auth/token — the app's worker (or Vite proxy)
// routes this to the auth-worker. No cross-origin requests needed.

import { isPausedResponse, markAppAvailable, markAppPaused } from '../platform/app-availability'

// srcdoc can have a null URL origin even when it inherits its parent's
// origin. Conversely a sandbox can have a normal URL but an opaque origin.
// Neither is an app document that should initiate a sign-in or token fetch.
export function isInlineOrOpaqueDocument(): boolean {
  return typeof window !== 'undefined' && (window.location?.origin === 'null' || window.origin === 'null')
}

let cachedToken: string | null = null
let tokenExpiry = 0
let sessionGeneration = 0

function unexpiredCachedToken(): string | null {
  return cachedToken && Date.now() < tokenExpiry ? cachedToken : null
}

function extractExpiry(token: string): number {
  try {
    const parts = token.split('.')
    if (parts.length < 2) return 0
    const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')))
    return (payload.exp ?? 0) * 1000
  } catch {
    return 0
  }
}

/**
 * Get a short-lived JWT for WebSocket and API calls.
 *
 * The token is obtained from the auth-worker's /api/auth/token endpoint,
 * authenticated via the Better Auth session cookie. Tokens are cached
 * and refreshed 30s before expiry.
 */
export async function getAuthToken(): Promise<string | null> {
  if (typeof window === 'undefined' || isInlineOrOpaqueDocument()) return null

  // Return cached token if still valid (30s buffer)
  if (cachedToken && Date.now() < tokenExpiry - 30_000) {
    return cachedToken
  }

  const generation = sessionGeneration
  try {
    const res = await fetch('/api/auth/token', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
    })

    // A paused app's answer is the platform's, not a verdict on the session:
    // keep the token we have. Any answer from the app itself means it runs.
    const paused = await isPausedResponse(res)
    if (generation !== sessionGeneration) return null
    if (paused) {
      markAppPaused()
      return unexpiredCachedToken()
    }
    if (!res.ok) {
      cachedToken = null
      tokenExpiry = 0
      return null
    }
    markAppAvailable()

    const data = (await res.json()) as { token?: string | null }
    if (generation !== sessionGeneration) return null
    if (!data.token) {
      cachedToken = null
      tokenExpiry = 0
      return null
    }

    cachedToken = data.token
    tokenExpiry = extractExpiry(data.token)
    return data.token
  } catch {
    return null
  }
}

/** Clear cached token (call on sign-out). */
export function clearAuthToken(): void {
  // A response already in flight belongs to the previous session.
  sessionGeneration++
  cachedToken = null
  tokenExpiry = 0
}
