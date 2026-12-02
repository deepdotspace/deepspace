/**
 * Persistent job queue with serial execution, progress, cancellation and retries.
 * Jobs run inside alarms unless listed in `backgroundJobTypes`.
 * Use `ctx.continue` to save a checkpoint for the next run.
 * After a restart, interrupted running jobs are retried or failed.
 *
 * Each job belongs to the user who enqueued it (`job.enqueuedBy`): a client
 * observes, cancels and retries only its own jobs unless `authorizeAllJobs`
 * admits it to everyone's. `enqueuedBy` is the identity a handler should
 * authorize against — `payload` is whatever the caller sent.
 */

/// <reference types="@cloudflare/workers-types" />

import { BaseRoom, type UserAttachment } from './base-room'
import { loggableError } from '../../shared/log-events'
import { MSG } from '../../shared/protocol/constants'
import { ROLES } from '../../shared/roles'
import { serverBuild, type ServerMessage } from '../../shared/protocol/messages'

// ============================================================================
// Types
// ============================================================================

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled'

/**
 * Job record exposed to `onJob` handlers and clients. Payloads are typed
 * as `unknown` at the SDK layer; subclasses narrow via a generic param.
 */
export interface Job<P = unknown> {
  id: string
  type: string
  status: JobStatus
  payload: P
  result?: unknown
  error?: string
  progress?: number
  progressMessage?: string
  attempts: number
  maxAttempts: number
  enqueuedAt: string
  startedAt?: string | null
  completedAt?: string | null
  /**
   * Who enqueued the job, and the only trusted identity on it. Set from the
   * socket's verified user for a client enqueue, or by worker code through
   * `enqueueJob(..., { enqueuedBy })` / `this.enqueue(..., { enqueuedBy })`;
   * `null` when server code enqueued it without one. `payload` is
   * caller-supplied: any client allowed to enqueue can send any payload, so
   * a handler that acts for a user must read the user from here, never from
   * `payload.userId`.
   */
  enqueuedBy?: string | null
  /** Set when a previous run called `ctx.continue(state)`. */
  resumeFrom?: unknown
}

export interface JobContext {
  /** Set progress (0..1) with an optional message. Broadcasts. */
  progress(value: number, message?: string): void
  /**
   * Save a resumable checkpoint and re-run `onJob` on the next alarm
   * with `job.resumeFrom = state`. The return value of `onJob` is
   * ignored once `continue` has been called.
   */
  continue(state: unknown, options?: { afterMs?: number }): void
  /**
   * Fires when the job is canceled while it runs, by a client's JOB_CANCEL
   * or by `cancelJob()` from worker code.
   */
  signal: AbortSignal
}

/**
 * Throw from `onJob` when retrying cannot help (out of credits, input the
 * job can never accept). The job goes straight to `failed` with this
 * message, whatever attempts remain. A manual retry (`job.retry`) still
 * runs it again.
 *
 * ```ts
 * if (response.status === 402) throw new NonRetryableJobError('Your credits ran out.')
 * ```
 */
export class NonRetryableJobError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'NonRetryableJobError'
  }
}

export interface JobRoomConfig {
  /**
   * Job types that run after the alarm returns. Defaults to none.
   * Handlers must set a deadline; restarts use existing checkpoint/retry rules.
   */
  backgroundJobTypes?: readonly string[]
  /** Default for jobs enqueued without explicit `maxAttempts`. Default 1 (no auto-retry). */
  defaultMaxAttempts?: number
  /** TTL for terminal rows (succeeded/failed/canceled) in ms. Default 24h. */
  retentionMs?: number
  /** Job count in the initial snapshot to a new subscriber. Default 100. */
  snapshotLimit?: number
  /** Delay before a failed attempt is retried, in ms. Default 1000. */
  retryBackoffMs?: number
  /** Re-check whether a connected user may mutate the queue. Defaults to member/admin roles. */
  authorizeWrite?: (user: UserAttachment) => boolean | Promise<boolean>
  /** Re-check whether a connected user may observe the queue. Defaults to authorizeWrite. */
  authorizeRead?: (user: UserAttachment) => boolean | Promise<boolean>
  /**
   * Whether a connected user may observe, cancel and retry jobs that other
   * users enqueued, and jobs server code enqueued without `enqueuedBy`.
   * Defaults to nobody: every user sees and manages only their own jobs, so a
   * job's payload, progress, result and error never reach other members.
   * Admit admins (`resolveAppRole(env, user.userId) === 'admin'`) for an
   * operator view, or everyone with read access (`() => true`) for a queue
   * that is shared by design.
   */
  authorizeAllJobs?: (user: UserAttachment) => boolean | Promise<boolean>
  /**
   * Job types a client may enqueue over the socket. Other types are refused
   * on the socket and stay available to worker code (`enqueueJob`,
   * `this.enqueue`), so work that needs a server-side authorization check
   * first cannot be started directly by a client. Defaults to every type.
   */
  clientJobTypes?: readonly string[]
}

interface JobAttachment extends UserAttachment {
  canWrite: boolean
}

// ============================================================================
// Constants
// ============================================================================

/** Fallback for a missing handler in an already-initialized room. */
const RUNNING_STALE_MS = 16 * 60 * 1000
const BACKGROUND_ALARM_MS = 30_000
const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000
const DEFAULT_SNAPSHOT_LIMIT = 100

// ============================================================================
// JobRoom
// ============================================================================

export abstract class JobRoom<
  E = Record<string, unknown>,
  P = unknown,
  R = unknown,
> extends BaseRoom<E> {
  private initialized = false
  private readonly defaultMaxAttempts: number
  private readonly retentionMs: number
  private readonly snapshotLimit: number
  private readonly retryBackoffMs: number
  private readonly backgroundJobTypes: ReadonlySet<string>
  private readonly authorizeWrite: (user: UserAttachment) => boolean | Promise<boolean>
  private readonly authorizeRead: (user: UserAttachment) => boolean | Promise<boolean>
  private readonly authorizeAllJobs: (user: UserAttachment) => boolean | Promise<boolean>
  private readonly clientJobTypes: ReadonlySet<string> | null
  private broadcastQueue: Promise<void> = Promise.resolve()

  /** In-flight jobs in this isolate; lets same-isolate JOB_CANCEL fire the signal. */
  private readonly inFlight = new Map<string, AbortController>()

  /** Set by `ctx.continue` inside `executeJob`; reset before every run. */
  private continueState: { checkpoint: unknown; afterMs: number } | null = null

  constructor(state: DurableObjectState, env: unknown, config: JobRoomConfig = {}) {
    super(state, env)
    this.defaultMaxAttempts = Math.max(1, config.defaultMaxAttempts ?? 1)
    this.retentionMs = Math.max(0, config.retentionMs ?? DEFAULT_RETENTION_MS)
    this.snapshotLimit = Math.max(1, config.snapshotLimit ?? DEFAULT_SNAPSHOT_LIMIT)
    this.retryBackoffMs = Math.max(0, config.retryBackoffMs ?? 1000)
    this.backgroundJobTypes = new Set(config.backgroundJobTypes ?? [])
    this.authorizeWrite =
      config.authorizeWrite ?? ((user) => user.role === ROLES.MEMBER || user.role === ROLES.ADMIN)
    this.authorizeRead = config.authorizeRead ?? this.authorizeWrite
    this.authorizeAllJobs = config.authorizeAllJobs ?? (() => false)
    this.clientJobTypes = config.clientJobTypes ? new Set(config.clientJobTypes) : null
  }

  private ensureInitialized(): void {
    if (this.initialized) return
    this.initialized = true

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        payload TEXT,
        result TEXT,
        error TEXT,
        progress REAL,
        progress_message TEXT,
        checkpoint TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 1,
        enqueued_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT,
        enqueued_by TEXT,
        next_run_at TEXT
      )
    `)

    this.sql.exec(`CREATE INDEX IF NOT EXISTS jobs_status_next_run ON jobs (status, next_run_at)`)
    this.sql.exec(`CREATE INDEX IF NOT EXISTS jobs_completed_at ON jobs (completed_at)`)

    // A new room has no handlers from the previous instance. Do not wait for
    // their original start times to cross the alarm wall-time boundary.
    this.recoverStuckRunning(true)
    this.scheduleNextAlarm()
  }

  // ==========================================================================
  // BaseRoom Lifecycle
  // ==========================================================================

  async fetch(request: Request): Promise<Response> {
    this.ensureInitialized()
    return super.fetch(request)
  }

  protected async onConnect(ws: WebSocket, user: UserAttachment): Promise<JobAttachment> {
    this.ensureInitialized()
    const { canRead, canWrite } = await this.resolveAccess(user)
    this.sendTo(ws, { type: MSG.AUTH, payload: { canWrite } })
    const jobs = !canRead
      ? []
      : this.getRecentJobs(
          this.snapshotLimit,
          (await this.authorizeAllJobs(user)) ? null : user.userId,
        )
    this.sendTo(ws, serverBuild.jobSnapshot(jobs))
    return { ...user, canWrite }
  }

  protected async onMessage(
    ws: WebSocket,
    user: UserAttachment,
    message: { type: string; [key: string]: unknown },
  ): Promise<void> {
    this.ensureInitialized()
    const { type, payload } = message as {
      type: string
      payload: Record<string, unknown>
    }

    if (type === MSG.JOB_ENQUEUE || type === MSG.JOB_CANCEL || type === MSG.JOB_RETRY) {
      const attachment = user as JobAttachment
      const { canWrite } = await this.resolveAccess(user)
      if (attachment.canWrite !== canWrite) {
        attachment.canWrite = canWrite
        ws.serializeAttachment(attachment)
        this.sendTo(ws, { type: MSG.AUTH, payload: { canWrite } })
      } else if (!canWrite) {
        // Repeat the denial so a newly attempted enqueue rejects immediately.
        this.sendTo(ws, { type: MSG.AUTH, payload: { canWrite: false } })
      }
      if (!canWrite) {
        this.sendTo(ws, serverBuild.error('Write access denied: job queue requires member access'))
        return
      }
    }

    switch (type) {
      case MSG.JOB_ENQUEUE: {
        const requestId = String(payload.requestId ?? '')
        const jobType = String(payload.type ?? '')
        // A refused enqueue is answered with the request's own id, so the
        // caller's promise rejects with the reason instead of timing out.
        if (!jobType) {
          this.sendTo(ws, serverBuild.ackFailure(requestId, 'JOB_ENQUEUE missing type'))
          return
        }
        if (this.clientJobTypes && !this.clientJobTypes.has(jobType)) {
          this.sendTo(
            ws,
            serverBuild.ackFailure(
              requestId,
              `JOB_ENQUEUE refused: job type ${JSON.stringify(jobType)} is not enqueued by clients`,
            ),
          )
          return
        }
        const job = this.insertJob({
          type: jobType,
          payload: payload.payload,
          maxAttempts:
            typeof payload.maxAttempts === 'number'
              ? Math.max(1, Math.floor(payload.maxAttempts))
              : undefined,
          enqueuedBy: user.userId,
        })
        // Send the requestId-echoing ack only to the enqueuer (so their
        // pending promise resolves) and broadcast the same job *without*
        // the requestId to all other subscribers (so they upsert into
        // their `jobs` list without seeing somebody else's correlation id).
        this.sendTo(ws, serverBuild.jobEnqueued(job, requestId))
        this.broadcast(serverBuild.jobEnqueued(job), ws)
        this.scheduleNextAlarm()
        break
      }

      case MSG.JOB_CANCEL: {
        const jobId = String(payload.jobId ?? '')
        if (!jobId) {
          this.sendTo(ws, serverBuild.error('JOB_CANCEL missing jobId'))
          return
        }
        if (!(await this.mayManageJob(user, jobId))) {
          this.sendTo(ws, serverBuild.error(notYourJobError('JOB_CANCEL', jobId)))
          return
        }
        this.cancelJob(jobId)
        break
      }

      case MSG.JOB_RETRY: {
        const jobId = String(payload.jobId ?? '')
        if (!jobId) {
          this.sendTo(ws, serverBuild.error('JOB_RETRY missing jobId'))
          return
        }
        if (!(await this.mayManageJob(user, jobId))) {
          this.sendTo(ws, serverBuild.error(notYourJobError('JOB_RETRY', jobId)))
          return
        }
        this.retryJob(jobId)
        break
      }

      default:
        this.sendTo(ws, serverBuild.error(`Unknown job message type: ${type}`))
    }
  }

  protected async onAlarm(): Promise<void> {
    this.ensureInitialized()
    // Keep the stale-time fallback for rows without an in-memory handler.
    this.recoverStuckRunning()
    await this.drainDueJobs()
    this.pruneExpired()
    this.scheduleNextAlarm()
  }

  // ==========================================================================
  // HTTP — internal enqueue path for cross-isolate callers
  // ==========================================================================

  /**
   * One internal endpoint, `POST /enqueue`, used by the `enqueueJob`
   * helper at the bottom of this file. The room is not meant to be
   * reachable from the public internet; callers route through the app
   * worker (or call `this.enqueue(...)` directly from a subclass).
   *
   * Subclasses overriding `onRequest` should call `super.onRequest(req)`
   * for paths they don't handle.
   */
  protected async onRequest(request: Request): Promise<Response> {
    this.ensureInitialized()
    const url = new URL(request.url)
    // Exact paths: the app's public /ws/jobs/:roomId route forwards requests
    // here as they arrived, so a suffix match would let a crafted public path
    // reach these. Worker helpers always call these exact internal URLs.
    if (request.method === 'GET' && url.pathname === '/job') {
      const job = this.getJobById(url.searchParams.get('id') ?? '')
      return Response.json({ job }, { status: job ? 200 : 404 })
    }
    if (request.method === 'POST' && url.pathname === '/cancel') {
      const body = (await request.json().catch(() => null)) as { jobId?: unknown } | null
      const jobId = typeof body?.jobId === 'string' ? body.jobId : ''
      if (!this.getJobById(jobId)) return Response.json({ job: null }, { status: 404 })
      this.cancelJob(jobId)
      return Response.json({ job: this.getJobById(jobId) })
    }
    if (request.method !== 'POST' || !url.pathname.endsWith('/enqueue')) {
      return new Response('Not Found', { status: 404 })
    }
    const body = (await request.json().catch(() => null)) as {
      type?: unknown
      payload?: unknown
      maxAttempts?: unknown
      enqueuedBy?: unknown
    } | null
    if (!body || typeof body.type !== 'string' || !body.type) {
      return new Response(JSON.stringify({ error: 'type required' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    const job = this.insertJob({
      type: body.type,
      payload: body.payload,
      maxAttempts:
        typeof body.maxAttempts === 'number'
          ? Math.max(1, Math.floor(body.maxAttempts))
          : undefined,
      enqueuedBy: typeof body.enqueuedBy === 'string' ? body.enqueuedBy : undefined,
    })
    this.broadcast(serverBuild.jobEnqueued(job))
    this.scheduleNextAlarm()
    return new Response(JSON.stringify({ job }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  // ==========================================================================
  // Public enqueue surface (server-side callers in the same isolate)
  // ==========================================================================

  /**
   * Synchronously persist a new job and arm the alarm. Returns the new
   * job. This is the in-isolate path — useful for a subclass `onJob`
   * that wants to chain follow-up work without paying a fetch hop:
   *
   *   protected async onJob(job: Job, ctx: JobContext) {
   *     // ... do work ...
   *     if (needsFollowup) this.enqueue('followup', { parent: job.id })
   *   }
   *
   * Workers code that lives outside the DO isolate (HTTP routes, cron
   * tasks, server actions) cannot call this directly — they must go
   * through the `enqueueJob` helper at the bottom of this file, which
   * routes via the DO's `/enqueue` HTTP endpoint.
   */
  public enqueue(
    type: string,
    payload?: unknown,
    options?: { maxAttempts?: number; enqueuedBy?: string },
  ): Job {
    this.ensureInitialized()
    const job = this.insertJob({
      type,
      payload,
      maxAttempts: options?.maxAttempts,
      enqueuedBy: options?.enqueuedBy,
    })
    this.broadcast(serverBuild.jobEnqueued(job))
    this.scheduleNextAlarm()
    return job
  }

  // ==========================================================================
  // Mutation helpers
  // ==========================================================================

  private insertJob(input: {
    type: string
    payload?: unknown
    maxAttempts?: number
    enqueuedBy?: string
  }): Job {
    const id = crypto.randomUUID()
    const enqueuedAt = new Date().toISOString()
    const maxAttempts = Math.max(1, input.maxAttempts ?? this.defaultMaxAttempts)
    const payloadJson = input.payload === undefined ? null : safeStringify(input.payload)

    this.sql.exec(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, enqueued_at, enqueued_by, next_run_at)
       VALUES (?, ?, 'queued', ?, 0, ?, ?, ?, ?)`,
      id,
      input.type,
      payloadJson,
      maxAttempts,
      enqueuedAt,
      input.enqueuedBy ?? null,
      enqueuedAt,
    )

    return this.getJobById(id)!
  }

  private cancelJob(jobId: string): void {
    const row = this.sql.exec(`SELECT status FROM jobs WHERE id = ?`, jobId).toArray()[0] as
      | { status: JobStatus }
      | undefined
    if (!row) return
    // Terminal statuses are already resolved.
    if (row.status === 'succeeded' || row.status === 'failed' || row.status === 'canceled') {
      return
    }
    const completedAt = new Date().toISOString()
    // We intentionally do NOT clear `progress` / `progress_message` here:
    // "canceled at 60%" is useful diagnostic info, unlike succeeded/failed
    // where the terminal state already implies completion. `checkpoint`
    // is internal scaffolding that has no purpose after cancellation.
    this.sql.exec(
      `UPDATE jobs
         SET status = 'canceled',
             completed_at = ?,
             checkpoint = NULL,
             next_run_at = NULL
       WHERE id = ?`,
      completedAt,
      jobId,
    )
    // Best-effort: fire the AbortSignal if the job is running in this isolate.
    const controller = this.inFlight.get(jobId)
    if (controller) controller.abort()
    const job = this.getJobById(jobId)
    if (job) this.broadcast(serverBuild.jobCanceled(job))
  }

  private retryJob(jobId: string): void {
    const row = this.sql
      .exec(`SELECT status, attempts, max_attempts FROM jobs WHERE id = ?`, jobId)
      .toArray()[0] as { status: JobStatus; attempts: number; max_attempts: number } | undefined
    if (!row) return
    // Retry is only meaningful for terminal failures / cancels. Live jobs
    // are already on track; succeeded jobs should be re-enqueued fresh.
    if (row.status !== 'failed' && row.status !== 'canceled') return

    // Lift max_attempts so the manual retry actually has a budget to run
    // even if the previous attempts exhausted the original limit.
    const newMax = Math.max(row.max_attempts, row.attempts + 1)
    this.sql.exec(
      `UPDATE jobs
         SET status = 'queued',
             max_attempts = ?,
             error = NULL,
             result = NULL,
             completed_at = NULL,
             next_run_at = ?
       WHERE id = ?`,
      newMax,
      new Date().toISOString(),
      jobId,
    )
    const job = this.getJobById(jobId)
    if (job) this.broadcast(serverBuild.jobRetried(job))
    this.scheduleNextAlarm()
  }

  // ==========================================================================
  // Alarm / execution
  // ==========================================================================

  private async drainDueJobs(): Promise<void> {
    // Wait for the current handler to finish, including after cancellation.
    if (this.inFlight.size > 0) return
    // Freeze the cutoff at the start: rows whose `next_run_at` is
    // written during this drain (retries, `ctx.continue`) fall out
    // and pick up on the next alarm with a fresh budget. Without
    // this, `ctx.continue({ afterMs: 0 })` re-enters the same tick.
    const cutoff = new Date().toISOString()
    while (true) {
      const row = this.sql
        .exec(
          `SELECT * FROM jobs
            WHERE status = 'queued'
              AND (next_run_at IS NULL OR next_run_at <= ?)
            ORDER BY enqueued_at ASC
            LIMIT 1`,
          cutoff,
        )
        .toArray()[0] as unknown as JobRow | undefined
      if (!row) return
      const execution = this.executeJob(row)
      if (this.backgroundJobTypes.has(row.type)) {
        this.state.waitUntil(
          execution
            .catch((error) =>
              console.error(`[jobs] background execution failed: ${loggableError(error)}`),
            )
            .finally(() => this.scheduleNextAlarm()),
        )
        return
      }
      await execution
    }
  }

  private async executeJob(row: JobRow): Promise<void> {
    const startedAt = row.started_at ?? new Date().toISOString()
    const attempt = row.attempts + 1

    this.sql.exec(
      `UPDATE jobs SET status = 'running', started_at = ?, attempts = ? WHERE id = ?`,
      startedAt,
      attempt,
      row.id,
    )

    const controller = new AbortController()
    this.inFlight.set(row.id, controller)
    this.continueState = null

    const job: Job = {
      ...rowToJobView(row),
      status: 'running',
      attempts: attempt,
      startedAt,
    }

    let outcome: 'succeeded' | 'failed' | 'continued' = 'succeeded'
    let result: unknown
    let errorMessage: string | undefined
    let retryable = true

    try {
      const ctx = this.makeContext(row.id, attempt, controller.signal)
      result = await this.onJob(job as Job<P>, ctx)
      if (this.continueState) outcome = 'continued'
    } catch (e) {
      outcome = 'failed'
      errorMessage = e instanceof Error ? e.message : String(e)
      retryable = !(e instanceof NonRetryableJobError)
      // ONE string: Workers Logs renders an Error object passed to console.*
      // as its frames only (see CronRoom.executeTask); loggableError carries
      // message + frames + bounded causes, capped at the reader's budget.
      console.error(`[jobs] ${row.type} (${row.id}) failed: ${loggableError(e)}`)
    } finally {
      this.inFlight.delete(row.id)
    }

    // Preserve cancellations and retries made while the handler was running.
    const current = this.readRunState(row.id)
    if (current?.status !== 'running' || current.attempts !== attempt) {
      this.continueState = null
      return
    }

    if (outcome === 'continued') {
      const state = this.continueState!
      this.continueState = null
      const nextRunAt = new Date(Date.now() + Math.max(0, state.afterMs)).toISOString()
      this.sql.exec(
        `UPDATE jobs
           SET status = 'queued',
               checkpoint = ?,
               next_run_at = ?
         WHERE id = ?`,
        safeStringify(state.checkpoint),
        nextRunAt,
        row.id,
      )
      const updated = this.getJobById(row.id)
      if (updated) this.broadcast(serverBuild.jobProgress(updated))
      return
    }

    const completedAt = new Date().toISOString()

    if (outcome === 'succeeded') {
      this.sql.exec(
        `UPDATE jobs
           SET status = 'succeeded',
               result = ?,
               completed_at = ?,
               error = NULL,
               checkpoint = NULL,
               next_run_at = NULL,
               progress = NULL,
               progress_message = NULL
         WHERE id = ?`,
        result === undefined ? null : safeStringify(result),
        completedAt,
        row.id,
      )
      const updated = this.getJobById(row.id)
      if (updated) this.broadcast(serverBuild.jobSucceeded(updated))
      return
    }

    // Failure path. Retry if we have attempts left, counted against the row
    // as it is now: the handler may have lowered max_attempts while it ran.
    if (retryable && attempt < current.maxAttempts) {
      // Back off the retry by `retryBackoffMs` so a tight crash-loop
      // doesn't burn the alarm wall budget. Clear progress so the next
      // attempt starts fresh — a job that died at 80% should not show
      // "queued at 80%" until the retry handler reports its own progress.
      const nextRunAt = new Date(Date.now() + this.retryBackoffMs).toISOString()
      this.sql.exec(
        `UPDATE jobs
           SET status = 'queued',
               error = ?,
               next_run_at = ?,
               started_at = NULL,
               progress = NULL,
               progress_message = NULL
         WHERE id = ?`,
        errorMessage ?? 'unknown error',
        nextRunAt,
        row.id,
      )
      const updated = this.getJobById(row.id)
      if (updated) this.broadcast(serverBuild.jobRetried(updated))
      return
    }

    this.sql.exec(
      `UPDATE jobs
         SET status = 'failed',
             error = ?,
             completed_at = ?,
             checkpoint = NULL,
             next_run_at = NULL,
             progress = NULL,
             progress_message = NULL
       WHERE id = ?`,
      errorMessage ?? 'unknown error',
      completedAt,
      row.id,
    )
    const updated = this.getJobById(row.id)
    if (updated) this.broadcast(serverBuild.jobFailed(updated))
  }

  private makeContext(jobId: string, attempt: number, signal: AbortSignal): JobContext {
    return {
      progress: (value: number, message?: string) => {
        const current = this.readRunState(jobId)
        if (current?.status !== 'running' || current.attempts !== attempt) return
        const clamped = Math.max(0, Math.min(1, value))
        this.sql.exec(
          `UPDATE jobs SET progress = ?, progress_message = ? WHERE id = ?`,
          clamped,
          message ?? null,
          jobId,
        )
        const updated = this.getJobById(jobId)
        if (updated) this.broadcast(serverBuild.jobProgress(updated))
      },
      continue: (state: unknown, options?: { afterMs?: number }) => {
        // Last call wins if invoked multiple times, matching the intuition
        // that handlers can revise their checkpoint as work progresses.
        this.continueState = {
          checkpoint: state,
          afterMs: Math.max(0, options?.afterMs ?? 0),
        }
      },
      signal,
    }
  }

  private readRunState(
    jobId: string,
  ): { status: JobStatus; attempts: number; maxAttempts: number } | null {
    const row = this.sql
      .exec(`SELECT status, attempts, max_attempts FROM jobs WHERE id = ?`, jobId)
      .toArray()[0] as { status: JobStatus; attempts: number; max_attempts: number } | undefined
    return row ? { status: row.status, attempts: row.attempts, maxAttempts: row.max_attempts } : null
  }

  /**
   * Send one job event to every live socket that may observe that job — its
   * enqueuer's, and those `authorizeAllJobs` admits — reauthorizing each
   * reader so role revocation does not leave a stale one. A message that
   * carries no job reaches only `authorizeAllJobs` readers.
   */
  protected broadcast(message: ServerMessage, exclude?: WebSocket): void {
    const enqueuedBy = jobOf(message)?.enqueuedBy ?? null
    this.broadcastQueue = this.broadcastQueue.then(async () => {
      await Promise.all(
        this.getWebSockets().map(async (ws) => {
          if (ws === exclude) return
          try {
            const user = this.getAttachment(ws)
            if (!user) return
            const own = enqueuedBy !== null && enqueuedBy === user.userId
            if (!own && !(await this.authorizeAllJobs(user))) return
            if (await this.authorizeRead(user)) this.sendTo(ws, message)
          } catch {
            // Authorization failures deny this event without poisoning the queue.
          }
        }),
      )
    })
    this.state.waitUntil(this.broadcastQueue)
  }

  /** Whether this user may cancel or retry the job: theirs, or admitted to all. */
  private async mayManageJob(user: UserAttachment, jobId: string): Promise<boolean> {
    const row = this.sql.exec(`SELECT enqueued_by FROM jobs WHERE id = ?`, jobId).toArray()[0] as
      | { enqueued_by: string | null }
      | undefined
    // A missing job is answered by cancelJob/retryJob's own no-op.
    if (!row) return true
    if (row.enqueued_by !== null && row.enqueued_by === user.userId) return true
    return await this.authorizeAllJobs(user)
  }

  private async resolveAccess(
    user: UserAttachment,
  ): Promise<{ canRead: boolean; canWrite: boolean }> {
    const canRead = await this.authorizeRead(user)
    if (!canRead) return { canRead: false, canWrite: false }
    const canWrite = this.authorizeRead === this.authorizeWrite || (await this.authorizeWrite(user))
    return { canRead: true, canWrite }
  }

  // ==========================================================================
  // Scheduling / recovery / pruning
  // ==========================================================================

  private scheduleNextAlarm(): void {
    if (this.inFlight.size > 0) {
      // Keep the room active while the handler waits on external I/O.
      this.state.storage.setAlarm(Date.now() + BACKGROUND_ALARM_MS)
      return
    }
    const queued = this.sql
      .exec(
        `SELECT next_run_at FROM jobs
          WHERE status = 'queued'
          ORDER BY (next_run_at IS NULL) ASC, next_run_at ASC
          LIMIT 1`,
      )
      .toArray()[0] as { next_run_at: string | null } | undefined

    const now = Date.now()
    const targets: number[] = []
    if (queued) {
      const queuedAt = queued.next_run_at ? new Date(queued.next_run_at).getTime() : now
      targets.push(Number.isFinite(queuedAt) ? Math.max(now, queuedAt) : now)
    }

    const running = this.sql
      .exec(
        `SELECT started_at FROM jobs
          WHERE status = 'running'
          ORDER BY started_at ASC
          LIMIT 1`,
      )
      .toArray()[0] as { started_at: string | null } | undefined
    if (running) {
      const startedAt = running.started_at ? new Date(running.started_at).getTime() : Number.NaN
      targets.push(Number.isFinite(startedAt) ? Math.max(now, startedAt + RUNNING_STALE_MS) : now)
    }

    if (targets.length === 0) return
    // 50ms floor so we don't thrash the alarm with sub-tick re-arms.
    this.state.storage.setAlarm(Math.max(Math.min(...targets), now + 50))
  }

  private recoverStuckRunning(onStartup = false): void {
    const cutoff = new Date(Date.now() - RUNNING_STALE_MS).toISOString()
    const stuck = this.sql
      .exec(
        `SELECT id, attempts, max_attempts FROM jobs
          WHERE status = 'running' AND (? = 1 OR started_at IS NULL OR started_at <= ?)`,
        onStartup ? 1 : 0,
        cutoff,
      )
      .toArray() as { id: string; attempts: number; max_attempts: number }[]

    for (const r of stuck) {
      if (this.inFlight.has(r.id)) continue
      if (r.attempts >= r.max_attempts) {
        this.sql.exec(
          `UPDATE jobs
             SET status = 'failed',
                 error = 'Isolate recycled or wall time exceeded',
                 completed_at = ?,
                 checkpoint = NULL,
                 next_run_at = NULL
           WHERE id = ?`,
          new Date().toISOString(),
          r.id,
        )
      } else {
        this.sql.exec(
          `UPDATE jobs
             SET status = 'queued',
                 started_at = NULL,
                 next_run_at = ?,
                 error = 'Previous attempt killed mid-run; retrying',
                 progress = NULL,
                 progress_message = NULL
           WHERE id = ?`,
          new Date().toISOString(),
          r.id,
        )
      }
    }
  }

  private pruneExpired(): void {
    if (this.retentionMs === 0) return
    const cutoff = new Date(Date.now() - this.retentionMs).toISOString()
    this.sql.exec(
      `DELETE FROM jobs
        WHERE status IN ('succeeded', 'failed', 'canceled')
          AND completed_at IS NOT NULL
          AND completed_at < ?`,
      cutoff,
    )
  }

  // ==========================================================================
  // Read helpers
  // ==========================================================================

  /** Most recent jobs, live ones first; only `enqueuedBy`'s when it is given. */
  private getRecentJobs(limit: number, enqueuedBy: string | null): Job[] {
    if (enqueuedBy !== null) {
      const rows = this.sql
        .exec(
          `SELECT * FROM jobs
            WHERE enqueued_by = ?
            ORDER BY (status IN ('queued','running')) DESC, enqueued_at DESC
            LIMIT ?`,
          enqueuedBy,
          limit,
        )
        .toArray() as unknown as JobRow[]
      return rows.map(rowToJobView)
    }
    const rows = this.sql
      .exec(
        `SELECT * FROM jobs
          ORDER BY (status IN ('queued','running')) DESC, enqueued_at DESC
          LIMIT ?`,
        limit,
      )
      .toArray() as unknown as JobRow[]
    return rows.map(rowToJobView)
  }

  private getJobById(id: string): Job | null {
    const row = this.sql.exec(`SELECT * FROM jobs WHERE id = ?`, id).toArray()[0] as unknown as
      | JobRow
      | undefined
    return row ? rowToJobView(row) : null
  }

  // ==========================================================================
  // Handler — subclass implements
  // ==========================================================================

  /**
   * Run a single job. Return a value for success; throw for failure
   * (retried until attempts >= maxAttempts). Use `ctx.progress` for
   * progress, `ctx.continue(state)` to span multiple alarms, and
   * `ctx.signal` to honor client cancellations.
   */
  protected abstract onJob(job: Job<P>, ctx: JobContext): Promise<R | void> | R | void
}

// ============================================================================
// Cross-isolate enqueue helper
// ============================================================================

/**
 * Enqueue a job from worker code that has the DO namespace. Routed by
 * `roomId` (typically `app:<APP_NAME>`; pass different ids for sharded
 * queues). Returns the new jobId; throws on failure.
 *
 *   const jobId = await enqueueJob(
 *     env.JOB_ROOMS,
 *     `app:${env.APP_NAME}`,
 *     'ai-summarize',
 *     { text },
 *     { maxAttempts: 3 },
 *   )
 */
export async function enqueueJob(
  namespace: DurableObjectNamespace,
  roomId: string,
  type: string,
  payload?: unknown,
  options?: { maxAttempts?: number; enqueuedBy?: string },
): Promise<string> {
  const stub = namespace.get(namespace.idFromName(roomId))
  const res = await stub.fetch(
    new Request('https://job-room.internal/enqueue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type,
        payload,
        maxAttempts: options?.maxAttempts,
        enqueuedBy: options?.enqueuedBy,
      }),
    }),
  )
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`enqueueJob failed: ${res.status} ${text}`)
  }
  const data = (await res.json()) as { job?: { id?: string } }
  if (!data.job?.id) throw new Error('enqueueJob: malformed response')
  return data.job.id
}

/**
 * Read one job from worker code: its status, progress, result or error.
 * `null` when the room has no such job (never enqueued, or pruned after
 * `retentionMs`). Poll it to wait for a job enqueued from a server action.
 */
export async function getJob(
  namespace: DurableObjectNamespace,
  roomId: string,
  jobId: string,
): Promise<Job | null> {
  const stub = namespace.get(namespace.idFromName(roomId))
  const res = await stub.fetch(
    `https://job-room.internal/job?id=${encodeURIComponent(jobId)}`,
  )
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`getJob failed: ${res.status} ${await res.text().catch(() => '')}`)
  return ((await res.json()) as { job: Job }).job
}

/**
 * Cancel a job from worker code — a queued job never runs, and a running
 * handler's `ctx.signal` fires. Returns the job as it stands afterwards, or
 * `null` when the room has no such job. A finished job is left as it is.
 * This is trusted worker code: check that the caller may cancel the job
 * (`job.enqueuedBy`, via `getJob`) before calling it for them.
 */
export async function cancelJob(
  namespace: DurableObjectNamespace,
  roomId: string,
  jobId: string,
): Promise<Job | null> {
  const stub = namespace.get(namespace.idFromName(roomId))
  const res = await stub.fetch(
    new Request('https://job-room.internal/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId }),
    }),
  )
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`cancelJob failed: ${res.status} ${await res.text().catch(() => '')}`)
  return ((await res.json()) as { job: Job }).job
}

// ============================================================================
// Internals
// ============================================================================

interface JobRow {
  id: string
  type: string
  status: JobStatus
  payload: string | null
  result: string | null
  error: string | null
  progress: number | null
  progress_message: string | null
  checkpoint: string | null
  attempts: number
  max_attempts: number
  enqueued_at: string
  started_at: string | null
  completed_at: string | null
  enqueued_by: string | null
  next_run_at: string | null
}

function rowToJobView(row: JobRow): Job {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    payload: row.payload == null ? undefined : JSON.parse(row.payload),
    result: row.result == null ? undefined : JSON.parse(row.result),
    error: row.error ?? undefined,
    progress: row.progress ?? undefined,
    progressMessage: row.progress_message ?? undefined,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    enqueuedAt: row.enqueued_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    enqueuedBy: row.enqueued_by,
    resumeFrom: row.checkpoint == null ? undefined : JSON.parse(row.checkpoint),
  }
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    // Fallback so cyclic payloads don't break the insert.
    return JSON.stringify({ __unserializable__: String(value) })
  }
}

/** The job a job-event message is about, when it carries one. */
function jobOf(message: ServerMessage): Job | undefined {
  const payload = (message as { payload?: { job?: unknown } }).payload
  const job = payload?.job
  return job && typeof job === 'object' ? (job as Job) : undefined
}

function notYourJobError(operation: string, jobId: string): string {
  return `${operation} refused: job ${jobId} was enqueued by another user`
}
