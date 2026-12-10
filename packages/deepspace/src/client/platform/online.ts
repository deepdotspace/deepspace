/**
 * Network-return signal for the browser client.
 *
 * The `deepspace/native` bundle replaces this module with `online.native.ts`,
 * so shared client code can react to "the network is back" without touching
 * `window` directly.
 */

/** Calls `onOnline` each time the browser reports the network back. Returns an unsubscribe function. */
export function subscribeToOnline(onOnline: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
  window.addEventListener('online', onOnline)
  return () => window.removeEventListener('online', onOnline)
}
