import { UPLOAD_PART_BYTES, encodeKeyPath, planUploadParts } from './app-files'

interface MultipartOptions {
  file: Blob
  name: string
  requestId: string
  initQuery: string
  /** Attach scope and auth. Reject failures with HTTP status, or 0 for a lost connection. */
  request(path: string, init: RequestInit): Promise<Response>
  invalidResponse(message: string, path: string): Error
  onProgress?(sent: number, total: number, part: number, count: number): void
}

interface StoredFile {
  success: true
  key: string
  name: string
  relativeKey?: string
  url?: string
}

/** One retry for a lost reply, throttling or a service error. Never replay a refusal. */
async function retryOnce<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send()
  } catch (error) {
    const status = error instanceof Error && 'status' in error ? error.status : undefined
    if (status === 0 || status === 429 || (typeof status === 'number' && status >= 500)) {
      return send()
    }
    throw error
  }
}

/**
 * The init request ID, reservation and ordered part receipts are stable across
 * retries. R2 can assemble the file before the completion reply is lost.
 * Replay that exact request before attempting to abort.
 */
export async function uploadMultipart(options: MultipartOptions) {
  const { file, name, requestId, request, onProgress, invalidResponse } = options

  async function read(path: string, init: RequestInit): Promise<Record<string, unknown>> {
    const response = await request(path, init)
    // The connection can also drop after headers, partway through the reply.
    const value = await response.json().catch(() => null)
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw invalidResponse('The files service returned a malformed response.', path)
    return value as Record<string, unknown>
  }

  function post(path: string, data: unknown) {
    const body = JSON.stringify(data)
    return retryOnce(() =>
      read(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }),
    )
  }

  const initPath = '/multipart?' + options.initQuery
  const { uploadKey, uploadId, reservationId, partSize } = await post(initPath, {
    requestId,
    name,
    mimeType: file.type || 'application/octet-stream',
    size: file.size,
  })
  const invalidSession = () =>
    invalidResponse(
      `The files service returned an unusable part size or multipart session (${partSize}).`,
      initPath,
    )
  if (
    typeof uploadKey !== 'string' ||
    !uploadKey ||
    typeof uploadId !== 'string' ||
    !uploadId ||
    typeof reservationId !== 'string' ||
    !reservationId
  )
    throw invalidSession()

  const query =
    `?uploadKey=${encodeKeyPath(uploadKey)}&uploadId=${encodeURIComponent(uploadId)}` +
    `&reservationId=${encodeURIComponent(reservationId)}`
  try {
    if (partSize !== UPLOAD_PART_BYTES) throw invalidSession()
    const plan = planUploadParts(file.size)
    const parts = []
    for (const { start, end, partNumber } of plan) {
      // Blob.slice is lazy for browser files and Node's file-backed Blob.
      // Rebuild just this range if the previous body was consumed.
      const path = `/multipart/part${query}&partNumber=${partNumber}`
      const part = await retryOnce(() =>
        read(path, { method: 'PUT', body: file.slice(start, end, file.type) }),
      )
      if (part.partNumber !== partNumber || typeof part.etag !== 'string' || !part.etag)
        throw invalidResponse('The files service returned an invalid part receipt.', path)
      parts.push({ partNumber, etag: part.etag })
      onProgress?.(end, file.size, partNumber, plan.length)
    }
    const path = '/multipart/complete' + query
    const reply = await post(path, { parts })
    if (typeof reply.key !== 'string' || !reply.key || reply.success === false)
      throw invalidResponse('The files service did not confirm the uploaded file.', path)
    const result: StoredFile = {
      ...reply,
      success: true,
      key: reply.key,
      name: typeof reply.name === 'string' ? reply.name : name,
    }
    return { result, parts: plan.length }
  } catch (error) {
    // Cleanup must never replace the original error.
    await request('/multipart' + query, { method: 'DELETE' }).catch(() => undefined)
    throw error
  }
}
