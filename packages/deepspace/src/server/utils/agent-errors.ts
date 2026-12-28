import type { DeepSpaceAgentProfileId } from '../../shared/ai-models'

export interface DeepSpaceAgentDiagnosticContext {
  profile?: DeepSpaceAgentProfileId
  provider?: string
  modelId?: string
}

/** At most this many entries: the context line plus the error chain. */
const MAX_ERROR_DETAILS = 8

// Provider SDKs wrap the original failure under different keys. Bound both
// traversal and queue growth, including cycles and wide aggregate failures.
function* errorChain(error: unknown): Generator<unknown> {
  const pending = new Set([error])
  for (const current of pending) {
    if (current == null) continue
    yield current
    if (typeof current !== 'object' || pending.size >= MAX_ERROR_DETAILS) continue
    const { lastError, cause, errors } = current as Record<string, unknown>
    const nested = Array.isArray(errors) ? errors.slice(0, MAX_ERROR_DETAILS) : []
    for (const child of [lastError, cause, ...nested]) {
      if (pending.size >= MAX_ERROR_DETAILS) break
      if (child != null) pending.add(child)
    }
  }
}

/**
 * The chat stream can already be HTTP 200 when a provider refuses a request.
 * A 402 can come from a platform reservation or the upstream provider.
 * Never return provider diagnostics or credit balances to the browser.
 */
export function deepSpaceAgentErrorMessage(error: unknown, profile: DeepSpaceAgentProfileId = 'application'): string {
  for (const current of errorChain(error)) {
    if (current && typeof current === 'object' && 'statusCode' in current && current.statusCode === 402) {
      return 'The AI request was declined for billing reasons (HTTP 402). Check AI credits and provider access.'
    }
  }
  if (profile === 'documentation') return 'The documentation assistant could not complete this response.'
  return 'The assistant could not complete this response.'
}

/** Preserve safe structured provider diagnostics in bounded Worker logs. */
export function deepSpaceAgentErrorSummary(
  error: unknown,
  context: DeepSpaceAgentDiagnosticContext = {},
): string {
  const details = [contextSummary(context)].filter((part) => part !== '')
  for (const current of errorChain(error)) {
    if (details.length >= MAX_ERROR_DETAILS) break
    details.push(describeError(current))
  }
  return details.join(' <- ') || 'Unknown error'
}

function contextSummary({ profile, provider, modelId }: DeepSpaceAgentDiagnosticContext): string {
  return [
    profile ? `profile=${profile}` : undefined,
    provider ? `provider=${safeLogToken(provider)}` : undefined,
    modelId ? `model=${safeLogToken(modelId)}` : undefined,
  ]
    .filter(Boolean)
    .join(' ')
}

function describeError(current: unknown): string {
  if (typeof current !== 'object' || current === null) return typeof current
  const record = current as Record<string, unknown>
  const name =
    typeof record.name === 'string' ? record.name : current instanceof Error ? current.name : undefined
  const parts = [
    name === undefined ? undefined : `name=${safeLogToken(name)}`,
    typeof record.statusCode === 'number' ? `status=${record.statusCode}` : undefined,
    typeof record.code === 'string' ? `code=${safeLogToken(record.code)}` : undefined,
    typeof record.requestId === 'string' ? `requestId=${safeLogToken(record.requestId)}` : undefined,
    ...safeProviderResponseMetadata(record.responseBody),
  ].filter(Boolean)
  return parts.join(' ') || 'Unknown error'
}

function safeProviderResponseMetadata(responseBody: unknown): string[] {
  if (typeof responseBody !== 'string' || responseBody.length > 65_536) return []
  try {
    const parsed = JSON.parse(responseBody) as Record<string, unknown>
    const error =
      parsed.error && typeof parsed.error === 'object'
        ? (parsed.error as Record<string, unknown>)
        : undefined
    const code =
      typeof error?.code === 'string'
        ? error.code
        : typeof error?.type === 'string'
          ? error.type
          : undefined
    const requestId = typeof parsed.request_id === 'string' ? parsed.request_id : undefined
    const message = typeof error?.message === 'string' ? error.message : ''
    return [
      code ? `upstreamCode=${safeLogToken(code)}` : undefined,
      requestId ? `upstreamRequestId=${safeLogToken(requestId)}` : undefined,
      providerHint(code, message),
    ].filter((part): part is string => Boolean(part))
  } catch {
    return []
  }
}

/**
 * Providers answer region and policy blocks with codes that read like auth
 * failures (`forbidden`, `permission_error`). Name the usual cause so a
 * developer checks where the request came from before rotating keys.
 */
function providerHint(code: string | undefined, message: string): string | undefined {
  const text = `${code ?? ''} ${message}`.toLowerCase()
  // The providers' own wording for a location block, not any mention of a
  // "region" (a model or bucket region in an unrelated error).
  if (/unsupported_country|unsupported_region|country, region,? or territory|not (available|supported) in your (country|region|location)/.test(text)) {
    return 'hint=provider_region_blocked (the provider refuses the region the request reached Cloudflare from; callers there see the same, deployed or not)'
  }
  if (code === 'forbidden' || code === 'permission_error' || code === 'permission_denied') {
    return 'hint=provider_refused (often a region or account policy block rather than a bad key; compare with a call from another region)'
  }
  return undefined
}

function safeLogToken(value: string): string {
  return value.slice(0, 120).replace(/[^a-zA-Z0-9._:/-]/g, '_')
}
