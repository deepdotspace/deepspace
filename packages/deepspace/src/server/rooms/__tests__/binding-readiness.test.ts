import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import {
  bindingReadinessResponse,
  observeBinding,
  registerBindingReadiness,
} from '../binding-readiness'

function fixture(fetch: () => Promise<Response>) {
  const namespace = { idFromName: vi.fn(), get: vi.fn(() => ({ fetch })) }
  const env = {
    DEEPSPACE_APP_ID: 'app_test',
    DEEPSPACE_RELEASE_OPERATION_ID: 'new',
    TASKS: namespace as unknown as DurableObjectNamespace,
  }
  const app = new Hono<{ Bindings: typeof env }>()
  registerBindingReadiness(app, ['TASKS'])
  const probe = (binding = 'TASKS') =>
    app.request(
      `/_deepspace/readiness/${binding}?id=other`,
      { headers: { Authorization: 'private' } },
      env,
    )
  return { probe, namespace }
}

describe('custom binding readiness', () => {
  it('only reaches a registered, fixed synthetic object and returns a release-bound acknowledgment', async () => {
    const fetch = vi.fn(async () =>
      bindingReadinessResponse({ DEEPSPACE_RELEASE_OPERATION_ID: 'new' }),
    )
    const { probe, namespace } = fixture(fetch)
    for (const name of ['OTHER', 'constructor', 'toString'])
      expect((await probe(name)).status).toBe(404)
    expect(fetch).not.toHaveBeenCalled()
    const response = await probe()
    expect(namespace.idFromName).toHaveBeenCalledWith('deepspace:readiness')
    expect(fetch).toHaveBeenCalledWith('https://internal/internal/readiness')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({
      ok: true,
      appId: 'app_test',
      binding: 'TASKS',
      operation: 'new',
    })
  })

  it('keeps a stale object, an unavailable namespace and unexpected bodies unconfirmed and private', async () => {
    using warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const fetch of [
      async () => bindingReadinessResponse({ DEEPSPACE_RELEASE_OPERATION_ID: 'old' }),
      async () => bindingReadinessResponse({}),
      async () => new Response('private'),
      async () => {
        throw new Error('Worker not found.')
      },
    ]) {
      const response = await fixture(fetch).probe()
      expect(response.status).toBe(503)
      expect(await response.text()).toBe('')
    }
    expect(warning.mock.calls.map(([line]) => JSON.parse(line.split(' ')[1]).failure)).toEqual([
      'release_mismatch',
      'unexpected_response',
      'unexpected_response',
      'worker_not_found',
    ])
    expect(JSON.stringify(warning.mock.calls)).not.toContain('private')
  })

  it('correlates the first failed call with the release, preserves responses and never retries', async () => {
    using warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const env = { DEEPSPACE_APP_ID: 'app_test', DEEPSPACE_RELEASE_OPERATION_ID: 'release-abc' }
    const request = Object.assign(new Request('https://example.org/private'), {
      cf: { colo: 'IAD' },
    })
    const options = { binding: 'TASKS', action: 'write' as const, request }
    const error = new Error('private payload')
    const run = vi.fn(async () => {
      throw error
    })
    await expect(observeBinding(env, options, run)).rejects.toBe(error)
    expect(run).toHaveBeenCalledTimes(1)
    const failure = new Response('private', { status: 503 })
    expect(await observeBinding(env, options, async () => failure)).toBe(failure)
    expect(await failure.text()).toBe('private')
    await observeBinding(env, options, async () => new Response('ok'))
    expect(warning).toHaveBeenCalledTimes(2)
    const events = warning.mock.calls.map(([line]) => JSON.parse(line.split(' ')[1]))
    expect(events[0]).toMatchObject({
      action: 'write',
      binding: 'TASKS',
      operation: 'release-abc',
      failure: 'exception',
      location: 'IAD',
      elapsedMs: expect.any(Number),
    })
    expect(events[1]).toMatchObject({ failure: 'http_error', httpStatus: 503 })
    expect(JSON.stringify(warning.mock.calls)).not.toContain('private')
  })

  it('rejects arbitrary action labels and preserves the outcome when diagnostics fail', async () => {
    using warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const env = { DEEPSPACE_APP_ID: 'a' }
    const options = { binding: 'TASKS', action: 'private' as 'read' }
    const error = Object.defineProperty(new Error(), 'message', {
      get() {
        throw new Error('private')
      },
    })
    await expect(
      observeBinding(env, options, async () => {
        throw error
      }),
    ).rejects.toBe(error)
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('"action":"unknown"'))
    expect(JSON.stringify(warning.mock.calls)).not.toContain('private')
    const unreadable = Object.defineProperty(new Response(), 'status', {
      get() { throw new Error('unavailable') },
    })
    expect(await observeBinding(env, options, async () => unreadable)).toBe(unreadable)
    warning.mockImplementation(() => {
      throw new Error('logger failed')
    })
    const response = new Response(null, { status: 503 })
    expect(await observeBinding(env, options, async () => response)).toBe(response)
    await expect(
      observeBinding(env, options, async () => {
        throw error
      }),
    ).rejects.toBe(error)
  })
})
