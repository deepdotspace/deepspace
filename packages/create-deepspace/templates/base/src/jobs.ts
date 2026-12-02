/**
 * Background-job handler — invoked by AppJobRoom (worker.ts) for every
 * job picked up from the queue. Dispatch on `job.type` and return a
 * result (captured as `job.result`) or throw to fail (retried up to
 * `maxAttempts`, then permanently marked failed). When a retry cannot
 * help (out of credits, bad input), throw `NonRetryableJobError` from
 * `deepspace/worker`: the job fails at once with that message.
 *
 * Use this for any work that needs to outlive the HTTP response:
 *   - AI generation that exceeds Cloudflare's 30-second waitUntil window
 *   - Export / render pipelines
 *   - Bulk imports, fan-out side effects
 *
 * Enqueue from a client with the `useJobs(roomId)` hook, or from
 * worker-side code (an HTTP route, an action, a cron task) with
 * `enqueueJob(env.JOB_ROOMS, \`app:${env.DEEPSPACE_APP_ID}\`, type, payload,
 * { enqueuedBy: userId })`.
 *
 * Identity: `job.enqueuedBy` is the user who enqueued the job (the verified
 * socket user, or the `enqueuedBy` worker code passed) and the identity to
 * authorize against. `job.payload` is whatever the caller sent — any member
 * can enqueue any client-allowed type with any payload — so never act for
 * `payload.userId`. A member sees, cancels and retries only their own jobs;
 * admins see every job (`authorizeAllJobs` in worker.ts). Limit the types
 * clients may enqueue with `clientJobTypes` when a job must only start after
 * an action has checked something.
 *
 * Long-running progress / checkpoint guidance:
 *   - `ctx.progress(0..1, msg?)` publishes a real-time update over the
 *     room's WebSocket so subscribers see progress without polling.
 *   - `ctx.continue(state, { afterMs })` yields and resumes on the next
 *     alarm with `job.resumeFrom = state` — use this for work that
 *     exceeds the 15-minute per-alarm wall-time ceiling.
 *   - `ctx.signal` is an AbortSignal that fires when a client cancels;
 *     forward it to `fetch` and check `.aborted` at loop suspension
 *     points.
 *
 * Example:
 *
 *   export async function runJob(job: Job, ctx: JobContext, env: Env) {
 *     switch (job.type) {
 *       case 'ai-summarize': {
 *         const { text } = job.payload as { text: string }
 *         ctx.progress(0.1, 'starting')
 *         const summary = await summarize(text, { signal: ctx.signal })
 *         return { summary }
 *       }
 *       default:
 *         throw new Error(`Unknown job type: ${job.type}`)
 *     }
 *   }
 */

import type { Job, JobContext } from 'deepspace/worker'

export async function runJob(
  _job: Job,
  _ctx: JobContext,
  _env: unknown,
): Promise<void> {
  // No-op — implement your job handlers here. Dispatch on `_job.type`.
}
