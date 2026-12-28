import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { bindingReadinessResponse, registerBindingReadiness } from '../binding-readiness'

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
    expect(warning).toHaveBeenCalledWith('[binding-readiness]', {
      binding: 'TASKS', operation: 'new', failure: 'worker_not_found',
    })
  })
})