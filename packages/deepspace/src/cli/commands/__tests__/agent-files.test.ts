import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { tool } from 'ai'
import { Hono } from 'hono'
import { z } from 'zod/v4'
import { runAgentInvoke, runAgentTools } from '../agent'
import { sha256, stageAgentInput } from '../../lib/agent-files'
import * as auth from '../../auth'
import { registerAgentToolRoutes, type AgentToolRouteEnv } from '../../../server/agent-tools'
import { handleAgentUpload } from '../../../server/rooms/agent-upload'
import { AGENT_FILE_LIMITS, AGENT_HTTP_LIMITS } from '../../../shared/agent-tool-protocol'

const target = { app: 'example', tool: 'publish', json: true }
const { chunkBytes } = AGENT_FILE_LIMITS
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'transfer-'))
  vi.spyOn(auth, 'mintAgentToken').mockResolvedValue('synthetic-bearer')
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

// Run the real CLI and Hono handlers across an in-memory HTTP boundary.
// The platform-worker workerd suite separately exercises transactions and alarms.
function fixture() {
  const app = new Hono<{ Bindings: AgentToolRouteEnv }>()
  const data = new Map<string, unknown>()
  const tx = {
    get: (key: string | string[]) =>
      Array.isArray(key) ? new Map(key.map((k) => [k, data.get(k)])) : data.get(key),
    put: (key: string, value: unknown) => data.set(key, value),
    delete: (keys: string[]) => keys.forEach((k) => data.delete(k)),
    setAlarm() {},
    deleteAlarm() {},
  }
  const storage = {
    transaction: (fn: (arg: unknown) => unknown) => fn(tx),
  } as unknown as DurableObjectStorage
  const env = {
    APP_NAME: 'demo',
    DEEPSPACE_APP_ID: 'demo-id',
    RECORD_ROOMS: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (path: string, init: RequestInit) =>
          handleAgentUpload(storage, new Request(path, init)),
      }),
    } as unknown as DurableObjectNamespace,
  }
  const execute = vi.fn(
    async ({ source }: { source: string }): Promise<unknown> => ({ data: { source } }),
  )
  const controls = {
    denyPost: false,
    lost: false,
    stopped: false,
    loseFinal: false,
    corrupt: false,
  }
  const offsets: number[] = []
  const methods: string[] = []
  registerAgentToolRoutes(app, {
    resolveAccess: async (request) =>
      request.headers.get('authorization') === 'Bearer synthetic-bearer' &&
      !(controls.denyPost && request.method === 'POST')
        ? { ok: true, auth: { userId: 'user', claims: { sub: 'user' } } }
        : { ok: false, status: 403 },
    buildTools: () => ({
      publish: tool({ inputSchema: z.strictObject({ source: z.string() }), execute }),
    }),
  })
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const request = new Request(url, init)
    methods.push(request.method)
    const offset = Number(request.headers.get('x-deepspace-offset'))
    if (request.method === 'PUT') {
      offsets.push(offset)
      if (controls.stopped && offset === chunkBytes * 2) throw new Error('connection lost')
    }
    const res = await app.fetch(request, env)
    if (request.method === 'PUT' && !offset && controls.lost) {
      controls.lost = false
      throw new Error('lost acknowledgement')
    }
    if (request.method === 'POST' && controls.loseFinal) throw new Error('lost final reply')
    if (request.method === 'POST' && controls.corrupt)
      res.headers.set('x-deepspace-sha256', 'wrong')
    return res
  })
  return { controls, methods, offsets, execute, data, env }
}

it('carries a 144 KiB Unicode source and escaped JSON readback in one ordinary HTTP call', async () => {
  const { methods, execute } = fixture()
  const source = '🌱"\n'.repeat(24 * 1024)
  expect(Buffer.byteLength(source)).toBe(144 * 1024)
  const inputFile = join(dir, 'input.json')
  writeFileSync(inputFile, JSON.stringify({ source }))
  const result = await runAgentInvoke({ ...target, inputFile })
  expect(result.data?.result).toEqual({ data: { source } })
  expect(methods).toEqual(['POST'])
  expect(execute).toHaveBeenCalledOnce()
  expect((await runAgentTools(target)).data).toMatchObject({
    limits: AGENT_HTTP_LIMITS,
    files: AGENT_FILE_LIMITS,
  })
})

it('resumes at the acknowledged offset across commands and writes exact bytes privately', async () => {
  const { controls, execute, offsets, data } = fixture()
  const text = '\ufeff' + '🌱'.repeat(chunkBytes)
  const input = join(dir, 'input.tsx')
  const outputFile = join(dir, 'copy.tsx')
  writeFileSync(input, text)
  const invoke = () =>
    runAgentInvoke({
      ...target,
      textFile: 'source=' + input,
      outputFile,
      outputField: 'data.source',
    })
  controls.stopped = controls.lost = true
  await expect(invoke()).rejects.toMatchObject({ code: 'agent_network_error' })
  expect(execute).not.toHaveBeenCalled()
  expect(existsSync(outputFile)).toBe(false)
  expect(offsets).toEqual([0, 0, chunkBytes, 2 * chunkBytes, 2 * chunkBytes])
  offsets.length = 0
  controls.stopped = false
  const result = await invoke()
  expect(offsets).toEqual([0, 2 * chunkBytes, 3 * chunkBytes, 4 * chunkBytes])
  expect(execute).toHaveBeenCalledOnce()
  expect(data.size).toBe(0)
  expect(result.data).toMatchObject({
    outputFile,
    sha256: sha256(text),
    bytes: Buffer.byteLength(text),
  })
  expect(result.data).not.toHaveProperty('result')
  expect(readFileSync(outputFile, 'utf8')).toBe(text)
  if (process.platform !== 'win32') expect(statSync(outputFile).mode & 0o777).toBe(0o600)
  expect(readdirSync(dir).sort()).toEqual(['copy.tsx', 'input.tsx'])
})

it('rechecks authorization and never retries a lost execution reply', async () => {
  const { controls, methods, execute } = fixture()
  const inputFile = join(dir, 'input.json')
  writeFileSync(inputFile, JSON.stringify({ source: 'x'.repeat(AGENT_HTTP_LIMITS.requestBytes) }))
  controls.denyPost = true
  await expect(runAgentInvoke({ ...target, inputFile })).rejects.toMatchObject({
    code: 'forbidden',
  })
  expect(execute).not.toHaveBeenCalled()
  methods.length = 0
  controls.denyPost = false
  controls.loseFinal = true
  await expect(runAgentInvoke({ ...target, inputFile })).rejects.toMatchObject({
    code: 'agent_network_error',
  })
  expect(methods).toEqual(['GET', 'PUT', 'POST'])
  expect(execute).toHaveBeenCalledOnce()
})

const discovery = () =>
  Response.json({
    ok: true,
    app: { id: 'demo', name: 'name' },
    tools: [],
    files: AGENT_FILE_LIMITS,
  })

it('never switches caller during discovery for an invocation', async () => {
  vi.mocked(auth.mintAgentToken).mockResolvedValueOnce('first').mockResolvedValue('changed')
  const fetch = vi.fn(async () => new Response(null, { status: 401 }))
  vi.stubGlobal('fetch', fetch)
  await expect(runAgentInvoke({ ...target, outputFile: join(dir, 'out') })).rejects.toMatchObject({
    code: 'not_authenticated',
    extra: { toolRan: false },
  })
  expect(fetch).toHaveBeenCalledOnce()
  expect(auth.mintAgentToken).toHaveBeenCalledOnce()
})

it('a file export discovered before a rollout cannot invoke the legacy POST handler', async () => {
  const legacy = new Hono()
  const execute = vi.fn()
  legacy.get('/_deepspace/agent/tools', discovery)
  legacy.post('/_deepspace/agent/tools/:name', (c) => {
    execute()
    return c.json({ ok: true, result: 'legacy' })
  })
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => legacy.fetch(new Request(url, init)))
  await expect(runAgentInvoke({ ...target, outputFile: join(dir, 'out') })).rejects.toMatchObject({
    code: 'agent_endpoint_not_found',
  })
  expect(execute).not.toHaveBeenCalled()
})

it.each(['gateway', 'malformed', 'bom', 'deep', 'deep-error', 'utf8'])(
  'marks %s after POST as uncertain without saving or retrying',
  async (kind) => {
    const result = JSON.stringify({ ok: true, result: 'test' })
    const text =
      kind === 'malformed'
        ? '{"ok":true}'
        : kind === 'deep'
          ? '{"ok":true,"result":' + '['.repeat(3200) + '0' + ']'.repeat(3200) + '}'
          : result
    const payload =
      kind === 'bom' ? '\ufeff' + text : kind === 'utf8' ? new Uint8Array([255]) : text
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(discovery())
      .mockResolvedValueOnce(
        kind === 'gateway'
          ? new Response(null, { status: 502 })
          : kind === 'deep-error'
            ? new Response('{"detail":{"x":' + '['.repeat(160) + '0' + ']'.repeat(160) + '}}', { status: 500 })
            : new Response(payload, { headers: { 'x-deepspace-sha256': sha256(text) } }),
      )
    vi.stubGlobal('fetch', fetch)
    await expect(runAgentInvoke({ ...target, outputFile: join(dir, 'out') })).rejects.toMatchObject(
      { extra: { execution: 'unknown' }, message: expect.stringContaining('Verify saved state') },
    )
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(readdirSync(dir)).toEqual([])
  },
)

it('refuses a string whose invalid surrogate would be lost in raw UTF-8', async () => {
  const { execute } = fixture()
  execute.mockResolvedValueOnce({ source: '\ud800' })
  await expect(
    runAgentInvoke({
      ...target,
      input: '{"source":"test"}',
      outputFile: join(dir, 'out'),
      outputField: 'source',
    }),
  ).rejects.toMatchObject({ code: 'agent_output_failed', extra: { toolRan: true } })
  expect(readdirSync(dir)).toEqual([])
})

it('refuses a legacy app without sending any part or invoking a tool', async () => {
  const fetch = vi.fn(async () =>
    Response.json({ ok: true, app: { id: 'demo', name: 'name' }, tools: [] }),
  )
  vi.stubGlobal('fetch', fetch)
  const path = join(dir, 'page')
  writeFileSync(path, 'x'.repeat(AGENT_HTTP_LIMITS.requestBytes))
  await expect(runAgentInvoke({ ...target, textFile: 'source=' + path })).rejects.toMatchObject({
    code: 'agent_files_unavailable',
  })
  expect(fetch).toHaveBeenCalledOnce()
})

it('does not save a tampered result or clobber existing files before or after execution', async () => {
  const { controls, execute } = fixture()
  const outputFile = join(dir, 'result')
  const args = { ...target, outputFile, input: '{"source":"test"}' }
  controls.corrupt = true
  await expect(runAgentInvoke(args)).rejects.toMatchObject({ code: 'agent_output_mismatch' })
  expect(existsSync(outputFile)).toBe(false)
  controls.corrupt = false
  execute.mockImplementationOnce(async () => {
    writeFileSync(outputFile, 'concurrent')
    return { data: { source: 'new' } }
  })
  await expect(runAgentInvoke(args)).rejects.toMatchObject({
    code: 'agent_output_failed',
    extra: { toolRan: true },
  })
  await expect(runAgentInvoke(args)).rejects.toMatchObject({ code: 'output_exists' })
  expect(readFileSync(outputFile, 'utf8')).toBe('concurrent')
  expect(execute).toHaveBeenCalledTimes(2)
})

it.each(['.', '..'])('rejects the dot segment %s before any file invocation', async (tool) => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  await expect(runAgentInvoke({ ...target, tool, outputFile: join(dir, 'out') }))
    .rejects.toMatchObject({ code: 'invalid_agent_tool' })
  expect(auth.mintAgentToken).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('rejects bad local inputs before obtaining a credential', async () => {
  const file = join(dir, 'bad')
  writeFileSync(file, Buffer.from([0xff]))
  for (const params of [
    { textFile: 'source=' + file },
    { textFile: 'source=-', inputFile: '-' },
    { textFile: '__proto__=' + file },
    { outputField: 'data.source' },
    { textFile: 'source=' + file, input: '{"source":"other"}' },
  ])
    await expect(runAgentInvoke({ ...target, ...params })).rejects.toHaveProperty('code')
  expect(auth.mintAgentToken).not.toHaveBeenCalled()
})

it('counts serialized bytes at both limits, including UTF-8 and the success envelope', async () => {
  const { execute, methods } = fixture()
  const inputFile = join(dir, 'input')
  const outputFile = join(dir, 'output')
  for (const [limits, file] of [
    [AGENT_HTTP_LIMITS, false],
    [AGENT_FILE_LIMITS, true],
  ] as const) {
    methods.length = 0
    const source =
      '🌱' + 'x'.repeat(limits.requestBytes - Buffer.byteLength('{"input":{"source":"🌱"}}'))
    writeFileSync(inputFile, JSON.stringify({ source }))
    const text = 'x'.repeat(limits.resultBytes - 2)
    execute.mockResolvedValueOnce(text)
    const opts = { ...target, inputFile, ...(file && { outputFile }) }
    const result = await runAgentInvoke(opts)
    expect(execute.mock.calls.at(-1)?.[0]).toEqual({ source })
    if (file) {
      expect(methods.filter((method) => method === 'PUT')).toHaveLength(8)
      expect(readFileSync(outputFile, 'utf8')).toBe(JSON.stringify(text))
      expect(result.data).toMatchObject({ bytes: limits.resultBytes })
      rmSync(outputFile)
    } else {
      expect(methods).toEqual(['POST'])
      expect(result.data?.result).toBe(text)
    }
    execute.mockResolvedValueOnce(text + 'x')
    await expect(
      runAgentInvoke({ ...target, input: '{"source":"test"}', ...(file && { outputFile }) }),
    ).rejects.toMatchObject({
      code: 'tool_result_too_large',
      extra: { toolRan: true },
      message: expect.not.stringContaining('may have run'),
    })
    expect(existsSync(outputFile)).toBe(false)
  }
  methods.length = 0
  writeFileSync(
    inputFile,
    JSON.stringify({ source: 'x'.repeat(AGENT_FILE_LIMITS.requestBytes - 22) }),
  )
  await expect(runAgentInvoke({ ...target, inputFile })).rejects.toMatchObject({
    code: 'input_too_large',
  })
  expect(methods).toEqual([])
})

it('never saves a trimmed page or a response containing the credential', async () => {
  const { execute } = fixture()
  const outputFile = join(dir, 'export')
  const call = () => runAgentInvoke({ ...target, input: '{"source":"test"}', outputFile })
  execute.mockResolvedValueOnce({
    data: { records: ['ok', 'x'.repeat(AGENT_FILE_LIMITS.resultBytes)] },
  })
  await expect(call()).rejects.toMatchObject({ code: 'tool_result_too_large' })
  execute.mockResolvedValueOnce({ token: 'synthetic-bearer' })
  await expect(call()).rejects.toMatchObject({ code: 'agent_output_failed' })
  expect(existsSync(outputFile)).toBe(false)
})

it('rejects bad schema after staging and reports a storage outage before execution', async () => {
  const { methods, execute, data, env } = fixture()
  const inputFile = join(dir, 'input')
  writeFileSync(inputFile, JSON.stringify({ wrong: 'x'.repeat(AGENT_HTTP_LIMITS.requestBytes) }))
  await expect(runAgentInvoke({ ...target, inputFile })).rejects.toMatchObject({
    code: 'invalid_tool_input',
  })
  expect(methods.at(-1)).toBe('POST')
  expect(data.size).toBe(0)
  expect(auth.mintAgentToken).toHaveBeenCalledOnce()
  vi.spyOn(env.RECORD_ROOMS, 'get').mockImplementation(() => {
    throw new Error('private')
  })
  await expect(runAgentInvoke({ ...target, inputFile })).rejects.toMatchObject({
    code: 'upload_unavailable',
    extra: { toolRan: false },
    message: expect.not.stringContaining('private'),
  })
  expect(execute).not.toHaveBeenCalled()
})

it('stops on a malformed or out-of-range upload acknowledgement', async () => {
  for (const offset of [0, -1, chunkBytes + 1, chunkBytes * 4, 'unknown']) {
    const send = vi.fn(async () => ({ ok: true, offset }))
    await expect(stageAgentInput('x'.repeat(chunkBytes * 3), send)).rejects.toMatchObject({
      code: 'invalid_upload_offset',
    })
    expect(send).toHaveBeenCalledOnce()
  }
})
