/**
 * A response that keeps the connection busy while slow work runs.
 *
 * A deploy commit can spend minutes copying assets, longer than a client will
 * wait for response headers (Node's fetch gives up after five). A client that
 * sends {@link HEARTBEAT_HEADER} gets headers at once, a newline every
 * {@link HEARTBEAT_INTERVAL_MS} while the work runs, and finally one JSON line
 * `{status, body}` holding the real response. The client unwraps it back into
 * that response, so nothing downstream knows the difference; a client that
 * does not ask gets the real response directly.
 */

/** Sent by a client that can read a heartbeat response; echoed by a server
 *  that sends one. */
export const HEARTBEAT_HEADER = 'X-DeepSpace-Heartbeat'
export const HEARTBEAT_INTERVAL_MS = 15_000
/** How long a client waits on a heartbeat response: it fails after `idleMs`
 *  without a byte (four missed beats), and after `maxMs` in all, since a beat
 *  proves the server is alive but not that its work is moving. */
export const HEARTBEAT_LIMITS = { idleMs: 4 * HEARTBEAT_INTERVAL_MS, maxMs: 20 * 60_000 }

interface HeartbeatResult {
  status: number
  body: string
}

/** Answer at once and beat until `work` settles, then send what it produced. */
export function heartbeatResponse(work: Promise<Response>): Response {
  const encoder = new TextEncoder()
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const writer = writable.getWriter()
  const beat = setInterval(() => {
    writer.write(encoder.encode('\n')).catch(() => undefined)
  }, HEARTBEAT_INTERVAL_MS)

  const finish = async (): Promise<void> => {
    let result: HeartbeatResult
    try {
      const response = await work
      result = { status: response.status, body: await response.text() }
    } catch {
      result = { status: 500, body: JSON.stringify({ error: 'Internal server error' }) }
    } finally {
      clearInterval(beat)
    }
    await writer.write(encoder.encode(`${JSON.stringify(result)}\n`))
    await writer.close()
  }
  // A client that hung up makes the final write fail; there is no one to tell.
  finish().catch(() => undefined)

  return new Response(readable, {
    headers: { 'Content-Type': 'application/x-ndjson', [HEARTBEAT_HEADER]: '1' },
  })
}

/**
 * The response a heartbeat response carries. `controller` must be the one the
 * request was sent with: it is aborted when no byte arrives for
 * HEARTBEAT_LIMITS.idleMs, which is how a client tells a hung server from a
 * slow one, and an abort from it rejects. Otherwise
 * the answer is whatever complete final line arrived, however the stream
 * stopped. A stream that stops before it, whether it ends or is cut, comes back
 * as a bodiless 502: most likely the server was stopped mid-work (a Worker
 * killed at a resource limit can no longer change its 200).
 */
export async function unwrapHeartbeatResponse(
  response: Response,
  controller: AbortController,
): Promise<Response> {
  if (!response.body) return new Response(null, { status: 502 })
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const { idleMs } = HEARTBEAT_LIMITS
  const silent = new DOMException(`No heartbeat for ${idleMs / 1000} s`, 'TimeoutError')
  let text = ''
  let idle: ReturnType<typeof setTimeout> | undefined
  try {
    for (;;) {
      clearTimeout(idle)
      idle = setTimeout(() => controller.abort(silent), idleMs)
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
  } catch (error) {
    if (controller.signal.aborted) throw error
  } finally {
    clearTimeout(idle)
  }
  let result: HeartbeatResult
  try {
    result = JSON.parse(text.trim().split('\n').pop() ?? '') as HeartbeatResult
  } catch {
    return new Response(null, { status: 502 })
  }
  return new Response(result.body, {
    status: result.status,
    headers: { 'Content-Type': 'application/json' },
  })
}
