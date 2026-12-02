/**
 * `createActionTools` — the `ActionTools` an app's server code uses to reach
 * its records and integrations, as a given member.
 *
 * One implementation for every server context: the scaffold's action route
 * builds `ctx.tools` with it, and job handlers, cron tasks and webhook routes
 * call it directly to act as the member a piece of work belongs to — which
 * they could previously do only by copying the scaffold's private factory.
 */

import { lookupOwn } from '../../shared/lookup-own'
import { normalizeApiError } from '../../shared/api-error'
import { apiWorkerFetch, type ApiWorkerEnv } from './proxies'
import { splitIntegrationEndpoint } from './integration-path'
import type { ActionResult, ActionTools } from './action-types'

export interface ActionToolsEnv extends ApiWorkerEnv {
  RECORD_ROOMS: DurableObjectNamespace
  DEEPSPACE_APP_ID: string
  /** Bills developer-mode integrations. Injected at deploy; `.dev.vars` in dev. */
  APP_OWNER_JWT?: string
  /** Identifies the app to Composio's per-app connection namespace. */
  APP_IDENTITY_TOKEN?: string
}

export interface CreateActionToolsOptions {
  /**
   * The member these tools act as. Record writes stamp it into `userBound`
   * columns and `createdBy`, so a row created "for" a member is created with
   * that member's tools. Jobs should pass `job.enqueuedBy`, never a user id
   * from the job payload.
   */
  userId: string
  /**
   * The signed-in caller's JWT, when the work runs inside their request.
   * Integrations configured `billing: 'user'` bill it; without it they are
   * refused (`code: 'caller_token_required'`) rather than billed to the owner.
   */
  callerJwt?: string
  /**
   * The app's integration billing config (`src/integrations.ts`). An
   * integration not listed bills the app owner (`'developer'`). Required for
   * `tools.integration`: without it the tools cannot tell an owner-billed
   * integration from a user-billed one, so every integration call is refused
   * (`code: 'integrations_config_required'`) rather than billed to the owner.
   * Record tools do not need it.
   */
  integrations?: Record<string, { billing: 'developer' | 'user' }>
  /**
   * Apply `userId`'s permissions — the schema's read, write and
   * `writableFields` rules for their role — to every record call, so a query
   * returns what that member may read. Off by default: server code is the
   * trust boundary and reads and writes every row (RBAC off), and must check
   * ownership itself before acting on an id it was handed.
   */
  enforcePermissions?: boolean
  /** Record room id. Defaults to the scaffold's app room, `app:<DEEPSPACE_APP_ID>`. */
  roomId?: string
}

export function createActionTools(
  env: ActionToolsEnv,
  options: CreateActionToolsOptions,
): ActionTools {
  const { userId, callerJwt, integrations, enforcePermissions = false } = options
  const stub = env.RECORD_ROOMS.get(
    env.RECORD_ROOMS.idFromName(options.roomId ?? `app:${env.DEEPSPACE_APP_ID}`),
  )

  // The DO returns ActionResult<unknown>; callers below supply the precise
  // operation result type fixed by the tools-api wire contract.
  async function execTool<TData>(
    tool: string,
    params: Record<string, unknown>,
  ): Promise<ActionResult<TData>> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-User-Id': userId,
    }
    // Without X-App-Action the room looks up this user's role and applies the
    // schema's permissions, exactly as for the member's own socket.
    if (!enforcePermissions) headers['X-App-Action'] = 'true'
    const res = await stub.fetch(
      new Request('https://internal/api/tools/execute', {
        method: 'POST',
        headers,
        body: JSON.stringify({ tool, params }),
      }),
    )
    return res.json() as Promise<ActionResult<TData>>
  }

  async function callIntegration<T>(endpoint: string, data?: unknown): Promise<ActionResult<T>> {
    // "name/endpoint", both plain identifiers: anything else could reach
    // another api-worker route carrying the owner's token.
    const target = splitIntegrationEndpoint(endpoint)
    if (!target) {
      return {
        success: false,
        code: 'invalid_integration_endpoint',
        error: `Integration endpoint ${JSON.stringify(endpoint)} must be "<integration>/<endpoint>"`,
      }
    }
    if (!integrations) {
      return {
        success: false,
        code: 'integrations_config_required',
        error:
          'These tools were created without `integrations`, so they cannot tell who an integration ' +
          "bills — pass the app's config: createActionTools(env, { userId, integrations }) with " +
          "`integrations` from 'src/integrations.ts'.",
      }
    }
    const billing = lookupOwn(integrations, target.name)?.billing ?? 'developer'
    // The api-worker bills the JWT subject: owner for developer mode, caller
    // for user mode. It does not accept a client-supplied billing override.
    const jwt = billing === 'developer' ? env.APP_OWNER_JWT : callerJwt
    if (!jwt) {
      return billing === 'developer'
        ? {
            success: false,
            code: 'owner_token_missing',
            error:
              'env.APP_OWNER_JWT is not set, so a developer-billed integration has no one to bill. ' +
              'Deployed apps receive it automatically; in dev, `deepspace dev start` writes it into .dev.vars.',
          }
        : {
            success: false,
            code: 'caller_token_required',
            error:
              `"${target.name}" is billed to the calling user, and these tools have no caller ` +
              'token (callerJwt) — call it from the member\'s own request, or bill it to the owner.',
          }
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${jwt}`,
    }
    // Composio files connections per app, so identify this app as the
    // /api/integrations proxy does; otherwise a call looks for the user's
    // connection in a different namespace. Pre-first-deploy there is no
    // token: omit both and let the api-worker fail closed.
    if (target.name === 'composio' && env.APP_IDENTITY_TOKEN) {
      headers['x-app-identity-token'] = env.APP_IDENTITY_TOKEN
      headers['x-app-id'] = env.DEEPSPACE_APP_ID
    }
    const res = await apiWorkerFetch(env, target.path, {
      method: 'POST',
      headers,
      body: JSON.stringify(data ?? {}),
    })
    const payload = (await res.json()) as Record<string, unknown>
    if (!res.ok || payload.success === false) {
      return { success: false, ...normalizeApiError(res.status, payload) }
    }
    return payload as ActionResult<T>
  }

  return {
    create: (collection, data, createOptions) => {
      const { recordId, ifAbsent } =
        typeof createOptions === 'string' ? { recordId: createOptions, ifAbsent: undefined } : (createOptions ?? {})
      return execTool('records.create', {
        collection,
        data,
        ...(recordId === undefined ? {} : { recordId }),
        ...(ifAbsent === undefined ? {} : { ifAbsent }),
      })
    },
    update: (collection, recordId, data, updateOptions) =>
      execTool('records.update', {
        collection,
        recordId,
        data,
        ...(updateOptions?.ifUpdatedAt === undefined ? {} : { ifUpdatedAt: updateOptions.ifUpdatedAt }),
      }),
    remove: (collection, recordId) => execTool('records.delete', { collection, recordId }),
    deleteWhere: (collection, where, limit) =>
      execTool('records.deleteWhere', { collection, where, limit }),
    get: (collection, recordId) => execTool('records.get', { collection, recordId }),
    query: (collection, queryOptions) => execTool('records.query', { collection, ...queryOptions }),
    integration: callIntegration,
    registerUser: (registerOptions) => execTool('users.register', { ...registerOptions }),
    setRole: (targetUserId, role) => execTool('users.setRole', { userId: targetUserId, role }),
  }
}
