import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAI } from '@ai-sdk/openai'
import { createDeepSpaceAI } from '../ai'

vi.mock('@ai-sdk/anthropic', () => ({
  createAnthropic: vi.fn((config: unknown) => config),
}))

vi.mock('@ai-sdk/openai', () => ({
  createOpenAI: vi.fn((config: unknown) => config),
}))

vi.mock('@ai-sdk/openai-compatible', () => ({
  createOpenAICompatible: vi.fn((config: unknown) => config),
}))

/** The proxy fetch createDeepSpaceAI hands to the (mocked) provider. */
function proxyFetchFor(...args: Parameters<typeof createDeepSpaceAI>): typeof globalThis.fetch {
  createDeepSpaceAI(...args)
  const create = args[1] === 'anthropic' ? createAnthropic : createOpenAI
  return (vi.mocked(create).mock.calls.at(-1)![0] as { fetch: typeof globalThis.fetch }).fetch
}

describe('createDeepSpaceAI', () => {
  let originalFetch: typeof globalThis.fetch
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    originalFetch = globalThis.fetch
    fetchSpy = vi.fn(async (_url: string | Request, _init?: RequestInit) =>
      new Response('ok', { status: 200 }),
    )
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('routes through the API worker with the proxy auth and leaves the Anthropic body alone', async () => {
    const anthropic = proxyFetchFor(
      { API_WORKER_URL: 'https://api.example.com', APP_OWNER_JWT: 'owner-jwt' },
      'anthropic',
    )
    const body = JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 8192, messages: [{ role: 'user', content: 'hi' }] })

    await anthropic('https://api-worker.internal/api/proxy/anthropic/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'platform-managed' },
      body,
    })

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('https://api.example.com/api/proxy/anthropic/v1/messages')
    const init = fetchSpy.mock.calls[0][1] as RequestInit
    const headers = new Headers(init.headers)
    expect(headers.get('X-Auth-Token')).toBe('owner-jwt')
    expect(headers.has('x-api-key')).toBe(false)
    expect(init.body).toBe(body)
  })

  it('forwards the native OpenAI request without rewriting provider settings', async () => {
    const openai = proxyFetchFor(
      { API_WORKER_URL: 'https://api.example.com', APP_OWNER_JWT: 'owner-jwt' },
      'openai',
    )
    const body = JSON.stringify({
      model: 'gpt-6-sol',
      input: 'Hi',
      store: false,
      reasoning: { effort: 'high' },
    })
    await openai('https://api-worker.internal/api/proxy/openai/v1/responses', {
      method: 'POST',
      body,
      headers: { authorization: 'Bearer platform-managed' },
    })
    const [url, init] = fetchSpy.mock.calls[0]
    expect(url).toBe('https://api.example.com/api/proxy/openai/v1/responses')
    expect(init.body).toBe(body)
    const headers = new Headers(init.headers)
    expect(headers.get('X-Auth-Token')).toBe('owner-jwt')
    expect(headers.has('authorization')).toBe(false)
  })

  it('sends app identity and the sandbox scope, never smuggled caller values', async () => {
    const anthropic = proxyFetchFor(
      {
        API_WORKER_URL: 'https://api.example.com',
        APP_OWNER_JWT: 'owner-jwt',
        DEEPSPACE_APP_ID: 'app_01KZ707G1PSW064VMBAM7NW1AQ',
        APP_IDENTITY_TOKEN: 'identity-token',
      },
      'anthropic',
      { sandboxScope: 'app' },
    )

    await anthropic('https://api-worker.internal/api/proxy/anthropic/v1/messages', {
      method: 'POST',
      headers: { 'x-app-id': 'app_forged', 'x-deepspace-sandbox-scope': 'user' },
      body: JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 10, messages: [] }),
    })

    const headers = new Headers((fetchSpy.mock.calls[0][1] as RequestInit).headers)
    expect(headers.get('x-app-id')).toBe('app_01KZ707G1PSW064VMBAM7NW1AQ')
    expect(headers.get('x-app-identity-token')).toBe('identity-token')
    expect(headers.get('x-deepspace-sandbox-scope')).toBe('app')
  })

  it('sends no identity before the first deploy has minted a token', async () => {
    const anthropic = proxyFetchFor(
      { API_WORKER_URL: 'https://api.example.com', APP_OWNER_JWT: 'owner-jwt', DEEPSPACE_APP_ID: 'app_x' },
      'anthropic',
    )

    await anthropic('https://api-worker.internal/api/proxy/anthropic/v1/messages', {
      method: 'POST',
      headers: { 'x-app-id': 'app_forged', 'x-app-identity-token': 'forged' },
      body: JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 10, messages: [] }),
    })

    const headers = new Headers((fetchSpy.mock.calls[0][1] as RequestInit).headers)
    expect(headers.has('x-app-id')).toBe(false)
    expect(headers.has('x-app-identity-token')).toBe(false)
    expect(headers.get('x-deepspace-sandbox-scope')).toBe('user')
  })
})
