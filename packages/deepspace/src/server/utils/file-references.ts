import { EncryptJWT, jwtDecrypt, base64url } from 'jose'
import { AppFileError, appFiles, type AppFilesEnv } from './app-files'

const MAX_BYTES = 1024 * 1024
const encoder = new TextEncoder()
const denied = () =>
  new AppFileError(403, 'File reference invalid, expired, or no longer available')

function identity(value: string) {
  return typeof value === 'string' && /^[\x21-\x7e]{1,256}$/.test(value) && !/[\\/]/.test(value)
}

// A domain-separated key for this app. Never use the platform credential
// directly as an encryption key, or pass it to a browser.
async function referenceKey(env: AppFilesEnv) {
  if (!env.APP_IDENTITY_TOKEN || !env.DEEPSPACE_APP_ID)
    throw new AppFileError(503, 'File references require a deployed app identity')
  const material = await crypto.subtle.importKey(
    'raw',
    encoder.encode(env.APP_IDENTITY_TOKEN),
    'HKDF',
    false,
    ['deriveKey'],
  )
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode(env.DEEPSPACE_APP_ID),
      info: encoder.encode('deepspace/private-file-reference/v1'),
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

// Check the actual stream as well as the declared size. Do not expose any
// bytes or upstream response headers until this exact revision is verified.
async function snapshot(env: AppFilesEnv, owner: string, key: string) {
  try {
    return await readRevision(env, owner, key)
  } catch (error) {
    if (error instanceof AppFileError && error.status < 500) {
      if (error.status === 413 || error.status === 404) throw error
      throw denied()
    }
    throw new AppFileError(503, 'Private file storage unavailable')
  }
}

async function readRevision(env: AppFilesEnv, owner: string, key: string) {
  const response = await appFiles(env, { scope: 'self', userId: owner }).download(key)
  const version = response.headers.get('x-deepspace-file-version')
  const length = response.headers.get('content-length')
  if (
    response.status !== 200 ||
    !version ||
    !length ||
    !/^\d+$/.test(length) ||
    Number(length) > MAX_BYTES
  ) {
    await response.body?.cancel().catch(() => {})
    if (length && Number(length) > MAX_BYTES)
      throw new AppFileError(413, 'File references support up to 1 MiB')
    throw new AppFileError(503, 'Missing private file revision metadata')
  }
  const bytes = new Uint8Array(Number(length))
  const reader = response.body?.getReader()
  let offset = 0
  if (reader) {
    try {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        if (chunk.value.byteLength > bytes.length - offset) {
          await reader.cancel().catch(() => {})
          throw denied()
        }
        bytes.set(chunk.value, offset)
        offset += chunk.value.byteLength
      }
    } finally {
      reader.releaseLock()
    }
  }
  if (offset !== bytes.length) throw denied()
  const digest = base64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
  return { bytes, version, digest }
}

/**
 * Give one verified reader access to an immutable private file for an
 * app-defined purpose. Authorize both endpoints in the app. A reference
 * never grants list, write or delete. Overwrite/delete revokes all grants
 * to the source revision, even if identical bytes are uploaded later.
 */
export function appFileReferences(env: AppFilesEnv, options: { userId: string; purpose: string }) {
  const { userId, purpose } = options
  if (!identity(userId) || !identity(purpose))
    throw new AppFileError(400, 'Expected a verified userId and an app-defined purpose')
  return {
    async issue(
      key: string,
      {
        readerId = userId,
        ttlSeconds = 300,
      }: {
        readerId?: string
        ttlSeconds?: number
      } = {},
    ): Promise<string> {
      if (
        !identity(readerId) ||
        !Number.isSafeInteger(ttlSeconds) ||
        ttlSeconds < 1 ||
        ttlSeconds > 3600
      )
        throw new AppFileError(400, 'Expected a verified reader and a lifetime of 1–3600 seconds')
      if (
        typeof key !== 'string' ||
        !key ||
        key.length > 1024 ||
        /[\ud800-\udfff]/u.test(key) ||
        encoder.encode(key).length > 1024 ||
        key.split('/').some((part) => !part || part === '.' || part === '..') ||
        key.includes('\\') ||
        [...key].some((char) => char.charCodeAt(0) < 32)
      )
        throw new AppFileError(400, 'Expected a stored private file key')
      const secret = await referenceKey(env)
      const { version, digest, bytes } = await snapshot(env, userId, key)
      return new EncryptJWT({ key, version, digest, size: bytes.length, owner: userId })
        .setProtectedHeader({ alg: 'dir', enc: 'A256GCM', typ: 'ds-file+jwt' })
        .setIssuer(env.DEEPSPACE_APP_ID)
        .setSubject(readerId)
        .setAudience(purpose)
        .setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds)
        .encrypt(secret)
    },

    async read(reference: string) {
      if (typeof reference !== 'string' || reference.length > 8192) throw denied()
      const secret = await referenceKey(env)
      const { payload } = await jwtDecrypt(reference, secret, {
        issuer: env.DEEPSPACE_APP_ID,
        subject: userId,
        audience: purpose,
        typ: 'ds-file+jwt',
        keyManagementAlgorithms: ['dir'],
        contentEncryptionAlgorithms: ['A256GCM'],
        requiredClaims: ['exp', 'owner', 'key', 'version', 'digest', 'size'],
      }).catch(() => {
        throw denied()
      })
      const { owner, key, version, digest, size, exp } = payload
      if (typeof owner !== 'string' || typeof key !== 'string' || typeof exp !== 'number')
        throw denied()
      const file = await snapshot(env, owner, key).catch((error) => {
        if (error instanceof AppFileError && error.status === 503) throw error
        throw denied()
      })
      if (
        Date.now() >= exp * 1000 ||
        file.version !== version ||
        file.digest !== digest ||
        file.bytes.length !== size
      )
        throw denied()
      return file.bytes
    },
  }
}
