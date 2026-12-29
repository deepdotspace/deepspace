import { AGENT_FILE_LIMITS, AGENT_HTTP_LIMITS } from '../../shared/agent-tool-protocol'

const prefix = '__deepspace_upload_v1:'
const path = '/internal/agent-upload'
const { chunkBytes, requestBytes, retentionSeconds } = AGENT_FILE_LIMITS

export function isAgentUploadRoom(name?: string) {
  return name?.startsWith(prefix) && /^[0-9a-f]{64}$/.test(name.slice(prefix.length))
}

export async function digestHex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (n) =>
    n.toString(16).padStart(2, '0'),
  ).join('')
}

function hashText(text: string) {
  return digestHex(new TextEncoder().encode(text).buffer)
}

export interface UploadCaller {
  namespace: DurableObjectNamespace
  appId: string
  userId: string
  room: string
}

function failure(code: string, error: string, status = 400) {
  return Response.json(
    { ok: false, code, error },
    { status, headers: { 'cache-control': 'no-store' } },
  )
}

// Treat chunks as bytes. A UTF-8 sequence may straddle two requests.
async function exactBytes(source: Request | Response, size: number) {
  if (!source.body) return
  const reader = source.body.getReader()
  const bytes = new Uint8Array(size)
  let offset = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return offset === size ? bytes.buffer : undefined
      if (offset + value.length > size) {
        await reader.cancel().catch(() => {})
        return
      }
      bytes.set(value, offset)
      offset += value.length
    }
  } finally {
    reader.releaseLock()
  }
}

/** One bounded upload slot per verified caller and app. The room, tool,
 * size and exact serialized input must all agree before execution. */
export async function transferInput(
  request: Request,
  caller: UploadCaller,
  tool: string,
): Promise<Response | string> {
  const put = request.method === 'PUT'
  const digest = request.headers.get('x-deepspace-sha256') ?? ''
  const size = Number(request.headers.get('x-deepspace-size'))
  const offset = Number(request.headers.get('x-deepspace-offset') ?? NaN)
  const invalid = () =>
    failure('invalid_upload', 'Expected a valid digest, size and exact part boundaries.')
  if (
    !caller.userId ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    !Number.isSafeInteger(size) ||
    size <= AGENT_HTTP_LIMITS.requestBytes ||
    size > requestBytes
  )
    return invalid()
  let body: ArrayBuffer | undefined
  if (put) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size || offset % chunkBytes)
      return invalid()
    body = await exactBytes(request, Math.min(chunkBytes, size - offset))
    if (!body) return invalid()
  } else if (request.body && !(await exactBytes(request, 0))) return invalid()

  const owner = await hashText(JSON.stringify([caller.appId, caller.userId]))
  const key = await hashText(JSON.stringify([caller.room, tool, size, digest]))
  const id = caller.namespace.idFromName(prefix + owner)
  const result = await caller.namespace.get(id).fetch('https://internal' + path, {
    method: request.method,
    headers: { key, size: String(size), offset: String(offset) },
    body,
  })
  if (!result.ok || put) return result
  const bytes = await exactBytes(result, size)
  if (!bytes || (await digestHex(bytes)) !== digest)
    return failure('upload_mismatch', 'The assembled upload failed verification. No tool ran.', 409)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return failure('invalid_json', 'Expected UTF-8 JSON.')
  }
}

type Pending = { key: string; offset: number; expires: number }
const parts = Array.from(
  { length: Math.ceil(requestBytes / chunkBytes) },
  (_, i) => 'part:' + i * chunkBytes,
)
const keys = ['pending', ...parts]

export async function expireAgentUpload(storage: DurableObjectStorage) {
  await storage.transaction(async (tx) => {
    const pending = await tx.get<Pending>('pending')
    if (!pending || pending.expires <= Date.now()) await tx.delete(keys)
    else await tx.setAlarm(pending.expires)
  })
}

// A reserved RecordRoom instance never opens record tables, sockets or public
// routes. Only the app Worker constructs this internal request after access.
export async function handleAgentUpload(storage: DurableObjectStorage, request: Request) {
  const key = request.headers.get('key')
  const size = Number(request.headers.get('size'))
  const offset = Number(request.headers.get('offset'))
  const put = request.method === 'PUT'
  if (
    new URL(request.url).pathname !== path ||
    (!put && request.method !== 'POST') ||
    !key ||
    !/^[a-f0-9]{64}$/.test(key) ||
    !Number.isSafeInteger(size) ||
    size <= AGENT_HTTP_LIMITS.requestBytes ||
    size > requestBytes
  )
    return new Response(null, { status: 404 })
  let bytes: ArrayBuffer | undefined
  if (put) {
    if (
      !request.headers.has('offset') ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= size ||
      offset % chunkBytes
    )
      return failure('invalid_upload', 'Invalid upload offset.')
    bytes = await exactBytes(request, Math.min(chunkBytes, size - offset))
    if (!bytes) return failure('invalid_upload', 'Invalid upload chunk.')
  }
  const conflict = () =>
    failure('upload_incomplete', 'The upload expired, changed or is incomplete. No tool ran.', 409)
  return storage.transaction(async (tx) => {
    const current = await tx.get<Pending>('pending')
    const pending = current && current.expires > Date.now() ? current : undefined
    if (bytes) {
      // Replaying a completed part returns the latest committed offset.
      if (pending?.key === key && offset < pending.offset)
        return Response.json({ ok: true, offset: pending.offset })
      if (offset === 0) await tx.delete(keys)
      else if (pending?.key !== key || pending.offset !== offset) return conflict()
      const next = offset + bytes.byteLength
      const expires = Date.now() + retentionSeconds * 1000
      await tx.put('part:' + offset, bytes)
      await tx.put('pending', { key, offset: next, expires })
      await tx.setAlarm(expires)
      return Response.json({ ok: true, offset: next })
    }
    if (pending?.key !== key || pending.offset !== size) return conflict()
    const chunks = await tx.get<ArrayBuffer>(parts)
    const assembled = new Uint8Array(size)
    for (let start = 0; start < size; start += chunkBytes) {
      const part = chunks.get('part:' + start)
      if (part?.byteLength !== Math.min(chunkBytes, size - start)) return conflict()
      assembled.set(new Uint8Array(part), start)
    }
    // Consume once before giving bytes to the tool. Never replay execution.
    await tx.delete(keys)
    await tx.deleteAlarm()
    return new Response(assembled)
  })
}
