/**
 * Integration calls from app code: the browser proxy route, server actions
 * and cron. One place decides which api-worker path a call reaches, who pays
 * for it, and how the app identifies itself, so those callers cannot drift
 * apart (a name that is safe in one and traversal in another, or a billing
 * mode read two different ways).
 */

import { lookupOwn } from '../../shared/lookup-own'
import { normalizeApiError } from '../../shared/api-error'
import type { ActionResult } from './action-types'
import { splitIntegrationEndpoint } from './integration-path'
import { apiWorkerFetch, type ApiWorkerEnv } from './proxies'

export type IntegrationBilling = 'developer' | 'user'

/** One entry of an app's `src/integrations.ts`. */
export interface AppIntegrationConfig {
  /** Who pays: the app owner (`'developer'`, the default) or the caller (`'user'`). */
  billing?: IntegrationBilling
  /** Developer billing only: signed-out visitors may call it through the browser proxy. */
  anonymous?: boolean
}

/** An app's integration config, keyed by integration name; `'*'` covers unlisted names. */
export type AppIntegrations = Record<string, AppIntegrationConfig>

export interface IntegrationCallEnv extends ApiWorkerEnv {
  APP_OWNER_JWT?: string
  APP_IDENTITY_TOKEN?: string
  DEEPSPACE_APP_ID?: string
}

/** The app's config for integration `name`: its own entry, else the `'*'` entry. */
export function integrationConfig(
  integrations: AppIntegrations,
  name: string,
): AppIntegrationConfig | undefined {
  return lookupOwn(integrations, name) ?? lookupOwn(integrations, '*')
}

/**
 * Headers for an api-worker integration call. The api-worker bills the JWT
 * subject, so developer billing sends the owner token and user billing the
 * caller's; there is no billing override. Null when the token that has to pay
 * is missing (no caller token, or no `APP_OWNER_JWT` before the first deploy).
 */
export function integrationHeaders(
  env: IntegrationCallEnv,
  billing: IntegrationBilling,
  callerJwt: string | null | undefined,
  contentType = 'application/json',
): Record<string, string> | null {
  const token = billing === 'developer' ? env.APP_OWNER_JWT : callerJwt
  if (!token) return null
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    Authorization: `Bearer ${token}`,
  }
  // Per-app integrations need the app's identity. Before the first deploy
  // there is none, and the api-worker fails closed for those.
  if (env.APP_IDENTITY_TOKEN && env.DEEPSPACE_APP_ID) {
    headers['x-app-identity-token'] = env.APP_IDENTITY_TOKEN
    headers['x-app-id'] = env.DEEPSPACE_APP_ID
  }
  return headers
}

export interface CallIntegrationOptions {
  /**
   * The app's `src/integrations.ts`, for the billing mode. Server code may
   * call integrations that aren't listed; those bill the owner unless a
   * `'*'` entry says otherwise. Omitted: always the owner (cron).
   */
  integrations?: AppIntegrations
  /** The caller's JWT, which pays for user-billed integrations. */
  callerJwt?: string | null
  /** JSON request body. */
  body?: unknown
}

/**
 * POST one integration endpoint (`'fal/run-model'`) from server code. On
 * success `data` is the integration's response body; failures (bad endpoint
 * name, missing token, HTTP or provider errors) come back as a failed
 * `ActionResult` with `code` and `status`, never as a throw.
 */
export async function callIntegration<T = unknown>(
  env: IntegrationCallEnv,
  endpoint: string,
  options: CallIntegrationOptions = {},
): Promise<ActionResult<T>> {
  const parts = splitIntegrationEndpoint(endpoint)
  if (!parts) {
    return {
      success: false,
      code: 'invalid_integration_endpoint',
      error: `Integration endpoint ${JSON.stringify(endpoint)} must be "<integration>/<endpoint>" with plain identifiers.`,
    }
  }
  const billing = options.integrations
    ? (integrationConfig(options.integrations, parts.name)?.billing ?? 'developer')
    : 'developer'
  const headers = integrationHeaders(env, billing, options.callerJwt)
  if (!headers) {
    return billing === 'developer'
      ? {
          success: false,
          code: 'owner_token_missing',
          error:
            `${endpoint} bills the app owner, but env.APP_OWNER_JWT is not set. Deployed apps receive it ` +
            'automatically; in dev, `deepspace dev start` writes it into .dev.vars.',
        }
      : {
          success: false,
          code: 'caller_token_required',
          error:
            `"${parts.name}" is billed to the calling user, and there is no caller token (callerJwt): ` +
            "call it from the member's own request, or bill it to the owner.",
        }
  }
  const res = await apiWorkerFetch(env, parts.path, {
    method: 'POST',
    headers,
    body: JSON.stringify(options.body ?? {}),
  })
  // Text first: a gateway error page is not JSON, and its text is the detail.
  const text = await res.text()
  let payload: unknown = {}
  try {
    payload = text ? JSON.parse(text) : {}
  } catch {
    payload = { error: text || `HTTP ${res.status}` }
  }
  const envelope = payload as { success?: unknown }
  if (!res.ok || envelope.success === false) {
    return { success: false, ...normalizeApiError(res.status, payload) }
  }
  return payload as ActionResult<T>
}
