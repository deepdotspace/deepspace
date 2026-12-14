import { coerceValue, queryColumn, type ResolvedColumn } from '../../shared/record-columns'
import type { RecordData } from './types'

/** Match in the same stored form as the server's SQL equality predicates. */
export function recordMatchesWhere(
  record: RecordData,
  where?: Record<string, unknown>,
  columns?: ResolvedColumn[],
): boolean {
  if (!where) return true
  const data = record.data as Record<string, unknown> | undefined
  if (!data) return false
  return Object.entries(where).every(([key, value]) => {
    const column = columns && queryColumn(columns, key)
    if (column) {
      const stored = coerceValue(data[column.name], column.storage, column.interpretation)
      return stored !== null && stored === coerceValue(value, column.storage, column.interpretation)
    }
    if (!columns && Object.hasOwn(data, key)) return sameFilterValue(data[key], value)
    if (key === 'recordId') return record.recordId === value
    if (key === 'createdBy') return record.createdBy === value
    // SQL ignores undeclared fields. Before schema discovery, keep the
    // conservative behavior for fields absent from this particular row.
    return columns !== undefined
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

// Until schema discovery, only translate unambiguous legacy boolean pairs.
function sameFilterValue(stored: unknown, wanted: unknown): boolean {
  if (stored === wanted) return true
  if (typeof wanted === 'boolean') return stored === (wanted ? 1 : 0)
  if (typeof stored === 'boolean') return wanted === (stored ? 1 : 0)
  return false
}
