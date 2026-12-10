/**
 * Cron System — Server-Side Scheduled Tasks
 *
 * Provides CronContext for miniapp cron handlers and buildCronContext
 * to construct it from worker environment bindings.
 *
 * CronContext gives handlers access to:
 *   - records: Query/create/update/delete via RecordRoom tools API
 *   - integrations: Call platform integration endpoints, billed to the app owner
 *   - ownerUserId: The app owner's user ID
 */

import { updatePreconditions } from './action-tools'
import type { UpdateActionOptions } from './action-types'
import { callIntegration, type IntegrationCallEnv } from './integration-calls'

/**
 * A failed cron record or integration call. `code` and `details` are the
 * tool's (for a failed `ifMatch`, `conflict` with `details.current`), so a
 * handler can branch instead of parsing messages.
 */
export class CronToolError extends Error {
  readonly code?: string
  readonly status?: number
  readonly details?: Record<string, unknown>
  constructor(message: string, failure: { code?: string; status?: number; details?: Record<string, unknown> } = {}) {
    super(message)
    this.name = 'CronToolError'
    this.code = failure.code
    this.status = failure.status
    this.details = failure.details
  }
}

/** Context passed to cron handler functions */
export interface CronContext {
  /** RecordRoom data access (queries the DO directly via tools API) */
  records: {
    query(
      collection: string,
      opts?: { where?: Record<string, unknown>; limit?: number },
    ): Promise<unknown[]>
    create(collection: string, data: Record<string, unknown>): Promise<unknown>
    /**
     * Merge `data` into an existing record. `ifMatch` / `ifUpdatedAt` make it
     * a compare-and-set (see `UpdateActionOptions`); a mismatch throws a
     * `CronToolError` with `code: 'conflict'`.
     */
    update(
      collection: string,
      recordId: string,
      data: Record<string, unknown>,
      options?: UpdateActionOptions,
    ): Promise<unknown>
    delete(collection: string, recordId: string): Promise<unknown>
  }
  /**
   * Call a platform integration endpoint (e.g. "openai/chat-completion",
   * "fal/run-model"). Billed to the app owner using the same
   * APP_OWNER_JWT the rest of the SDK uses for server-side billed calls.
   * Integrations that act on someone's connected account (Google, Composio
   * tool runs) refuse the app's token (`app_token_not_accepted`): they run as
   * a signed-in user, from a browser call or an action with the user's token.
   */
  integrations: {
    call(endpoint: string, params?: Record<string, unknown>): Promise<unknown>
  }
  /** App owner's user ID */
  ownerUserId: string
}

/** Environment bindings needed by buildCronContext */
interface CronEnv extends IntegrationCallEnv {
  RECORD_ROOMS: DurableObjectNamespace
  /**
   * Long-lived app-owner JWT minted at deploy time. Required for
   * `integrations.call()` so the call is billed to the app owner.
   * Optional here so apps that don't use integrations from cron can omit
   * it without a type error; missing-at-call-time throws a clear message.
   */
  APP_OWNER_JWT?: string
}

/**
 * Build a CronContext from worker environment bindings.
 *
 * @param env - Worker environment with RECORD_ROOMS DO namespace, APP_OWNER_JWT, and an api-worker transport (API_WORKER binding or API_WORKER_URL)
 * @param ownerUserId - App owner's user ID (for RBAC and billing)
 * @param roomId - RecordRoom ID (defaults to 'default')
 */
export function buildCronContext(
  env: CronEnv,
  ownerUserId: string,
  roomId = 'default',
): CronContext {
  // Get the RecordRoom DO stub for direct internal calls
  const roomIdObj = env.RECORD_ROOMS.idFromName(roomId)
  const room = env.RECORD_ROOMS.get(roomIdObj)

  /** Execute a tool call against the RecordRoom's tools API */
  async function executeTool(tool: string, params: Record<string, unknown>): Promise<unknown> {
    const response = await room.fetch(
      new Request('https://internal/api/tools/execute', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-User-Id': ownerUserId,
          'X-App-Action': 'true',
        },
        body: JSON.stringify({ tool, params }),
      }),
    )
    const result = (await response.json()) as {
      success: boolean
      data?: unknown
      error?: string
      code?: string
      details?: Record<string, unknown>
    }
    if (!result.success) {
      throw new CronToolError(`RecordRoom tool ${tool} failed: ${result.error || 'Unknown error'}`, {
        code: result.code,
        details: result.details,
      })
    }
    return result.data
  }

  const records: CronContext['records'] = {
    async query(collection, opts) {
      const params: Record<string, unknown> = { collection }
      if (opts?.where) params.where = opts.where
      if (opts?.limit) params.limit = opts.limit
      const data = await executeTool('records.query', params)
      const records = (data as { records?: unknown[] } | null | undefined)?.records
      return records ?? []
    },
    async create(collection, data) {
      return executeTool('records.create', { collection, data })
    },
    async update(collection, recordId, data, options) {
      return executeTool('records.update', { collection, recordId, data, ...updatePreconditions(options) })
    },
    async delete(collection, recordId) {
      return executeTool('records.delete', { collection, recordId })
    },
  }

  const integrations: CronContext['integrations'] = {
    async call(endpoint, params = {}) {
      // Billed to the owner, like every other server-side call without a caller.
      const result = await callIntegration(env, endpoint, { body: params })
      if (!result.success) {
        throw new CronToolError(`Integration call ${endpoint} failed: ${result.error}`, {
          code: result.code,
          status: result.status,
          details: result.details,
        })
      }
      return result.data
    },
  }

  return { records, integrations, ownerUserId }
}
