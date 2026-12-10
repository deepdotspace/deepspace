/**
 * Server Action Types
 *
 * Types for app-defined server actions that run in the site worker.
 * Actions bypass user RBAC via the X-App-Action header — the app's
 * server-side code IS the trust boundary.
 */

import type { RecordResult } from '../../shared/types'
import type { ApiErrorIssue } from '../../shared/api-error'

/**
 * Discriminated result wrapper. Narrowing on `.success` lets TS know
 * `.data` is present in the success branch and `.error` in the failure
 * branch, so callers can't read the wrong field by accident.
 *
 * `TData` is the per-operation data shape — `tools.query` returns
 * `{ records, count }`, `tools.get` returns `{ record }`, etc. Apps
 * that compose their own server actions can specialize further.
 */
export type ActionResult<TData = unknown> =
  | { success: true; data: TData; error?: never }
  | {
      success: false
      data?: never
      /** Human-readable error, safe to render directly. */
      error: string
      /** Machine slug for branching, when the failing tool supplied one. */
      code?: string
      /** HTTP status from an upstream platform request, when applicable. */
      status?: number
      /** Structured fields supplied with the error response. */
      details?: Record<string, unknown>
      /** Validation issues supplied with a `validation_failed` response. */
      issues?: ApiErrorIssue[]
    }

/** Shape of the data field for `tools.query`. */
export interface QueryActionData<T = Record<string, unknown>> {
  records: Array<RecordResult & { data: T }>
  /** Records in this page (`records.length`). */
  count: number
  /** The `offset` this page started at. */
  offset: number
  /**
   * Present when more records match: pass it as `offset`, with the same
   * `where` and order, for the next page. Absent on the last page.
   */
  nextOffset?: number
}

/** Shape of the data field for `tools.get`. */
export interface GetActionData<T = Record<string, unknown>> {
  record: RecordResult & { data: T }
}

/** Shape of the data field for `tools.create`/`update`/`remove`. */
export interface MutateActionData {
  recordId: string
}

/** Shape of the data field for `tools.create`/`update`: the record as written. */
export interface WriteActionData<T = Record<string, unknown>> extends MutateActionData {
  /**
   * The stored record, including its new `updatedAt` for a later
   * `ifUpdatedAt`. Tools created with `enforcePermissions` return it only to a
   * member who may read the record: one who may update but not read it (the
   * claim pattern) gets `recordId` alone.
   */
  record: RecordResult & { data: T }
}

/** Options for `tools.create`. */
export interface CreateActionOptions {
  /** Use this id instead of a generated one. */
  recordId?: string
  /**
   * Only create: when a record with `recordId` already exists the write is
   * refused with `code: 'conflict'` instead of replacing it. Without it, a
   * create with an existing `recordId` is an upsert.
   */
  ifAbsent?: boolean
}

/** Options for `tools.update`. */
export interface UpdateActionOptions {
  /**
   * Compare-and-set: write only if the record's `updatedAt` still equals this
   * value (from a previous `get`/`query`, or a previous write's `record`).
   * Otherwise the update is refused with `code: 'conflict'`, so a
   * read-modify-write can re-read and retry instead of overwriting a write
   * that landed in between.
   */
  ifUpdatedAt?: string
  /**
   * Compare-and-set on fields: write only if every field in `ifMatch` still
   * holds that value, checked and written in one step, so a job settles once
   * or a balance read a moment ago is spent once. Values compare as stored
   * (`false` matches 0, `null` matches an empty field, JSON ignores key
   * order). A mismatch is refused with `code: 'conflict'` and
   * `details.current`; `ifMatch` must name at least one schema field.
   */
  ifMatch?: Record<string, unknown>
}

export interface ActionTools {
  /**
   * Insert a new record. When `recordId` is omitted the DO generates one
   * (typical). Pass `recordId` (as the third argument, or `{ recordId }`) to
   * upsert against a known key — useful for `users` where the row id must
   * equal the auth user's id so `tools.get('users', userId)` resolves. Add
   * `ifAbsent: true` to refuse instead of replacing an existing record.
   *
   * `userBound` columns and `createdBy` are stamped with the user these tools
   * act as. To create a record owned by another member, create tools for
   * that member: `createActionTools(env, { userId: memberId })`.
   */
  create<T extends Record<string, unknown> = Record<string, unknown>>(
    collection: string,
    data: T,
    options?: string | CreateActionOptions,
  ): Promise<ActionResult<WriteActionData<T>>>
  /** Merge `data` into an existing record; an absent record is `code: 'not_found'`. */
  update<T extends Record<string, unknown> = Record<string, unknown>>(
    collection: string,
    recordId: string,
    data: Partial<T>,
    options?: UpdateActionOptions,
  ): Promise<ActionResult<WriteActionData<T>>>
  remove(collection: string, recordId: string): Promise<ActionResult<MutateActionData>>
  /**
   * Delete every record matching `where`, in one bounded batch — the cascade
   * primitive, so draining a set costs one subrequest per page instead of one
   * per row. Deletes at most `limit` (default 100, max 500) and returns
   * `{ deleted }`; repeat the same call until `deleted` is below the limit to
   * drain a larger set.
   *
   * `where` must be non-empty and every key must name a real field
   * (`recordId`, `createdBy`, or a schema column) — an unknown key is refused,
   * not ignored, so this can never truncate a whole collection.
   */
  deleteWhere(
    collection: string,
    where: Record<string, unknown>,
    limit?: number,
  ): Promise<ActionResult<{ deleted: number }>>
  get<T extends Record<string, unknown> = Record<string, unknown>>(
    collection: string,
    recordId: string,
  ): Promise<ActionResult<GetActionData<T>>>
  /**
   * Read one page of records. Without `limit` every match is returned; with
   * it, `data.nextOffset` is present while more match — pass it back as
   * `offset` (same `where` and order) to read the next page.
   */
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    collection: string,
    options?: {
      where?: Record<string, unknown>
      orderBy?: string
      orderDir?: 'asc' | 'desc'
      limit?: number
      /** Matching records to skip, in this order. Use the previous page's `nextOffset`. */
      offset?: number
    },
  ): Promise<ActionResult<QueryActionData<T>>>
  /**
   * Call an integration endpoint (e.g. 'openai/chat-completion') via the
   * api-worker. On success, `result.data` is the integration's response
   * body directly — there is no `.response` wrapper. So an OpenAI call
   * yields `result.data.choices`, a Gemini image call yields
   * `result.data.base64Images`, etc. On failure, `result.error` is human-readable;
   * branch on `result.code` and inspect `status`, `details`, or `issues` when
   * present.
   */
  integration<T = unknown>(
    endpoint: string,
    data?: unknown,
  ): Promise<ActionResult<T>>
  /**
   * Insert or refresh the `users` row for an authenticated caller.
   * Mirrors the WS-connect registerUser flow — useful for CLI-only
   * actions (e.g. publishing via `deepspace foo publish`) where the
   * caller may never have opened the web app and has no `users` row
   * yet. Bypasses SYSTEM_MANAGED column stripping so name/email/
   * imageUrl are actually written.
   *
   * Defaults `userId` to the action's caller. Pass `isAdmin: true` only
   * if the caller's platform-tier role is admin (worker.ts should
   * derive this from the verified JWT — never trust client input).
   * Refused for tools built with `enforcePermissions` unless the member
   * they act as is an admin, as `setRole` is.
   */
  registerUser(opts: {
    userId?: string
    name?: string
    email?: string
    imageUrl?: string
    isAdmin?: boolean
  }): Promise<ActionResult<{ user: { id: string; name: string; email: string; imageUrl?: string; role: string } }>>
  /**
   * Set a member's app role (`'viewer' | 'member' | 'admin'`, or an
   * app-defined role). `role` is system-managed, so `update('users', …)`
   * refuses it; this is the same write an admin's `useUsers().setRole` makes.
   * The member's live connections are closed so they reconnect with the new
   * role. Your action decides who may call it — the tools do not.
   * `code: 'not_found'` when the user has no `users` row yet.
   */
  setRole(
    userId: string,
    role: string,
  ): Promise<ActionResult<{ user: { id: string; name: string; email: string; imageUrl?: string; role: string } }>>
}

/**
 * `TEnv` lets apps type the worker-scoped env object passed to the
 * action handler. Defaults to a loose `Record<string, unknown>` so
 * unparameterized handlers still compile; apps that want strict typing
 * can do `ActionHandler<Env>` where Env is their own worker's bindings
 * interface.
 */
export interface ActionContext<TEnv = Record<string, unknown>> {
  userId: string
  params: Record<string, unknown>
  tools: ActionTools
  /**
   * The worker's env bindings. Used by actions that need access to
   * secrets, bindings, or platform-injected values like `OWNER_USER_ID`
   * (e.g. for owner-only action gating).
   */
  env: TEnv
  /**
   * The caller's raw JWT. Forward this on outbound requests that need to
   * impersonate the user (e.g. checking `/api/apps` ownership on the
   * deploy worker, where the user — not the app owner — should be billed
   * / authorized).
   */
  callerJwt: string
}

export type ActionHandler<TEnv = Record<string, unknown>> = (
  ctx: ActionContext<TEnv>,
) => Promise<ActionResult>
