import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Hono } from 'hono'
import { AgentToolError } from '../../../server/agent-tools'
import { bindingReadinessResponse, registerBindingReadiness } from '../../../server/rooms/binding-readiness'
import { asSchema, tool } from 'ai'
import { createAgentTestProvider } from '../../../testing/ai'
import { parseSseLine } from '../../../client/ai-stream'
import type { ToolSet } from 'ai'
import { importPKCS8, SignJWT } from 'jose'
import { z } from 'zod/v4'
import { assembleTemplate, TEMPLATES_DIR } from './template-assembly'
import { resolveDeployRunWorkerFirst } from '../deploy/build'
import {
  isAssetNotFoundHandling,
  isPlatformReservedPath,
  REQUIRED_COMPATIBILITY_FLAGS,
  resolveCompatibilityFlags,
  SDK_RUN_WORKER_FIRST,
} from '../../../shared/app-routing'
import { BROWSER_PROXY_ROUTES } from '../../../shared/platform-proxy'
import { decodeRoomIdentityHeader } from '../../../shared/room-identity-headers'

/**
 * The scaffold's SPA shell path. App code on both ends — `prerender.ts` writes
 * `_spa.html`, `src/server/http-routes.ts` asks for `/_spa` — so it is read
 * from the template rather than restated here, and the two files are pinned to
 * each other below.
 */
const templateSource = (path: string) => readFileSync(join(TEMPLATES_DIR, 'base', path), 'utf8')
const SPA_SHELL_PATH =
  /const SPA_SHELL_PATH = '([^']+)'/.exec(templateSource('src/server/http-routes.ts'))?.[1] ?? ''
const SPA_SHELL_FILE =
  /const SHELL_FILE = '([^']+)'/.exec(templateSource('prerender.ts'))?.[1] ?? ''

interface TestEnv {
  ASSETS?: Fetcher
  API_WORKER?: Fetcher
  APP_OWNER_JWT?: string
  APP_IDENTITY_TOKEN?: string
  APP_NAME?: string
  AUTH_JWT_ISSUER?: string
  AUTH_JWT_PUBLIC_KEY?: string
  AUTH_WORKER_URL?: string
  NATIVE_AUTH_REDIRECT_URIS?: string
  DEEPSPACE_APP_ID?: string
  OWNER_USER_ID?: string
  ALLOW_DEBUG_ROUTES?: string
  DEEPSPACE_DEV?: string
  RECORD_ROOMS?: DurableObjectNamespace
  YJS_ROOMS?: DurableObjectNamespace
  CANVAS_ROOMS?: DurableObjectNamespace
}

type TestContext = { Bindings: TestEnv }
type RegisterRoutes = <Env extends TestEnv>(app: Hono<{ Bindings: Env }>) => void
interface TestVerifyResult {
  userId: string
  claims: Record<string, unknown>
}
type RegisterAuthenticatedRoutes = (
  app: Hono<TestContext>,
  resolveAuth: () => Promise<TestVerifyResult | null>,
) => void

let registerActionRoutes: RegisterAuthenticatedRoutes
let templateActions: Record<
  string,
  (context: {
    tools: { integration(endpoint: string, data?: unknown): Promise<unknown> }
  }) => Promise<unknown>
>
let registerAgent: (
  app: Hono<TestContext>,
  options: {
    tools: (
      executor: (toolName: string, params: Record<string, unknown>) => Promise<unknown>,
    ) => ToolSet
    inApp?: boolean
    local?: boolean
    authorize?: (context: { userId: string }) => boolean | Promise<boolean>
  },
) => void
let registerAiChatRoutes: (
  app: Hono<TestContext>,
  resolveAccess: () => Promise<{ ok: true; auth: TestVerifyResult }>,
  buildTools: () => ToolSet,
) => void
let buildGeneratedTools: (
  executor: (toolName: string, params: Record<string, unknown>) => Promise<unknown>,
) => ToolSet
let registerAuthAndIntegrationRoutes: RegisterRoutes
let resolveTemplateAuth: (
  req: Request,
  env: Record<string, unknown>,
) => Promise<TestVerifyResult | null>
let templateIntegrations: Record<string, { billing: 'developer' | 'user'; anonymous?: boolean }>
let registerPlatformProxyRoutes: RegisterRoutes
let registerRealtimeRoutes: RegisterRoutes
let registerStaticRoutes: RegisterRoutes
let agentTemplateDir: string

beforeAll(async () => {
  // A computed file URL keeps generated-app sources outside this package's
  // TypeScript rootDir while Vitest still executes the real modules.
  const serverDirectory = join(TEMPLATES_DIR, 'base', 'src', 'server')
  const actionRoutes = await import(pathToFileURL(join(serverDirectory, 'action-routes.ts')).href)
  const actionDefinitions = await import(
    pathToFileURL(join(TEMPLATES_DIR, 'base', 'src', 'actions', 'index.ts')).href
  )
  // Keep the assembled copy under this package so its `deepspace/*` imports
  // resolve through the package's self-reference during Vitest execution.
  agentTemplateDir = mkdtempSync(join(process.cwd(), '.tmp-ds-agent-routes-'))
  assembleTemplate('copilot', join(agentTemplateDir, 'app'))
  const agentRoutes = await import(
    pathToFileURL(join(agentTemplateDir, 'app', 'src', 'ai', 'agent.ts')).href
  )
  const chatRoutes = await import(
    pathToFileURL(join(agentTemplateDir, 'app', 'src', 'ai', 'chat-routes.ts')).href
  )
  registerAiChatRoutes = chatRoutes.registerAiChatRoutes
  const generatedTools = await import(
    pathToFileURL(join(agentTemplateDir, 'app', 'src', 'ai', 'tools.ts')).href
  )
  const httpRoutes = await import(pathToFileURL(join(serverDirectory, 'http-routes.ts')).href)
  const integrationConfig = await import(
    pathToFileURL(join(TEMPLATES_DIR, 'base', 'src', 'integrations.ts')).href
  )
  const realtimeRoutes = await import(
    pathToFileURL(join(serverDirectory, 'realtime-routes.ts')).href
  )

  registerActionRoutes = actionRoutes.registerActionRoutes as RegisterAuthenticatedRoutes
  templateActions = actionDefinitions.actions as typeof templateActions
  registerAgent = agentRoutes.registerAgent as typeof registerAgent
  buildGeneratedTools = generatedTools.buildTools as typeof buildGeneratedTools
  registerAuthAndIntegrationRoutes = httpRoutes.registerAuthAndIntegrationRoutes as RegisterRoutes
  resolveTemplateAuth = httpRoutes.resolveAuth as typeof resolveTemplateAuth
  templateIntegrations = integrationConfig.integrations as typeof templateIntegrations
  registerPlatformProxyRoutes = httpRoutes.registerPlatformProxyRoutes as RegisterRoutes
  registerStaticRoutes = httpRoutes.registerStaticRoutes as RegisterRoutes
  registerRealtimeRoutes = realtimeRoutes.registerRealtimeRoutes as RegisterRoutes
})

afterAll(() => {
  rmSync(agentTemplateDir, { recursive: true, force: true })
})

function env(bindings: TestEnv = {}): TestEnv {
  return bindings
}

const TEST_JWT_ISSUER = 'https://auth.test.deep.space'
const TEST_JWT_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEHdCNTlzfguOe6KiVagYksU5ZTrQ2
9qMZbXQJesZQOsFR7tdd4qSBuVzv+ZhxOdYmDwGbcCyA+9gdTpdqqFxEOw==
-----END PUBLIC KEY-----`
const TEST_JWT_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgViVa+AqStZtvZ49N
7VVjclAPZuJ3TmQQDeRAiamBxPKhRANCAAQd0I1OXN+C457oqJVqBiSxTllOtDb2
oxltdAl6xlA6wVHu113ipIG5XO/5mHE51iYPAZtwLID72B1Ol2qoXEQ7
-----END PRIVATE KEY-----`

async function signTestJwt(subject = 'verified-user'): Promise<string> {
  const privateKey = await importPKCS8(TEST_JWT_PRIVATE_KEY, 'ES256')
  return new SignJWT({
    name: '你好 👋\nSecond line',
    email: 'verified@example.test',
    image: 'https://images.example.test/verified.png',
  })
    .setProtectedHeader({ alg: 'ES256' })
    .setSubject(subject)
    .setIssuer(TEST_JWT_ISSUER)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey)
}

async function signAgentJwt(
  target: string,
  subject = 'verified-user',
  expiresIn = '5m',
): Promise<string> {
  const privateKey = await importPKCS8(TEST_JWT_PRIVATE_KEY, 'ES256')
  return new SignJWT({
    scope: 'agent',
    name: 'Agent user',
    email: 'agent@example.test',
  })
    .setProtectedHeader({ alg: 'ES256' })
    .setSubject(subject)
    .setIssuer(`${TEST_JWT_ISSUER}/agent`)
    .setAudience(target)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(privateKey)
}

const APP_SHELL = '<!doctype html><div id="root"></div>'

/**
 * The asset layer AS THE PLATFORM CONFIGURES IT.
 *
 * Deploys set `not_found_handling: "none"`, so the binding serves the files it
 * has and answers a miss with a real 404 — it never invents the shell. The
 * previous fake here modelled the OPPOSITE of the config we shipped (a 404 on
 * a miss while production returned the shell at 200), which is how this suite
 * certified route handling that could not run. Keep this in step with
 * `cloudflare-deploy.ts`: a double that disagrees with the platform is worse
 * than no double at all.
 */
function spaAssetLayer(present: Record<string, [body: string, contentType: string]> = {}): {
  assets: Fetcher
  assetRequests: string[]
} {
  const assetRequests: string[] = []
  const assets = {
    async fetch(request: Request) {
      const pathname = new URL(request.url).pathname
      assetRequests.push(pathname)
      // `html_handling: "auto-trailing-slash"` serves index files at their
      // bare path and REDIRECTS the explicit filename there. Modelling that
      // is what catches a worker handing a browser a 307 off the URL it
      // asked for.
      if (pathname === '/index.html') {
        return new Response(null, { status: 307, headers: { location: '/' } })
      }
      const hit =
        present[pathname] ?? (pathname === '/' ? ([APP_SHELL, 'text/html'] as const) : undefined)
      if (hit) {
        return new Response(hit[0], { status: 200, headers: { 'content-type': hit[1] } })
      }
      return new Response(null, { status: 404 })
    },
  } as Fetcher
  return { assets, assetRequests }
}

describe('generated chat streaming and replay', () => {
  type Row = { recordId: string; data: Record<string, unknown> }
  function fixture(steps: Parameters<typeof createAgentTestProvider>[0], inputSchema = z.object({})) {
    const provider = createAgentTestProvider(steps)
    const app = new Hono<TestContext>()
    const rows: Row[] = []
    const chat = { recordId: 'chat', data: { userId: 'member' } }
    const save = vi.fn(async () => ({ receipt: 'written-once' }))
    registerAiChatRoutes(app, async () => ({
      ok: true, auth: { userId: 'member', claims: {} },
    }), () => ({ save: tool({ inputSchema, execute: save }) }))
    const room = {
      async fetch(request: Request) {
        const { tool, params } = await request.json() as { tool: string; params: Row }
        const ok = (data: unknown) => Response.json({ success: true, data })
        if (tool === 'records.get') return ok({ record: chat })
        if (tool === 'records.query') return ok({ records: rows })
        if (tool === 'records.update') return ok({})
        if (tool !== 'records.create') throw new Error('Unexpected tool')
        rows.push(params)
        return ok({ recordId: params.recordId })
      },
    }
    async function turn(content: string) {
      const res = await app.request('/api/ai/chat', {
        method: 'POST',
        headers: { Authorization: 'Bearer synthetic', 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: 'chat', userMessageId: 'user-' + rows.length, modelId: provider.modelId, content }),
      }, {
        ...provider.env,
        APP_NAME: 'fixture',
        DEEPSPACE_APP_ID: 'demo',
        RECORD_ROOMS: { idFromName: () => 'room', get: () => room } as unknown as DurableObjectNamespace,
      })
      expect(res.status).toBe(200)
      return (await res.text()).split('\n').map(parseSseLine).filter(Boolean)
    }
    return { provider, save, rows, turn }
  }

  it('explains a proxy 402 inside a successful HTTP stream without saving an empty turn', async () => {
    const { rows, turn } = fixture([{ type: 'insufficient-credits' }])
    const chunks = await turn('Hello')
    expect(chunks).toContainEqual({ type: 'error', errorText: expect.stringMatching(/billing.*402/) })
    expect(JSON.stringify(chunks)).not.toMatch(/available|required|synthetic/)
    expect(rows).toEqual([])
  })

  it('keeps partial prose out of the next turn and never forwards provider details', async () => {
    const { rows, turn } = fixture([{ type: 'stream-error', text: 'Unconfirmed' }])
    const chunks = await turn('Draft')
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'Unconfirmed' }))
    expect(chunks).toContainEqual({ type: 'error', errorText: 'The assistant could not complete this response.' })
    expect(JSON.stringify(chunks)).not.toContain('Synthetic provider failure')
    expect(rows).toEqual([])
  })

  it('treats an upstream EOF without a provider stop reason as unconfirmed', async () => {
    const { provider, rows, turn } = fixture([{ type: 'text', text: 'Unconfirmed' }])
    const normal = provider.env.API_WORKER.fetch
    vi.spyOn(provider.env.API_WORKER, 'fetch').mockImplementationOnce(async (input, init) => {
      const res = await normal(input, init)
      return new Response((await res.text()).split('event: message_delta')[0], { headers: res.headers })
    })
    const chunks = await turn('Draft')
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'Unconfirmed' }))
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'finish', finishReason: 'other' }))
    expect(rows).toEqual([])
  })

  it.each(['throws', 'rejects'])('masks a private validation error when a schema %s', async (mode) => {
    const inputSchema = z.object({}).refine(() => {
      if (mode === 'throws') throw new Error('private validation detail')
      return false
    }, 'private validation detail')
    const { provider, rows, save, turn } = fixture([
      { type: 'tool-call', toolName: 'save', input: {} },
      { type: 'text', text: 'Check the input.' },
      { type: 'text', text: 'Nothing saved.' },
    ], inputSchema)
    const chunks = await turn('Save')
    await turn('What happened?')
    expect(save).not.toHaveBeenCalled()
    expect(JSON.stringify([provider.requests, rows, chunks])).not.toContain('private validation detail')
    expect(JSON.stringify(provider.requests[1].messages)).toContain('Invalid tool input')
    expect(JSON.stringify(rows)).toContain('Invalid tool input')
  })

  it('retains deliberate public tool refusals', async () => {
    const { save, turn } = fixture([
      { type: 'tool-call', toolName: 'save', input: {} },
      { type: 'text', text: 'Save failed.' },
    ])
    save.mockRejectedValueOnce(new AgentToolError('conflict', 'Review the newer revision first.'))
    const chunks = await turn('Save')
    expect(chunks).toContainEqual(expect.objectContaining({
      type: 'tool-output-error', errorText: 'Review the newer revision first.',
    }))
  })

  it('keeps raw tool exceptions out of the stream, saved receipts and the next turn', async () => {
    const { provider, rows, save, turn } = fixture([
      { type: 'tool-call', toolName: 'save', input: {} },
      { type: 'text', text: 'Save failed.' },
      { type: 'text', text: 'Still pending.' },
    ])
    save.mockRejectedValueOnce(new Error('internal tool detail'))
    const chunks = await turn('Save')
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'tool-output-error' }))
    expect(JSON.stringify(chunks)).not.toContain('internal tool detail')
    expect(JSON.stringify(provider.requests[1].messages)).not.toContain('internal tool detail')
    expect(JSON.stringify(rows)).not.toContain('internal tool detail')
    expect(JSON.stringify(rows)).toContain('Tool execution failed')
    await turn('What happened?')
    expect(JSON.stringify(provider.requests[2].messages)).not.toContain('internal tool detail')
    expect(save).toHaveBeenCalledOnce()
  })

  it('never stores a failed answer even if the provider subsequently reports a normal finish', async () => {
    const { provider, rows, turn } = fixture([{ type: 'text', text: 'Unconfirmed' }])
    const normal = provider.env.API_WORKER.fetch
    vi.spyOn(provider.env.API_WORKER, 'fetch').mockImplementationOnce(async (input, init) => {
      const res = await normal(input, init)
      const invalid = 'data: {"type":"content_block_delta","delta":"invalid provider detail"}\n\n'
      const body = (await res.text()).replace('event: message_delta', invalid + 'event: message_delta')
      return new Response(body, { headers: res.headers })
    })
    const chunks = await turn('Draft')
    expect(chunks).toContainEqual({ type: 'error', errorText: 'The assistant could not complete this response.' })
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'finish', finishReason: 'stop' }))
    expect(JSON.stringify(chunks)).not.toContain('invalid provider detail')
    expect(rows).toEqual([])
  })

  it.each([
    { failure: 'a billing refusal', step: { type: 'insufficient-credits' } as const, message: /billing.*402/ },
    { failure: 'a stream error', step: { type: 'stream-error', text: 'Unconfirmed' } as const, message: /could not complete/ },
    { failure: 'an empty continuation', step: { type: 'text', text: 'Unconfirmed' } as const, message: /could not complete/, cut: 'message_start' },
    { failure: 'an opening event alone', step: { type: 'text', text: 'Unconfirmed' } as const, message: /could not complete/, cut: 'content_block_start' },
  ])('replays only the completed tool after $failure without executing it again', async ({ step, message, cut }) => {
    const { provider, rows, save, turn } = fixture([
      { type: 'tool-call', toolName: 'save', input: {} },
      step,
      { type: 'text', text: 'Already saved.' },
    ])
    if (cut) {
      const normal = provider.env.API_WORKER.fetch
      vi.spyOn(provider.env.API_WORKER, 'fetch')
        .mockImplementationOnce(normal)
        .mockImplementationOnce(async (input, init) => {
          const res = await normal(input, init)
          return new Response((await res.text()).split('event: ' + cut)[0], { headers: res.headers })
        })
    }
    const failed = await turn('Save')
    expect(failed).toContainEqual(expect.objectContaining({ type: 'tool-output-available', output: { receipt: 'written-once' } }))
    expect(failed).toContainEqual({ type: 'error', errorText: expect.stringMatching(message) })
    expect(rows.map((row) => row.data.role)).toEqual(['user', 'assistant'])
    expect(await turn('What was saved?')).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'Already saved.' }))
    const replay = provider.requests[2].messages
    expect(replay).toContainEqual({
      role: 'assistant',
      content: expect.arrayContaining([expect.objectContaining({ type: 'tool_use', name: 'save', id: 'call-1' })]),
    })
    expect(replay).toContainEqual({
      role: 'user',
      content: expect.arrayContaining([expect.objectContaining({ type: 'tool_result', tool_use_id: 'call-1' })]),
    })
    expect(JSON.stringify(replay)).toContain('written-once')
    expect(JSON.stringify(replay)).not.toContain('Unconfirmed')
    expect(save).toHaveBeenCalledOnce()
  })
})

describe('generated worker route owners', () => {
  it('routes keyed tools under distinct names that pre-receipt rooms cannot execute', async () => {
    const legacyMutation = vi.fn()
    const executor = vi.fn(async (name: string) => {
      if (['records.create', 'records.update', 'records.delete'].includes(name)) legacyMutation()
      return { success: false, code: 'invalid', error: 'Unknown tool' }
    })
    const tools = buildGeneratedTools(executor)
    for (const verb of ['create', 'update', 'delete']) {
      const write = tools['records_' + verb + 'Once']
      const input = asSchema(write.inputSchema)
      const params = { collection: 'notes', recordId: 'n', data: {} }
      const fields = verb === 'delete' ? { collection: 'notes', recordId: 'n' } : params
      const keyed = { ...fields, operationId: 'key' }
      const ordinary = asSchema(tools['records_' + verb].inputSchema)
      expect(await ordinary.validate?.(keyed)).toMatchObject({ success: false })
      expect(await input.validate?.(fields)).toMatchObject({ success: false })
      expect(await input.validate?.(keyed)).toMatchObject({ success: true, value: keyed })
      await write.execute?.(keyed, { toolCallId: 'call', messages: [], context: undefined })
      expect(executor.mock.calls.at(-1)?.[0]).toBe('records.' + verb + 'Once')
    }
    expect(legacyMutation).not.toHaveBeenCalled()
  })

  it('advertises free-form record objects without weakening input validation', async () => {
    const tools = buildGeneratedTools(async () => ({ success: true }))
    for (const write of [tools.records_create, tools.records_update]) {
      expect(write.description).toContain('record?')
      expect(write.description).toContain('truncated: true')
    }
    const createSchema = asSchema(tools.records_create.inputSchema)
    const querySchema = asSchema(tools.records_query.inputSchema)

    // Free-form record params must advertise an open object (`{}` is the
    // any-value schema); a closed `additionalProperties: false` would tell
    // the model the objects are empty.
    expect(createSchema.jsonSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['collection', 'data'],
      properties: {
        data: { type: 'object', additionalProperties: {} },
      },
    })
    expect(querySchema.jsonSchema).toMatchObject({
      properties: {
        where: { type: 'object', additionalProperties: {} },
      },
    })

    await expect(
      createSchema.validate?.({ collection: 'notes', data: { title: 'Hello' } }),
    ).resolves.toMatchObject({ success: true })
    await expect(createSchema.validate?.({ collection: 'notes' })).resolves.toMatchObject({
      success: false,
    })
  })

  it('shares the owner/member gate between website AI and local assistant tools', async () => {
    interface RoomCall {
      request: Request
      body: { tool?: string; params?: { collection?: string; recordId?: string } }
    }
    const roomCalls: RoomCall[] = []
    let memberActive = true
    const rooms = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (request: Request) => {
          const body = (await request.clone().json()) as RoomCall['body']
          roomCalls.push({ request, body })
          if (body.tool === 'records.get' && body.params?.collection === 'users') {
            return Response.json(
              memberActive
                ? { success: true, data: { record: { data: { role: 'editor' } } } }
                : { success: false, error: 'Record not found' },
            )
          }
          return Response.json({ success: true, data: { echoed: body } })
        },
      }),
    } as unknown as DurableObjectNamespace
    const app = new Hono<TestContext>()
    registerAgent(app, {
      tools: (executor) => ({
        echo: tool({
          description: 'Echoes a value through the app tool executor.',
          inputSchema: z.object({ value: z.string() }),
          execute: ({ value }) => executor('records.query', { value }),
        }),
      }),
    })
    const bindings = env({
      APP_NAME: 'Test app',
      AUTH_JWT_ISSUER: TEST_JWT_ISSUER,
      AUTH_JWT_PUBLIC_KEY: TEST_JWT_PUBLIC_KEY,
      DEEPSPACE_APP_ID: 'app_test',
      OWNER_USER_ID: 'owner-user',
      RECORD_ROOMS: rooms,
    })

    const signedOut = await app.request(
      'https://app.test/_deepspace/agent/tools',
      undefined,
      bindings,
    )
    expect(signedOut.status).toBe(401)

    const ordinaryMemberToken = await signTestJwt('member-user')
    const ordinaryAtAgentRoute = await app.request(
      'https://app.test/_deepspace/agent/tools',
      { headers: { Authorization: `Bearer ${ordinaryMemberToken}` } },
      bindings,
    )
    expect(ordinaryAtAgentRoute.status).toBe(401)

    const memberToken = await signAgentJwt('https://app.test', 'member-user')
    const discovered = await app.request(
      'https://app.test/_deepspace/agent/tools',
      { headers: { Authorization: `Bearer ${memberToken}` } },
      bindings,
    )
    expect(discovered.status).toBe(200)
    const listedTools = ((await discovered.json()) as { tools: Array<{ name: string }> }).tools
    expect(listedTools).toHaveLength(1)
    expect(listedTools[0]?.name).toBe('echo')

    const invoked = await app.request(
      'https://app.test/_deepspace/agent/tools/echo',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: { value: 'hello' } }),
      },
      bindings,
    )
    expect(invoked.status).toBe(200)

    const wrongTarget = await app.request(
      'https://other.test/_deepspace/agent/tools',
      { headers: { Authorization: `Bearer ${memberToken}` } },
      bindings,
    )
    expect(wrongTarget.status).toBe(401)

    const expired = await app.request(
      'https://app.test/_deepspace/agent/tools',
      {
        headers: {
          Authorization: `Bearer ${await signAgentJwt('https://app.test', 'member-user', '-10s')}`,
        },
      },
      bindings,
    )
    expect(expired.status).toBe(401)

    memberActive = false
    const revoked = await app.request(
      'https://app.test/_deepspace/agent/tools',
      { headers: { Authorization: `Bearer ${memberToken}` } },
      bindings,
    )
    expect(revoked.status).toBe(403)

    expect(roomCalls).toHaveLength(4)
    // Membership is the shared owner-context read of the caller's users row
    // (the same primitive that gates admin and realtime routes)...
    const membershipReads = roomCalls.filter(({ body }) => body.tool === 'records.get')
    expect(membershipReads).toHaveLength(3)
    expect(
      membershipReads.every(
        ({ request, body }) =>
          request.headers.get('X-App-Action') === 'true' &&
          request.headers.get('X-User-Id') === 'owner-user' &&
          body.params?.recordId === 'member-user',
      ),
    ).toBe(true)
    // ...while tool execution stays strictly user-scoped, never app-action.
    const executions = roomCalls.filter(({ body }) => body.tool === 'records.query')
    expect(executions).toHaveLength(1)
    expect(
      executions.every(
        ({ request }) =>
          request.headers.get('X-App-Action') === null &&
          request.headers.get('X-User-Id') === 'member-user',
      ),
    ).toBe(true)

    const ownerRequests: Request[] = []
    const ownerRooms = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (request: Request) => {
          ownerRequests.push(request)
          return Response.json({ success: false, error: 'owner should not need membership lookup' })
        },
      }),
    } as unknown as DurableObjectNamespace
    const ownerToken = await signAgentJwt('https://app.test', 'owner-user')
    const owner = await app.request(
      'https://app.test/_deepspace/agent/tools',
      { headers: { Authorization: `Bearer ${ownerToken}` } },
      env({ ...bindings, RECORD_ROOMS: ownerRooms }),
    )
    expect(owner.status).toBe(200)
    expect(await owner.json()).toMatchObject({
      transports: { http: true, mcp: true, browser: true, inApp: true },
    })
    const localOnly = new Hono<TestContext>()
    registerAgent(localOnly, { tools: () => ({}), inApp: false })
    const discovery = await localOnly.request(
      'https://app.test/_deepspace/agent/tools',
      { headers: { Authorization: `Bearer ${ownerToken}` } },
      bindings,
    )
    expect(await discovery.json()).toMatchObject({
      transports: { http: true, mcp: true, browser: true, inApp: false },
    })
    expect(ownerRequests).toEqual([])

    const missingMember = new Hono<TestContext>()
    registerAgent(missingMember, { tools: () => ({}) })
    const denied = await missingMember.request(
      'https://app.test/_deepspace/agent/tools',
      {
        headers: {
          Authorization: `Bearer ${await signAgentJwt('https://app.test', 'not-a-member')}`,
        },
      },
      env({
        ...bindings,
        RECORD_ROOMS: {
          idFromName: (name: string) => name,
          get: () => ({
            fetch: () =>
              Promise.resolve(
                Response.json({ success: false, error: 'Record not found: users/not-a-member' }),
              ),
          }),
        } as unknown as DurableObjectNamespace,
      }),
    )
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({ code: 'forbidden', detail: { membershipRequired: true } })
  })

  it('answers 503, not 403, when the membership read cannot complete', async () => {
    const app = new Hono<TestContext>()
    registerAgent(app, { tools: () => ({}) })
    const bindings = env({
      APP_NAME: 'Test app',
      AUTH_JWT_ISSUER: TEST_JWT_ISSUER,
      AUTH_JWT_PUBLIC_KEY: TEST_JWT_PUBLIC_KEY,
      DEEPSPACE_APP_ID: 'app_test',
      OWNER_USER_ID: 'owner-user',
      RECORD_ROOMS: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: () => Promise.reject(new Error('room unavailable')) }),
      } as unknown as DurableObjectNamespace,
    })

    const agent = await app.request(
      'https://app.test/_deepspace/agent/tools',
      {
        headers: {
          Authorization: `Bearer ${await signAgentJwt('https://app.test', 'member-user')}`,
        },
      },
      bindings,
    )
    expect(agent.status).toBe(503)
    expect(((await agent.json()) as { code: string }).code).toBe('access_check_unavailable')

    const website = await app.request(
      'https://app.test/api/ai/chats',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${await signTestJwt('member-user')}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      },
      bindings,
    )
    expect(website.status).toBe(503)
    expect(((await website.json()) as { error: string }).error).toBe('Temporarily unavailable')
  })

  it('applies custom agent authorization before both assistant surfaces execute', async () => {
    let authorizations = 0
    const app = new Hono<TestContext>()
    registerAgent(app, {
      tools: () => ({}),
      authorize: () => {
        authorizations++
        return false
      },
    })
    const ownerToken = await signTestJwt('owner-user')
    const agentToken = await signAgentJwt('https://app.test', 'owner-user')
    const bindings = env({
      AUTH_JWT_ISSUER: TEST_JWT_ISSUER,
      AUTH_JWT_PUBLIC_KEY: TEST_JWT_PUBLIC_KEY,
      DEEPSPACE_APP_ID: 'app_test',
      OWNER_USER_ID: 'owner-user',
    })
    const websiteHeaders = {
      Authorization: `Bearer ${ownerToken}`,
      'Content-Type': 'application/json',
    }
    const agentHeaders = {
      Authorization: `Bearer ${agentToken}`,
      'Content-Type': 'application/json',
    }

    const website = await app.request(
      'https://app.test/api/ai/chat',
      { method: 'POST', headers: websiteHeaders, body: '{}' },
      bindings,
    )
    const agentAtWebsite = await app.request(
      'https://app.test/api/ai/chat',
      { method: 'POST', headers: agentHeaders, body: '{}' },
      bindings,
    )
    const discovery = await app.request(
      'https://app.test/_deepspace/agent/tools',
      { headers: agentHeaders },
      bindings,
    )
    const invoke = await app.request(
      'https://app.test/_deepspace/agent/tools/nope',
      { method: 'POST', headers: agentHeaders, body: JSON.stringify({ input: {} }) },
      bindings,
    )

    expect(website.status).toBe(403)
    expect(agentAtWebsite.status).toBe(401)
    expect(discovery.status).toBe(403)
    expect(await discovery.clone().text()).not.toMatch(/browser|membershipRequired/)
    expect(invoke.status).toBe(403)
    const browser = await app.request(
      'https://app.test/_deepspace/agent/browser/tools',
      { headers: websiteHeaders },
      bindings,
    )
    expect(browser.status).toBe(403)
    const wrongBrowserCredential = await app.request(
      'https://app.test/_deepspace/agent/browser/tools',
      { headers: agentHeaders },
      bindings,
    )
    expect(wrongBrowserCredential.status).toBe(401)
    const mcp = await app.request(
      'https://app.test/_deepspace/agent/mcp',
      {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      },
      bindings,
    )
    expect(mcp.status).toBe(403)
    expect(authorizations).toBe(5)
  })

  it('allows the website and local assistant registrations to be configured independently', async () => {
    const websiteOnly = new Hono<TestContext>()
    registerAgent(websiteOnly, { tools: () => ({}), local: false })
    const localOnly = new Hono<TestContext>()
    registerAgent(localOnly, { tools: () => ({}), inApp: false })

    expect(
      (await websiteOnly.request('https://app.test/api/ai/chats', { method: 'POST' }, env()))
        .status,
    ).toBe(401)
    expect(
      (await websiteOnly.request('https://app.test/_deepspace/agent/tools', undefined, env()))
        .status,
    ).toBe(404)
    expect(
      (await localOnly.request('https://app.test/api/ai/chats', undefined, env())).status,
    ).toBe(404)
    expect(
      (await localOnly.request('https://app.test/_deepspace/agent/tools', undefined, env())).status,
    ).toBe(401)
  })

  it('keeps auth special cases ahead of the wildcard proxy', async () => {
    const app = new Hono<TestContext>()
    registerAuthAndIntegrationRoutes(app)

    const missingProvider = await app.request(
      'https://example.app.space/api/auth/social-redirect',
      undefined,
      env({ AUTH_WORKER_URL: 'https://auth.example.test' }),
    )
    expect(missingProvider.status).toBe(400)

    const redirect = await app.request(
      'https://example.app.space/api/auth/social-redirect?provider=google',
      undefined,
      env({ AUTH_WORKER_URL: 'https://auth.example.test' }),
    )
    expect(redirect.status).toBe(302)
    expect(redirect.headers.get('location')).toBe(
      'https://auth.example.test/login/social?provider=google&returnTo=https%3A%2F%2Fexample.app.space',
    )

    const native = await app.request(
      'https://example.app.space/api/auth/native-start?provider=google&redirect_uri=myapp%3A%2F%2Fauth%2Fcallback&state=s-1&code_challenge=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&code_challenge_method=S256',
      undefined,
      env({
        AUTH_WORKER_URL: 'https://auth.example.test',
        NATIVE_AUTH_REDIRECT_URIS: 'myapp://auth/callback',
      }),
    )
    expect(native.status).toBe(302)
    expect(new URL(native.headers.get('location')!).pathname).toBe('/login/social')

    const nativeCallback = await app.request(
      'https://example.app.space/api/auth/oauth-complete?redirect_uri=myapp%3A%2F%2Fauth%2Fcallback&code=one-time-code&state=s-1&code_challenge=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&code_challenge_method=S256',
      undefined,
      env({ NATIVE_AUTH_REDIRECT_URIS: 'myapp://auth/callback' }),
    )
    expect(nativeCallback.status).toBe(302)
    expect(nativeCallback.headers.get('location')).toBe(
      'myapp://auth/callback?code=one-time-code&state=s-1',
    )
  })

  it('returns a person signed in with GitHub or Google to the page sign-in started on', async () => {
    const app = new Hono<TestContext>()
    registerAuthAndIntegrationRoutes(app)
    const routeEnv = env({ AUTH_WORKER_URL: 'https://auth.example.test' })
    const exchange = vi.fn(async () => Response.json({ sessionToken: 'session-token' }))
    vi.stubGlobal('fetch', exchange)
    try {
      const start = await app.request(
        `https://example.app.space/api/auth/social-redirect?provider=github&next=${encodeURIComponent('/projects/1?tab=files')}`,
        undefined,
        routeEnv,
      )
      expect(start.status).toBe(302)
      const returnCookie = start.headers.getSetCookie()[0]!.split(';')[0]!

      const complete = await app.request(
        'https://example.app.space/api/auth/oauth-complete?code=one-time-code',
        { headers: { cookie: returnCookie } },
        routeEnv,
      )
      expect(complete.status).toBe(302)
      expect(complete.headers.get('location')).toBe('https://example.app.space/projects/1?tab=files')
      expect(complete.headers.getSetCookie().some((c) => c.startsWith('__Secure-better-auth.session_token=session-token'))).toBe(true)

      // Without a starting page, the scaffold's signed-in home.
      const noPage = await app.request(
        'https://example.app.space/api/auth/oauth-complete?code=one-time-code',
        undefined,
        routeEnv,
      )
      expect(noPage.headers.get('location')).toBe('https://example.app.space/home')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps debug and user-billed integration routes closed by default', async () => {
    const app = new Hono<TestContext>()
    registerAuthAndIntegrationRoutes(app)

    const debug = await app.request('https://app.test/api/debug/status', undefined, env())
    expect(debug.status).toBe(404)

    const integration = await app.request(
      'https://app.test/api/integrations/google/search',
      undefined,
      env(),
    )
    expect(integration.status).toBe(401)
  })

  it('requires sign-in for owner-billed integrations unless the app opts into anonymous', async () => {
    const app = new Hono<TestContext>()
    registerAuthAndIntegrationRoutes(app)
    const apiFetch = vi.fn(async () => Response.json({ success: true, data: {} }))
    const routeEnv = env({
      API_WORKER: { fetch: apiFetch } as unknown as Fetcher,
      APP_OWNER_JWT: 'owner-jwt',
    })
    const call = (name: string) =>
      app.request(
        `https://app.test/api/integrations/${name}/list-rooms`,
        { method: 'POST' },
        routeEnv,
      )

    // Unlisted integrations are not proxied at all.
    expect((await call('livekit')).status).toBe(404)
    expect(apiFetch).not.toHaveBeenCalled()

    templateIntegrations.livekit = { billing: 'developer' }
    try {
      expect((await call('livekit')).status).toBe(401)
      expect(apiFetch).not.toHaveBeenCalled()
    } finally {
      delete templateIntegrations.livekit
    }

    templateIntegrations.livekit = { billing: 'developer', anonymous: true }
    templateIntegrations.userbilled = { billing: 'user', anonymous: true }
    try {
      expect((await call('livekit')).status).toBe(200)
      expect(apiFetch).toHaveBeenCalledWith(
        'https://api-worker/api/integrations/livekit/list-rooms',
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer owner-jwt' }),
        }),
      )
      // A user-billed integration has no one to bill without a caller.
      expect((await call('userbilled')).status).toBe(401)
    } finally {
      delete templateIntegrations.livekit
      delete templateIntegrations.userbilled
    }
  })

  it('refuses prototype names and path traversal in integration routes', async () => {
    const app = new Hono<TestContext>()
    registerAuthAndIntegrationRoutes(app)
    const apiFetch = vi.fn(async () => Response.json({ success: true, data: {} }))
    const routeEnv = env({
      API_WORKER: { fetch: apiFetch } as unknown as Fetcher,
      APP_OWNER_JWT: 'owner-jwt',
    })
    templateIntegrations.livekit = { billing: 'developer', anonymous: true }
    try {
      for (const path of [
        '/api/integrations/constructor/x',
        '/api/integrations/__proto__/x',
        '/api/integrations/toString/x',
        '/api/integrations/livekit/..%2F..%2Fusers%2Fme',
        '/api/integrations/livekit/%2E%2E',
        '/api/integrations/..%2Fusers/me',
      ]) {
        const res = await app.request(`https://app.test${path}`, { method: 'POST' }, routeEnv)
        expect([403, 404], path).toContain(res.status)
      }
      expect(apiFetch).not.toHaveBeenCalled()
      const disconnect = await app.request(
        'https://app.test/api/integrations/oauth/%2E%2E/disconnect',
        { method: 'DELETE' },
        routeEnv,
      )
      expect([401, 404]).toContain(disconnect.status)
      expect(apiFetch).not.toHaveBeenCalled()
    } finally {
      delete templateIntegrations.livekit
    }
  })

  it("applies an app's '*' catch-all to unlisted integrations", async () => {
    const app = new Hono<TestContext>()
    registerAuthAndIntegrationRoutes(app)
    const apiFetch = vi.fn(async () => Response.json({ success: true, data: {} }))
    const routeEnv = env({
      API_WORKER: { fetch: apiFetch } as unknown as Fetcher,
      APP_OWNER_JWT: 'owner-jwt',
    })
    templateIntegrations['*'] = { billing: 'developer', anonymous: true }
    try {
      const res = await app.request(
        'https://app.test/api/integrations/nasa/apod',
        { method: 'POST' },
        routeEnv,
      )
      expect(res.status).toBe(200)
      expect(apiFetch).toHaveBeenCalledOnce()
    } finally {
      delete templateIntegrations['*']
    }
  })

  it('returns social sign-in to a same-origin next path only', async () => {
    const app = new Hono<TestContext>()
    registerAuthAndIntegrationRoutes(app)
    const authEnv = env({ AUTH_WORKER_URL: 'https://auth.example.test' })

    const start = await app.request(
      'https://example.app.space/api/auth/social-redirect?provider=github&next=%2Fprojects%2Fp1%3Ftab%3Dpages',
      undefined,
      authEnv,
    )
    expect(start.status).toBe(302)
    const cookie = start.headers.get('set-cookie')!
    expect(cookie).toContain('__Host-ds_sign_in_return=%2Fprojects%2Fp1%3Ftab%3Dpages')
    expect(cookie).toContain('Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600')

    for (const bad of [
      'https://evil.example',
      '//evil.example',
      '/\\evil.example',
      '/api/auth/sign-out',
      '/x\r\nSet-Cookie: a=b',
    ]) {
      const res = await app.request(
        `https://example.app.space/api/auth/social-redirect?provider=github&next=${encodeURIComponent(bad)}`,
        undefined,
        authEnv,
      )
      // No usable next: any earlier one is cleared.
      expect(res.headers.get('set-cookie')).toMatch(/^__Host-ds_sign_in_return=;.*Max-Age=0/)
    }

    // An encoded slash stays part of the path (no second decode).
    const encoded = await app.request(
      `https://example.app.space/api/auth/social-redirect?provider=github&next=${encodeURIComponent('/projects/a%2Fb')}`,
      undefined,
      authEnv,
    )
    expect(encoded.headers.get('set-cookie')).toContain(
      `__Host-ds_sign_in_return=${encodeURIComponent('/projects/a%2Fb')}`,
    )

    // A non-ASCII path is stored in its encoded form, so the Location header
    // built after the code exchange is always valid.
    const unicode = await app.request(
      `https://example.app.space/api/auth/social-redirect?provider=github&next=${encodeURIComponent('/p/日')}`,
      undefined,
      authEnv,
    )
    expect(unicode.headers.get('set-cookie')).toContain(
      `__Host-ds_sign_in_return=${encodeURIComponent('/p/%E6%97%A5')}`,
    )

    const exchange = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ sessionToken: 'session-1' }))
    try {
      const complete = await app.request(
        'https://example.app.space/api/auth/oauth-complete?code=one-time',
        { headers: { Cookie: '__Host-ds_sign_in_return=%2Fprojects%2Fp1%3Ftab%3Dpages' } },
        authEnv,
      )
      expect(complete.status).toBe(302)
      expect(complete.headers.get('location')).toBe(
        'https://example.app.space/projects/p1?tab=pages',
      )
      const cookies = complete.headers.getSetCookie()
      expect(
        cookies.some((c) => c.startsWith('__Host-ds_sign_in_return=;') && c.includes('Max-Age=0')),
      ).toBe(true)

      const unicodeComplete = await app.request(
        'https://example.app.space/api/auth/oauth-complete?code=one-time',
        { headers: { Cookie: `__Host-ds_sign_in_return=${encodeURIComponent('/p/日')}` } },
        authEnv,
      )
      expect(unicodeComplete.status).toBe(302)
      expect(unicodeComplete.headers.get('location')).toBe('https://example.app.space/p/%E6%97%A5')

      const tampered = await app.request(
        'https://example.app.space/api/auth/oauth-complete?code=one-time',
        { headers: { Cookie: '__Host-ds_sign_in_return=%2F%2Fevil.example' } },
        authEnv,
      )
      expect(tampered.headers.get('location')).toBe('https://example.app.space/home')
      expect(exchange).toHaveBeenCalledTimes(3)
    } finally {
      exchange.mockRestore()
    }
  })

  it("forwards a Composio call as the signed-in user and never forwards the browser's act-as header", async () => {
    const app = new Hono<TestContext>()
    registerAuthAndIntegrationRoutes(app)
    const apiFetch = vi.fn(async () => Response.json({ success: true, data: {} }))
    const token = await signTestJwt('browser-user')
    const routeEnv = env({
      API_WORKER: { fetch: apiFetch } as unknown as Fetcher,
      APP_OWNER_JWT: 'owner-jwt',
      APP_IDENTITY_TOKEN: 'identity-token',
      DEEPSPACE_APP_ID: 'app_test',
      AUTH_JWT_PUBLIC_KEY: TEST_JWT_PUBLIC_KEY,
      AUTH_JWT_ISSUER: TEST_JWT_ISSUER,
    })
    const res = await app.request(
      'https://app.test/api/integrations/composio/list-connections',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'x-act-as-user': 'someone-else' },
        body: '{}',
      },
      routeEnv,
    )
    expect(res.status).toBe(200)
    const sent = new Headers((apiFetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers)
    expect(sent.get('Authorization')).toBe(`Bearer ${token}`)
    expect(sent.get('x-act-as-user')).toBeNull()

    // Owner billing is the dangerous mode (owner token + app identity), and the
    // header is still never forwarded.
    templateIntegrations.composio = { billing: 'developer' }
    try {
      const ownerRes = await app.request(
        'https://app.test/api/integrations/composio/list-connections',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'x-act-as-user': 'someone-else' },
          body: '{}',
        },
        routeEnv,
      )
      expect(ownerRes.status).toBe(200)
      const ownerSent = new Headers((apiFetch.mock.calls[1] as unknown as [string, RequestInit])[1].headers)
      expect(ownerSent.get('Authorization')).toBe('Bearer owner-jwt')
      expect(ownerSent.get('x-app-identity-token')).toBe('identity-token')
      expect(ownerSent.get('x-act-as-user')).toBeNull()
    } finally {
      templateIntegrations.composio = { billing: 'user' }
    }
  })

  it('refuses integration names and endpoints that decode to another api-worker route', async () => {
    const app = new Hono<TestContext>()
    registerAuthAndIntegrationRoutes(app)
    const apiFetch = vi.fn(async () => Response.json({ success: true, data: {} }))
    const token = await signTestJwt('browser-user')
    const routeEnv = env({
      API_WORKER: { fetch: apiFetch } as unknown as Fetcher,
      APP_OWNER_JWT: 'owner-jwt',
      APP_IDENTITY_TOKEN: 'identity-token',
      DEEPSPACE_APP_ID: 'app_test',
      AUTH_JWT_PUBLIC_KEY: TEST_JWT_PUBLIC_KEY,
      AUTH_JWT_ISSUER: TEST_JWT_ISSUER,
    })
    for (const path of [
      '..%2F..%2Fapi%2Fusers/me',
      '..%5C..%5Capi%5Cusers/me',
      'openai/..%2F..%2F..%2Fapi%2Fusers%2Fme',
      'constructor/x',
      '__proto__/x',
    ]) {
      const res = await app.request(
        `https://app.test/api/integrations/${path}`,
        { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
        routeEnv,
      )
      // `constructor` is a plain identifier, but never an own key of the
      // app's integrations: unlisted, so refused like the traversals.
      expect(res.status, path).toBe(404)
    }
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('keeps debug local and requires admin access there', async () => {
    const app = new Hono<TestContext>()
    registerAuthAndIntegrationRoutes(app)
    const baseEnv = {
      DEEPSPACE_DEV: 'true',
      AUTH_JWT_ISSUER: TEST_JWT_ISSUER,
      AUTH_JWT_PUBLIC_KEY: TEST_JWT_PUBLIC_KEY,
      DEEPSPACE_APP_ID: 'app_test',
      OWNER_USER_ID: 'owner-user',
    }

    const signedOut = await app.request(
      'https://app.test/api/debug/status',
      undefined,
      env(baseEnv),
    )
    expect(signedOut.status).toBe(401)

    const viewerToken = await signTestJwt('viewer-user')
    const viewerRooms = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: () =>
          Promise.resolve(
            Response.json({
              success: true,
              data: { record: { data: { role: 'viewer' } } },
            }),
          ),
      }),
    } as unknown as DurableObjectNamespace
    const viewer = await app.request(
      'https://app.test/api/debug/status',
      { headers: { Authorization: `Bearer ${viewerToken}` } },
      env({ ...baseEnv, RECORD_ROOMS: viewerRooms }),
    )
    expect(viewer.status).toBe(403)

    const ownerToken = await signTestJwt('owner-user')
    const ownerRooms = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: () => Promise.resolve(new Response(null, { status: 204 })),
      }),
    } as unknown as DurableObjectNamespace
    const owner = await app.request(
      'https://app.test/api/debug/status',
      { headers: { Authorization: `Bearer ${ownerToken}` } },
      env({ ...baseEnv, RECORD_ROOMS: ownerRooms }),
    )
    expect(owner.status).toBe(204)

    const deployed = await app.request(
      'https://app.test/api/debug/status',
      { headers: { Authorization: `Bearer ${ownerToken}` } },
      env({ ...baseEnv, DEEPSPACE_DEV: undefined, ALLOW_DEBUG_ROUTES: 'true', RECORD_ROOMS: ownerRooms }),
    )
    expect(deployed.status).toBe(404)
  })

  it('strips caller identity before a generic WebSocket reaches its room', async () => {
    let forwardedUrl = ''
    let forwardedHeaders = new Headers()
    const stub = {
      fetch(request: Request) {
        forwardedUrl = request.url
        forwardedHeaders = new Headers(request.headers)
        return Promise.resolve(new Response(null, { status: 204 }))
      },
    }
    const namespace = {
      idFromName: (name: string) => name,
      get: () => stub,
    } as unknown as DurableObjectNamespace
    const app = new Hono<TestContext>()
    registerRealtimeRoutes(app)

    const response = await app.request(
      'https://app.test/ws/room-1?userId=spoofed&userName=attacker&role=admin',
      {
        headers: {
          'x-user-id': 'spoofed',
          'x-user-name': 'attacker',
          'x-user-role': 'admin',
        },
      },
      env({ RECORD_ROOMS: namespace }),
    )

    expect(response.status).toBe(204)
    const forwarded = new URL(forwardedUrl)
    expect(forwarded.searchParams.has('userId')).toBe(false)
    expect(forwarded.searchParams.has('userName')).toBe(false)
    expect(forwarded.searchParams.has('role')).toBe(false)
    expect(forwardedHeaders.has('x-user-id')).toBe(false)
    expect(forwardedHeaders.has('x-user-name')).toBe(false)
    expect(forwardedHeaders.has('x-user-role')).toBe(false)
  })

  it('replaces spoofed Yjs identity with verified JWT claims and the document role', async () => {
    const token = await signTestJwt()
    let forwardedUrl = ''
    let forwardedHeaders = new Headers()
    const recordRooms = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: () =>
          Promise.resolve(
            Response.json({
              success: false,
              code: 'unknown_collection',
              error: 'Schema not registered for collection: documents',
            }),
          ),
      }),
    } as unknown as DurableObjectNamespace
    const yjsRooms = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch(request: Request) {
          forwardedUrl = request.url
          forwardedHeaders = new Headers(request.headers)
          return Promise.resolve(new Response(null, { status: 204 }))
        },
      }),
    } as unknown as DurableObjectNamespace
    const app = new Hono<TestContext>()
    registerRealtimeRoutes(app)

    const response = await app.request(
      `https://app.test/ws/yjs/doc-1?token=${encodeURIComponent(token)}` +
        '&userId=spoofed&userName=Attacker&userEmail=attacker%40example.test' +
        '&userImageUrl=https%3A%2F%2Fimages.example.test%2Fattacker.png&role=admin',
      undefined,
      env({
        AUTH_JWT_ISSUER: TEST_JWT_ISSUER,
        AUTH_JWT_PUBLIC_KEY: TEST_JWT_PUBLIC_KEY,
        DEEPSPACE_APP_ID: 'app_test',
        OWNER_USER_ID: 'owner-user',
        RECORD_ROOMS: recordRooms,
        YJS_ROOMS: yjsRooms,
      }),
    )

    expect(response.status).toBe(204)
    const forwarded = new URL(forwardedUrl)
    expect(forwarded.searchParams.has('token')).toBe(false)
    expect(forwarded.searchParams.has('userId')).toBe(false)
    expect(forwarded.searchParams.has('userName')).toBe(false)
    expect(forwarded.searchParams.has('userEmail')).toBe(false)
    expect(forwarded.searchParams.has('userImageUrl')).toBe(false)
    expect(forwarded.searchParams.has('role')).toBe(false)
    expect(decodeRoomIdentityHeader(forwardedHeaders.get('x-user-id'))).toBe('verified-user')
    expect(decodeRoomIdentityHeader(forwardedHeaders.get('x-user-name'))).toBe(
      '你好 👋\nSecond line',
    )
    expect(decodeRoomIdentityHeader(forwardedHeaders.get('x-user-email'))).toBe(
      'verified@example.test',
    )
    expect(decodeRoomIdentityHeader(forwardedHeaders.get('x-user-image-url'))).toBe(
      'https://images.example.test/verified.png',
    )
    expect(decodeRoomIdentityHeader(forwardedHeaders.get('x-user-role'))).toBe('member')
  })

  it('forwards the current app role instead of promoting canvas users', async () => {
    const token = await signTestJwt('viewer-user')
    let forwardedHeaders = new Headers()
    const recordRooms = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: () =>
          Promise.resolve(
            Response.json({
              success: true,
              data: { record: { data: { role: 'viewer' } } },
            }),
          ),
      }),
    } as unknown as DurableObjectNamespace
    const canvasRooms = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch(request: Request) {
          forwardedHeaders = new Headers(request.headers)
          return Promise.resolve(new Response(null, { status: 204 }))
        },
      }),
    } as unknown as DurableObjectNamespace
    const app = new Hono<TestContext>()
    registerRealtimeRoutes(app)

    const response = await app.request(
      `https://app.test/ws/canvas/canvas-1?token=${encodeURIComponent(token)}`,
      undefined,
      env({
        AUTH_JWT_ISSUER: TEST_JWT_ISSUER,
        AUTH_JWT_PUBLIC_KEY: TEST_JWT_PUBLIC_KEY,
        DEEPSPACE_APP_ID: 'app_test',
        OWNER_USER_ID: 'owner-user',
        RECORD_ROOMS: recordRooms,
        CANVAS_ROOMS: canvasRooms,
      }),
    )

    expect(response.status).toBe(204)
    expect(decodeRoomIdentityHeader(forwardedHeaders.get('x-user-id'))).toBe('viewer-user')
    expect(decodeRoomIdentityHeader(forwardedHeaders.get('x-user-role'))).toBe('viewer')
  })

  async function openYjs(lookup: unknown) {
    const token = await signTestJwt()
    let yjsRequests = 0
    const recordRooms = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: () => Promise.resolve(Response.json(lookup)) }),
    } as unknown as DurableObjectNamespace
    const yjsRooms = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: () => {
          yjsRequests++
          return Promise.resolve(new Response(null, { status: 204 }))
        },
      }),
    } as unknown as DurableObjectNamespace
    const app = new Hono<TestContext>()
    registerRealtimeRoutes(app)
    const closes: number[] = []
    const previous = (globalThis as { WebSocketPair?: unknown }).WebSocketPair
    ;(globalThis as { WebSocketPair?: unknown }).WebSocketPair = class {
      0 = { accept() {} }
      1 = { accept() {}, close: (code: number) => closes.push(code) }
    }
    let status: number | undefined
    try {
      const response = await Promise.resolve(
        app.request(
          `https://app.test/ws/yjs/doc-1?token=${encodeURIComponent(token)}`,
          undefined,
          env({
            AUTH_JWT_ISSUER: TEST_JWT_ISSUER,
            AUTH_JWT_PUBLIC_KEY: TEST_JWT_PUBLIC_KEY,
            DEEPSPACE_APP_ID: 'app_test',
            OWNER_USER_ID: 'owner-user',
            RECORD_ROOMS: recordRooms,
            YJS_ROOMS: yjsRooms,
          }),
        ),
      )
        // Node's Response refuses status 101; the close code is what the browser sees.
        .catch(() => undefined)
      status = response?.status
    } finally {
      ;(globalThis as { WebSocketPair?: unknown }).WebSocketPair = previous
    }
    return { status, closes, yjsRequests }
  }

  it('answers a document with no record as deleted, so the client stops reconnecting', async () => {
    const opened = await openYjs({ success: false, code: 'not_found', error: 'Record not found' })
    expect(opened.closes).toEqual([4410])
    expect(opened.yjsRequests).toBe(0)
  })

  it('fails closed when the document lookup fails or grants no role', async () => {
    for (const lookup of [
      { success: false, error: 'boom' },
      { success: true, data: { record: { data: { ownerId: 'someone-else' } } } },
    ]) {
      const opened = await openYjs(lookup)
      expect(opened.status).toBe(403)
      expect(opened.closes).toEqual([])
      expect(opened.yjsRequests).toBe(0)
    }
  })

  it('requires authentication before documents and server actions touch state', async () => {
    const realtime = new Hono<TestContext>()
    registerRealtimeRoutes(realtime)
    const yjs = await realtime.request('https://app.test/ws/yjs/doc-1', undefined, env())
    expect(yjs.status).toBe(401)

    const actions = new Hono<TestContext>()
    registerActionRoutes(actions, async () => null)
    const action = await actions.request(
      'https://app.test/api/actions/example',
      { method: 'POST', body: '{}' },
      env(),
    )
    expect(action.status).toBe(401)
  })

  it('refuses a cookie-authenticated action call instead of crashing on the missing bearer token', async () => {
    // `resolveAuth` is pluggable and may accept a cookie session — the caller
    // is then authenticated with no Authorization header at all. Actions need
    // the raw JWT (user-billed integrations forward it), and reading it
    // unguarded used to throw a TypeError and answer 500.
    const actions = new Hono<TestContext>()
    const cookieSession = async () => ({
      userId: 'cookie-user',
      claims: { sub: 'cookie-user' },
    })
    registerActionRoutes(actions, cookieSession)

    const action = await actions.request(
      'https://app.test/api/actions/example',
      { method: 'POST', body: '{}', headers: { cookie: 'session=abc' } },
      env(),
    )

    expect(action.status).toBe(401)
    expect(await action.json()).toEqual({ error: 'Unauthorized' })
  })

  it('never resolves prototype names as actions (no env echo)', async () => {
    const actions = new Hono<TestContext>()
    registerActionRoutes(actions, async () => ({
      userId: 'verified-user',
      claims: { sub: 'verified-user' },
    }))
    for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf']) {
      const response = await actions.request(
        `https://app.test/api/actions/${name}`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer caller-jwt', 'Content-Type': 'application/json' },
          body: '{}',
        },
        env({ APP_OWNER_JWT: 'owner-secret' }),
      )
      expect(response.status, name).toBe(404)
      expect(await response.text()).not.toContain('owner-secret')
    }
  })

  it('returns the provider message, machine code, and metadata from tools.integration', async () => {
    const actionName = '__integration_error_test__'
    templateActions[actionName] = async ({ tools }) =>
      tools.integration('shotstack/render', { timeline: {}, output: {} })

    const apiFetch = vi.fn(async () =>
      Response.json(
        {
          success: false,
          error: 'upstream_provider_error',
          message: 'Shotstack API error 400: Bad Request',
          integration: 'shotstack',
          endpoint: 'render',
          billing: 'released',
        },
        { status: 502 },
      ),
    )
    const recordRooms = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: vi.fn() }),
    } as unknown as DurableObjectNamespace
    const actions = new Hono<TestContext>()
    const signedIn = async () => ({
      userId: 'verified-user',
      claims: { sub: 'verified-user' },
    })
    registerActionRoutes(actions, signedIn)

    try {
      const response = await actions.request(
        `https://app.test/api/actions/${actionName}`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer caller-jwt', 'Content-Type': 'application/json' },
          body: '{}',
        },
        env({
          API_WORKER: { fetch: apiFetch } as unknown as Fetcher,
          APP_OWNER_JWT: 'owner-jwt',
          DEEPSPACE_APP_ID: 'app_test',
          RECORD_ROOMS: recordRooms,
        }),
      )

      expect(await response.json()).toEqual({
        success: false,
        error: 'Shotstack API error 400: Bad Request',
        code: 'upstream_provider_error',
        status: 502,
        details: {
          integration: 'shotstack',
          endpoint: 'render',
          billing: 'released',
        },
      })
      expect(apiFetch).toHaveBeenCalledWith(
        'https://api-worker/api/integrations/shotstack/render',
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer owner-jwt' }),
        }),
      )
    } finally {
      delete templateActions[actionName]
    }
  })

  it("does not take an app token (APP_OWNER_JWT) as its owner's session", async () => {
    // Every deployed app holds its owner's ten-year app token. As a session
    // it would sign the owner in to every other app on the same issuer.
    const privateKey = await importPKCS8(TEST_JWT_PRIVATE_KEY, 'ES256')
    const appToken = await new SignJWT({ scope: 'app:app_other', app_name: 'app_other' })
      .setProtectedHeader({ alg: 'ES256' })
      .setSubject('owner-user')
      .setIssuer(TEST_JWT_ISSUER)
      .setExpirationTime('5m')
      .sign(privateKey)
    const authEnv = { AUTH_JWT_PUBLIC_KEY: TEST_JWT_PUBLIC_KEY, AUTH_JWT_ISSUER: TEST_JWT_ISSUER }
    const request = (token: string) =>
      new Request('https://app.test/api/actions/x', {
        headers: { Authorization: `Bearer ${token}` },
      })
    expect(await resolveTemplateAuth(request(appToken), authEnv)).toBeNull()
    expect(
      (await resolveTemplateAuth(request(await signTestJwt('member-user')), authEnv))?.userId,
    ).toBe('member-user')
  })

  it('calls Composio from an action as the caller, with the app identity', async () => {
    // Without the identity the api-worker files Composio calls under
    // `_default:<user>`, never seeing the connection the user made in the app.
    const actionName = '__composio_identity_test__'
    templateActions[actionName] = async ({ tools }) =>
      tools.integration('composio/list-connections', {})

    const apiFetch = vi.fn(async () => Response.json({ success: true, data: { connections: [] } }))
    const recordRooms = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: vi.fn() }),
    } as unknown as DurableObjectNamespace
    const actions = new Hono<TestContext>()
    registerActionRoutes(actions, async () => ({
      userId: 'verified-user',
      claims: { sub: 'verified-user' },
    }))

    try {
      const response = await actions.request(
        `https://app.test/api/actions/${actionName}`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer caller-jwt', 'Content-Type': 'application/json' },
          body: '{}',
        },
        env({
          API_WORKER: { fetch: apiFetch } as unknown as Fetcher,
          APP_OWNER_JWT: 'owner-jwt',
          APP_IDENTITY_TOKEN: 'identity-token',
          DEEPSPACE_APP_ID: 'app_test',
          RECORD_ROOMS: recordRooms,
        }),
      )

      expect(response.status).toBe(200)
      expect(apiFetch).toHaveBeenCalledWith(
        'https://api-worker/api/integrations/composio/list-connections',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer caller-jwt',
            'x-app-identity-token': 'identity-token',
            'x-app-id': 'app_test',
          }),
        }),
      )
    } finally {
      delete templateActions[actionName]
    }
  })

  it('never runs an inherited property as an action, so env secrets stay out of the response', async () => {
    const actions = new Hono<TestContext>()
    registerActionRoutes(actions, async () => ({
      userId: 'any-signed-in-user',
      claims: { sub: 'any-signed-in-user' },
    }))
    const routeEnv = env({
      APP_OWNER_JWT: 'owner-jwt-secret',
      APP_IDENTITY_TOKEN: 'identity-token-secret',
      DEEPSPACE_APP_ID: 'app_test',
      RECORD_ROOMS: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: vi.fn() }),
      } as unknown as DurableObjectNamespace,
    })
    for (const name of [
      ...Object.getOwnPropertyNames(Object.prototype),
      '%63onstructor',
    ]) {
      const response = await actions.request(
        `https://app.test/api/actions/${name}`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer caller-jwt', 'Content-Type': 'application/json' },
          body: '{}',
        },
        routeEnv,
      )
      expect(response.status, name).toBe(404)
      expect(await response.text()).not.toContain('secret')
    }
  })

  it('refuses an action integration call that is not two plain identifiers', async () => {
    const actionName = '__traversal_test__'
    templateActions[actionName] = async ({ tools }) => tools.integration('../../api/users/me', {})
    const apiFetch = vi.fn(async () => Response.json({ success: true, data: {} }))
    const actions = new Hono<TestContext>()
    registerActionRoutes(actions, async () => ({
      userId: 'verified-user',
      claims: { sub: 'verified-user' },
    }))
    try {
      const response = await actions.request(
        `https://app.test/api/actions/${actionName}`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer caller-jwt', 'Content-Type': 'application/json' },
          body: '{}',
        },
        env({
          API_WORKER: { fetch: apiFetch } as unknown as Fetcher,
          APP_OWNER_JWT: 'owner-jwt',
          DEEPSPACE_APP_ID: 'app_test',
          RECORD_ROOMS: {
            idFromName: (name: string) => name,
            get: () => ({ fetch: vi.fn() }),
          } as unknown as DurableObjectNamespace,
        }),
      )
      expect(await response.json()).toMatchObject({
        success: false,
        code: 'invalid_integration_endpoint',
      })
      expect(apiFetch).not.toHaveBeenCalled()
    } finally {
      delete templateActions[actionName]
    }
  })

  it('serves a registered custom object probe ahead of both generated catch-alls', async () => {
    const release = { DEEPSPACE_RELEASE_OPERATION_ID: 'v1' }
    const bindings = {
      ...release, DEEPSPACE_APP_ID: 'app_test',
      TASKS: {
        idFromName: () => 'test',
        get: () => ({ fetch: async () => bindingReadinessResponse(release) }),
      } as unknown as DurableObjectNamespace,
    }
    const app = new Hono<{ Bindings: TestEnv & typeof bindings }>()
    registerBindingReadiness(app, ['TASKS'])
    registerPlatformProxyRoutes(app)
    registerStaticRoutes(app)
    const res = await app.request('/_deepspace/readiness/TASKS', undefined, bindings)
    expect(await res.json()).toEqual({ ok: true, appId: 'app_test', binding: 'TASKS', operation: 'v1' })
    expect((await app.request('/_deepspace/readiness/OTHER', undefined, bindings)).status).toBe(404)
  })

  it('rejects unlisted browser proxies and registers the SPA fallback last', async () => {
    const platform = new Hono<TestContext>()
    registerPlatformProxyRoutes(platform)
    const unlisted = await platform.request(
      'https://app.test/_deepspace/subscriptions/sync',
      { method: 'POST' },
      env(),
    )
    expect(unlisted.status).toBe(404)

    const { assets, assetRequests } = spaAssetLayer()
    const staticApp = new Hono<TestContext>()
    registerStaticRoutes(staticApp)
    const missingApi = await staticApp.request(
      'https://app.test/api/definitely-not-a-real-route',
      undefined,
      env({ ASSETS: assets }),
    )
    expect(missingApi.status).toBe(404)
    expect(await missingApi.json()).toEqual({ error: 'not_found' })
    expect(assetRequests).toEqual([])

    const fallback = await staticApp.request(
      'https://app.test/client/route',
      undefined,
      env({ ASSETS: assets }),
    )
    expect(fallback.status).toBe(200)
    expect(await fallback.text()).toBe(APP_SHELL)
    // The binding reported a real miss; the WORKER chose the shell for it —
    // first the prerender's plain shell (absent in this build), then `/`,
    // because `/index.html` would come back as a redirect.
    expect(assetRequests).toEqual(['/client/route', SPA_SHELL_PATH, '/'])
    expect(fallback.status).not.toBe(307)
  })

  /**
   * After the scaffold's build-time prerender (prerender.ts), `/` is the
   * landing page with real markup and the landing's canonical. Client routes
   * must get the untouched shell the build writes beside it, or a refresh on
   * /home paints the landing for a frame and crawlers read the `/` canonical
   * on every app route. The path is the template's own literal (it is app
   * code on both ends); this test pins the two copies to each other.
   */
  it('serves the prerendered build’s plain shell for client routes, not the landing', async () => {
    const shell = '<!doctype html><div id="root"></div>'
    const landing = '<!doctype html><div id="root" data-prerendered="/"><h1>Landing</h1></div>'
    const { assets, assetRequests } = spaAssetLayer({
      '/': [landing, 'text/html'],
      [SPA_SHELL_PATH]: [shell, 'text/html'],
    })
    const staticApp = new Hono<TestContext>()
    registerStaticRoutes(staticApp)

    const home = await staticApp.request(
      'https://app.test/home',
      undefined,
      env({ ASSETS: assets }),
    )
    expect(home.status).toBe(200)
    expect(await home.text()).toBe(shell)
    expect(assetRequests).toEqual(['/home', SPA_SHELL_PATH])

    const root = await staticApp.request('https://app.test/', undefined, env({ ASSETS: assets }))
    expect(await root.text()).toBe(landing)
  })

  /**
   * The failure this suite previously certified as passing. A client holding a
   * stale index.html asks for a hashed chunk the new release deleted; the
   * asset layer answers with the shell at 200 text/html, and the browser
   * parses HTML as JavaScript — a white screen with nothing to retry on.
   */
  it('404s a missing build asset instead of serving HTML a script tag would parse', async () => {
    const { assets } = spaAssetLayer({ '/assets/index-NEW.js': ['export {}', 'text/javascript'] })
    const staticApp = new Hono<TestContext>()
    registerStaticRoutes(staticApp)

    const gone = await staticApp.request(
      'https://app.test/assets/index-OLD.js',
      undefined,
      env({ ASSETS: assets }),
    )
    expect(gone.status).toBe(404)
    expect(gone.headers.get('content-type')).not.toContain('text/html')

    // The asset that does exist is still served untouched.
    const live = await staticApp.request(
      'https://app.test/assets/index-NEW.js',
      undefined,
      env({ ASSETS: assets }),
    )
    expect(live.status).toBe(200)
    expect(await live.text()).toBe('export {}')

    // A real .html asset is a match, not the fallback — it must pass through.
    const { assets: withPage } = spaAssetLayer({
      '/about.html': ['<h1>About</h1>', 'text/html'],
    })
    const page = await staticApp.request(
      'https://app.test/about.html',
      undefined,
      env({ ASSETS: withPage }),
    )
    expect(page.status).toBe(200)
    expect(await page.text()).toBe('<h1>About</h1>')
  })

  /**
   * The reserved list is a DENY-list — the CLI strips these from the app's own
   * array, and the deploy worker re-adds them from its own baseline. So the
   * CLI sending nothing is CORRECT, and the only thing that proves the paths
   * reach Cloudflare is the worker's side (cloudflare-deploy.test.ts). This
   * pins the CLI half of that contract so the two cannot silently disagree.
   */
  it('strips the agent paths from the app config, leaving the worker baseline to send them', () => {
    const routes = resolveDeployRunWorkerFirst({
      assets: {
        run_worker_first: [
          '/api/*',
          '/llms.txt',
          '/.well-known/mcp',
          '/.well-known/mcp.json',
          '/.well-known/mcp/*',
          '/custom/*',
        ],
      },
    })
    // Only the app's OWN addition survives; everything reserved is the
    // platform's to send.
    expect(routes).toEqual(['/custom/*'])
  })

  /**
   * These paths are how an agent asks an origin to describe itself. Answering
   * the SPA shell with 200 text/html tells it the app publishes a manifest,
   * and it then reads the homepage as one — so the SPA fallback is withheld
   * and they 404 when the app publishes nothing there.
   */
  it('never answers agent-protocol paths with the SPA shell', async () => {
    const { assets, assetRequests } = spaAssetLayer()
    const staticApp = new Hono<TestContext>()
    registerStaticRoutes(staticApp)

    for (const path of [
      '/llms.txt',
      '/llms-full.txt',
      '/.well-known/mcp',
      '/.well-known/mcp.json',
      '/.well-known/mcp/server-card.json',
    ]) {
      const response = await staticApp.request(
        `https://app.test${path}`,
        undefined,
        env({ ASSETS: assets }),
      )
      expect(response.status, path).toBe(404)
      expect(await response.json()).toEqual({ error: 'not_found' })
    }
    // The asset layer WAS consulted for each; the shell it returned is what
    // gets withheld. Nothing asks a second time for /index.html.
    expect(assetRequests).not.toContain('/index.html')

    // Unrelated well-known paths keep their normal SPA behavior — the
    // reservation is the named agent surface, not all of /.well-known.
    const other = await staticApp.request(
      'https://app.test/.well-known/apple-app-site-association',
      undefined,
      env({ ASSETS: assets }),
    )
    expect(other.status).toBe(200)
  })

  /** A hand-authored public/llms.txt is a real answer; reserving the path must
   *  not take it away, only the SPA shell standing in for it. */
  it('serves a real asset at an agent path when the app ships one', async () => {
    const { assets } = spaAssetLayer({ '/llms.txt': ['# My App\n', 'text/plain'] })
    const staticApp = new Hono<TestContext>()
    registerStaticRoutes(staticApp)

    const response = await staticApp.request(
      'https://app.test/llms.txt',
      undefined,
      env({ ASSETS: assets }),
    )
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('# My App\n')
  })

  /** robots.txt and sitemap.xml are not platform-reserved: an app's own file
   *  (public/robots.txt, or the sitemap the prerender writes) is served as-is,
   *  and when absent the dotted path 404s as JSON rather than as the shell. */
  it('serves robots.txt and sitemap.xml from the asset layer, or 404s them, never the shell', async () => {
    const { assets } = spaAssetLayer({
      '/robots.txt': ['User-agent: *\nAllow: /\n', 'text/plain'],
      '/sitemap.xml': ['<urlset/>', 'application/xml'],
    })
    const staticApp = new Hono<TestContext>()
    registerStaticRoutes(staticApp)

    const robots = await staticApp.request(
      'https://app.test/robots.txt',
      undefined,
      env({ ASSETS: assets }),
    )
    expect(robots.status).toBe(200)
    expect(await robots.text()).toBe('User-agent: *\nAllow: /\n')
    const sitemap = await staticApp.request(
      'https://app.test/sitemap.xml',
      undefined,
      env({ ASSETS: assets }),
    )
    expect(sitemap.status).toBe(200)

    const bare = new Hono<TestContext>()
    registerStaticRoutes(bare)
    const missing = await bare.request(
      'https://app.test/sitemap.xml',
      undefined,
      env({ ASSETS: spaAssetLayer().assets }),
    )
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: 'not_found' })
  })
})

/**
 * The seam this whole file exists to guard.
 *
 * The scaffold's wrangler.toml, the deploy worker's upload metadata, and the
 * app's own route handler all depend on the SAME routing decisions — across
 * three packages, in three formats, one of them TOML that cannot import
 * anything. When they disagreed the result was not a build error but months of
 * unreachable code and an app shell served in place of deleted build chunks.
 *
 * TOML can't import the constants, so it gets pinned to them here instead.
 */
describe('the app/platform routing contract', () => {
  it('pins the scaffold wrangler.toml to the shared contract', async () => {
    const { readFileSync } = await import('node:fs')
    const toml = readFileSync(join(TEMPLATES_DIR, 'base', 'wrangler.toml'), 'utf8')

    // Both `wrangler dev` and the deploy read this line — the platform honors
    // what the app declares. It has to be "none" specifically, because this
    // template's worker owns the fallback: under any other setting the asset
    // layer answers misses itself and registerStaticRoutes never runs.
    expect(toml).toContain(`not_found_handling = "none"`)
    expect(isAssetNotFoundHandling('none')).toBe(true)
    for (const flag of REQUIRED_COMPATIBILITY_FLAGS) {
      expect(toml, `wrangler.toml must declare ${flag}`).toContain(flag)
    }
    // The deploy re-adds these from the platform's own list, so production is
    // right either way — but `deepspace dev` reads THIS file, and a missing
    // entry means a path the worker sees locally and not in production.
    for (const route of SDK_RUN_WORKER_FIRST) {
      expect(toml, `wrangler.toml must list ${route} in run_worker_first`).toContain(`"${route}"`)
    }
  })

  it('leaves the scaffold’s SPA shell path unreserved', () => {
    // The shell path is extensionless so auto-trailing-slash serves `_spa.html`
    // at it, and it is neither a file name nor a platform-reserved path, so
    // the worker's fallback can ask the asset layer for it. Both ends of that
    // handoff are app code (prerender.ts writes it, http-routes.ts asks for
    // it); the platform's only obligation is not to claim the path.
    expect(SPA_SHELL_PATH).toBe('/_spa')
    expect(SPA_SHELL_FILE).toBe(`${SPA_SHELL_PATH.slice(1)}.html`)
    expect(isPlatformReservedPath(SPA_SHELL_PATH)).toBe(false)
  })

  it('answers reserved platform paths from one predicate, not a per-app copy', () => {
    // The template used to keep its own list of the extensionless agent paths;
    // this is the same knowledge, imported.
    expect(isPlatformReservedPath('/.well-known/mcp')).toBe(true)
    expect(isPlatformReservedPath('/.well-known/mcp/server-card.json')).toBe(true)
    expect(isPlatformReservedPath('/llms.txt')).toBe(true)
    expect(isPlatformReservedPath('/_documentation/anything')).toBe(true)
    expect(isPlatformReservedPath('/settings')).toBe(false)
    expect(isPlatformReservedPath('/.well-known/apple-app-site-association')).toBe(false)
  })

  it('merges an app’s own flags over the required set without letting it undo them', () => {
    expect(resolveCompatibilityFlags(['nodejs_als'])).toEqual(
      expect.arrayContaining([...REQUIRED_COMPATIBILITY_FLAGS, 'nodejs_als']),
    )
    // A flag that reverses the platform's routing contract is dropped, not honored.
    const reversed = resolveCompatibilityFlags(['assets_navigation_prefers_asset_serving'])
    expect(reversed).not.toContain('assets_navigation_prefers_asset_serving')
    expect(reversed).toContain('assets_navigation_has_no_effect')
    // Declaring nothing still yields the platform's required set.
    expect(resolveCompatibilityFlags(undefined)).toEqual([...REQUIRED_COMPATIBILITY_FLAGS])
  })
})

/**
 * The client half and the server half of one contract.
 *
 * The SDK's hooks call platform endpoints through the app's proxy, and that
 * proxy is an ALLOW-LIST — so a call the list does not name is refused by the
 * app's own worker. Only this package knows which endpoints its hooks call, so
 * shipping a hook without its route would 404 in a customer's browser, and
 * only in apps scaffolded before the change. Fresh scaffolds would pass every
 * test we run.
 */
describe('client hooks and the app proxy allow-list', () => {
  it('proxies every platform endpoint the client hooks actually call', async () => {
    const { readdirSync, readFileSync, statSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')
    const clientDir = fileURLToPath(new URL('../../../client', import.meta.url))

    const files: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        if (statSync(full).isDirectory()) {
          if (entry !== '__tests__') walk(full)
        } else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
          files.push(full)
        }
      }
    }
    walk(clientDir)

    const called = new Set<string>()
    for (const file of files) {
      // Comments mention paths they do not call — strip them before scanning.
      const source = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '')
      for (const match of source.matchAll(/['"`](\/_deepspace\/[A-Za-z0-9/_-]+)/g)) {
        called.add(match[1])
      }
    }

    // A scan that finds nothing would pass this test vacuously.
    expect(called.size).toBeGreaterThan(0)
    const proxied = new Set(BROWSER_PROXY_ROUTES.map((route) => route.path))
    for (const path of called) {
      // Agent tools execute in this app Worker before platform proxies.
      if (path === '/_deepspace/agent/browser') continue
      expect(
        [...proxied],
        `${path} is called by a client hook but missing from BROWSER_PROXY_ROUTES — ` +
          `apps would refuse it at their own proxy`,
      ).toContain(path)
    }
  })
})
