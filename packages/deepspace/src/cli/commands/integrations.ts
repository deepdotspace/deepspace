/**
 * deepspace integrations <subcommand>
 *
 * Namespace for working with platform integrations from the command line.
 *
 *   deepspace integrations                                  # prints help
 *   deepspace integrations list                             # list all
 *   deepspace integrations info openai/chat-completion      # schema + example
 *   deepspace integrations invoke openai/chat-completion --body '{...}'
 *
 * All calls are made as the currently logged-in user (`deepspace auth whoami`).
 * That user is billed.
 *
 * Each subcommand is defined with the command runtime (lib/command.ts): the
 * `--json` flag, the `{ ok, … }` envelope, the refusal slug, the `Next:` line,
 * and the exit code come from there. Before that, the subcommands caught their
 * own errors and `console.error`'d the message — which meant a `--json` caller
 * got PLAIN PROSE on stderr and an empty stdout.
 *
 * No `run()` is defined on the parent — that matches the convention used
 * by `test-accounts` and prevents citty from firing both the parent and
 * a matched subcommand. Bare `deepspace integrations` (no subcommand)
 * prints citty's auto-generated help.
 */

import { defineCommand } from 'citty'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as p from '@clack/prompts'
import { ensureToken, loginAction } from '../auth'
import { API_URL } from '../env'
import { ApiError, fetchIntegrationCatalog, isTransientFailure } from '../lib/api'
import { retryTransient } from '../lib/fetch-retry'
import { cliAction, defineDeepspaceCommand, oneSpelling, Refusal, type CommandResult } from '../lib/command'
import { normalizeApiError } from '../../shared/api-error'
import { readStreamText } from '../lib/stdio'

// ── Implementation (formerly _invoke-impl.ts — one consumer, one file) ──
/*
 * Implementation for `deepspace integrations list`, `info`, and `invoke`.
 *
 * The CLI invokes platform integrations as the currently logged-in user
 * (the same identity shown by `deepspace auth whoami`). That user is billed.
 *
 * This module is the single source of truth for:
 *   - listing the integration catalog
 *   - showing per-endpoint info (schema + example body)
 *   - making the actual POST call
 *
 * These helpers do not wrap themselves in the command runtime. Instead
 * every `run*` here RETURNS a {@link CommandResult}
 * and throws a {@link Refusal} — exactly what a `defineDeepspaceCommand` body
 * produces — so the command definitions can let the runtime own the envelope,
 * the slug, the `Next:` line, and the exit code.
 * Nothing in here prints an envelope or calls process.exit.
 */

const DEFAULT_TIMEOUT_MS = 120_000

interface EndpointInfo {
  endpoint: string
  /** Optional as version-skew tolerance: an older server may not send it,
   *  and the render paths guard on it. */
  description?: string
  /** Present (true) only on endpoints that answer with a requiresOAuth
   *  payload until the user connects the provider. */
  requiresOAuth?: boolean
  billing: {
    model: string
    baseCost: number | null
    paidBaseCost?: number
    currency: string
    freeTierPriceDiffers?: true
    variesWithInput?: true
  }
  inputSchema: Record<string, unknown> | null
  example: Record<string, unknown> | null
  outputSchema?: Record<string, unknown> | null
}

interface Catalog {
  integrations: Record<string, EndpointInfo[]>
  /** Retired integration → endpoint (or `*`) → the message the API answers
   *  with. Optional: older servers do not send it. */
  retired?: Record<string, Record<string, string>>
}

interface InvokeArgs {
  target: string
  body?: string
  bodyFile?: string
  json?: boolean
  timeout?: number
  yes?: boolean
}

interface InfoArgs {
  target: string
  json?: boolean
}

interface ListArgs {
  json?: boolean
}

/**
 * Parse "<integration>/<endpoint>" into its two segments.
 * Throws on malformed input.
 */
function parseTarget(target: string): { integration: string; endpoint: string } {
  if (!target || typeof target !== 'string') {
    throw new Refusal(
      "Missing target. Expected '<integration>/<endpoint>' (e.g. 'openai/chat-completion').",
      'missing_target',
      { action: cliAction('deepspace', 'integrations', 'list') },
    )
  }
  const parts = target.split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Refusal(
      `Bad target '${target}'. Expected '<integration>/<endpoint>' (e.g. 'openai/chat-completion').`,
      'bad_target',
      { action: cliAction('deepspace', 'integrations', 'list') },
    )
  }
  return { integration: parts[0], endpoint: parts[1] }
}

/**
 * Parse the `integrations invoke --timeout` value in milliseconds.
 */
function parseTimeout(raw: unknown): number | undefined {
  if (raw == null) return undefined
  const timeout = Number(raw)
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Refusal(
      `Invalid --timeout '${String(raw)}'. Must be a positive number of milliseconds.`,
      'invalid_timeout',
    )
  }
  return timeout
}

/**
 * Resolve the request body from --body, --body-file, or default to '{}'.
 * Errors if both --body and --body-file are provided, or the body isn't
 * valid JSON.
 */
async function resolveBody(opts: { body?: string; bodyFile?: string }): Promise<string> {
  if (opts.body != null && opts.bodyFile != null) {
    throw new Refusal(
      'Pass the body inline (--body or --input) or from a file (--body-file or --input-file), not both.',
      'conflicting_body_args',
    )
  }

  let raw: string
  if (opts.body != null) {
    raw = opts.body
  } else if (opts.bodyFile != null) {
    if (opts.bodyFile === '-' && process.stdin.isTTY) {
      throw new Refusal(
        'Reading the body from stdin ("-"), but stdin is a terminal — pipe JSON in, or pass --body / a file path.',
        'no_stdin',
      )
    }
    raw =
      opts.bodyFile === '-'
        ? await readStreamText(process.stdin)
        : readFileSync(opts.bodyFile, 'utf-8')
    if (opts.bodyFile === '-' && raw.trim() === '') {
      throw new Refusal(
        'Nothing arrived on stdin — check the command feeding this one, or pass --body / a file path.',
        'empty_input',
      )
    }
  } else {
    return '{}'
  }

  // Validate it parses as JSON so we fail fast with a clear message.
  try {
    JSON.parse(raw)
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'invalid JSON'
    throw new Refusal(`Body is not valid JSON: ${msg}`, 'invalid_body_json')
  }
  return raw
}

async function fetchCatalog(opts: { summary?: boolean } = {}): Promise<Catalog> {
  // `list` uses the summary view (names + billing); the full catalog with every
  // endpoint's schema is large enough to be truncated in an agent's terminal.
  // `info` omits the flag so it still gets the schema + example.
  try {
    return await fetchCatalogResilient<Catalog>({
      baseUrl: API_URL,
      summary: opts.summary,
      fetchCatalog: (baseUrl, options) => fetchIntegrationCatalog<Catalog>(baseUrl, options),
    })
  } catch (err) {
    if (err instanceof ApiError) throw new Refusal(err.message, err.code ?? 'catalog_unavailable')
    throw err
  }
}

/** Delays before the retries of a transient catalog failure. */
const CATALOG_RETRY_DELAYS_MS = [500, 2000]

/**
 * Fetch the integration catalog, riding out a flaky network.
 *
 * Discovering an integration's request shape must not depend on one network
 * call, and the catalog changes rarely. A transient failure (unreachable,
 * timeout, 408, 429, 5xx) is retried twice; if it still fails, the copy
 * cached by the last successful fetch for this platform is used, with a
 * warning naming its age. A refusal from a catalog that answered (invalid
 * shape) is not masked.
 */
export async function fetchCatalogResilient<T extends { integrations: Record<string, unknown> }>(opts: {
  baseUrl: string
  summary?: boolean
  fetchCatalog: (baseUrl: string, options: { summary?: boolean }) => Promise<T>
  cacheDir?: string
  warn?: (message: string) => void
}): Promise<T> {
  const cacheDir =
    opts.cacheDir ?? join(homedir(), '.deepspace', 'cache')
  const host = (() => {
    try {
      return new URL(opts.baseUrl).host.replace(/[^A-Za-z0-9.-]/g, '_')
    } catch {
      return 'default'
    }
  })()
  const cachePath = join(cacheDir, `integrations-${host}-${opts.summary ? 'summary' : 'full'}.json`)

  let catalog: T
  try {
    catalog = await retryTransient(
      () => opts.fetchCatalog(opts.baseUrl, { summary: opts.summary }),
      { delaysMs: CATALOG_RETRY_DELAYS_MS, shouldRetryError: isTransientFailure },
    )
  } catch (err) {
    if (!isTransientFailure(err)) throw err
    let cached: T
    let fetchedAt: string
    try {
      cached = JSON.parse(readFileSync(cachePath, 'utf8')) as T
      fetchedAt = statSync(cachePath).mtime.toISOString()
    } catch {
      throw err
    }
    ;(opts.warn ?? ((message: string) => console.warn(message)))(
      `${err.message} — showing the catalog fetched ${fetchedAt}.`,
    )
    return cached
  }
  try {
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(cachePath, JSON.stringify(catalog))
  } catch {
    // A cache is an aid, never a reason to fail the command.
  }
  return catalog
}

/** The catalog's endpoints for an integration name typed on the command line.
 *  Own keys only, so a name such as `constructor` is unknown rather than
 *  resolving through Object.prototype. */
function integrationEndpoints(catalog: Catalog, integration: string): EndpointInfo[] | undefined {
  return Object.hasOwn(catalog.integrations, integration)
    ? catalog.integrations[integration]
    : undefined
}

function findEndpoint(
  catalog: Catalog,
  integration: string,
  endpoint: string,
): EndpointInfo | null {
  const endpoints = integrationEndpoints(catalog, integration)
  if (!endpoints) return null
  return endpoints.find((e) => e.endpoint === endpoint) ?? null
}

function formatCurrency(value: number, currency: string): string {
  if (currency === 'USD') return `$${value}`
  return `${value} ${currency}`
}

/**
 * The one price sentence — list, info, and the consent prompt all say the
 * same thing. The catalog is honest about the two cases one number does not
 * cover: a metered endpoint (`baseCost: null`) is billed at the provider's
 * actual cost after the call, and an endpoint whose multipliers depend on
 * the input names its 1x reference rate without pretending it is a floor.
 */
export function priceLabel(billing: EndpointInfo['billing']): string {
  if (billing.baseCost === null) {
    const price = "metered at the provider's actual cost plus platform markup"
    return billing.freeTierPriceDiffers
      ? `${price}; free-tier pricing differs`
      : price
  }
  const tokenScale = billing.model === 'per_token' ? 1_000_000 : 1
  const unit = billing.model === 'per_token' ? 'per 1M tokens' : billingUnit(billing.model)
  const paidCost = (billing.paidBaseCost ?? billing.baseCost) * tokenScale
  const figure = `${formatCurrency(paidCost, billing.currency)} ${unit}`
  const price = billing.variesWithInput ? `base ${figure} (some inputs cost less or more)` : figure
  if (!billing.freeTierPriceDiffers) return price
  const freeFigure = `${formatCurrency(billing.baseCost * tokenScale, billing.currency)} ${unit}`
  const freePrice = billing.variesWithInput
    ? `base ${freeFigure} (some inputs cost less or more)`
    : freeFigure
  return `paid tier: ${price}; free tier: ${freePrice}`
}

/**
 * Human-readable billing unit for a pricing model. `per_token` → "per token",
 * `per_call` → "per call". Unknown/future models render their raw `per_*` shape
 * ("per foo") or pass through, so we never mislabel one mode as another (INT-1).
 */
export function billingUnit(model: string): string {
  if (model === 'per_token') return 'per token'
  if (model === 'per_call') return 'per call'
  return model.startsWith('per_') ? model.replace(/^per_/, 'per ').replace(/_/g, ' ') : model
}

/**
 * Interactive only when BOTH streams are TTYs: p.confirm reads stdin and draws
 * to stdout, so a piped stdin (`echo {} | invoke … --body-file -`) must never
 * reach the prompt — it would hang waiting for input that can't arrive. Pure so
 * the both-streams rule is testable.
 */
export function isInteractive(stdin: { isTTY?: boolean }, stdout: { isTTY?: boolean }): boolean {
  return Boolean(stdin.isTTY && stdout.isTTY)
}

/**
 * What stands between `invoke` and a PAID call (FEAT-13). `--yes` is the one
 * pre-approval; a free endpoint needs none. Otherwise a person at an
 * interactive terminal is asked (default No); every other caller — piped,
 * CI, or `--json` (an agent) — is refused with the price and told to pass
 * `--yes`, so nothing is ever billed silently. Pure for testing.
 */
export function costGate(opts: {
  json: boolean
  interactive: boolean
  /** Catalog price; `null` = metered (billed after the call) — paid until proven free. */
  baseCost: number | null
}): 'proceed' | 'confirm' | 'refuse' {
  if (opts.baseCost === 0) return 'proceed'
  return opts.interactive && !opts.json ? 'confirm' : 'refuse'
}

/**
 * The example body `info` prints. The catalog's own example when it names a
 * field; otherwise one synthesized from the input schema's `required` keys,
 * so the body an agent copies is never `{}` for an endpoint that rejects `{}`.
 * Placeholders come from the schema (`example`, `default`, first `enum`) or
 * the type (`"<string>"`, `0`, `false`, `[]`, `{}`). Null when neither the
 * catalog nor the schema says anything.
 */
export function exampleBody(info: {
  example: Record<string, unknown> | null
  inputSchema: Record<string, unknown> | null
}): Record<string, unknown> | null {
  if (info.example && Object.keys(info.example).length > 0) return info.example
  const required = info.inputSchema?.required
  const properties = info.inputSchema?.properties as Record<string, unknown> | undefined
  if (!Array.isArray(required) || required.length === 0) return info.example
  const body: Record<string, unknown> = {}
  for (const key of required) {
    if (typeof key !== 'string') continue
    const prop = (properties?.[key] ?? {}) as Record<string, unknown>
    body[key] =
      'example' in prop
        ? prop.example
        : 'default' in prop
          ? prop.default
          : Array.isArray(prop.enum) && prop.enum.length
            ? prop.enum[0]
            : (PLACEHOLDER_BY_TYPE[String(prop.type)] ?? '<value>')
  }
  return body
}

const PLACEHOLDER_BY_TYPE: Record<string, unknown> = {
  string: '<string>',
  number: 0,
  integer: 0,
  boolean: false,
  array: [],
  object: {},
}

/**
 * `deepspace integrations list`
 * Prints the catalog grouped by integration.
 */
async function runList(args: ListArgs): Promise<CommandResult> {
  const catalog = await fetchCatalog({ summary: true })
  // One order for both outputs: integrations by name, endpoints by name.
  const integrations: Catalog['integrations'] = {}
  for (const name of Object.keys(catalog.integrations).sort()) {
    integrations[name] = [...catalog.integrations[name]].sort((a, b) =>
      a.endpoint.localeCompare(b.endpoint),
    )
  }
  const names = Object.keys(integrations)

  if (!args.json) {
    if (names.length === 0) {
      console.log('No integrations available.')
    } else {
      for (const name of names) {
        console.log(name)
        const endpoints = integrations[name]
        const widest = Math.max(...endpoints.map((e) => e.endpoint.length))
        // Two lines per endpoint: key + billing + [oauth] flag, then the
        // description indented below — so the flag is never buried past the
        // terminal width by a long description.
        for (const ep of endpoints) {
          const pad = ep.endpoint.padEnd(widest)
          const oauth = ep.requiresOAuth ? ' [oauth]' : ''
          console.log(`  ${pad}  ${ep.billing.model.padEnd(12)} ${priceLabel(ep.billing)}${oauth}`)
          if (ep.description) console.log(`    ${ep.description}`)
        }
        console.log()
      }
    }
  }

  return { data: { ...catalog, integrations } as unknown as Record<string, unknown> }
}

/**
 * `deepspace integrations info <target>`
 * Prints the schema + example body for a single endpoint.
 */
/** The endpoint's catalog entry, or the one refusal `info` and `invoke` share for a name the catalog does not know. */
export function requireEndpoint(
  catalog: Catalog,
  integration: string,
  endpoint: string,
): EndpointInfo {
  const info = findEndpoint(catalog, integration, endpoint)
  if (info) return info
  // A retired integration lists each endpoint plus `*`; a retired endpoint of
  // a live integration is listed alone, so its other names fall through.
  const retired =
    catalog.retired && Object.hasOwn(catalog.retired, integration)
      ? catalog.retired[integration]
      : undefined
  const message = retired && (Object.hasOwn(retired, endpoint) ? retired[endpoint] : retired['*'])
  if (message) {
    throw new Refusal(message, 'integration_retired', {
      action: cliAction('deepspace', 'integrations', 'list'),
    })
  }
  const available = integrationEndpoints(catalog, integration)
  if (!available) {
    const names = Object.keys(catalog.integrations).sort().join(', ')
    throw new Refusal(
      `Unknown integration '${integration}'. Available: ${names}`,
      'unknown_integration',
      {
        action: cliAction('deepspace', 'integrations', 'list'),
      },
    )
  }
  const endpoints = available.map((e) => e.endpoint).join(', ')
  throw new Refusal(
    `Unknown endpoint '${endpoint}' for '${integration}'. Available: ${endpoints}`,
    'unknown_endpoint',
    { action: cliAction('deepspace', 'integrations', 'list') },
  )
}

async function runInfo(args: InfoArgs): Promise<CommandResult> {
  const { integration, endpoint } = parseTarget(args.target)
  const info = requireEndpoint(await fetchCatalog(), integration, endpoint)

  // Human and --json show the same body (see exampleBody).
  info.example = exampleBody(info)

  if (!args.json) {
    console.log(`${integration}/${endpoint}`)
    if (info.description) console.log(`  ${info.description}`)
    console.log(`  billing: ${priceLabel(info.billing)}`)
    if (info.requiresOAuth) {
      console.log(
        '  Requires OAuth: without a connected account, a call succeeds with data { requiresOAuth: true, authUrl } — open the authUrl, then retry.',
      )
    }
    console.log()
    console.log('Input schema:')
    console.log(
      info.inputSchema ? JSON.stringify(info.inputSchema, null, 2) : '  (no schema registered)',
    )
    console.log()
    console.log('Example body:')
    console.log(info.example ? JSON.stringify(info.example, null, 2) : '  (no example available)')
    if (info.outputSchema) {
      console.log()
      console.log('Output schema:')
      console.log(JSON.stringify(info.outputSchema, null, 2))
    }
  }

  return { data: info as unknown as Record<string, unknown> }
}

/**
 * `deepspace integrations invoke <target>`
 * Performs the actual integration call.
 */
export async function runInvoke(args: InvokeArgs): Promise<CommandResult> {
  const { integration, endpoint } = parseTarget(args.target)
  const body = await resolveBody({ body: args.body, bodyFile: args.bodyFile })
  const label = `${integration}/${endpoint}`

  // Declining a paid call is a success, not a refusal: nothing was billed
  // and there is nothing to retry.
  if (!args.yes && (await declinedSpend(args, integration, endpoint))) {
    return { data: { cancelled: true, integration, endpoint } }
  }

  // Uncaught on purpose: ensureToken's refusal already carries the code and
  // login action, and re-tagging would mislabel a coded `network_error`
  // transport failure as a logout.
  const jwt = await ensureToken()
  const startedAt = Date.now()
  const res = await postIntegration(
    `${API_URL}/api/integrations/${integration}/${endpoint}`,
    jwt,
    body,
    args.timeout ?? DEFAULT_TIMEOUT_MS,
  )
  const elapsed = Date.now() - startedAt
  const payload = await readPayload(res)
  if (payload.success === false || !res.ok) {
    throw invokeRefusal(`${label} (${res.status}, ${elapsed}ms)`, res.status, payload)
  }

  if (!args.json) {
    console.log(JSON.stringify('data' in payload ? payload.data : payload, null, 2))
    console.error(`\n✓ ${label} (${elapsed}ms)`)
  }
  // The server payload is the machine result, but it is NOT an envelope —
  // hand it to the runtime as `data` so it goes out as `{ ok, …payload }`
  // like every other command instead of passing through unnormalized.
  return { data: payload }
}

/**
 * FEAT-13: an invoke fires a PAID call billed to the logged-in user. Without
 * `--yes` the price is looked up first (an unknown endpoint is left to the
 * POST, which reports it); a catalog that cannot be read is a refusal from
 * fetchCatalog, never a silent spend. Interactive means BOTH streams are
 * TTYs: p.confirm reads stdin and draws to stdout, so a piped stdin (e.g.
 * `echo {} | … --body-file -`) must never reach the prompt — it would hang.
 * True when the user declined.
 */
async function declinedSpend(args: InvokeArgs, integration: string, endpoint: string): Promise<boolean> {
  const info = requireEndpoint(await fetchCatalog({ summary: true }), integration, endpoint)
  const gate = costGate({
    json: !!args.json,
    interactive: isInteractive(process.stdin, process.stdout),
    baseCost: info.billing.baseCost,
  })
  if (gate === 'proceed') return false
  const price = priceLabel(info.billing)
  if (gate === 'refuse') {
    throw new Refusal(
      `${integration}/${endpoint} is billed to your account: ${price}. Pass --yes to confirm the spend (no call was made).`,
      'cost_confirmation_required',
    )
  }
  const ok = await p.confirm({
    message: `${integration}/${endpoint} is billed to your account: ${price}. Continue?`,
    initialValue: false,
  })
  if (!p.isCancel(ok) && ok) return false
  p.cancel('Cancelled — no call made.')
  return true
}

async function postIntegration(url: string, jwt: string, body: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt}` },
      body,
      signal: controller.signal,
    })
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Refusal(`Request timed out after ${timeoutMs}ms`, 'request_timeout')
    }
    // Deliberately broader than the catalog GET's network_error: by this
    // point the call may have been billed, so every non-timeout failure —
    // transport included — keeps the one retry-with-care code.
    throw new Refusal(err instanceof Error ? err.message : 'Request failed', 'request_failed')
  } finally {
    clearTimeout(timer)
  }
}

const NOT_JSON = Symbol('not JSON')

/**
 * The response's JSON object. A refusal (non-2xx) whose JSON body is not an
 * object reads as an empty envelope, so its status still maps to a code and
 * an action (a 401 still says to log in). Non-JSON, or a 2xx whose body is
 * `null` or an array, is an invalid response.
 */
async function readPayload(res: Response): Promise<Record<string, unknown>> {
  const payload: unknown = await res.json().catch(() => NOT_JSON)
  if (typeof payload === 'object' && payload !== null && !Array.isArray(payload)) {
    return payload as Record<string, unknown>
  }
  if (payload === NOT_JSON) {
    throw new Refusal(`Request failed (${res.status}) with non-JSON response`, 'invalid_response')
  }
  if (!res.ok) return {}
  const shape = Array.isArray(payload) ? 'an array' : JSON.stringify(payload)
  throw new Refusal(
    `Request returned ${res.status} with ${shape} instead of a result object; it may still have been billed.`,
    'invalid_response',
  )
}

/**
 * The api-worker's error envelope is { error: <machine slug>, message:
 * <human>, ...details }, normalized once so the human line carries the
 * message (or a humanized slug), never the raw slug. The issue list is part
 * of the message (the human line must carry every fact --json does) and the
 * rest of the envelope rides along in `extra`. No `✗` prefix: the runtime
 * renders the failure marker, and it would read as `■ ✗ …` (and land in the
 * `--json` `error` string) if we kept ours.
 */
function invokeRefusal(head: string, status: number, payload: Record<string, unknown>): Refusal {
  const norm = normalizeApiError(status, payload)
  const issues = (norm.issues ?? []).map(
    (issue) => `  - ${issue.path?.length ? issue.path.join('.') : '(root)'}: ${issue.message}`,
  )
  // `error`/`message`/`code` would only restate what the runtime renders.
  const rest = { ...payload }
  delete rest.error
  delete rest.message
  delete rest.code
  // The server's own slug, so an agent branches on the same code the API
  // returns; else a stable generic one.
  return new Refusal([`${head}: ${norm.error}`, ...issues].join('\n'), norm.code ?? 'integration_call_failed', {
    ...(status === 401 ? { action: loginAction() } : {}),
    extra: rest,
  })
}

const list = defineDeepspaceCommand({
  meta: {
    name: 'list',
    description: 'List all available integrations',
  },
  async run({ args }) {
    return runList({ json: args.json })
  },
})

const info = defineDeepspaceCommand({
  meta: {
    name: 'info',
    description: 'Print schema + example body for an integration endpoint',
  },
  args: {
    target: {
      type: 'positional',
      description: "<integration>/<endpoint> (e.g. 'openai/chat-completion')",
      required: true,
    },
  },
  async run({ args }) {
    return runInfo({ target: args.target as string, json: args.json })
  },
})

const invoke = defineDeepspaceCommand({
  meta: {
    name: 'invoke',
    description: 'Invoke a platform integration as the logged-in user',
  },
  args: {
    target: {
      type: 'positional',
      description: "<integration>/<endpoint> (e.g. 'openai/chat-completion')",
      required: true,
    },
    body: { type: 'string', alias: 'd', description: 'Inline JSON body', required: false },
    'body-file': {
      type: 'string',
      alias: 'f',
      description: 'Read JSON body from file (use - for stdin)',
      required: false,
    },
    // `agent invoke` spells these --input and --input-file; accept them too.
    input: { type: 'string', description: 'Same as --body', required: false },
    'input-file': { type: 'string', description: 'Same as --body-file', required: false },
    timeout: {
      type: 'string',
      description: 'Request timeout in milliseconds (default: 120000)',
      required: false,
    },
    yes: {
      type: 'boolean',
      alias: 'y',
      description:
        'Confirm the spend on a paid endpoint up front. Required when not at an interactive terminal (piped, CI, --json); at a terminal it skips the prompt',
      default: false,
    },
  },
  async run({ args }) {
    return runInvoke({
      target: args.target as string,
      body: oneSpelling(args, 'body', 'input'),
      bodyFile: oneSpelling(args, 'body-file', 'input-file'),
      json: args.json,
      timeout: parseTimeout(args.timeout),
      yes: Boolean(args.yes),
    })
  },
})

export default defineCommand({
  meta: {
    name: 'integrations',
    description: 'List, inspect, and invoke platform integrations',
  },
  subCommands: {
    list,
    info,
    invoke,
  },
})
