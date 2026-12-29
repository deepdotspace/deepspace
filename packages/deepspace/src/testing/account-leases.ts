import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { TestAccount } from './accounts'
import { getStatePathForEmail } from './storage-state'

// Publish an already populated directory atomically. A non-empty directory
// cannot be replaced. Reclaimers unlink only the dead owner's unique marker,
// never a new owner's lease, even when several workers race after a crash.
function claim(path: string): (() => void) | undefined {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const staging = mkdtempSync(path + '-')
  const owner = `${process.pid}-${randomUUID()}`
  try {
    writeFileSync(join(staging, owner), '')
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        renameSync(staging, path)
        return () => release(path, owner)
      } catch (err) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes((err as NodeJS.ErrnoException).code ?? ''))
          throw err
      }
      let files: string[]
      try {
        files = readdirSync(path)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw err
      }
      const marker = files[0]
      if (!marker || files.length !== 1 || !/^\d+-[a-f0-9-]+$/.test(marker)) return
      try {
        process.kill(Number(marker.split('-')[0]), 0)
        return
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') return
        release(path, marker)
      }
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function release(path: string, marker: string) {
  rmSync(join(path, marker), { force: true })
  try {
    rmdirSync(path)
  } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((err as NodeJS.ErrnoException).code ?? ''))
      throw err
  }
}

export class WorkerAccounts {
  private readonly held = new Map<string, () => void>()

  take(candidates: TestAccount[], count: number, baseURL: string, named = false): TestAccount[] {
    const paths = new Map(
      candidates.map((account) => [
        getStatePathForEmail(account.email, baseURL) + '.lease',
        account,
      ]),
    )
    // Reuse a worker's existing users before looking for new ones. A partial
    // allocation must not strand accounts needed by another worker.
    const picked: TestAccount[] = []
    const acquired = new Map<string, () => void>()
    try {
      for (const path of this.held.keys()) {
        if (picked.length === count) break
        const account = paths.get(path)
        if (account) picked.push(account)
      }
      for (const [path, account] of paths) {
        if (picked.length === count) break
        if (this.held.has(path)) continue
        const free = claim(path)
        if (free) {
          acquired.set(path, free)
          picked.push(account)
        }
      }
      if (picked.length !== count) {
        throw new Error(
          'Not enough distinct test accounts are free for this worker. Reduce Playwright workers, use different accounts or run the tests serially.',
        )
      }
      for (const [path, free] of acquired) this.held.set(path, free)
      acquired.clear()
      return named ? candidates : picked
    } finally {
      for (const free of acquired.values()) free()
    }
  }

  close() {
    for (const free of this.held.values()) free()
    this.held.clear()
  }
}
