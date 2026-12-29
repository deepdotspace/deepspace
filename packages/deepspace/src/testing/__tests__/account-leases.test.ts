import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkerAccounts } from '../account-leases'
import { getStatePathForEmail } from '../storage-state'

let dir: string
vi.mock('../storage-state', () => ({
  getStatePathForEmail: (email: string, origin: string) => join(dir, email + new URL(origin).port),
}))
const users = ['a', 'b', 'c'].map((email) => ({ email, password: 'unused' }))
const url = 'http://localhost:5100'
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'test-users-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('isolates live workers, rolls back incomplete claims and keeps each worker stable', () => {
  const a = new WorkerAccounts()
  const b = new WorkerAccounts()
  const c = new WorkerAccounts()
  expect(a.take(users, 1, url)).toEqual([users[0]])
  expect(b.take(users, 1, url)).toEqual([users[1]])
  expect(() => c.take(users, 2, url)).toThrow('Reduce Playwright workers')
  expect(c.take(users, 1, url)).toEqual([users[2]])
  a.close()
  expect(b.take(users, 1, url)).toEqual([users[1]])
  expect(b.take(users.slice(0, 2), 2, url, true)).toEqual(users.slice(0, 2))
  expect(() => c.take(users.slice(0, 1), 1, url, true)).toThrow('distinct')
  c.close()
  b.close()
  expect(readdirSync(dir)).toEqual([])
})

it('recovers only a dead worker’s lease', () => {
  const pool = new WorkerAccounts()
  const path = getStatePathForEmail('a', url) + '.lease'
  mkdirSync(path)
  writeFileSync(join(path, '1234-abc'), '')
  using kill = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error(), { code: 'ESRCH' })
  })
  expect(pool.take(users, 1, url)).toEqual([users[0]])
  expect(kill).toHaveBeenCalledWith(1234, 0)
  pool.close()
  expect(readdirSync(dir)).toEqual([])
})
