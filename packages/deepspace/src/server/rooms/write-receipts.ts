import { CONFIRMED_WRITE_RETENTION_MS } from '../../shared/protocol/constants'
import { canonicalJson } from '../../shared/canonical-json'

export class WriteReceiptError extends Error {
  constructor(
    readonly code: 'invalid' | 'conflict',
    message: string,
  ) {
    super(message)
    this.name = 'WriteReceiptError'
  }
}

const invalid = (message: string): never => {
  throw new WriteReceiptError('invalid', message)
}
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/
type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

/** No lossy JSON encodings (undefined, NaN, sparse arrays, Promises, Dates).
 * Bound traversal before sorting or serializing any untrusted tree. */
function encode(value: unknown, limit: number): string {
  let budget = limit
  function check(node: unknown, depth: number) {
    if (depth > 48 || --budget < 0) invalid('Write payload exceeds the depth or size limit')
    if (node === null || typeof node === 'boolean') return
    if (typeof node === 'string') {
      if ((budget -= node.length) < 0) invalid('Write payload is too large')
      return
    }
    if (typeof node === 'number' && Number.isFinite(node)) return
    if (typeof node !== 'object') return invalid('Write input and receipt must be JSON')
    if (Array.isArray(node)) {
      if (node.length > budget) invalid('Write payload is too large')
      for (const item of node) check(item, depth + 1)
      return
    }
    if (Object.getPrototypeOf(node) !== Object.prototype && Object.getPrototypeOf(node) !== null)
      invalid('Write input and receipt must be plain JSON')
    for (const key of Object.keys(node)) {
      budget -= key.length
      check((node as Record<string, unknown>)[key], depth + 1)
    }
  }
  check(value, 0)
  const encoded = canonicalJson(value)
  if (new TextEncoder().encode(encoded).length > limit) invalid('Write payload is too large')
  return encoded
}

/**
 * Authorize every request before calling. Use only synchronous SQLite writes
 * in the owning object. Throw to roll back. Never perform network calls or
 * publish events inside the callback. Retry within 24h with the same ID.
 */
export async function commitOnce<Input, Receipt extends Json>(
  storage: Pick<DurableObjectStorage, 'sql' | 'transactionSync'>,
  request: { userId: string; operationId: string; operation: string; input: Input },
  write: (input: Input) => Receipt,
): Promise<Receipt> {
  const { userId, operationId, operation } = request
  if (typeof userId !== 'string' || !userId.trim() || userId.length > 256 || userId.includes('\0'))
    invalid('A verified user ID is required')
  if (
    typeof operationId !== 'string' ||
    !identifier.test(operationId) ||
    typeof operation !== 'string' ||
    !identifier.test(operation)
  )
    invalid(
      'Expected an operation and operationId of 1–128 letters, digits, dots, colons, underscores or hyphens, starting with a letter or digit',
    )
  const input = encode(request.input, 1024 * 1024)
  const bytes = new TextEncoder().encode(operation + '\n' + input)
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
  const sql = storage.sql
  return storage.transactionSync(() => {
    sql.exec(`CREATE TABLE IF NOT EXISTS _write_receipts (
      user_id TEXT NOT NULL, operation_id TEXT NOT NULL, digest TEXT NOT NULL,
      receipt TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (user_id, operation_id)
    ); CREATE INDEX IF NOT EXISTS _write_receipts_at ON _write_receipts (at);`)
    const now = Date.now()
    const cutoff = now - CONFIRMED_WRITE_RETENTION_MS
    sql.exec(
      'DELETE FROM _write_receipts WHERE rowid IN (SELECT rowid FROM _write_receipts WHERE at < ? ORDER BY at LIMIT 64)',
      cutoff,
    )
    const prior = sql
      .exec(
        'SELECT digest, receipt, at FROM _write_receipts WHERE user_id = ? AND operation_id = ?',
        userId,
        operationId,
      )
      .toArray()[0]
    if (prior && Number(prior.at) >= cutoff) {
      if (prior.digest !== digest)
        throw new WriteReceiptError(
          'conflict',
          'This operationId already identifies a different write',
        )
      return JSON.parse(String(prior.receipt)) as Receipt
    }

    const receipt = encode(write(JSON.parse(input) as Input), 4096)
    sql.exec(
      'INSERT OR REPLACE INTO _write_receipts (user_id, operation_id, digest, receipt, at) VALUES (?, ?, ?, ?, ?)',
      userId,
      operationId,
      digest,
      receipt,
      now,
    )
    return JSON.parse(receipt) as Receipt
  })
}
