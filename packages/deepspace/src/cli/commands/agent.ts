/**
 * Stateless access to an app's locally-declared agent tools.
 *
 * This deliberately has no saved connection configuration: an app label maps
 * to its canonical DeepSpace origin and every call authenticates as the CLI's
 * current user.  Resolving the target happens before reading credentials, so
 * a typo or hostile URL can never receive a bearer token.
 */

import {
  resolveAgentInput, serializeAgentInput, stageAgentInput, withAgentOutput, sha256,
} from '../lib/agent-files'
import { defineCommand } from 'citty'
import { mintAgentToken, loginAction } from '../auth'
import {
  appDomainForEnv,
  DEEPSPACE_ENV,
  platformDomainForEnv,
  type DeepSpaceEnvironment,
} from '../env'
import { defineDeepspaceCommand, oneSpelling, Refusal, type CommandResult } from '../lib/command'
import { APP_NAME_RULES } from '../../server/rooms/app-name'
import { normalizeAgentTargetOrigin } from '../../server/agent-target'
import { BodyTooLargeError, readBoundedBodyText } from '../../shared/bounded-body'
import {
  type AgentToolDiscovery,
  AGENT_HTTP_LIMITS, AGENT_FILE_LIMITS, AGENT_FILE_RESPONSE_BYTES,
  AGENT_TOOL_RESPONSE_BODY_CAP,
} from '../../shared/agent-tool-protocol'

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const MAX_INPUT_BYTES = AGENT_HTTP_LIMITS.requestBytes
const MAX_RESPONSE_BYTES = AGENT_TOOL_RESPONSE_BODY_CAP

export interface AgentApp {
  id: string
  name: string
}

export interface AgentTool {
  name: string
  description: string
  inputSchema: unknown
  outputSchema?: unknown
}

interface ToolsResponse extends Partial<AgentToolDiscovery> {
  ok: true
  app: AgentApp
  tools: AgentTool[]
}

interface InvokeResponse {
  ok: true
  result: unknown
}

export interface AgentTarget {
  url: string
}

function badApp(message: string): never {
  throw new Refusal(message, 'invalid_agent_app')
}

/** Keep URL labels aligned with the deploy-time canonical app-name rules. */
function isCanonicalAppLabel(value: string): boolean {
  return (
    value.length >= APP_NAME_RULES.minLength &&
    value.length <= APP_NAME_RULES.maxLength &&
    APP_NAME_RULES.pattern.test(value)
  )
}

/** Resolve only canonical app origins (or loopback for local development). */
export function resolveAgentTarget(
  app: string,
  plane: DeepSpaceEnvironment = DEEPSPACE_ENV,
): AgentTarget {
  if (typeof app !== 'string' || !app)
    badApp('App must be a canonical app name or canonical app URL.')
  const appDomain = appDomainForEnv(plane)
  const platformDomain = platformDomainForEnv(plane)
  if (!appDomain || !platformDomain) badApp('The selected DeepSpace environment is invalid.')

  // 'localhost' is a valid app label, so a bare `localhost` would silently
  // resolve to the PUBLIC origin localhost.<appDomain> and receive a minted
  // credential. Local development must name its loopback URL explicitly.
  if (app.toLowerCase() === 'localhost') {
    badApp("Pass an explicit loopback URL for local development (e.g. 'http://localhost:8787').")
  }

  if (isCanonicalAppLabel(app)) {
    return { url: `https://${app}.${appDomain}` }
  }

  const url = normalizeAgentTargetOrigin(app, {
    appDomain,
    platformDomain,
    allowLoopback: true,
  })
  if (!url) {
    badApp(
      'App URL must be an exact canonical app origin (or a root loopback URL for local development).',
    )
  }
  return { url }
}

export function parseAgentTimeout(raw: unknown): number {
  if (raw == null) return DEFAULT_TIMEOUT_MS
  const value = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isInteger(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    throw new Refusal(
      `Invalid --timeout '${String(raw)}'. Must be a positive integer up to ${MAX_TIMEOUT_MS} milliseconds.`,
      'invalid_timeout',
    )
  }
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validApp(value: unknown): value is AgentApp {
  return isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string'
}

function validTool(value: unknown): value is AgentTool {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    Object.prototype.hasOwnProperty.call(value, 'inputSchema')
  )
}

function parseToolsResponse(value: unknown): ToolsResponse {
  if (
    !isRecord(value) ||
    value.ok !== true ||
    !validApp(value.app) ||
    !Array.isArray(value.tools)
  ) {
    throw new Refusal('The app returned an unexpected tools response.', 'invalid_agent_response')
  }
  if (!value.tools.every(validTool)) {
    throw new Refusal('The app returned an invalid tool definition.', 'invalid_agent_response')
  }
  // Legacy Workers have no discovery metadata. Only project known fields
  // from a remote app, and never invent a capability it did not report.
  const response: ToolsResponse = { ok: true, app: value.app, tools: value.tools }
  const { limits, transports, files } = value
  const validBytes = (n: unknown): n is number =>
    typeof n === 'number' && Number.isSafeInteger(n) && n > 0
  if (isRecord(limits) && validBytes(limits.requestBytes) && validBytes(limits.resultBytes)) {
    response.limits = { requestBytes: limits.requestBytes, resultBytes: limits.resultBytes }
  }
  if (isRecord(files) && validBytes(files.requestBytes) && validBytes(files.resultBytes) &&
      validBytes(files.chunkBytes) && validBytes(files.retentionSeconds)) {
    response.files = {
      requestBytes: files.requestBytes, resultBytes: files.resultBytes,
      chunkBytes: files.chunkBytes, retentionSeconds: files.retentionSeconds,
    }
  }
  if (isRecord(transports) && transports.http === true && transports.mcp === true) {
    response.transports = {
      http: true,
      mcp: true,
      ...(typeof transports.browser === 'boolean' ? { browser: transports.browser } : {}),
      ...(typeof transports.inApp === 'boolean' ? { inApp: transports.inApp } : {}),
    }
  }
  return response
}

function parseInvokeResponse(value: unknown): InvokeResponse {
  if (
    !isRecord(value) ||
    value.ok !== true ||
    !Object.prototype.hasOwnProperty.call(value, 'result')
  ) {
    throw new Refusal('The app returned an unexpected tool response.', 'invalid_agent_response')
  }
  return { ok: true, result: value.result }
}

function safeServerCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : undefined
}

function redact(value: string, tokens: string[]): string {
  return tokens.reduce(
    (text, token) => (token ? text.split(token).join('[redacted]') : text),
    value,
  )
}

/** An app controls its response, so do not let a diagnostic echo our JWT. */
function redactValue(value: unknown, tokens: string[], depth = 0): unknown {
  if (depth > 128)
    throw new Refusal('The app returned an excessively nested response.', 'invalid_agent_response')
  if (typeof value === 'string') return redact(value, tokens)
  if (Array.isArray(value)) return value.map((item) => redactValue(item, tokens, depth + 1))
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [redact(key, tokens), redactValue(item, tokens, depth + 1)]),
    )
  }
  return value
}

async function readResponseText(response: Response, maxBytes: number, strict: boolean): Promise<string> {
  try {
    return await readBoundedBodyText(response, maxBytes, strict ? { fatal: true, ignoreBOM: true } : undefined)
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      throw new Refusal(
        `App response exceeds the ${maxBytes}-byte limit.`,
        'response_too_large',
      )
    }
    throw error
  }
}

async function requestJson(
  url: string,
  init: RequestInit,
  token: string,
  timeout: number,
  fileOutput = false,
): Promise<{ status: number; body: unknown; text: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    let response: Response
    try {
      response = await fetch(url, {
        ...init,
        headers: { ...init.headers, authorization: `Bearer ${token}` },
        redirect: 'manual',
        signal: controller.signal,
      })
    } catch (error) {
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw new Refusal(`Request timed out after ${timeout}ms.`, 'agent_timeout')
      }
      throw new Refusal('Could not reach the app agent endpoint.', 'agent_network_error')
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined)
      throw new Refusal(
        'App agent endpoint redirected; refusing to forward credentials.',
        'agent_redirect_refused',
      )
    }
    let text: string
    try {
      const verify = fileOutput && response.ok
      text = await readResponseText(response, verify ? AGENT_FILE_RESPONSE_BYTES : MAX_RESPONSE_BYTES, verify)
      if (fileOutput && response.ok && response.headers.get('x-deepspace-sha256') !== sha256(text))
        throw new Refusal('The response failed integrity verification.', 'agent_output_mismatch')
    } catch (error) {
      if (error instanceof Refusal) throw error
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw new Refusal(`Request timed out after ${timeout}ms.`, 'agent_timeout')
      }
      throw new Refusal('Could not read the app agent response.', 'agent_network_error')
    }
    let body: unknown = null
    if (text) {
      try {
        body = JSON.parse(text)
      } catch {
        // A non-JSON error still receives a stable HTTP refusal below; a
        // non-JSON success cannot be trusted as an agent result.
        if (response.ok)
          throw new Refusal('The app returned a non-JSON response.', 'invalid_agent_response')
      }
    }
    return { status: response.status, body, text }
  } finally {
    clearTimeout(timer)
  }
}

/** Human-line rendering of an app's refusal `detail`. The `error` slug and the
 *  prose fields read bare; every other field as `key: json` so a bare value
 *  like `unknown` keeps its meaning. Bounded like `message` is, with the cut
 *  marked so a truncated recovery instruction never reads as complete. */
const MAX_DETAIL_TEXT = 2_000
const DETAIL_PROSE_KEYS = new Set(['error', 'detail', 'guidance', 'message'])
function describeDetail(detail: Record<string, unknown>): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(detail)) {
    if (value === undefined || value === null || value === '') continue
    const prose = typeof value === 'string' && DETAIL_PROSE_KEYS.has(key)
    parts.push(prose ? value : `${key}: ${JSON.stringify(value)}`)
  }
  const text = parts.join(' ')
  return text.length > MAX_DETAIL_TEXT ? `${text.slice(0, MAX_DETAIL_TEXT)}…` : text
}

/**
 * The app's refusal text, redacted, and its structured reason. An app's
 * structured refusal reason (the admin console attaches one to any refused
 * call — which of two 409s this is, or a 503's retry guidance) travels with
 * the refusal, redacted like any app-controlled value. It goes into the human
 * line as well as the `--json` envelope: agents read text, and every fact the
 * envelope carries must appear in the sentence too (docs/platform/cli-contract.md).
 */
function serverRefusalText(
  server: Record<string, unknown> | undefined,
  tokens: string[],
): { message: string; detail: { extra?: { detail: Record<string, unknown> } } } {
  const baseMessage =
    typeof server?.error === 'string' ? redact(server.error, tokens).slice(0, 500) : ''
  const redactedDetail = isRecord(server?.detail) ? redactValue(server.detail, tokens) : undefined
  if (!isRecord(redactedDetail)) return { message: baseMessage, detail: {} }
  const detailText = describeDetail(redactedDetail)
  return {
    message: detailText ? `${baseMessage} ${detailText}`.trim() : baseMessage,
    detail: { extra: { detail: redactedDetail } },
  }
}

function httpRefusal(response: { status: number; body: unknown }, tokens: string[]): Refusal {
  const server = isRecord(response.body) ? response.body : undefined
  const code = safeServerCode(server?.code)
  const { message, detail } = serverRefusalText(server, tokens)
  if (response.status === 403) {
    return new Refusal(
      message || 'You are not allowed to use this app agent.',
      code ?? 'agent_forbidden',
      detail,
    )
  }
  if (response.status === 404 && !server) {
    // Two states land here and the transport cannot tell them apart: the app
    // name resolves to nothing at all, or the app exists but never deployed
    // `registerAgent`. Name both and the check for each (2026-08-28
    // agent-tools AX F4: the old sentence asserted an endpoint fact about an
    // app that did not exist).
    return new Refusal(
      'No agent endpoint answered for this app. Either the app name/id is wrong ' +
        '(`deepspace app list` shows yours), or the app does not register assistant tools — ' +
        'check the existing registerAgent call in worker.ts and its local option before adding routes.',
      'agent_endpoint_not_found',
    )
  }
  return new Refusal(
    message || `App agent request failed (${response.status}).`,
    code ?? (response.status === 404 ? 'agent_endpoint_not_found' : 'agent_request_failed'),
    detail,
  )
}

function uncertainExecution(error: unknown): never {
  const refusal = error instanceof Refusal
    ? error : new Refusal('Invalid tool response.', 'invalid_agent_response')
  throw new Refusal(
    refusal.message + ' The tool may have run. Verify saved state before retrying.',
    refusal.code, { extra: { ...refusal.extra, execution: 'unknown' } },
  )
}

async function callAgent(
  target: AgentTarget,
  path: string,
  init: RequestInit,
  timeout: number,
  fileOutput = false,
): Promise<unknown> {
  let token = await mintAgentToken(target.url)
  const tokens = [token]
  const deadline = Date.now() + timeout
  const send = async (endpoint: string, request: RequestInit, file = false): Promise<unknown> => {
    const remaining = deadline - Date.now()
    if (remaining <= 0)
      throw new Refusal('Request timed out before invocation. No tool ran.', 'agent_timeout')
    const response = await requestJson(target.url + endpoint, request, token, remaining, file)
      .catch((error) => {
        if (request.method !== 'POST' || !(error instanceof Refusal)) throw error
        uncertainExecution(error)
      })
    // Only discovery can remint and retry a 401. Keep the same identity
    // through upload and execution even if the CLI session changes.
    if (request.method === 'GET' && response.status === 401) {
      if (init.method !== 'GET')
        throw new Refusal('File discovery was rejected. Verify the signed-in account before retrying. No tool ran.', 'not_authenticated', { extra: { toolRan: false } })
      if (tokens.length === 1) {
        token = await mintAgentToken(target.url)
        tokens.push(token)
        return send(endpoint, request)
      }
      throw new Refusal(
        'Authentication was rejected. Run `deepspace auth login` and try again.',
        'not_authenticated', { action: loginAction() },
      )
    }
    if (response.status < 200 || response.status >= 300) {
      let refusal: Refusal
      try {
        refusal = httpRefusal(response, tokens)
      } catch (error) {
        if (request.method === 'POST') uncertainExecution(error)
        throw error
      }
      if (request.method === 'POST' && refusal.code === 'tool_result_too_large') {
        throw new Refusal(refusal.message, refusal.code, { extra: { ...refusal.extra, toolRan: true } })
      }
      if (request.method === 'POST' && response.status >= 500 &&
          !['upload_unavailable', 'access_check_unavailable', 'tool_configuration_error'].includes(refusal.code))
        uncertainExecution(refusal)
      throw refusal
    }
    return response.body
  }

  const discover = () => send('/_deepspace/agent/tools', { method: 'GET' })
  if (init.method === 'GET') return redactValue(await discover(), tokens)
  const body = typeof init.body === 'string' ? init.body : ''
  const staged = Buffer.byteLength(body) > MAX_INPUT_BYTES
  if (staged || fileOutput) {
    const { files } = parseToolsResponse(await discover())
    if (!files || (staged && (files.chunkBytes !== AGENT_FILE_LIMITS.chunkBytes ||
        files.requestBytes < Buffer.byteLength(body)))) {
      throw new Refusal('This Worker does not advertise compatible file transfers. Upgrade and redeploy the app or use private app files. No tool ran.', 'agent_files_unavailable')
    }
    const headers = init.headers
    if (staged) {
      const complete = await stageAgentInput(body, (part) => send(path, part)).catch((error) => {
        if (!(error instanceof Refusal)) throw error
        throw new Refusal(
          error.message + ' No tool ran. Repeat the same command and input to resume after fixing the cause.',
          error.code, { extra: { ...error.extra, toolRan: false } },
        )
      })
      init = { method: 'POST', headers: { ...headers, ...complete } }
    }
  }
  const result = await send(fileOutput ? path + '/file' : path, init, fileOutput)
  let safe: InvokeResponse
  try {
    safe = parseInvokeResponse(redactValue(result, tokens))
  } catch (error) {
    uncertainExecution(error)
  }
  if (fileOutput && JSON.stringify(safe.result) !== JSON.stringify((result as InvokeResponse).result))
    throw new Refusal('The tool ran but the result contained a credential and was not saved. Verify the write before retrying.', 'agent_output_failed', { actionRequired: true, extra: { toolRan: true } })
  return safe
}

export async function runAgentTools(args: { app: string; json?: boolean }): Promise<CommandResult> {
  const target = resolveAgentTarget(args.app)
  const body = parseToolsResponse(
    await callAgent(target, '/_deepspace/agent/tools', { method: 'GET' }, DEFAULT_TIMEOUT_MS),
  )
  if (!args.json) {
    console.log(`App: ${body.app.name} (${body.app.id}, ${target.url})`)
    console.log(`CLI limits: ${MAX_INPUT_BYTES} bytes per request, ${MAX_RESPONSE_BYTES} bytes per HTTP response.`)
    if (body.files) {
      console.log(`Worker files: ${body.files.requestBytes} bytes per request, ${body.files.resultBytes} per result, ${body.files.chunkBytes}-byte parts, ${body.files.retentionSeconds}s idle expiry.`)
    }
    if (body.transports) {
      console.log(
        'Transports: ' +
          Object.entries(body.transports)
            .map(([name, enabled]) => `${name} ${enabled ? 'on' : 'off'}`)
            .join(', '),
      )
    }
    if (body.limits) {
      console.log(
        `Worker UTF-8 JSON limits: ${body.limits.requestBytes} bytes per complete request, ${body.limits.resultBytes} bytes per result.`,
      )
    }
    if (body.tools.length === 0) console.log('Tools: none')
    else {
      console.log('Tools:')
      for (const tool of body.tools) {
        console.log(`- ${tool.name}: ${tool.description}`)
        console.log(`  Input: ${JSON.stringify(tool.inputSchema)}`)
        if (tool.outputSchema !== undefined) {
          console.log(`  Output: ${JSON.stringify(tool.outputSchema)}`)
        }
      }
    }
  }
  return {
    data: {
      app: body.app,
      url: target.url,
      tools: body.tools,
      cliLimits: { requestBytes: MAX_INPUT_BYTES, responseBytes: MAX_RESPONSE_BYTES },
      ...(body.limits && { limits: body.limits }),
      ...(body.files && { files: body.files }),
      ...(body.transports && { transports: body.transports }),
    },
  }
}

export async function runAgentInvoke(args: {
  app: string
  tool: string
  input?: string
  inputFile?: string
  textFile?: string
  outputFile?: string
  outputField?: string
  timeout?: unknown
  json?: boolean
}): Promise<CommandResult> {
  const target = resolveAgentTarget(args.app)
  const tool = args.tool
  // URL normalisation would collapse a dot segment and could turn a file
  // export into an ordinary invocation of a different tool.
  if (typeof tool !== 'string' || !tool || tool === '.' || tool === '..')
    throw new Refusal('A valid tool name is required.', 'invalid_agent_tool')
  const input = await resolveAgentInput(args)
  if (args.outputField !== undefined && args.outputFile === undefined)
    throw new Refusal('--output-field requires --output-file.', 'invalid_output_file')
  const requestBody = serializeAgentInput(input, args.inputFile != null || args.textFile != null)
  const timeout = parseAgentTimeout(args.timeout)
  const invoke = async () => parseInvokeResponse(await callAgent(
    target,
    `/_deepspace/agent/tools/${encodeURIComponent(tool)}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: requestBody },
    timeout,
    args.outputFile !== undefined,
  ))
  if (args.outputFile !== undefined) {
    return withAgentOutput(args.outputFile, args.outputField, async (save) => {
      const saved = await save((await invoke()).result)
      if (!args.json) {
        console.log(`App: ${args.app} (${target.url})`)
        console.log(`Tool: ${tool}`)
        console.log(`Saved ${saved.bytes} bytes to ${saved.outputFile} (SHA-256 ${saved.sha256}).`)
      }
      return { data: { app: args.app, url: target.url, tool, ...saved } }
    })
  }
  const body = await invoke()
  if (!args.json) {
    console.log(`App: ${args.app} (${target.url})`)
    console.log(`Tool: ${tool}`)
    console.log('Result:')
    console.log(JSON.stringify(body.result, null, 2))
  }
  return { data: { app: args.app, url: target.url, tool, result: body.result } }
}

const tools = defineDeepspaceCommand({
  meta: { name: 'tools', description: 'List the agent tools exposed by an app' },
  args: {
    app: { type: 'positional', description: 'Canonical app name or URL', required: true },
  },
  async run({ args }) {
    return runAgentTools({ app: args.app as string, json: args.json })
  },
})

const invoke = defineDeepspaceCommand({
  meta: { name: 'invoke', description: 'Invoke an agent tool exposed by an app' },
  args: {
    app: { type: 'positional', description: 'Canonical app name or URL', required: true },
    tool: { type: 'positional', description: 'Tool name', required: true },
    input: { type: 'string', alias: 'd', description: 'Inline JSON tool input' },
    'input-file': { type: 'string', alias: 'f', description: 'JSON input file (use - for stdin)' },
    'text-file': { type: 'string', description: 'Read UTF-8 into one tool input field (FIELD=PATH, use - for stdin)' },
    'output-file': { type: 'string', description: 'Save the verified JSON result to a new file without printing it' },
    'output-field': { type: 'string', description: 'With --output-file, save a dotted string field as raw UTF-8' },
    // `integrations invoke` spells these --body and --body-file; accept them too.
    body: { type: 'string', description: 'Same as --input' },
    'body-file': { type: 'string', description: 'Same as --input-file' },
    timeout: {
      type: 'string',
      description: `Request timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS})`,
    },
  },
  async run({ args }) {
    return runAgentInvoke({
      app: args.app as string,
      tool: args.tool as string,
      input: oneSpelling(args, 'input', 'body'),
      inputFile: oneSpelling(args, 'input-file', 'body-file'),
      textFile: args['text-file'] as string | undefined,
      outputFile: args['output-file'] as string | undefined,
      outputField: args['output-field'] as string | undefined,
      timeout: args.timeout,
      json: args.json,
    })
  },
})

export default defineCommand({
  meta: { name: 'agent', description: 'List and invoke an app’s stateless local agent tools' },
  subCommands: { tools, invoke },
})
