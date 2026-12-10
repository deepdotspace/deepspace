/**
 * HMAC primitives used by the per-app identity tokens (APP_IDENTITY_TOKEN)
 * minted at deploy time and verified on every /internal/* call into the
 * platform worker. Auth-provider-agnostic.
 */

import { bufferToHex } from './utils'

let nodeCryptoPromise: Promise<typeof import('node:crypto') | null> | null = null

async function loadNodeCrypto(): Promise<typeof import('node:crypto') | null> {
  if (!nodeCryptoPromise) {
    nodeCryptoPromise = import('node:crypto')
      .then((module) => module)
      .catch(() => null)
  }
  return nodeCryptoPromise
}

function hasSubtleCrypto(): boolean {
  return typeof globalThis.crypto?.subtle?.importKey === 'function'
}

export async function computeHmacHex(secret: string, payload: string): Promise<string> {
  if (hasSubtleCrypto()) {
    const encoder = new TextEncoder()
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    )
    const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(payload))
    return bufferToHex(signature)
  }

  const nodeCrypto = await loadNodeCrypto()
  if (!nodeCrypto) {
    throw new Error('Crypto implementation unavailable for HMAC computation')
  }
  return nodeCrypto.createHmac('sha256', secret).update(payload).digest('hex')
}

export async function timingSafeEqualHex(a: string, b: string): Promise<boolean> {
  if (a.length !== b.length) {
    return false
  }

  const nodeCrypto = await loadNodeCrypto()
  if (nodeCrypto?.timingSafeEqual) {
    const aBuf = Buffer.from(a, 'hex')
    const bBuf = Buffer.from(b, 'hex')
    try {
      return nodeCrypto.timingSafeEqual(aBuf, bBuf)
    } catch {
      return false
    }
  }

  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

/**
 * Constant-time equality for arbitrary strings (hash-then-compare: SHA-256
 * normalizes lengths so neither length nor content short-circuits). The one
 * implementation every worker's bearer/secret checks share.
 */
export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder()
  const [aHash, bHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ])
  const aBytes = new Uint8Array(aHash)
  const bBytes = new Uint8Array(bHash)
  let diff = 0
  for (let i = 0; i < aBytes.length; i++) diff |= aBytes[i] ^ bBytes[i]
  return diff === 0
}

/**
 * The token an app presents as `x-app-identity-token`, under the platform
 * identity secret. In generation 0 (never rotated or transferred) it is
 * exactly the original `HMAC(appId)`, 64 hex characters; in generation n it
 * is `<n>.<HMAC(appId@n)>`. The generation travels in the token so a
 * verifier checks the MAC before reading anything; the registry then only
 * confirms that the generation is the app's current one.
 */
export async function appIdentityToken(secret: string, appId: string, credentialsGeneration: number): Promise<string> {
  if (credentialsGeneration === 0) return computeHmacHex(secret, appId)
  return `${credentialsGeneration}.${await computeHmacHex(secret, `${appId}@${credentialsGeneration}`)}`
}

const APP_IDENTITY_TOKEN_RE = /^(?:([1-9]\d{0,15})\.)?[0-9a-f]{64}$/

export type AppIdentityVerification<App> =
  | { ok: true; app: App }
  /** `invalid`: not a token for this app id, or not the app's current generation.
   *  `unknown_app`: an authentic token for an app the registry no longer has. */
  | { ok: false; reason: 'invalid' | 'unknown_app' }

/**
 * Verify an app identity token: the MAC first, locally, then the generation
 * against the app's registry row. `lookup` runs only for an authentic token,
 * so a forged one never reaches the registry, and a wrong token reads the
 * same whether or not the app exists. When the token is newer than the
 * looked-up generation, `lookup` runs once more with `{ fresh: true }`, so a
 * caching lookup accepts a just-rotated token at once. An older token is
 * refused from the cache: generations only go up, so it is revoked, and a
 * live app still sending it must not cost a registry read per call.
 */
export async function verifyAppIdentityToken<App extends { credentialsGeneration: number }>(
  secret: string,
  appId: string,
  token: string,
  lookup: (appId: string, options?: { fresh?: boolean }) => Promise<App | null>,
): Promise<AppIdentityVerification<App>> {
  const match = APP_IDENTITY_TOKEN_RE.exec(token)
  if (!match) return { ok: false, reason: 'invalid' }
  const generation = match[1] ? Number(match[1]) : 0
  if (!(await timingSafeEqualStrings(token, await appIdentityToken(secret, appId, generation)))) {
    return { ok: false, reason: 'invalid' }
  }
  let app = await lookup(appId)
  if (app && generation > app.credentialsGeneration) app = await lookup(appId, { fresh: true })
  if (!app) return { ok: false, reason: 'unknown_app' }
  if (app.credentialsGeneration !== generation) return { ok: false, reason: 'invalid' }
  return { ok: true, app }
}
