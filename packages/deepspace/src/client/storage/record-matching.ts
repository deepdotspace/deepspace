import type { RecordData } from './types'

/**
 * Client-side mirror of the server's where-builder (executeTableQuery):
 * schema columns take precedence over envelope fields so initial load and
 * live updates agree when a schema defines a column named 'createdBy'.
 * ONE copy — context.tsx and RecordScope.tsx both filter live changes
 * through this; a divergence shows up as records flickering in one provider
 * and not the other.
 */
export function recordMatchesWhere(
  record: RecordData,
  where?: Record<string, unknown>,
): boolean {
  if (!where) return true
  const r = record as RecordData & { data?: Record<string, unknown> }
  const data = r.data
  if (!data) return false
  return Object.entries(where).every(([key, value]) => {
    if (key in data) return sameFilterValue(data[key], value)
    if (key === 'recordId') return r.recordId === value
    if (key === 'createdBy') return r.createdBy === value
    return false
  })
}

const RECONNECT_BASE_MS = 1000
const RECONNECT_MAX_MS = 30_000
/** A connection that stayed up this long counts as working again (resets the backoff). */
export const STABLE_CONNECTION_MS = 10_000

/**
 * The reconnect backoff both sockets use (RecordSocket, useYjsRoom): about a
 * second after a working connection drops, doubling to 30 s for one that
 * keeps being refused or dropped, always with jitter so a room that drops
 * everyone at once (a deploy, a failed write) is not hit by every tab in the
 * same instant. `failures` counts closes since a connection last stayed up
 * STABLE_CONNECTION_MS; a first frame alone doesn't reset it, or a socket the
 * room drops right after accepting would retry every second.
 */
export function reconnectDelay(failures: number, random = Math.random): number {
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** failures)
  return Math.round(delay * (0.8 + random() * 0.4))
}

/**
 * Equality as the server's query applies it. The server compares in stored
 * form, where a boolean is 1/0, so `where: { done: 1 }` (written while reads
 * still returned 1/0) and `where: { done: true }` select the same rows there;
 * the client has no schema, so it accepts the same boolean/number pairs.
 */
function sameFilterValue(stored: unknown, wanted: unknown): boolean {
  if (stored === wanted) return true
  if (typeof wanted === 'boolean') return stored === (wanted ? 1 : 0)
  if (typeof stored === 'boolean') return wanted === (stored ? 1 : 0)
  return false
}
