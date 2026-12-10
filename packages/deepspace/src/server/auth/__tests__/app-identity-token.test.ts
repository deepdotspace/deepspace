import { describe, expect, it, vi } from 'vitest'
import { appIdentityToken, computeHmacHex, verifyAppIdentityToken } from '../internalAuth'

const SECRET = 'platform-identity-secret'
const APP = 'app_0000000000000000000000M1GR'

describe('app identity tokens', () => {
  it('is exactly HMAC(appId) in generation 0, then carries its generation', async () => {
    expect(await appIdentityToken(SECRET, APP, 0)).toBe(await computeHmacHex(SECRET, APP))
    expect(await appIdentityToken(SECRET, APP, 2)).toBe(`2.${await computeHmacHex(SECRET, `${APP}@2`)}`)
  })

  it('checks the MAC before the registry, so forged tokens never reach it', async () => {
    const lookup = vi.fn(async () => ({ credentialsGeneration: 0 }))
    for (const forged of ['deadbeef', 'f'.repeat(64), `1.${'f'.repeat(64)}`, await appIdentityToken(SECRET, 'app_other', 0)]) {
      expect(await verifyAppIdentityToken(SECRET, APP, forged, lookup)).toEqual({ ok: false, reason: 'invalid' })
    }
    expect(lookup).not.toHaveBeenCalled()
  })

  it('accepts only the current generation', async () => {
    const rotated = async () => ({ credentialsGeneration: 1 })
    const never = async () => ({ credentialsGeneration: 0 })
    const old = await appIdentityToken(SECRET, APP, 0)
    const current = await appIdentityToken(SECRET, APP, 1)
    expect(await verifyAppIdentityToken(SECRET, APP, old, rotated)).toEqual({ ok: false, reason: 'invalid' })
    expect(await verifyAppIdentityToken(SECRET, APP, current, rotated)).toMatchObject({ ok: true })
    expect(await verifyAppIdentityToken(SECRET, APP, old, never)).toMatchObject({ ok: true })
    // A generation the app has not reached.
    expect(await verifyAppIdentityToken(SECRET, APP, await appIdentityToken(SECRET, APP, 2), rotated)).toEqual({
      ok: false,
      reason: 'invalid',
    })
  })

  it('reports an unknown app only to a holder of an authentic token', async () => {
    const gone = async () => null
    expect(await verifyAppIdentityToken(SECRET, APP, await appIdentityToken(SECRET, APP, 0), gone)).toEqual({
      ok: false,
      reason: 'unknown_app',
    })
    expect(await verifyAppIdentityToken(SECRET, APP, 'f'.repeat(64), gone)).toEqual({ ok: false, reason: 'invalid' })
  })

  it('re-reads a cached row once when the generation differs, so a rotation applies at once', async () => {
    let cached = { credentialsGeneration: 0 }
    const fresh = { credentialsGeneration: 1 }
    const lookup = vi.fn(async (_id: string, options?: { fresh?: boolean }) => (options?.fresh ? fresh : cached))
    const rotated = await appIdentityToken(SECRET, APP, 1)
    expect(await verifyAppIdentityToken(SECRET, APP, rotated, lookup)).toMatchObject({ ok: true })
    expect(lookup).toHaveBeenLastCalledWith(APP, { fresh: true })
    cached = fresh
    lookup.mockClear()
    expect(await verifyAppIdentityToken(SECRET, APP, rotated, lookup)).toMatchObject({ ok: true })
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it('refuses a revoked (older) token from the cache, without a fresh registry read', async () => {
    const lookup = vi.fn(async () => ({ credentialsGeneration: 2 }))
    const revoked = await appIdentityToken(SECRET, APP, 1)
    expect(await verifyAppIdentityToken(SECRET, APP, revoked, lookup)).toEqual({ ok: false, reason: 'invalid' })
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(lookup).toHaveBeenCalledWith(APP)
  })
})
