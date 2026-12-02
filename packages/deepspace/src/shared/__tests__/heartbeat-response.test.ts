import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  HEARTBEAT_HEADER,
  HEARTBEAT_INTERVAL_MS,
  heartbeatResponse,
  unwrapHeartbeatResponse,
} from '../heartbeat-response'

afterEach(() => {
  vi.useRealTimers()
})

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('heartbeat response', () => {
  it('answers at once and carries the real status and body through', async () => {
    const wrapped = heartbeatResponse(Promise.resolve(json({ code: 'stale_base' }, 409)))
    expect(wrapped.status).toBe(200)
    expect(wrapped.headers.get(HEARTBEAT_HEADER)).toBe('1')

    const unwrapped = await unwrapHeartbeatResponse(wrapped, new AbortController())
    expect(unwrapped.status).toBe(409)
    expect(await unwrapped.json()).toEqual({ code: 'stale_base' })
  })

  it('beats while the work runs', async () => {
    vi.useFakeTimers()
    let finish!: (response: Response) => void
    const wrapped = heartbeatResponse(new Promise((resolve) => (finish = resolve)))
    const reader = wrapped.body!.getReader()

    const firstBeat = reader.read()
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS)
    expect(new TextDecoder().decode((await firstBeat).value)).toBe('\n')

    finish(json({ success: true }, 200))
    const final = await reader.read()
    expect(JSON.parse(new TextDecoder().decode(final.value))).toEqual({
      status: 200,
      body: '{"success":true}',
    })
    expect((await reader.read()).done).toBe(true)
  })

  it('answers a generic 500 when the work rejects', async () => {
    const wrapped = heartbeatResponse(Promise.reject(new Error('secret detail')))
    const unwrapped = await unwrapHeartbeatResponse(wrapped, new AbortController())
    expect(unwrapped.status).toBe(500)
    expect(await unwrapped.json()).toEqual({ error: 'Internal server error' })
  })

  it('answers a stream that ends before its answer as a bodiless 502', async () => {
    const cut = new Response('\n\n', { headers: { [HEARTBEAT_HEADER]: '1' } })
    const unwrapped = await unwrapHeartbeatResponse(cut, new AbortController())
    expect(unwrapped.status).toBe(502)
    expect(await unwrapped.text()).toBe('')
  })

  it('answers a stream cut mid-work the same way, not as an error to retry', async () => {
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const cut = new Response(new ReadableStream<Uint8Array>({ start: (c) => (stream = c) }), {
      headers: { [HEARTBEAT_HEADER]: '1' },
    })
    const result = unwrapHeartbeatResponse(cut, new AbortController())
    stream.enqueue(new TextEncoder().encode('\n'))
    stream.error(new TypeError('terminated'))
    const unwrapped = await result
    expect(unwrapped.status).toBe(502)
    expect(await unwrapped.text()).toBe('')
  })

  it('keeps an answer that arrived in full before the connection was cut', async () => {
    let answered = false
    const cut = new Response(
      new ReadableStream<Uint8Array>({
        // The answer is read first; the next read finds the connection gone.
        pull: (c) => {
          if (answered) return c.error(new TypeError('terminated'))
          answered = true
          c.enqueue(new TextEncoder().encode('\n{"status":200,"body":"{\\"success\\":true}"}\n'))
        },
      }),
      { headers: { [HEARTBEAT_HEADER]: '1' } },
    )
    const unwrapped = await unwrapHeartbeatResponse(cut, new AbortController())
    expect(unwrapped.status).toBe(200)
    expect(await unwrapped.json()).toEqual({ success: true })
  })

  it('aborts the request, and rejects, when the server goes silent', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const silent = new Response(
      new ReadableStream<Uint8Array>({
        start: (c) => {
          c.enqueue(new TextEncoder().encode('\n'))
          // What fetch does to a body when its request is aborted.
          controller.signal.addEventListener('abort', () => c.error(controller.signal.reason))
        },
      }),
      { headers: { [HEARTBEAT_HEADER]: '1' } },
    )

    const result = unwrapHeartbeatResponse(silent, controller)
    const settled = expect(result).rejects.toMatchObject({ name: 'TimeoutError' })
    await vi.advanceTimersByTimeAsync(59_000)
    expect(controller.signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(controller.signal.aborted).toBe(true)
    await settled
  })
})
