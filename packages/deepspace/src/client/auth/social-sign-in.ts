/**
 * Social sign-in for deployed apps. There is one path: a top-level navigation
 * to the app's `/api/auth/social-redirect`, which hands off to the auth
 * worker's `/login/social`.
 *
 * The OAuth flow has to run on the auth worker's own origin. The provider
 * calls back there, and Better Auth checks its state cookie there. Better
 * Auth's own `signIn.social` posts through the app's `/api/auth/*` proxy
 * instead, so its state cookie landed on the app's host and every such
 * sign-in ended on "Sign-in didn't finish". The client plugin below replaces
 * it, so `signIn.social` and `authClient.signIn.social` both take this path.
 */

import type { BetterAuthClientPlugin } from 'better-auth/client'
import { signInReturnPath } from '../../shared/sign-in-return'

/** Providers the DeepSpace auth worker signs in with. */
export type SocialProvider = 'github' | 'google' | 'microsoft' | 'apple'

export interface SocialSignInOptions {
  provider: SocialProvider
  /**
   * Page on this app to land on once signed in, as a path or a URL on this
   * origin. Defaults to the current page. Other origins are ignored.
   */
  callbackURL?: string
  /** Return the URL without navigating. */
  disableRedirect?: boolean
}

export interface SocialSignInResult {
  data: { url: string; redirect: boolean }
  error: null
}

/** The current page, as a sign-in return path. */
export function currentReturnPath(): string | null {
  if (typeof window === 'undefined') return null
  const { origin, pathname, search, hash } = window.location
  return signInReturnPath(pathname + search + hash, origin)
}

/** The app route that starts social sign-in and returns to `next` afterwards. */
export function socialRedirectPath(provider: string, next?: string | null): string {
  const params = new URLSearchParams({ provider })
  if (next) params.set('next', next)
  return `/api/auth/social-redirect?${params}`
}

export async function signInSocial(options: SocialSignInOptions): Promise<SocialSignInResult> {
  const origin = typeof window === 'undefined' ? null : window.location.origin
  const next = (origin && signInReturnPath(options.callbackURL, origin)) ?? currentReturnPath()
  const url = socialRedirectPath(options.provider, next)
  const redirect = options.disableRedirect !== true
  if (redirect) window.location.assign(url)
  return { data: { url, redirect }, error: null }
}

/** Routes Better Auth's `signIn.social` through {@link signInSocial}. */
export function socialSignInClient() {
  return {
    id: 'deepspace-social-sign-in',
    // Better Auth resolves plugin actions before its path proxy, so this
    // replaces `signIn.social` and leaves `signIn.email` as it was.
    getActions: () => ({ signIn: { social: signInSocial } }),
  } satisfies BetterAuthClientPlugin
}
