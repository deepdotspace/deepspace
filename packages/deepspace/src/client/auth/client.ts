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
import { clearAuthToken, isInlineOrOpaqueDocument } from './token'
import { signInSocial, socialSignInClient } from './social-sign-in'

// Better Auth validates the URL during construction. Keep the client out
// of inline previews so importing unrelated SDK helpers works there. Never
// guess an auth origin from a parent, referrer or base element.
const client = isInlineOrOpaqueDocument() ? null : createAuthClient({
  baseURL: typeof window === 'undefined' ? '' : window.location.origin,
  plugins: [organizationClient(), twoFactorClient(), socialSignInClient()],
})

function requireAppOrigin(): never {
  throw new Error('DeepSpace authentication needs an app origin. Sign in from the parent app.')
}

// The public client has dynamic plugin methods. Refuse any direct access in
// an isolated document, without manufacturing a client with a fallback URL.
export const authClient = client ?? new Proxy({} as NonNullable<typeof client>, { get: requireAppOrigin })

/** `signIn.email` from Better Auth; `signIn.social` navigates through the app's redirect route. */
export interface DeepSpaceSignIn {
  email: typeof authClient.signIn.email
  social: typeof signInSocial
}

export const signIn: DeepSpaceSignIn = client?.signIn ?? { email: requireAppOrigin, social: requireAppOrigin }
export const useSession = client?.useSession ?? requireAppOrigin
export const useActiveOrganization = client?.useActiveOrganization ?? requireAppOrigin
export const useListOrganizations = client?.useListOrganizations ?? requireAppOrigin

export async function signOut(
  ...args: Parameters<typeof authClient.signOut>
): Promise<Awaited<ReturnType<typeof authClient.signOut>>> {
  try {
    return await authClient.signOut(...args)
  } finally {
    clearAuthToken()
  }
}
