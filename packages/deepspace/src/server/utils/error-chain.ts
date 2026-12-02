/**
 * An error and everything it wraps (`lastError`, `cause`, `errors`), outermost
 * first, each node once.
 */
export function* errorChain(error: unknown): Generator<unknown> {
  const pending: unknown[] = [error]
  const visited = new Set<unknown>()
  while (pending.length > 0) {
    const current = pending.shift()
    if (current == null || visited.has(current)) continue
    visited.add(current)
    yield current
    if (typeof current !== 'object') continue
    const record = current as Record<string, unknown>
    if (record.lastError != null) pending.push(record.lastError)
    if (record.cause != null) pending.push(record.cause)
    if (Array.isArray(record.errors)) pending.push(...record.errors)
  }
}
