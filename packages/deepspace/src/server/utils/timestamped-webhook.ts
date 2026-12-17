/**
 * Verify a t=<unix seconds>,v1=<hex HMAC-SHA256> delivery over timestamp.rawBody.
 * Pass the exact request bytes from request.arrayBuffer() after enforcing a body limit.
 * The timestamp must be less than 300 seconds from now in either direction.
 * Parse the body and check sender and recipient authorization only after success.
 * A valid request can still be replayed within the five-minute window, so claim
 * the provider's event ID atomically before applying any side effects.
 */
export async function verifyTimestampedWebhook(
  rawBody: ArrayBuffer,
  signature: string | null | undefined,
  secret: string | undefined,
): Promise<boolean> {
  if (!secret?.trim() || !signature) return false
  const match = /^t=([1-9]\d{0,11}),[ \t]*v1=([0-9a-f]{64})$/i.exec(signature)
  if (!match || Math.abs(Date.now() / 1000 - Number(match[1])) >= 300) return false

  const encoder = new TextEncoder()
  const prefix = encoder.encode(`${match[1]}.`)
  const signed = new Uint8Array(prefix.length + rawBody.byteLength)
  signed.set(prefix)
  signed.set(new Uint8Array(rawBody), prefix.length)
  const digest = new Uint8Array(32)
  for (let i = 0; i < digest.length; i++) {
    digest[i] = Number.parseInt(match[2].slice(2 * i, 2 * i + 2), 16)
  }

  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  )
  return crypto.subtle.verify('HMAC', key, digest, signed)
}
