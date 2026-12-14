/** Values shared by the built-in rooms and their React hooks. */

export interface CanvasShape {
  id: string
  type: string
  x: number
  y: number
  width: number
  height: number
  rotation?: number
  props: Record<string, unknown>
  createdBy: string
  createdAt: string
  updatedAt: string
}

export interface Viewport {
  userId: string
  x: number
  y: number
  width: number
  height: number
  zoom: number
}

export interface PresencePeer {
  userId: string
  userName: string
  joinedAt: string
  /** Small per-user state (cursor, typing, viewport, etc.) */
  state: Record<string, unknown>
}

export interface CronExecution {
  taskName: string
  startedAt: string
  completedAt: string | null
  success: boolean
  durationMs: number
  error?: string
}

export interface CronTaskState {
  name: string
  intervalMinutes: number | null
  schedule: string | null
  timezone: string | null
  paused: boolean
  lastRunAt: string | null
  nextRunAt: string | null
  /**
   * Present when the task's configuration in src/cron.ts is invalid: it is
   * not scheduled and cannot be triggered until fixed. The other tasks run.
   */
  configError?: string
}

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled'

export interface JobView<P = unknown, R = unknown> {
  id: string
  type: string
  status: JobStatus
  payload?: P
  result?: R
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
}
