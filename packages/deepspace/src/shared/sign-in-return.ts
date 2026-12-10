/**
 * The page a person returns to after social sign-in. The browser names it
 * when it starts sign-in, and the app worker carries it across the provider
 * round trip, so both sides apply the same check.
 */

/**
 * Cookie that carries the return page between the start and completion
 * routes. `__Host-` (host-only, `Path=/`): `app.space` is not a public
 * suffix, so another app could otherwise set a same-named cookie for this one
 * and choose the page its visitors land on after signing in.
 */
export const SIGN_IN_RETURN_COOKIE = '__Host-ds_sign_in_return'

/**
 * `value` as a path on `origin` (path, query and fragment), or null.
 *
 * Accepts a path (`/projects/1?tab=files`) or an absolute URL on `origin`.
 * Refuses other origins, including the protocol-relative `//host` and
 * `/\host` forms URL parsing resolves to another host, paths whose dot
 * segments normalize to `//host` (`/.//host`), and `/api` paths in any
 * percent-encoded spelling, so a sign-in return can never become an open
 * redirect or a request to an API route.
 */
export function signInReturnPath(value: string | null | undefined, origin: string): string | null {
  if (!value) return null
  // URL parsing would silently drop tabs and newlines and keep the rest.
  if (/\p{Cc}/u.test(value)) return null
  let url: URL
  let base: URL
  try {
    base = new URL(origin)
    url = new URL(value, base)
  } catch {
    return null
  }
  if (url.origin !== base.origin) return null
  // `/.//host` resolves on this origin, but its normalized path `//host` is a
  // protocol-relative URL to whoever uses it as a redirect target.
  if (url.pathname.startsWith('//')) return null
  // The worker's router decodes the path before matching (`/%61pi` is `/api`).
  const decoded = url.pathname.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  )
  if (decoded === '/api' || decoded.startsWith('/api/')) return null
  return url.pathname + url.search + url.hash
}
