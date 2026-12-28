import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser } from '@playwright/test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  formatSignInFailure,
  getStatePathForEmail,
  tokenClaimsMatchAccount,
} from '../storage-state'

describe('formatSignInFailure', () => {
  it('identifies a throttle instead of blaming stored credentials', () => {
    const message = formatSignInFailure('ada@example.com', {
      status: 429,
      code: null,
      message: 'Too many requests',
    })

    expect(message).toContain('rate-limited')
    expect(message).toContain('60 seconds')
    expect(message).not.toContain('credential')
  })

  it('preserves the status and INVALID_ORIGIN code without exposing credentials', () => {
    const message = formatSignInFailure('ada@example.com', {
      status: 403,
      code: 'INVALID_ORIGIN',
      message: 'Origin is not allowed',
    })

    expect(message).toContain('HTTP 403 INVALID_ORIGIN')
    expect(message).toContain('Add this app origin to the auth allowlist')
  })
})

describe('tokenClaimsMatchAccount', () => {
  const account = { email: 'ada@deepspace.test', userId: 'user_1' }

  it('matches on sub when the registry knows the user id', () => {
    expect(tokenClaimsMatchAccount({ sub: 'user_1' }, account)).toBe(true)
  })

  it('rejects another user even when the token is well-formed', () => {
    expect(tokenClaimsMatchAccount({ sub: 'user_2' }, account)).toBe(false)
  })

  it('falls back to the email claim (case-insensitive) when no user id is stored', () => {
    expect(
      tokenClaimsMatchAccount({ sub: 'user_9', email: 'Ada@deepspace.test' }, { email: 'ada@deepspace.test' }),
    ).toBe(true)
  })

  it('rejects a recreated account with a matching email and a different id', () => {
    expect(
      tokenClaimsMatchAccount({ sub: 'user_new', email: 'ada@deepspace.test' }, account),
    ).toBe(false)
  })

  it('rejects when neither claim identifies the account', () => {
    expect(tokenClaimsMatchAccount({}, account)).toBe(false)
    expect(tokenClaimsMatchAccount({ email: 'grace@deepspace.test' }, account)).toBe(false)
    expect(tokenClaimsMatchAccount({ sub: 42, email: 42 }, account)).toBe(false)
    expect(tokenClaimsMatchAccount({ sub: 'user_1' }, { email: 'ada@deepspace.test' })).toBe(false)
  })
})

describe('getStatePathForEmail', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('normalizes the email and reduces baseURL to its origin', () => {
    const path = getStatePathForEmail('ada@deepspace.test', 'http://localhost:5173')
    expect(getStatePathForEmail(' Ada@Deepspace.Test ', 'http://localhost:5173/chat?x=1')).toBe(path)
  })

  it('keys the cache by app origin', () => {
    expect(getStatePathForEmail('ada@deepspace.test', 'http://localhost:5173')).not.toBe(
      getStatePathForEmail('ada@deepspace.test', 'http://localhost:9999'),
    )
  })

  it('keys the cache by auth scope', () => {
    const production = getStatePathForEmail('ada@deepspace.test', 'http://localhost:5173')
    vi.stubEnv('DEEPSPACE_AUTH_URL', 'https://auth.example.com')
    expect(getStatePathForEmail('ada@deepspace.test', 'http://localhost:5173')).not.toBe(production)
  })
})

it('validates a cold Secure loopback session before caching it and evicts failed attempts', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-storage-'))
  const account = { email: 'member@example.test', password: 'synthetic', userId: 'member' }
  const token = (sub: string) => 'test.' + Buffer.from(JSON.stringify({ sub, email: account.email })).toString('base64url') + '.test'
  const requests: string[] = []
  let identity = 'another'
  const server = createServer((req, res) => {
    requests.push(req.url!)
    if (req.url === '/api/auth/sign-in/email' && req.headers.origin === 'http://' + req.headers.host) {
      res.setHeader('Set-Cookie', '__Secure-fixture=synthetic; Secure; HttpOnly; SameSite=Lax; Path=/')
      res.end('{}')
    } else if (req.url === '/api/auth/token' && req.headers.cookie === '__Secure-fixture=synthetic') {
      if (identity === 'reset') req.socket.destroy()
      else res.end(JSON.stringify({ token: token(identity) }))
    } else res.writeHead(401).end()
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const baseURL = 'http://127.0.0.1:' + (server.address() as { port: number }).port
    vi.resetModules()
    vi.doMock('node:os', async (original) => ({ ...await original<typeof import('node:os')>(), homedir: () => home }))
    const storage = await import('../storage-state')
    const path = storage.getStatePathForEmail(account.email, baseURL, account.userId)
    expect(path.startsWith(home + '/')).toBe(true)
    const setup = () => storage.ensureStorageState({} as Browser, account, baseURL)
    await expect(setup()).rejects.toThrow(/expected test session/)
    expect(existsSync(path)).toBe(false)
    identity = 'member'
    expect(await Promise.all([setup(), setup()])).toEqual([path, path])
    expect(requests).toEqual(['/api/auth/sign-in/email', '/api/auth/token', '/api/auth/sign-in/email', '/api/auth/token'])
    expect(JSON.parse(readFileSync(path, 'utf8')).cookies).toMatchObject([{ secure: true, httpOnly: true }])
    const replacement = { ...account, userId: 'replacement' }
    await expect(storage.ensureStorageState({} as Browser, replacement, baseURL)).rejects.toThrow(/expected test session/)
    expect(existsSync(storage.getStatePathForEmail(account.email, baseURL, replacement.userId))).toBe(false)
    identity = 'reset'
    const reset = await storage.ensureStorageState({} as Browser, replacement, baseURL).catch((error: Error) => error.message)
    expect(reset).toMatch(/expected test session/)
    expect(reset).not.toMatch(/__Secure-fixture|synthetic/)
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
  } finally {
    vi.doUnmock('node:os')
    vi.resetModules()
    server.close()
    server.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  }
})
