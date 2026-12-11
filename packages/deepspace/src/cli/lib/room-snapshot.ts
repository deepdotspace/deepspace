import { createWriteStream } from 'node:fs'
import { stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32 } from 'node:zlib'
import { openPromise } from 'yauzl'
import { Refusal } from './cli-errors'

/** Materialize the provider's main file and WAL in a private, caller-owned directory. */
export async function unpackRoomSnapshot(response: Response, dir: string): Promise<string> {
  if (!response.body) throw new Refusal('The snapshot download was empty.', 'invalid_snapshot')
  const archive = join(dir, 'snapshot.zip')
  await pipeline(
    Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
    createWriteStream(archive, { flags: 'wx', mode: 0o600 }),
  )
  const zip = await openPromise(archive)
  const seen = new Set<string>()
  try {
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName === 'INCOMPLETE.txt') {
        throw new Refusal(
          'The storage provider returned an incomplete snapshot. Retry the export.',
          'incomplete_snapshot',
        )
      }
      if (entry.fileName !== 'main.sqlite' && entry.fileName !== 'main.sqlite-wal') continue
      if (seen.has(entry.fileName))
        throw new Refusal('Duplicate database file in snapshot.', 'invalid_snapshot')
      seen.add(entry.fileName)
      let checksum = 0
      const check = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          checksum = crc32(chunk, checksum)
          done(null, chunk)
        },
      })
      await pipeline(
        await zip.openReadStreamPromise(entry),
        check,
        createWriteStream(join(dir, entry.fileName), { flags: 'wx', mode: 0o600 }),
      )
      if (checksum !== entry.crc32)
        throw new Refusal('Snapshot checksum mismatch.', 'invalid_snapshot')
    }
  } finally {
    zip.close()
  }
  await unlink(archive)
  const path = join(dir, 'main.sqlite')
  if (!seen.has('main.sqlite') || (await stat(path)).size < 100) {
    throw new Refusal('The archive has no SQLite database.', 'invalid_snapshot')
  }
  // Switching out of WAL mode checkpoints committed frames into the main file.
  // Never publish the main file alone before this succeeds.
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    const journal = db.prepare('PRAGMA journal_mode=DELETE').get()
    if (journal?.journal_mode !== 'delete')
      throw new Refusal('Could not finalize the snapshot.', 'invalid_snapshot')
  } finally {
    db.close()
  }
  return path
}
