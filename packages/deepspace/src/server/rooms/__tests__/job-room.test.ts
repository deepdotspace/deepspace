/**
 * JobRoom unit tests — exercises the end-to-end lifecycle of a job
 * (enqueue → run → succeeded/failed/canceled) against a better-sqlite3
 * shim, the same harness style cron-room.test.ts uses.
 *
 * The tests target behaviors that are easy to regress and hard to catch
 * in integration:
 *
 *   1. Successful run: enqueue → drain → succeeded with the captured result.
 *   2. Failure with retries: a handler that throws once is retried; only
 *      after `maxAttempts` is the row marked failed.
 *   3. Cancellation: a JOB_CANCEL frame in flight aborts the in-isolate
 *      AbortSignal and marks the row canceled even if the handler ignores it.
 *   4. ctx.continue: a handler that yields once resumes with the previous
 *      checkpoint as `job.resumeFrom`.
 *   5. Crash recovery: a new room promptly reclaims interrupted `running`
 *      rows, while the old handler cannot overwrite a recovered attempt.
 *
 * The handler closures inside each test are the public contract the
 * SDK ships — if any of these break, an app's job handler breaks too.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import { JobRoom, NonRetryableJobError, cancelJob, getJob, type Job, type JobContext } from '../job-room'
import { MSG } from '../../../shared/protocol/constants'
import type { ServerMessage } from '../../../shared/protocol/messages'
import type { UserAttachment } from '../base-room'

/** The discriminated `job.update` variant of the server-message union. */
type JobUpdateMessage = Extract<ServerMessage, { type: typeof MSG.JOB_UPDATE }>
/** Read a JOB_UPDATE message's payload with its real (typed) shape. */
function jobPayload(m: ServerMessage): JobUpdateMessage['payload'] {
  return (m as JobUpdateMessage).payload
}

// BaseRoom's constructor calls `new WebSocketRequestResponsePair(...)`
// which only exists in workerd. Vitest runs under node — stub it.
;(globalThis as { WebSocketRequestResponsePair?: unknown }).WebSocketRequestResponsePair ??= class {
  constructor(_req: string, _resp: string) {}
}

// ---------------------------------------------------------------------------
// SqlStorage shim — same pattern as cron-room.test.ts.
// ---------------------------------------------------------------------------

function makeSql(db: Database.Database): SqlStorage {
  return {
    exec(query: string, ...bindings: unknown[]): { toArray: () => unknown[] } {
      const trimmed = query.trim()
      const isSelect = /^(SELECT|PRAGMA)/i.test(trimmed)

      if (bindings.length === 0 && !isSelect) {
        db.exec(query)
        return { toArray: () => [] }
      }

      const stmt = db.prepare(query)
      if (isSelect) {
        const rows = stmt.all(...bindings)
        return { toArray: () => rows }
      }
      stmt.run(...bindings)
      return { toArray: () => [] }
    },
    get databaseSize(): number {
      return 0
    },
    Cursor: undefined as unknown as SqlStorage['Cursor'],
    Statement: undefined as unknown as SqlStorage['Statement'],
  } as unknown as SqlStorage
}

function makeState(
  db: Database.Database,
  webSockets: WebSocket[] = [],
): {
  state: DurableObjectState
  alarms: number[]
  settled(): Promise<void>
} {
  const alarms: number[] = []
  const pending: Promise<unknown>[] = []
  const state = {
    storage: {
      sql: makeSql(db),
      setAlarm(time: number) {
        alarms.push(time)
      },
    },
    setWebSocketAutoResponse() {},
    getWebSockets(): WebSocket[] {
      return webSockets
    },
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise)
    },
    acceptWebSocket() {},
  } as unknown as DurableObjectState
  return {
    state,
    alarms,
    settled: async () => {
      await Promise.all(pending)
    },
  }
}

// ---------------------------------------------------------------------------
// Test-driven concrete subclass. Captures every broadcast and exposes the
// protected handler + alarm + onMessage so tests can drive them directly.
// ---------------------------------------------------------------------------

type Handler = (job: Job, ctx: JobContext) => Promise<unknown> | unknown

class TestJobRoom extends JobRoom {
  public broadcasts: ServerMessage[] = []
  /** Per-socket sends (sendTo). Captured so tests can assert that the
   * enqueue ack with `requestId` is delivered only to the originator. */
  public directSends: ServerMessage[] = []
  public directRecipients: WebSocket[] = []
  public handler: Handler = () => undefined

  protected async onJob(job: Job, ctx: JobContext) {
    return await this.handler(job, ctx)
  }

  protected broadcast(message: ServerMessage, exclude?: WebSocket): void {
    this.broadcasts.push(message)
    super.broadcast(message, exclude)
  }

  protected sendTo(ws: WebSocket, message: ServerMessage): void {
    this.directRecipients.push(ws)
    this.directSends.push(message)
  }

  public init(): void {
    ;(this as unknown as { ensureInitialized(): void }).ensureInitialized()
  }

  public runAlarm(): Promise<void> {
    return (this as unknown as { onAlarm(): Promise<void> }).onAlarm()
  }

  public dispatch(
    message: { type: string; payload: Record<string, unknown> },
    user: UserAttachment = { userId: 'tester', userName: 't', userEmail: '', role: 'member' },
  ): Promise<void> {
    const ws = { serializeAttachment() {} } as unknown as WebSocket
    return Promise.resolve(
      (
        this as unknown as {
          onMessage(ws: WebSocket, user: unknown, message: unknown): void | Promise<void>
        }
      ).onMessage(ws, user, message),
    )
  }

  public connect(user: UserAttachment): Promise<UserAttachment | void> {
    const ws = {} as WebSocket
    return Promise.resolve(
      (
        this as unknown as {
          onConnect(
            ws: WebSocket,
            user: UserAttachment,
          ): UserAttachment | void | Promise<UserAttachment | void>
        }
      ).onConnect(ws, user),
    )
  }
}

function makeRoom(db: Database.Database, handler: Handler = () => undefined): TestJobRoom {
  const { state } = makeState(db)
  // `retryBackoffMs: 0` makes the next alarm pick up a re-queued job
  // immediately. In production the default is 1000ms.
  const room = new TestJobRoom(state, {}, { retryBackoffMs: 0 })
  room.handler = handler
  room.init()
  return room
}

// ---------------------------------------------------------------------------
// Lifecycle tests
// ---------------------------------------------------------------------------

describe('JobRoom — authorization', () => {
  it('keeps anonymous and viewer connections read-only', async () => {
    const db = new Database(':memory:')
    const room = makeRoom(db)

    const attachment = await room.connect({
      userId: 'anon-1',
      userName: 'Anonymous',
      userEmail: '',
      role: 'viewer',
    })
    expect(attachment).toMatchObject({ canWrite: false })
    expect(room.directSends).toContainEqual({
      type: MSG.AUTH,
      payload: { canWrite: false },
    })

    await room.dispatch(
      { type: MSG.JOB_ENQUEUE, payload: { requestId: 'r', type: 'blocked' } },
      { userId: 'anon-1', userName: 'Anonymous', userEmail: '', role: 'viewer' },
    )

    const count = db.prepare('SELECT COUNT(*) AS count FROM jobs').get() as { count: number }
    expect(count.count).toBe(0)
    expect(room.directSends.at(-1)).toMatchObject({
      type: MSG.ERROR,
      payload: { error: expect.stringContaining('Write access denied') },
    })
  })

  it('reauthorizes every live job payload after access is revoked', async () => {
    const db = new Database(':memory:')
    const allowedUsers = new Set(['allowed'])
    const allowed = {
      deserializeAttachment: () => ({ userId: 'allowed', userName: '', userEmail: '' }),
    } as unknown as WebSocket
    const denied = {
      deserializeAttachment: () => ({ userId: 'denied', userName: '', userEmail: '' }),
    } as unknown as WebSocket
    const { state, settled } = makeState(db, [allowed, denied])
    const room = new TestJobRoom(
      state,
      {},
      {
        authorizeRead: (user) => allowedUsers.has(user.userId),
      },
    )
    room.init()
    room.enqueue('secret', { token: 'do-not-leak' }, { enqueuedBy: 'allowed' })
    await settled()

    expect(room.directRecipients).toEqual([allowed])
    room.directSends = []
    room.directRecipients = []

    allowedUsers.clear()
    room.enqueue('new-secret', { token: 'still-private' }, { enqueuedBy: 'allowed' })
    await settled()
    expect(room.directRecipients).toEqual([])

    const attachment = await room.connect({
      userId: 'anon-1',
      userName: 'Anonymous',
      userEmail: '',
      role: 'viewer',
    })
    expect(attachment).toMatchObject({ canWrite: false })
    const snapshot = room.directSends.find(
      (message) => message.type === MSG.JOB_UPDATE && jobPayload(message).kind === 'snapshot',
    )
    expect(snapshot && jobPayload(snapshot)).toMatchObject({ kind: 'snapshot', jobs: [] })
  })

  it('rechecks a denied connection so promotion can authorize its next mutation', async () => {
    const db = new Database(':memory:')
    let canWrite = false
    const room = new TestJobRoom(makeState(db).state, {}, { authorizeWrite: () => canWrite })
    room.init()
    const attachment = (await room.connect({
      userId: 'user-1',
      userName: 'User',
      userEmail: '',
      role: 'viewer',
    })) as UserAttachment

    await room.dispatch(
      { type: MSG.JOB_ENQUEUE, payload: { requestId: 'blocked', type: 'example' } },
      attachment,
    )
    expect(db.prepare('SELECT COUNT(*) AS count FROM jobs').get()).toEqual({ count: 0 })

    canWrite = true
    await room.dispatch(
      { type: MSG.JOB_ENQUEUE, payload: { requestId: 'allowed', type: 'example' } },
      attachment,
    )

    expect(room.directSends).toContainEqual({ type: MSG.AUTH, payload: { canWrite: true } })
    expect(db.prepare('SELECT COUNT(*) AS count FROM jobs').get()).toEqual({ count: 1 })
  })
})

describe('JobRoom — per-user job visibility', () => {
  function socketFor(userId: string): WebSocket {
    return {
      deserializeAttachment: () => ({ userId, userName: userId, userEmail: '', role: 'member' }),
      serializeAttachment() {},
    } as unknown as WebSocket
  }
  const member = (userId: string): UserAttachment => ({
    userId,
    userName: userId,
    userEmail: '',
    role: 'member',
  })
  const snapshotJobs = (room: TestJobRoom): Job[] => {
    const snapshot = room.directSends.find(
      (message) => message.type === MSG.JOB_UPDATE && jobPayload(message).kind === 'snapshot',
    )
    return snapshot ? (jobPayload(snapshot) as { jobs: Job[] }).jobs : []
  }

  it("delivers a job's events and snapshot only to the user who enqueued it", async () => {
    const db = new Database(':memory:')
    const alice = socketFor('alice')
    const bob = socketFor('bob')
    const { state, settled } = makeState(db, [alice, bob])
    const room = new TestJobRoom(state, {}, {})
    room.init()

    await room.dispatch(
      {
        type: MSG.JOB_ENQUEUE,
        payload: { requestId: 'r1', type: 'transcribe', payload: { meetingId: 'm1' } },
      },
      member('alice'),
    )
    room.enqueue('summarize', { meetingId: 'm1' }, { enqueuedBy: 'alice' })
    room.enqueue('reindex', {})
    await settled()

    // Alice's live socket hears both of her jobs; bob hears nothing, and the
    // server-enqueued job reaches neither member.
    expect(room.directRecipients.filter((ws) => ws === bob)).toEqual([])
    expect(room.directRecipients.filter((ws) => ws === alice).length).toBe(2)

    room.directSends = []
    await room.connect(member('bob'))
    expect(snapshotJobs(room)).toEqual([])

    room.directSends = []
    await room.connect(member('alice'))
    expect(
      snapshotJobs(room)
        .map((job) => job.type)
        .sort(),
    ).toEqual(['summarize', 'transcribe'])
  })

  it("refuses to cancel or retry another user's job", async () => {
    const db = new Database(':memory:')
    const room = makeRoom(db)
    const job = room.enqueue('summarize', {}, { enqueuedBy: 'alice' })

    await room.dispatch({ type: MSG.JOB_CANCEL, payload: { jobId: job.id } }, member('bob'))
    expect(db.prepare('SELECT status FROM jobs').get()).toEqual({ status: 'queued' })
    expect(room.directSends.at(-1)).toMatchObject({
      type: MSG.ERROR,
      payload: { error: expect.stringContaining('enqueued by another user') },
    })

    await room.dispatch({ type: MSG.JOB_CANCEL, payload: { jobId: job.id } }, member('alice'))
    expect(db.prepare('SELECT status FROM jobs').get()).toEqual({ status: 'canceled' })

    await room.dispatch({ type: MSG.JOB_RETRY, payload: { jobId: job.id } }, member('bob'))
    expect(db.prepare('SELECT status FROM jobs').get()).toEqual({ status: 'canceled' })
  })

  it('admits authorizeAllJobs readers to every job, including server-enqueued ones', async () => {
    const db = new Database(':memory:')
    const admin = socketFor('admin')
    const bob = socketFor('bob')
    const { state, settled } = makeState(db, [admin, bob])
    const room = new TestJobRoom(
      state,
      {},
      { authorizeAllJobs: (user) => user.userId === 'admin' },
    )
    room.init()

    const job = room.enqueue('summarize', {}, { enqueuedBy: 'alice' })
    room.enqueue('reindex', {})
    await settled()
    expect(room.directRecipients).toEqual([admin, admin])

    room.directSends = []
    await room.connect(member('admin'))
    expect(snapshotJobs(room)).toHaveLength(2)

    await room.dispatch({ type: MSG.JOB_CANCEL, payload: { jobId: job.id } }, member('admin'))
    expect(db.prepare('SELECT status FROM jobs WHERE id = ?').get(job.id)).toEqual({
      status: 'canceled',
    })
  })

  it('refuses client enqueues of types outside clientJobTypes, but not server ones', async () => {
    const db = new Database(':memory:')
    const room = new TestJobRoom(makeState(db).state, {}, { clientJobTypes: ['transcribe'] })
    room.init()

    await room.dispatch(
      { type: MSG.JOB_ENQUEUE, payload: { requestId: 'r', type: 'grant-credits' } },
      member('mallory'),
    )
    expect(db.prepare('SELECT COUNT(*) AS count FROM jobs').get()).toEqual({ count: 0 })
    expect(room.directSends.at(-1)).toMatchObject({
      type: MSG.ACK,
      payload: {
        requestId: 'r',
        success: false,
        error: expect.stringContaining('not enqueued by clients'),
      },
    })

    await room.dispatch(
      { type: MSG.JOB_ENQUEUE, payload: { requestId: 'r', type: 'transcribe' } },
      member('mallory'),
    )
    room.enqueue('grant-credits', {}, { enqueuedBy: 'mallory' })
    expect(db.prepare('SELECT COUNT(*) AS count FROM jobs').get()).toEqual({ count: 2 })
  })
})

describe('JobRoom — worker-side getJob and cancelJob', () => {
  /** A namespace whose single stub is this room's own fetch. */
  function namespaceFor(room: TestJobRoom): DurableObjectNamespace {
    return {
      idFromName: (name: string) => name,
      get: () => ({ fetch: (input: RequestInfo) => room.fetch(new Request(input)) }),
    } as unknown as DurableObjectNamespace
  }

  it('reads a job, cancels a queued one, and answers null for an unknown id', async () => {
    const db = new Database(':memory:')
    const room = makeRoom(db)
    const ns = namespaceFor(room)
    const job = room.enqueue('summarize', { meetingId: 'm1' }, { enqueuedBy: 'alice' })

    expect(await getJob(ns, 'app:x', job.id)).toMatchObject({
      id: job.id,
      status: 'queued',
      enqueuedBy: 'alice',
    })
    expect(await cancelJob(ns, 'app:x', job.id)).toMatchObject({ status: 'canceled' })
    await room.runAlarm()
    expect(await getJob(ns, 'app:x', job.id)).toMatchObject({ status: 'canceled' })
    expect(await getJob(ns, 'app:x', 'missing')).toBeNull()
    expect(await cancelJob(ns, 'app:x', 'missing')).toBeNull()
  })

  it('answers only the exact internal paths, not a public route that ends the same way', async () => {
    const db = new Database(':memory:')
    const room = makeRoom(db)
    const job = room.enqueue('summarize', {}, { enqueuedBy: 'alice' })
    // What the app's public GET /ws/jobs/:roomId route would forward for roomId "job".
    const response = await room.fetch(new Request(`https://app.test/ws/jobs/job?id=${job.id}`))
    expect(response.status).toBe(404)
    expect(await response.text()).not.toContain(job.id)
  })
})
describe('JobRoom — success path', () => {
  it('enqueues, runs onJob, and marks the row succeeded with the result', async () => {
    const db = new Database(':memory:')
    const room = makeRoom(db, async (job) => {
      // Echo the payload back as the result so the test can assert round-trip.
      return { echoed: (job.payload as { input: string }).input }
    })

    await room.dispatch({
      type: MSG.JOB_ENQUEUE,
      payload: { requestId: 'req-1', type: 'echo', payload: { input: 'hi' } },
    })

    // Before draining, the row is queued. The enqueue path scopes the
    // requestId-echoing ack to the originator (via sendTo) and broadcasts
    // a copy without the requestId to all other subscribers.
    const queued = db.prepare(`SELECT status FROM jobs`).get() as { status: string }
    expect(queued.status).toBe('queued')

    const enqueueAck = room.directSends.find(
      (m) => m.type === MSG.JOB_UPDATE && jobPayload(m).kind === 'enqueued',
    )
    expect(enqueueAck).toBeDefined()
    expect(jobPayload(enqueueAck!).requestId).toBe('req-1')

    const enqueueBroadcast = room.broadcasts.find(
      (m) => m.type === MSG.JOB_UPDATE && jobPayload(m).kind === 'enqueued',
    )
    expect(enqueueBroadcast).toBeDefined()
    expect(jobPayload(enqueueBroadcast!).requestId).toBeUndefined()

    await room.runAlarm()

    const final = db.prepare(`SELECT status, result, error, attempts FROM jobs`).get() as {
      status: string
      result: string
      error: string | null
      attempts: number
    }
    expect(final.status).toBe('succeeded')
    expect(JSON.parse(final.result)).toEqual({ echoed: 'hi' })
    expect(final.error).toBeNull()
    expect(final.attempts).toBe(1)

    const succeeded = room.broadcasts.find(
      (m) => m.type === MSG.JOB_UPDATE && jobPayload(m).kind === 'succeeded',
    )
    expect(succeeded).toBeDefined()
  })
})

describe('JobRoom — failure + retry', () => {
  // These tests deliberately throw from the handler; JobRoom logs each failed
  // attempt via console.error by design. Silence it so the intentional errors
  // don't masquerade as test failures in the output.
  let errSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    errSpy.mockRestore()
  })

  // Each retry consumes its own alarm tick (drainDueJobs freezes the
  // cutoff at the start of the drain so re-queued rows fall out of the
  // current tick and pick up on the next alarm). Tests fire the alarm
  // once per attempt to mirror that.
  it('logs the thrown MESSAGE, not a bare Error object', async () => {
    // Workers Logs drops a logged Error OBJECT's message (frames survive) —
    // the exact defect loggableError closes. A revert to
    // `console.error(prefix, e)` re-hides every failed job's reason in every
    // deployed app, invisibly; this pins the string form at the call site.
    const db = new Database(':memory:')
    const room = makeRoom(db, () => {
      throw new Error('R2 object not found: avatars/u1.png')
    })
    await room.dispatch({
      type: MSG.JOB_ENQUEUE,
      payload: { requestId: 'r-log', type: 'resize', maxAttempts: 1 },
    })
    await room.runAlarm()
    const logged = errSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n')
    expect(logged).toContain('R2 object not found: avatars/u1.png')
    expect(
      errSpy.mock.calls.every((args: unknown[]) => args.every((a) => typeof a === 'string')),
    ).toBe(true)
  })

  it('retries a flaky job and eventually succeeds within maxAttempts', async () => {
    const db = new Database(':memory:')
    let calls = 0
    const room = makeRoom(db, async () => {
      calls++
      if (calls < 3) throw new Error(`boom-${calls}`)
      return 'finally ok'
    })

    await room.dispatch({
      type: MSG.JOB_ENQUEUE,
      payload: { requestId: 'r', type: 'flaky', maxAttempts: 5 },
    })
    await room.runAlarm() // attempt 1 → fail
    await room.runAlarm() // attempt 2 → fail
    await room.runAlarm() // attempt 3 → succeed

    const final = db.prepare(`SELECT status, attempts, result FROM jobs`).get() as Record<
      string,
      unknown
    >
    expect(final.status).toBe('succeeded')
    expect(final.attempts).toBe(3)
    expect(JSON.parse(final.result as string)).toBe('finally ok')
    expect(calls).toBe(3)

    // Each failed attempt should have emitted a 'retried' broadcast
    // before the eventual success.
    const retried = room.broadcasts.filter(
      (m) => m.type === MSG.JOB_UPDATE && jobPayload(m).kind === 'retried',
    )
    expect(retried).toHaveLength(2)
  })

  it('marks the row failed once attempts >= maxAttempts', async () => {
    const db = new Database(':memory:')
    let calls = 0
    const room = makeRoom(db, async () => {
      calls++
      throw new Error('never works')
    })

    await room.dispatch({
      type: MSG.JOB_ENQUEUE,
      payload: { requestId: 'r', type: 'broken', maxAttempts: 2 },
    })
    await room.runAlarm() // attempt 1 → retry
    await room.runAlarm() // attempt 2 → fail permanently

    const final = db.prepare(`SELECT status, attempts, error FROM jobs`).get() as Record<
      string,
      unknown
    >
    expect(final.status).toBe('failed')
    expect(final.attempts).toBe(2)
    expect(final.error).toBe('never works')
    expect(calls).toBe(2)
  })

  it('honors a max_attempts the handler lowered during its own run', async () => {
    // ToLife, 2026-11-23: a parse job hit a 402, capped max_attempts to the
    // attempts used and rethrew. The retry decision read max_attempts from
    // the row as it was BEFORE the run, so the job ran once more; that run
    // failed differently and its error replaced the real reason.
    const db = new Database(':memory:')
    let calls = 0
    const room = makeRoom(db, async (job) => {
      calls++
      if (calls > 1) throw new Error('The parse sandbox expired before finishing.')
      db.prepare(`UPDATE jobs SET max_attempts = attempts WHERE id = ?`).run(job.id)
      throw new Error('Your credits ran out.')
    })

    await room.dispatch({
      type: MSG.JOB_ENQUEUE,
      payload: { requestId: 'r', type: 'parse', maxAttempts: 3 },
    })
    await room.runAlarm()
    await room.runAlarm()

    const final = db.prepare(`SELECT status, attempts, error FROM jobs`).get() as Record<
      string,
      unknown
    >
    expect(calls).toBe(1)
    expect(final.status).toBe('failed')
    expect(final.attempts).toBe(1)
    expect(final.error).toBe('Your credits ran out.')
    const kinds = room.broadcasts
      .filter((m) => m.type === MSG.JOB_UPDATE)
      .map((m) => jobPayload(m).kind)
    expect(kinds).not.toContain('retried')
    expect(kinds).toContain('failed')
  })

  it('fails at once with the message of a NonRetryableJobError, and a manual retry still runs', async () => {
    const db = new Database(':memory:')
    let calls = 0
    const room = makeRoom(db, async () => {
      calls++
      if (calls === 1) throw new NonRetryableJobError('Your credits ran out.')
      return 'parsed'
    })

    await room.dispatch({
      type: MSG.JOB_ENQUEUE,
      payload: { requestId: 'r', type: 'parse', maxAttempts: 3 },
    })
    await room.runAlarm()
    await room.runAlarm()

    const failed = db.prepare(`SELECT id, status, attempts, error FROM jobs`).get() as Record<
      string,
      unknown
    >
    expect(calls).toBe(1)
    expect(failed.status).toBe('failed')
    expect(failed.attempts).toBe(1)
    expect(failed.error).toBe('Your credits ran out.')

    // Terminal for automatic retries only: a person can still retry it.
    await room.dispatch({ type: MSG.JOB_RETRY, payload: { jobId: failed.id } })
    await room.runAlarm()
    const retried = db.prepare(`SELECT status, result FROM jobs`).get() as Record<string, unknown>
    expect(calls).toBe(2)
    expect(retried.status).toBe('succeeded')
    expect(JSON.parse(retried.result as string)).toBe('parsed')
  })
})

describe('JobRoom — cancellation', () => {
  it('aborts an in-flight handler when JOB_CANCEL arrives', async () => {
    const db = new Database(':memory:')
    let abortObserved = false
    let jobIdInsideHandler = ''
    const room = makeRoom(db, async (job, ctx) => {
      jobIdInsideHandler = job.id
      // Simulate the handler "racing" the cancel: it observes the signal
      // mid-flight as it would in real code that loops on `signal.aborted`.
      // We pre-arrange the cancel via dispatch BEFORE awaiting so the
      // controller is aborted by the time we look.
      await room.dispatch({ type: MSG.JOB_CANCEL, payload: { jobId: job.id } })
      abortObserved = ctx.signal.aborted
      return 'this return value should be discarded'
    })

    await room.dispatch({
      type: MSG.JOB_ENQUEUE,
      payload: { requestId: 'r', type: 'long' },
    })
    await room.runAlarm()

    expect(jobIdInsideHandler).not.toBe('')
    expect(abortObserved).toBe(true)
    const final = db.prepare(`SELECT status FROM jobs`).get() as { status: string }
    expect(final.status).toBe('canceled')

    const canceled = room.broadcasts.find(
      (m) => m.type === MSG.JOB_UPDATE && jobPayload(m).kind === 'canceled',
    )
    expect(canceled).toBeDefined()
  })
})

describe('JobRoom — background execution', () => {
  afterEach(() => vi.useRealTimers())

  function deferredResult() {
    let resolve!: (value: string) => void
    const promise = new Promise<string>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }

  it('returns from alarms, keeps a long attempt live, and serializes the next job', async () => {
    vi.useFakeTimers()
    const db = new Database(':memory:')
    const { state, alarms, settled } = makeState(db)
    const room = new TestJobRoom(state, {}, { backgroundJobTypes: ['sandbox'] })
    const release = deferredResult()
    const started: string[] = []
    room.handler = (job) => {
      started.push(job.type)
      return job.type === 'sandbox' ? release.promise : 'second result'
    }
    const first = room.enqueue('sandbox', {})
    const second = room.enqueue('ordinary', {})

    await room.runAlarm()
    expect(started).toEqual(['sandbox'])
    expect(db.prepare('SELECT status FROM jobs WHERE id = ?').get(first.id)).toEqual({
      status: 'running',
    })

    // No model response yet, even after the former 16-minute stale boundary.
    vi.setSystemTime(Date.now() + 20 * 60_000)
    await room.runAlarm()
    await room.runAlarm()
    expect(started).toEqual(['sandbox'])
    expect(db.prepare('SELECT status, attempts FROM jobs WHERE id = ?').get(first.id)).toEqual({
      status: 'running',
      attempts: 1,
    })
    expect(db.prepare('SELECT status FROM jobs WHERE id = ?').get(second.id)).toEqual({
      status: 'queued',
    })
    expect(alarms.at(-1)).toBe(Date.now() + 30_000)

    release.resolve('document result')
    await settled()
    expect(alarms.at(-1)).toBe(Date.now() + 50)
    await room.runAlarm()
    expect(started).toEqual(['sandbox', 'ordinary'])
    expect(db.prepare('SELECT status, result FROM jobs WHERE id = ?').get(first.id)).toEqual({
      status: 'succeeded',
      result: JSON.stringify('document result'),
    })
    expect(db.prepare('SELECT status FROM jobs WHERE id = ?').get(second.id)).toEqual({
      status: 'succeeded',
    })
    db.close()
  })

  it('preserves a manual retry while the canceled handler is still unwinding', async () => {
    const db = new Database(':memory:')
    const { state, settled } = makeState(db)
    const room = new TestJobRoom(state, {}, { backgroundJobTypes: ['sandbox'] })
    const release = deferredResult()
    let calls = 0
    let signal: AbortSignal | undefined
    room.handler = (_, ctx) => {
      signal = ctx.signal
      return ++calls === 1 ? release.promise : 'retried result'
    }
    // The default dispatch user cancels and retries its own job.
    const job = room.enqueue('sandbox', {}, { enqueuedBy: 'tester' })
    await room.runAlarm()
    await room.dispatch({ type: MSG.JOB_CANCEL, payload: { jobId: job.id } })
    expect(signal?.aborted).toBe(true)
    await room.dispatch({ type: MSG.JOB_RETRY, payload: { jobId: job.id } })
    await room.runAlarm()
    expect(calls).toBe(1)

    release.resolve('discarded result')
    await settled()
    expect(db.prepare('SELECT status, result FROM jobs WHERE id = ?').get(job.id)).toEqual({
      status: 'queued',
      result: null,
    })
    await room.runAlarm()
    await settled()
    expect(calls).toBe(2)
    expect(
      db.prepare('SELECT status, result, attempts FROM jobs WHERE id = ?').get(job.id),
    ).toEqual({ status: 'succeeded', result: JSON.stringify('retried result'), attempts: 2 })
    db.close()
  })

  it('retries a failed background attempt using the existing retry budget', async () => {
    const db = new Database(':memory:')
    const { state, settled } = makeState(db)
    const room = new TestJobRoom(state, {}, { backgroundJobTypes: ['sandbox'], retryBackoffMs: 0 })
    room.handler = (job) => {
      if (job.attempts === 1) throw new Error('temporary failure')
      return 'done'
    }
    const job = room.enqueue('sandbox', {}, { maxAttempts: 2 })
    await room.runAlarm()
    await settled()
    expect(db.prepare('SELECT status FROM jobs WHERE id = ?').get(job.id)).toEqual({
      status: 'queued',
    })
    await room.runAlarm()
    await settled()
    expect(db.prepare('SELECT status, attempts FROM jobs WHERE id = ?').get(job.id)).toEqual({
      status: 'succeeded',
      attempts: 2,
    })
    db.close()
  })

  it('persists and resumes a checkpoint from a background handler', async () => {
    const db = new Database(':memory:')
    const { state, settled } = makeState(db)
    const room = new TestJobRoom(state, {}, { backgroundJobTypes: ['sandbox'] })
    const seen: unknown[] = []
    room.handler = (job, ctx) => {
      seen.push(job.resumeFrom)
      if (!job.resumeFrom) ctx.continue({ page: 50 })
      else return 'remaining pages done'
    }
    const job = room.enqueue('sandbox', {})
    await room.runAlarm()
    await settled()
    expect(db.prepare('SELECT status, checkpoint FROM jobs WHERE id = ?').get(job.id)).toEqual({
      status: 'queued',
      checkpoint: JSON.stringify({ page: 50 }),
    })
    await room.runAlarm()
    await settled()
    expect(seen).toEqual([undefined, { page: 50 }])
    expect(db.prepare('SELECT status FROM jobs WHERE id = ?').get(job.id)).toEqual({
      status: 'succeeded',
    })
    db.close()
  })
})

describe('JobRoom — ctx.continue checkpoint', () => {
  it('passes the previous checkpoint as job.resumeFrom on the next tick', async () => {
    const db = new Database(':memory:')
    const seenResumeFrom: unknown[] = []
    const room = makeRoom(db, async (job, ctx) => {
      seenResumeFrom.push(job.resumeFrom)
      const previous = (job.resumeFrom as { i?: number } | undefined)?.i ?? 0
      if (previous < 2) {
        ctx.continue({ i: previous + 1 })
        return
      }
      return { done: previous }
    })

    await room.dispatch({
      type: MSG.JOB_ENQUEUE,
      payload: { requestId: 'r', type: 'multi' },
    })

    await room.runAlarm() // round 1: continue({i:1})
    await room.runAlarm() // round 2: continue({i:2})
    await room.runAlarm() // round 3: returns done

    expect(seenResumeFrom).toEqual([undefined, { i: 1 }, { i: 2 }])
    const final = db.prepare(`SELECT status, result FROM jobs`).get() as Record<string, unknown>
    expect(final.status).toBe('succeeded')
    expect(JSON.parse(final.result as string)).toEqual({ done: 2 })
  })
})

describe('JobRoom — crash recovery', () => {
  it('reclaims a recent orphan before a later queued job', async () => {
    vi.useFakeTimers()
    try {
      const now = new Date('2026-08-02T12:00:00.000Z')
      vi.setSystemTime(now)
      const db = new Database(':memory:')
      new TestJobRoom(makeState(db).state, {}).init()

      const startedAt = new Date(now.getTime() - 5 * 60_000)
      const queuedAt = new Date(now.getTime() + 2 * 60_000)
      db.prepare(
        `INSERT INTO jobs (id, type, status, attempts, max_attempts, enqueued_at, started_at)
           VALUES (?, ?, 'running', 1, 3, ?, ?)`,
      ).run('recent-orphan', 'orphan', startedAt.toISOString(), startedAt.toISOString())
      db.prepare(
        `INSERT INTO jobs (id, type, status, attempts, max_attempts, enqueued_at, next_run_at)
           VALUES (?, ?, 'queued', 0, 1, ?, ?)`,
      ).run('queued-first', 'queued', now.toISOString(), queuedAt.toISOString())

      const { state, alarms } = makeState(db)
      const room = new TestJobRoom(state, {})
      room.handler = (job) => job.type
      room.init()

      expect(db.prepare(`SELECT status FROM jobs WHERE id = 'recent-orphan'`).get()).toEqual({
        status: 'queued',
      })
      expect(alarms.at(-1)).toBe(now.getTime() + 50)
      await room.runAlarm()

      expect(db.prepare(`SELECT status FROM jobs WHERE id = 'recent-orphan'`).get()).toEqual({
        status: 'succeeded',
      })
      expect(db.prepare(`SELECT status FROM jobs WHERE id = 'queued-first'`).get()).toEqual({
        status: 'queued',
      })
      expect(alarms.at(-1)).toBe(queuedAt.getTime())
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries a recent orphan as soon as a new room starts', async () => {
    vi.useFakeTimers()
    try {
      const now = new Date('2026-08-02T12:00:00.000Z')
      vi.setSystemTime(now)
      const db = new Database(':memory:')
      new TestJobRoom(makeState(db).state, {}).init()

      const startedAt = new Date(now.getTime() - 5 * 60_000)
      db.prepare(
        `INSERT INTO jobs (id, type, status, attempts, max_attempts, enqueued_at, started_at)
           VALUES (?, ?, 'running', 1, 3, ?, ?)`,
      ).run('recent-orphan', 'orphan', startedAt.toISOString(), startedAt.toISOString())

      const { state, alarms } = makeState(db)
      const room = new TestJobRoom(state, {})
      let didRun = false
      room.handler = () => {
        didRun = true
        return 'recovered'
      }
      room.init()

      expect(alarms.at(-1)).toBe(now.getTime() + 50)
      expect(db.prepare(`SELECT status FROM jobs WHERE id = 'recent-orphan'`).get()).toEqual({
        status: 'queued',
      })

      await room.runAlarm()

      expect(didRun).toBe(true)
      expect(
        db.prepare(`SELECT status, attempts FROM jobs WHERE id = 'recent-orphan'`).get(),
      ).toEqual({
        status: 'succeeded',
        attempts: 2,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not let an old handler overwrite a recovered attempt', async () => {
    const db = new Database(':memory:')
    const oldState = makeState(db)
    const oldRoom = new TestJobRoom(oldState.state, {}, { backgroundJobTypes: ['sandbox'] })
    let oldContext!: JobContext
    let finishOld!: (value: string) => void
    oldRoom.handler = (_job, ctx) => {
      oldContext = ctx
      return new Promise<string>((resolve) => {
        finishOld = resolve
      })
    }
    const job = oldRoom.enqueue('sandbox', {}, { maxAttempts: 2 })
    await oldRoom.runAlarm()

    const newState = makeState(db)
    const newRoom = new TestJobRoom(newState.state, {}, { backgroundJobTypes: ['sandbox'] })
    let finishNew!: (value: string) => void
    newRoom.handler = (_job, ctx) => {
      ctx.progress(0.6, 'resumed')
      return new Promise<string>((resolve) => {
        finishNew = resolve
      })
    }
    newRoom.init()
    await newRoom.runAlarm()

    oldContext.progress(0.9, 'stale')
    finishOld('stale result')
    await oldState.settled()
    expect(
      db
        .prepare(
          `SELECT status, result, attempts, progress, progress_message FROM jobs WHERE id = ?`,
        )
        .get(job.id),
    ).toEqual({
      status: 'running',
      result: null,
      attempts: 2,
      progress: 0.6,
      progress_message: 'resumed',
    })

    finishNew('resumed result')
    await newState.settled()
    expect(
      db.prepare(`SELECT status, result, attempts FROM jobs WHERE id = ?`).get(job.id),
    ).toEqual({
      status: 'succeeded',
      result: JSON.stringify('resumed result'),
      attempts: 2,
    })
  })

  it('retries a stale or undated `running` row that has retry budget left', async () => {
    const db = new Database(':memory:')

    // Seed the schema by initializing a throwaway room, then plant the
    // state a recycled isolate would have left: status='running' with
    // started_at 30 minutes ago, attempts < maxAttempts.
    new TestJobRoom(makeState(db).state, {}).init()
    const longAgo = new Date(Date.now() - 30 * 60_000).toISOString()
    db.prepare(
      `INSERT INTO jobs (id, type, status, attempts, max_attempts, enqueued_at, started_at)
         VALUES (?, ?, 'running', 1, 3, ?, ?)`,
    ).run('zombie-1', 'orphan', longAgo, longAgo)
    db.prepare(
      `INSERT INTO jobs (id, type, status, attempts, max_attempts, enqueued_at, started_at)
         VALUES (?, ?, 'running', 1, 3, ?, NULL)`,
    ).run('zombie-undated', 'orphan', new Date().toISOString())

    // Fresh room init triggers recoverStuckRunning(); the row should be
    // re-queued and pickable on the next alarm.
    const room = new TestJobRoom(makeState(db).state, {})
    let didRun = false
    room.handler = () => {
      didRun = true
      return 'recovered'
    }
    room.init()

    const recovered = db
      .prepare(`SELECT status, started_at FROM jobs WHERE id = 'zombie-1'`)
      .get() as Record<string, unknown>
    expect(recovered.status).toBe('queued')
    expect(recovered.started_at).toBeNull()
    expect(db.prepare(`SELECT status FROM jobs WHERE id = 'zombie-undated'`).get()).toEqual({
      status: 'queued',
    })

    await room.runAlarm()
    expect(didRun).toBe(true)
    const final = db.prepare(`SELECT status FROM jobs WHERE id = 'zombie-1'`).get() as Record<
      string,
      unknown
    >
    expect(final.status).toBe('succeeded')
    expect(db.prepare(`SELECT status FROM jobs WHERE id = 'zombie-undated'`).get()).toEqual({
      status: 'succeeded',
    })
  })

  it('permanently fails a stale `running` row that has exhausted attempts', async () => {
    const db = new Database(':memory:')

    new TestJobRoom(makeState(db).state, {}).init()
    const longAgo = new Date(Date.now() - 30 * 60_000).toISOString()
    db.prepare(
      `INSERT INTO jobs (id, type, status, attempts, max_attempts, enqueued_at, started_at)
         VALUES (?, ?, 'running', 3, 3, ?, ?)`,
    ).run('zombie-2', 'orphan', longAgo, longAgo)

    new TestJobRoom(makeState(db).state, {}).init()

    const row = db.prepare(`SELECT status, error FROM jobs WHERE id = 'zombie-2'`).get() as Record<
      string,
      unknown
    >
    expect(row.status).toBe('failed')
    expect(row.error).toMatch(/Isolate recycled|wall time/)
  })
})

describe('JobRoom — progress', () => {
  it('publishes progress updates via JOB_UPDATE broadcasts', async () => {
    const db = new Database(':memory:')
    const room = makeRoom(db, async (_job, ctx) => {
      ctx.progress(0.25, 'quarter')
      ctx.progress(0.75, 'three-quarters')
      return 'done'
    })

    await room.dispatch({
      type: MSG.JOB_ENQUEUE,
      payload: { requestId: 'r', type: 'progressing' },
    })
    await room.runAlarm()

    const progressEvents = room.broadcasts.filter(
      (m) => m.type === MSG.JOB_UPDATE && jobPayload(m).kind === 'progress',
    )
    expect(progressEvents).toHaveLength(2)
    const last = jobPayload(progressEvents[1]).job as Job
    expect(last.progress).toBe(0.75)
    expect(last.progressMessage).toBe('three-quarters')

    // Once the job reaches a terminal state, progress fields are cleared
    // so the persisted row doesn't claim "75% done" on a succeeded job.
    const final = db.prepare(`SELECT status, progress, progress_message FROM jobs`).get() as Record<
      string,
      unknown
    >
    expect(final.status).toBe('succeeded')
    expect(final.progress).toBeNull()
    expect(final.progress_message).toBeNull()
  })
})

describe('JobRoom alarm boundaries', () => {
  it('yields to the next alarm even within the same millisecond', async () => {
    vi.useFakeTimers()
    const db = new Database(':memory:')
    try {
      const calls: string[] = []
      const room = makeRoom(db, (job, ctx) => {
        calls.push(job.type)
        if (job.type === 'pages' && !job.resumeFrom) {
          ctx.continue({ page: 2 })
          room.enqueue('follow-up')
        }
        if (job.type === 'retry' && job.attempts === 1) throw new Error('retry')
      })
      room.enqueue('pages')
      room.enqueue('retry', {}, { maxAttempts: 2 })
      room.enqueue('another')
      await room.runAlarm()
      expect(calls).toEqual(['pages', 'retry', 'another'])
      expect(
        db.prepare("SELECT attempts, checkpoint FROM jobs WHERE type = 'pages'").get(),
      ).toEqual({
        attempts: 1,
        checkpoint: JSON.stringify({ page: 2 }),
      })
      await room.runAlarm()
      expect(calls.slice(3)).toEqual(['pages', 'retry', 'follow-up'])
    } finally {
      db.close()
      vi.useRealTimers()
    }
  })
})
