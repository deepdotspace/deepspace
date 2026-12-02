/**
 * Better Auth Client for DeepSpace
 *
 * Creates a typed Better Auth client that communicates via the app's
 * own /api/auth/* proxy (same-origin cookies, no CORS issues).
 * The app's worker proxies these requests to the auth-worker.
 * Social sign-in is the exception: it navigates to the app's
 * /api/auth/social-redirect (see social-sign-in.ts).
 */

import { createAuthClient } from 'better-auth/react'
import { organizationClient, twoFactorClient } from 'better-auth/client/plugins'
import { clearAuthToken } from './token'
import { signInSocial, socialSignInClient } from './social-sign-in'

/**
 * Auth base URL — always same-origin.
 * The app's worker.ts proxies /api/auth/* to the auth-worker.
 */
function getBaseURL(): string {
  if (typeof window !== 'undefined') {
    return window.location.origin
  }
  return ''
}

export const authClient = createAuthClient({
  baseURL: getBaseURL(),
  plugins: [organizationClient(), twoFactorClient(), socialSignInClient()],
})

/** `signIn.email` from Better Auth; `signIn.social` navigates through the app's redirect route. */
export interface DeepSpaceSignIn {
  email: typeof authClient.signIn.email
  social: typeof signInSocial
}

export const signIn: DeepSpaceSignIn = authClient.signIn

export const {
  useSession,
  useActiveOrganization,
  useListOrganizations,
} = authClient

export async function signOut(
  ...args: Parameters<typeof authClient.signOut>
): Promise<Awaited<ReturnType<typeof authClient.signOut>>> {
  try {
    return await authClient.signOut(...args)
  } finally {
    clearAuthToken()
  }
}
