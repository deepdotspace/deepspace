import {
  HEARTBEAT_HEADER,
  HEARTBEAT_LIMITS,
  unwrapHeartbeatResponse,
} from '../../shared/heartbeat-response'

/** Generic bounded retry loop. The final attempt's response/error always wins. */
export async function retryTransient<T>(
  run: () => Promise<T>,
  {
    delaysMs,
    shouldRetryError = () => true,
    shouldRetryResult = () => false,
  }: {
    delaysMs: number[]
    shouldRetryError?: (error: unknown) => boolean
    shouldRetryResult?: (result: T) => boolean
  },
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await run()
      if (!shouldRetryResult(result) || attempt >= delaysMs.length) return result
    } catch (error) {
      if (!shouldRetryError(error) || attempt >= delaysMs.length) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]))
  }
}

/**
 * One request for work that can outlast any fixed wait (a deploy commit or
 * rollback). It asks for a heartbeat response (see shared/heartbeat-response),
 * which HEARTBEAT_LIMITS bound; a server that answers the plain way gets
 * `timeoutMs` for its whole answer, body included.
 */
export async function fetchWithHeartbeat(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController()
  const timeout = () => controller.abort(new DOMException('Request timed out', 'TimeoutError'))
  let timer = setTimeout(timeout, timeoutMs)
  try {
    const headers = new Headers(init.headers)
    headers.set(HEARTBEAT_HEADER, '1')
    const response = await fetch(url, { ...init, headers, signal: controller.signal })
    if (response.headers.get(HEARTBEAT_HEADER) !== '1') {
      const body = await response.arrayBuffer()
      return new Response(body.byteLength ? body : null, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    }
    clearTimeout(timer)
    timer = setTimeout(timeout, HEARTBEAT_LIMITS.maxMs)
    return await unwrapHeartbeatResponse(response, controller)
  } finally {
    clearTimeout(timer)
  }
}

export function isTransientResponse(response: Response): boolean {
  return response.status >= 500 || response.status === 408 || response.status === 429
}

/**
 * Retry rebuilt request bodies on network failures and eligible responses.
 * Every attempt is bounded: a hung service must surface as a fast, retryable
 * failure, never inherit undici's multi-minute default. With `heartbeat`, each
 * attempt is a {@link fetchWithHeartbeat}: `timeoutMs` still bounds a plain
 * answer, and a heartbeat answer gets HEARTBEAT_LIMITS instead.
 */
export async function fetchWithTransientRetry(
  url: string,
  makeInit: () => RequestInit,
  {
    attempts = 4,
    retryServerErrors = true,
    timeoutMs = 60_000,
    heartbeat = false,
  }: {
    attempts?: number
    retryServerErrors?: boolean
    timeoutMs?: number
    heartbeat?: boolean
  } = {},
): Promise<Response> {
  return retryTransient(
    async () =>
      heartbeat
        ? await fetchWithHeartbeat(url, makeInit(), timeoutMs)
        : await fetch(url, { ...makeInit(), signal: AbortSignal.timeout(timeoutMs) }),
    {
      delaysMs: Array.from({ length: Math.max(0, attempts - 1) }, (_, attempt) =>
        Math.min(8_000, 500 * 2 ** attempt),
      ),
      shouldRetryResult: (response) => retryServerErrors && isTransientResponse(response),
    },
  )
}
