/**
 * `createActionTools` — the `ActionTools` an app's server code uses to reach
 * its records and integrations, as a given member.
 *
 * One implementation for every server context: the scaffold's action route
 * builds `ctx.tools` with it, and job handlers, cron tasks and webhook routes
 * call it directly to act as the member a piece of work belongs to — which
 * they could previously do only by copying the scaffold's private factory.
 */

import type { ActionResult, ActionTools, UpdateActionOptions } from './action-types'
import { callIntegration, type AppIntegrations, type IntegrationCallEnv } from './integration-calls'
import { splitIntegrationEndpoint } from './integration-path'

export interface ActionToolsEnv extends IntegrationCallEnv {
  RECORD_ROOMS: DurableObjectNamespace
  DEEPSPACE_APP_ID: string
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
   * integration not listed bills as the `'*'` entry says, else the app owner
   * (`'developer'`). Required for `tools.integration`: without it the tools
   * cannot tell an owner-billed integration from a user-billed one, so every
   * integration call is refused (`code: 'integrations_config_required'`)
   * rather than billed to the owner. Record tools do not need it.
   */
  integrations?: AppIntegrations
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

  async function integration<T>(endpoint: string, data?: unknown): Promise<ActionResult<T>> {
    // A malformed endpoint is refused as such (by callIntegration) first.
    if (!integrations && splitIntegrationEndpoint(endpoint)) {
      return {
        success: false,
        code: 'integrations_config_required',
        error:
          'These tools were created without `integrations`, so they cannot tell who an integration ' +
          "bills — pass the app's config: createActionTools(env, { userId, integrations }) with " +
          "`integrations` from 'src/integrations.ts'.",
      }
    }
    // The same path checks, billing and app identity as the /api/integrations proxy.
    return callIntegration<T>(env, endpoint, { integrations, callerJwt, body: data })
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
      execTool('records.update', { collection, recordId, data, ...updatePreconditions(updateOptions) }),
    remove: (collection, recordId) => execTool('records.delete', { collection, recordId }),
    deleteWhere: (collection, where, limit) =>
      execTool('records.deleteWhere', { collection, where, limit }),
    get: (collection, recordId) => execTool('records.get', { collection, recordId }),
    query: (collection, queryOptions) => execTool('records.query', { collection, ...queryOptions }),
    integration,
    registerUser: (registerOptions) => execTool('users.register', { ...registerOptions }),
    setRole: (targetUserId, role) => execTool('users.setRole', { userId: targetUserId, role }),
  }
}

/**
 * The update's preconditions as sent to the room. A precondition the caller
 * named is never dropped: `{ ifMatch: undefined }` (a field read from a
 * missing record, say) goes as `null`, which the room refuses, instead of
 * vanishing from the JSON and turning the write unconditional.
 */
export function updatePreconditions(options: UpdateActionOptions | undefined): Record<string, unknown> {
  const sent: Record<string, unknown> = {}
  if (!options) return sent
  if (Object.hasOwn(options, 'ifUpdatedAt')) sent.ifUpdatedAt = options.ifUpdatedAt ?? null
  if (Object.hasOwn(options, 'ifMatch')) sent.ifMatch = options.ifMatch ?? null
  return sent
}
