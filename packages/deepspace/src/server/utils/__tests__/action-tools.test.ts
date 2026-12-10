/**
 * `createActionTools` — the public `ActionTools` factory (OnlyBuddy ledger
 * #6, #51, #68). Locks the wire it speaks: the identity header, RBAC-off by
 * default and on with `enforcePermissions`, the create/update options, and
 * integration billing that refuses instead of falling back to the owner.
 */

import { describe, expect, it } from 'vitest'
import { createActionTools, type ActionToolsEnv } from '../action-tools'
import { callIntegration, integrationConfig } from '../integration-calls'

interface Captured {
  room: string
  headers: Record<string, string>
  body: { tool: string; params: Record<string, unknown> }
}

function makeEnv(overrides: Partial<ActionToolsEnv> = {}) {
  const roomCalls: Captured[] = []
  const apiCalls: Array<{ url: string; headers: Record<string, string> }> = []
  const env: ActionToolsEnv = {
    DEEPSPACE_APP_ID: 'app_TEST',
    APP_OWNER_JWT: 'owner.jwt',
    RECORD_ROOMS: {
      idFromName: (name: string) => name,
      get: (room: string) => ({
        fetch: async (request: Request) => {
          roomCalls.push({
            room,
            headers: Object.fromEntries(request.headers),
            body: (await request.json()) as Captured['body'],
          })
          return Response.json({ success: true, data: {} })
        },
      }),
    } as unknown as DurableObjectNamespace,
    API_WORKER: {
      fetch: async (input: RequestInfo, init?: RequestInit) => {
        const request = new Request(input, init)
        apiCalls.push({ url: request.url, headers: Object.fromEntries(request.headers) })
        return Response.json({ success: true, data: { ok: true } })
      },
    } as unknown as Fetcher,
    ...overrides,
  }
  return { env, roomCalls, apiCalls }
}

describe('createActionTools', () => {
  it('acts as the given member, in the app room, with RBAC off by default', async () => {
    const { env, roomCalls } = makeEnv()
    await createActionTools(env, { userId: 'member-1' }).query('profiles', { limit: 10, offset: 10 })

    expect(roomCalls).toHaveLength(1)
    expect(roomCalls[0].room).toBe('app:app_TEST')
    expect(roomCalls[0].headers['x-user-id']).toBe('member-1')
    expect(roomCalls[0].headers['x-app-action']).toBe('true')
    expect(roomCalls[0].body).toEqual({
      tool: 'records.query',
      params: { collection: 'profiles', limit: 10, offset: 10 },
    })
  })

  it("drops the app-action header so the room applies the member's permissions", async () => {
    const { env, roomCalls } = makeEnv()
    await createActionTools(env, {
      userId: 'member-1',
      enforcePermissions: true,
      roomId: 'team:t1',
    }).get('profiles', 'p1')
    expect(roomCalls[0].room).toBe('team:t1')
    expect(roomCalls[0].headers['x-app-action']).toBeUndefined()
  })

  it('maps create, update and setRole options onto the tools wire', async () => {
    const { env, roomCalls } = makeEnv()
    const tools = createActionTools(env, { userId: 'u' })
    await tools.create('chats', { title: 't' })
    await tools.create('chats', { title: 't' }, 'legacy-id')
    await tools.create('chats', { title: 't' }, { recordId: 'c1', ifAbsent: true })
    await tools.update('chats', 'c1', { title: 'u' }, { ifUpdatedAt: '2026-11-22T00:00:00.000Z' })
    await tools.setRole('member-1', 'viewer')

    expect(roomCalls.map((c) => c.body)).toEqual([
      { tool: 'records.create', params: { collection: 'chats', data: { title: 't' } } },
      {
        tool: 'records.create',
        params: { collection: 'chats', data: { title: 't' }, recordId: 'legacy-id' },
      },
      {
        tool: 'records.create',
        params: { collection: 'chats', data: { title: 't' }, recordId: 'c1', ifAbsent: true },
      },
      {
        tool: 'records.update',
        params: {
          collection: 'chats',
          recordId: 'c1',
          data: { title: 'u' },
          ifUpdatedAt: '2026-11-22T00:00:00.000Z',
        },
      },
      { tool: 'users.setRole', params: { userId: 'member-1', role: 'viewer' } },
    ])
  })

  it('sends ifMatch, and never drops a precondition the caller named', async () => {
    const { env, roomCalls } = makeEnv()
    const tools = createActionTools(env, { userId: 'u' })
    await tools.update('jobs', 'j1', { status: 'failed' }, { ifMatch: { status: 'running' } })
    // A precondition read from a missing record must not become a plain update.
    await tools.update('jobs', 'j1', { status: 'failed' }, { ifMatch: undefined })
    await tools.update('jobs', 'j1', { status: 'failed' }, { ifUpdatedAt: undefined })
    expect(roomCalls.map((c) => c.body.params)).toEqual([
      { collection: 'jobs', recordId: 'j1', data: { status: 'failed' }, ifMatch: { status: 'running' } },
      { collection: 'jobs', recordId: 'j1', data: { status: 'failed' }, ifMatch: null },
      { collection: 'jobs', recordId: 'j1', data: { status: 'failed' }, ifUpdatedAt: null },
    ])
  })

  it('bills developer integrations to the owner and user integrations to the caller', async () => {
    const { env, apiCalls } = makeEnv()
    const integrations = { google: { billing: 'user' as const } }
    const tools = createActionTools(env, { userId: 'u', callerJwt: 'caller.jwt', integrations })

    await tools.integration('openai/chat-completion', {})
    await tools.integration('google/list-files', {})
    expect(apiCalls.map((c) => c.headers.authorization)).toEqual([
      'Bearer owner.jwt',
      'Bearer caller.jwt',
    ])
  })

  it("bills unlisted integrations the way the app's '*' entry says, with the app's identity", async () => {
    const { env, apiCalls } = makeEnv({ APP_IDENTITY_TOKEN: 'identity' })
    const tools = createActionTools(env, {
      userId: 'u',
      callerJwt: 'caller.jwt',
      integrations: { '*': { billing: 'user' } },
    })
    await tools.integration('nasa/apod', { q: 1 })
    expect(apiCalls[0].url).toBe('https://api-worker/api/integrations/nasa/apod')
    expect(apiCalls[0].headers.authorization).toBe('Bearer caller.jwt')
    expect(apiCalls[0].headers['x-app-identity-token']).toBe('identity')
    expect(apiCalls[0].headers['x-app-id']).toBe('app_TEST')
  })

  it('refuses a user-billed integration without a caller token instead of billing the owner', async () => {
    const { env, apiCalls } = makeEnv()
    const tools = createActionTools(env, {
      userId: 'job-owner',
      integrations: { google: { billing: 'user' } },
    })
    const result = await tools.integration('google/list-files', {})
    expect(result).toMatchObject({ success: false, code: 'caller_token_required' })
    expect(apiCalls).toEqual([])
  })

  it('refuses integrations, instead of billing the owner, when the billing config is not passed', async () => {
    // The documented job shape, createActionTools(env, { userId }), cannot
    // know which integrations the app bills to the user, so it must not fall
    // back to the owner's token (for composio, the owner's connected accounts).
    const { env, apiCalls, roomCalls } = makeEnv()
    const tools = createActionTools(env, { userId: 'job-owner' })
    for (const endpoint of ['composio/execute', 'openai/chat-completion']) {
      const result = await tools.integration(endpoint, {})
      expect(result, endpoint).toMatchObject({ success: false, code: 'integrations_config_required' })
    }
    expect(apiCalls).toEqual([])

    // Record tools need no billing config.
    await tools.get('profiles', 'p1')
    expect(roomCalls).toHaveLength(1)
  })

  it('refuses an endpoint that is not two plain identifiers', async () => {
    const { env, apiCalls } = makeEnv()
    const result = await createActionTools(env, { userId: 'u' }).integration('../api/users/me')
    expect(result).toMatchObject({ success: false, code: 'invalid_integration_endpoint' })
    expect(apiCalls).toEqual([])
  })
})

describe('callIntegration', () => {
  it('resolves config from own keys, then the catch-all', () => {
    const integrations = { google: { billing: 'user' as const }, '*': { billing: 'developer' as const } }
    expect(integrationConfig(integrations, 'google')?.billing).toBe('user')
    expect(integrationConfig(integrations, 'nasa')?.billing).toBe('developer')
    expect(integrationConfig({}, 'constructor')).toBeUndefined()
  })

  it('returns a non-JSON upstream error as a failed result', async () => {
    const { env } = makeEnv({
      API_WORKER: { fetch: async () => new Response('Bad gateway', { status: 502 }) } as unknown as Fetcher,
    })
    const result = await callIntegration(env, 'fal/run-model')
    expect(result).toMatchObject({ success: false, status: 502 })
  })

  it('names the missing owner token instead of sending "Bearer undefined"', async () => {
    const { env, apiCalls } = makeEnv({ APP_OWNER_JWT: undefined })
    const result = await callIntegration(env, 'fal/run-model')
    expect(result).toMatchObject({ success: false, code: 'owner_token_missing' })
    expect(apiCalls).toEqual([])
  })
})
