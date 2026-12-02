/** CronRoom Durable Object state, execution, and authorization tests. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Database from 'better-sqlite3'
import { CronRoom, armCronRoom, CRON_TASKS_INTERNAL_PATH, type CronRoomConfig } from '../cron-room'
import { MSG } from '../../../shared/protocol/constants'
import { ROLES } from '../../../shared/roles'
import type { UserAttachment } from '../base-room'
import type { ServerMessage } from '../../../shared/protocol/messages'

// BaseRoom's constructor calls `new WebSocketRequestResponsePair('ping', 'pong')`
// which only exists in the workerd runtime. Vitest runs under node, so stub
// the constructor with a no-op class so we can instantiate a CronRoom.
;(globalThis as { WebSocketRequestResponsePair?: unknown }).WebSocketRequestResponsePair ??= class {
  constructor(_req: string, _resp: string) {}
}

// ---------------------------------------------------------------------------
// SqlStorage shim over better-sqlite3 (mirrors collection-table-migration.test)
// ---------------------------------------------------------------------------

function makeSql(db: Database.Database): SqlStorage {
  return {
    exec(query: string, ...bindings: unknown[]): { toArray: () => unknown[] } {
      const trimmed = query.trim()
      const isSelect = /^(SELECT|PRAGMA)/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed)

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

// ---------------------------------------------------------------------------
// Minimal DurableObjectState shim — only the surface CronRoom + BaseRoom
// touch when no real WebSocket is connected. The room's constructor calls
// setWebSocketAutoResponse; ensureInitialized calls storage.setAlarm; each
// run awaits storage.sync; broadcast walks getWebSockets (empty is fine).
// ---------------------------------------------------------------------------

function makeState(db: Database.Database): { state: DurableObjectState; alarms: number[] } {
  const alarms: number[] = []
  const state = {
    storage: {
      sql: makeSql(db),
      setAlarm(time: number) {
        alarms.push(time)
      },
      async sync() {
        // better-sqlite3 writes are already on disk.
      },
    },
    setWebSocketAutoResponse() {
      // no-op
    },
    getWebSockets(): WebSocket[] {
      return []
    },
    acceptWebSocket() {
      // no-op
    },
  } as unknown as DurableObjectState
  return { state, alarms }
}

// ---------------------------------------------------------------------------
// Concrete CronRoom subclass that:
//   1. exposes the protected onMessage so the test can drive it,
//   2. records every broadcast, since BaseRoom.broadcast iterates the
//      DO's WebSocket list (empty here) — we override it to capture
//      what _would_ have been sent.
// ---------------------------------------------------------------------------

class TestCronRoom extends CronRoom {
  public broadcasts: ServerMessage[] = []
  public sent: ServerMessage[] = []
  public executed: string[] = []

  protected onTask(taskName: string): void {
    this.executed.push(taskName)
  }

  // Override BaseRoom.broadcast — the test runs without real WebSockets,
  // so capture what _would_ have been sent instead of walking an empty list.
  protected broadcast(message: ServerMessage, _exclude?: WebSocket): void {
    this.broadcasts.push(message)
  }

  // BaseRoom.sendTo guards on `ws.readyState === WebSocket.OPEN`, which is
  // never true for our `{} as WebSocket` test stub, so the real sendTo
  // silently drops every message. Override here so assertions can verify
  // that read replies (CRON_TASKS, CRON_HISTORY) and ERROR responses
  // actually reach the caller.
  protected sendTo(_ws: WebSocket, message: ServerMessage): void {
    this.sent.push(message)
  }

  // Force initialization without needing a real WS upgrade.
  public init(): void {
    // ensureInitialized is private — driving it via the public fetch path
    // requires a Request, which is more ceremony than necessary. Reach
    // through the prototype: it's a plain method, not state.
    ;(this as unknown as { ensureInitialized(): void }).ensureInitialized()
  }

  // Public passthrough so the test can call the protected handler.
  // Defaults the connecting user to an admin so existing happy-path tests
  // exercise the success branch without re-stating the role each time;
  // gating tests pass an explicit viewer/anon user to drive the deny path.
  public dispatch(
    message: { type: string; payload: Record<string, unknown> },
    user: UserAttachment = {
      userId: 'test',
      userName: 'test',
      userEmail: '',
      role: ROLES.ADMIN,
      canWrite: true,
    },
  ): Promise<void> {
    const ws = {} as WebSocket
    return Promise.resolve(this.onMessage(ws, user, message))
  }

  // Drive onConnect directly to assert canWrite computation.
  public connect(user: UserAttachment): UserAttachment {
    return this.onConnect({} as WebSocket, user) as UserAttachment
  }

  // Read-only peek at cron_tasks for assertions.
  public pausedState(db: Database.Database, name: string): number {
    return (
      (
        db.prepare(`SELECT paused FROM cron_tasks WHERE name = ?`).get(name) as
          | { paused: number }
          | undefined
      )?.paused ?? -1
    )
  }
}

describe('CronRoom configuration boundary', () => {
  it('refuses an invalid task without stopping the valid ones, and never stores it', () => {
    const db = new Database(':memory:')
    const { state } = makeState(db)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      const room = new TestCronRoom(
        state,
        {},
        {
          tasks: [
            { name: 'automations.tick', intervalMinutes: 1 },
            { name: 'bad-cron', schedule: '* * * *', timezone: 'UTC' },
          ],
        },
      )
      room.init()

      expect(db.prepare('SELECT name FROM cron_tasks').all()).toEqual([
        { name: 'automations.tick' },
      ])
      expect(
        db.prepare('SELECT next_run_at FROM cron_tasks WHERE name = ?').get('automations.tick'),
      ).toEqual({ next_run_at: expect.any(String) })
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('"bad-cron" is not scheduled'))

      room.connect({ userId: 'a', userName: 'a', userEmail: '', role: ROLES.ADMIN })
      const tasks = room.sent.find((message) => message.type === MSG.CRON_TASKS) as
        | { payload: { tasks: Array<{ name: string; configError?: string }> } }
        | undefined
      expect(tasks?.payload.tasks).toEqual([
        expect.objectContaining({ name: 'automations.tick' }),
        expect.objectContaining({ name: 'bad-cron', configError: expect.stringMatching(/5 fields/) }),
      ])
    } finally {
      errors.mockRestore()
    }
  })

  it('stops a stored task whose edit made it invalid instead of running its old schedule', () => {
    const db = new Database(':memory:')
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      new TestCronRoom(makeState(db).state, {}, {
        tasks: [{ name: 'digest', intervalMinutes: 60 }],
      }).init()
      expect(db.prepare('SELECT name FROM cron_tasks').all()).toEqual([{ name: 'digest' }])

      new TestCronRoom(makeState(db).state, {}, {
        tasks: [{ name: 'digest', schedule: '0 9 * *', timezone: 'Asia/Shanghai' }],
      }).init()
      expect(db.prepare('SELECT name FROM cron_tasks').all()).toEqual([])
    } finally {
      errors.mockRestore()
    }
  })
})

describe('CronRoom message handlers', () => {
  it('CRON_PAUSE flips paused=1 and broadcasts CRON_STATUS', async () => {
    const db = new Database(':memory:')
    const { state } = makeState(db)
    const config: CronRoomConfig = {
      tasks: [{ name: 'heartbeat', intervalMinutes: 1 }],
    }
    const room = new TestCronRoom(state, {}, config)
    room.init()

    // Sanity: task is unpaused on construction.
    const beforeRow = db
      .prepare(`SELECT paused FROM cron_tasks WHERE name = ?`)
      .get('heartbeat') as { paused: number }
    expect(beforeRow.paused).toBe(0)

    // Drive the message handler with a CRON_PAUSE frame, exactly as the
    // base-room WS dispatcher would after parsing the JSON wire frame.
    await room.dispatch({ type: MSG.CRON_PAUSE, payload: { taskName: 'heartbeat' } })

    // Side effect 1: the row is now paused.
    const afterRow = db
      .prepare(`SELECT paused FROM cron_tasks WHERE name = ?`)
      .get('heartbeat') as { paused: number }
    expect(afterRow.paused).toBe(1)

    // Side effect 2: a CRON_STATUS broadcast went out so other connected
    // monitors update their view without a reconnect.
    expect(room.broadcasts).toHaveLength(1)
    const status = room.broadcasts[0]
    expect(status.type).toBe(MSG.CRON_STATUS)
    const statusPayload = status.payload as {
      tasks: { name: string; paused: boolean }[]
      recentHistory: unknown[]
    }
    const heartbeat = statusPayload.tasks.find((t) => t.name === 'heartbeat')
    expect(heartbeat?.paused).toBe(true)
  })

  it('rejects an unknown manual task before invoking application code or writing history', async () => {
    const db = new Database(':memory:')
    const { state } = makeState(db)
    const room = new TestCronRoom(
      state,
      {},
      {
        tasks: [{ name: 'heartbeat', intervalMinutes: 1 }],
      },
    )
    room.init()

    await room.dispatch({ type: MSG.CRON_TRIGGER, payload: { taskName: 'not-configured' } })

    expect(room.executed).toEqual([])
    expect(
      (db.prepare('SELECT COUNT(*) AS count FROM cron_history').get() as { count: number }).count,
    ).toBe(0)
    expect(room.sent).toContainEqual({
      type: MSG.ERROR,
      payload: { error: 'Unknown cron task: not-configured' },
    })
    // No requestId on the frame → receipts stay opt-in; no CRON_ACK.
    expect(room.sent.some((m) => m.type === MSG.CRON_ACK)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Mutation receipts — a trigger/pause/resume carrying a requestId gets a
// CRON_ACK addressed to its sender once the mutation lands. Triggers run to
// completion inline, so the ok receipt doubles as the completion record.
// ---------------------------------------------------------------------------

describe('CronRoom mutation receipts', () => {
  function setup(): { room: TestCronRoom; db: Database.Database } {
    const db = new Database(':memory:')
    const { state } = makeState(db)
    const room = new TestCronRoom(state, {}, { tasks: [{ name: 'heartbeat', intervalMinutes: 1 }] })
    room.init()
    return { room, db }
  }

  it('CRON_TRIGGER with a requestId acks ok:true with the execution receipt', async () => {
    const { room } = setup()

    await room.dispatch({
      type: MSG.CRON_TRIGGER,
      payload: { taskName: 'heartbeat', requestId: 'req-1' },
    })

    expect(room.executed).toEqual(['heartbeat'])
    expect(room.sent).toContainEqual({
      type: MSG.CRON_ACK,
      payload: {
        requestId: 'req-1',
        taskName: 'heartbeat',
        ok: true,
      },
    })
  })

  it('a mid-operation throw still settles the receipt ok:false', async () => {
    const { room } = setup()
    // Simulate a DO-level failure on the last step of CRON_PAUSE
    // (broadcastStatus → broadcast). BaseRoom's webSocketMessage swallows
    // onMessage throws without closing the socket, so without the ack-on-
    // throw chokepoint the caller's receipt promise would never settle.
    ;(room as unknown as { broadcast(m: ServerMessage): void }).broadcast = () => {
      throw new Error('storage exploded')
    }

    await expect(
      room.dispatch({
        type: MSG.CRON_PAUSE,
        payload: { taskName: 'heartbeat', requestId: 'req-throw' },
      }),
    ).rejects.toThrow('storage exploded')

    expect(room.sent).toContainEqual({
      type: MSG.CRON_ACK,
      payload: {
        requestId: 'req-throw',
        taskName: 'heartbeat',
        ok: false,
        reason: 'failed',
        error: 'storage exploded',
      },
    })
  })

  it('CRON_TRIGGER for an unknown task acks ok:false unknown_task alongside the ERROR frame', async () => {
    const { room } = setup()

    await room.dispatch({
      type: MSG.CRON_TRIGGER,
      payload: { taskName: 'not-configured', requestId: 'req-2' },
    })

    expect(room.sent).toContainEqual({
      type: MSG.CRON_ACK,
      payload: {
        requestId: 'req-2',
        taskName: 'not-configured',
        ok: false,
        reason: 'unknown_task',
        error: 'Unknown cron task: not-configured',
      },
    })
    // The untyped ERROR channel stays for listeners that predate receipts.
    expect(room.sent).toContainEqual({
      type: MSG.ERROR,
      payload: { error: 'Unknown cron task: not-configured' },
    })
  })

  it('a throwing task acks ok:false failed with the task error', async () => {
    const db = new Database(':memory:')
    const { state } = makeState(db)
    class FailingCronRoom extends TestCronRoom {
      protected onTask(): void {
        throw new Error('task exploded')
      }
    }
    const room = new FailingCronRoom(
      state,
      {},
      { tasks: [{ name: 'heartbeat', intervalMinutes: 1 }] },
    )
    room.init()

    await room.dispatch({
      type: MSG.CRON_TRIGGER,
      payload: { taskName: 'heartbeat', requestId: 'req-3' },
    })

    expect(room.sent).toContainEqual({
      type: MSG.CRON_ACK,
      payload: {
        requestId: 'req-3',
        taskName: 'heartbeat',
        ok: false,
        reason: 'failed',
        error: 'task exploded',
      },
    })
  })

  it('CRON_PAUSE with a requestId acks ok:true after the state flip', async () => {
    const { room, db } = setup()

    await room.dispatch({
      type: MSG.CRON_PAUSE,
      payload: { taskName: 'heartbeat', requestId: 'req-4' },
    })

    expect(room.pausedState(db, 'heartbeat')).toBe(1)
    expect(room.sent).toContainEqual({
      type: MSG.CRON_ACK,
      payload: { requestId: 'req-4', taskName: 'heartbeat', ok: true },
    })
  })

  it('CRON_PAUSE for an unknown task acks ok:false unknown_task and flips nothing', async () => {
    const { room, db } = setup()

    await room.dispatch({
      type: MSG.CRON_PAUSE,
      payload: { taskName: 'not-configured', requestId: 'req-5' },
    })

    expect(room.sent).toContainEqual({
      type: MSG.CRON_ACK,
      payload: {
        requestId: 'req-5',
        taskName: 'not-configured',
        ok: false,
        reason: 'unknown_task',
        error: 'Unknown cron task: not-configured',
      },
    })
    // The configured task is untouched and no CRON_STATUS broadcast went out.
    expect(room.pausedState(db, 'heartbeat')).toBe(0)
    expect(room.broadcasts).toHaveLength(0)
  })

  it('CRON_PAUSE without a taskName acks ok:false failed instead of ok:true', async () => {
    const { room, db } = setup()

    await room.dispatch({ type: MSG.CRON_PAUSE, payload: { requestId: 'req-6' } })

    expect(room.sent).toContainEqual({
      type: MSG.CRON_ACK,
      payload: { requestId: 'req-6', ok: false, reason: 'failed', error: 'Missing taskName' },
    })
    expect(room.pausedState(db, 'heartbeat')).toBe(0)
    expect(room.broadcasts).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// Write-role gating — viewers / anonymous can read cron state but cannot
// trigger, pause, or resume tasks. Before this gate, any unauthenticated
// WebSocket could pause production cron jobs or fire them manually.
// ---------------------------------------------------------------------------

describe('CronRoom.onConnect emits AUTH frame to client', () => {
  function makeRoom(): TestCronRoom {
    const db = new Database(':memory:')
    const { state } = makeState(db)
    const room = new TestCronRoom(state, {}, { tasks: [{ name: 'heartbeat', intervalMinutes: 1 }] })
    room.init()
    return room
  }

  it('sends {canWrite:true} to a member', () => {
    const room = makeRoom()
    room.connect({ userId: 'm', userName: '', userEmail: '', role: ROLES.MEMBER })
    const auth = room.sent.find((m) => m.type === MSG.AUTH)
    expect(auth).toBeDefined()
    expect((auth?.payload as { canWrite: boolean }).canWrite).toBe(true)
  })

  it('sends {canWrite:false} to a viewer', () => {
    const room = makeRoom()
    room.connect({ userId: 'v', userName: '', userEmail: '', role: ROLES.VIEWER })
    const auth = room.sent.find((m) => m.type === MSG.AUTH)
    expect(auth).toBeDefined()
    expect((auth?.payload as { canWrite: boolean }).canWrite).toBe(false)
  })

  it('sends {canWrite:false} to anonymous (no role)', () => {
    const room = makeRoom()
    room.connect({ userId: 'anon', userName: '', userEmail: '' })
    const auth = room.sent.find((m) => m.type === MSG.AUTH)
    expect(auth).toBeDefined()
    expect((auth?.payload as { canWrite: boolean }).canWrite).toBe(false)
  })
})

describe('CronRoom.onConnect computes canWrite from role', () => {
  function makeRoom(): TestCronRoom {
    const db = new Database(':memory:')
    const { state } = makeState(db)
    const room = new TestCronRoom(
      state,
      {},
      {
        tasks: [{ name: 'heartbeat', intervalMinutes: 1 }],
      },
    )
    room.init()
    return room
  }

  it('grants canWrite to members and admins', () => {
    const room = makeRoom()
    const m = room.connect({
      userId: 'm',
      userName: '',
      userEmail: '',
      role: ROLES.MEMBER,
    }) as UserAttachment & { canWrite: boolean }
    const a = room.connect({
      userId: 'a',
      userName: '',
      userEmail: '',
      role: ROLES.ADMIN,
    }) as UserAttachment & { canWrite: boolean }
    expect(m.canWrite).toBe(true)
    expect(a.canWrite).toBe(true)
  })

  it('denies canWrite to viewers and anonymous', () => {
    const room = makeRoom()
    const v = room.connect({
      userId: 'v',
      userName: '',
      userEmail: '',
      role: ROLES.VIEWER,
    }) as UserAttachment & { canWrite: boolean }
    const anon = room.connect({
      userId: 'anon-x',
      userName: '',
      userEmail: '',
    }) as UserAttachment & { canWrite: boolean }
    expect(v.canWrite).toBe(false)
    expect(anon.canWrite).toBe(false)
  })
})

describe('CronRoom mutation gating', () => {
  const viewer: UserAttachment = {
    userId: 'v',
    userName: 'V',
    userEmail: '',
    role: ROLES.VIEWER,
    canWrite: false,
  }
  const anon: UserAttachment = {
    userId: 'anon-y',
    userName: '',
    userEmail: '',
    canWrite: false,
  }

  function setup(): { room: TestCronRoom; db: Database.Database } {
    const db = new Database(':memory:')
    const { state } = makeState(db)
    const room = new TestCronRoom(
      state,
      {},
      {
        tasks: [{ name: 'heartbeat', intervalMinutes: 1 }],
      },
    )
    room.init()
    return { room, db }
  }

  it('CRON_PAUSE from a viewer does NOT flip paused and does NOT broadcast', async () => {
    const { room, db } = setup()
    expect(room.pausedState(db, 'heartbeat')).toBe(0)

    await room.dispatch({ type: MSG.CRON_PAUSE, payload: { taskName: 'heartbeat' } }, viewer)

    expect(room.pausedState(db, 'heartbeat')).toBe(0) // still unpaused
    expect(room.broadcasts.filter((m) => m.type === MSG.CRON_STATUS)).toHaveLength(0)
  })

  it('CRON_PAUSE from anonymous does NOT flip paused', async () => {
    const { room, db } = setup()
    await room.dispatch({ type: MSG.CRON_PAUSE, payload: { taskName: 'heartbeat' } }, anon)
    expect(room.pausedState(db, 'heartbeat')).toBe(0)
  })

  it('CRON_TRIGGER from a viewer does NOT execute the task', async () => {
    // executeTask writes a row to cron_history; assert the table stays
    // empty so a future refactor that drops CRON_TRIGGER from the write
    // set fails loudly here.
    const { room, db } = setup()
    await room.dispatch({ type: MSG.CRON_TRIGGER, payload: { taskName: 'heartbeat' } }, viewer)
    const historyCount = (
      db.prepare(`SELECT COUNT(*) as n FROM cron_history`).get() as { n: number }
    ).n
    expect(historyCount).toBe(0)
  })

  it('CRON_RESUME from a viewer does NOT flip paused', async () => {
    const { room, db } = setup()
    // First pause as admin so resume has something to do.
    await room.dispatch({ type: MSG.CRON_PAUSE, payload: { taskName: 'heartbeat' } })
    expect(room.pausedState(db, 'heartbeat')).toBe(1)
    room.broadcasts.length = 0

    await room.dispatch({ type: MSG.CRON_RESUME, payload: { taskName: 'heartbeat' } }, viewer)
    expect(room.pausedState(db, 'heartbeat')).toBe(1) // still paused
    expect(room.broadcasts).toHaveLength(0)
  })
})

describe('CronRoom read-only operations remain open', () => {
  it('CRON_TASKS request from a viewer responds with the task list', async () => {
    const db = new Database(':memory:')
    const { state } = makeState(db)
    const room = new TestCronRoom(state, {}, { tasks: [{ name: 'heartbeat', intervalMinutes: 1 }] })
    room.init()

    const viewer: UserAttachment = {
      userId: 'v',
      userName: '',
      userEmail: '',
      role: ROLES.VIEWER,
      canWrite: false,
    }
    await room.dispatch({ type: MSG.CRON_TASKS, payload: {} }, viewer)

    // The viewer must receive the task list, NOT a write-access ERROR.
    // Asserting both halves: presence of the expected reply AND absence of
    // the deny path. If a future refactor accidentally adds CRON_TASKS to
    // CRON_WRITE_TYPES, both assertions fail loudly.
    const tasksReply = room.sent.find((m) => m.type === MSG.CRON_TASKS)
    expect(tasksReply).toBeDefined()
    expect(room.sent.some((m) => m.type === MSG.ERROR)).toBe(false)
  })
})

describe('armCronRoom wakes the room from the app worker', () => {
  // A namespace whose stub routes straight into a real CronRoom's fetch, so the
  // test proves the wake reaches ensureInitialized (which arms the alarm) and
  // is answered by the internal tasks route rather than a 404.
  function makeNamespace(room: CronRoom) {
    const fetches: string[] = []
    const namespace = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (url: string) => {
          fetches.push(url)
          return room.fetch(new Request(url))
        },
      }),
    } as unknown as DurableObjectNamespace
    return { namespace, fetches }
  }

  function makeCtx() {
    const pending: Promise<unknown>[] = []
    const ctx = {
      waitUntil: (p: Promise<unknown>) => pending.push(p),
    } as unknown as ExecutionContext
    return { ctx, pending }
  }

  it('arms the alarm through the internal tasks route, once per isolate', async () => {
    const db = new Database(':memory:')
    const { state, alarms } = makeState(db)
    const room = new TestCronRoom(state, {}, { tasks: [{ name: 'heartbeat', intervalMinutes: 1 }] })
    const { namespace, fetches } = makeNamespace(room)
    const { ctx, pending } = makeCtx()

    expect(alarms).toEqual([])
    armCronRoom(ctx, namespace, 'app:arm-once', [{ name: 'heartbeat', intervalMinutes: 1 }])
    const [response] = (await Promise.all(pending)) as Response[]

    expect(fetches).toEqual([`https://internal${CRON_TASKS_INTERNAL_PATH}`])
    expect(alarms.length).toBe(1)
    expect(response.status).toBe(200)
    const body = (await response.json()) as { tasks: { name: string }[] }
    expect(body.tasks.map((t) => t.name)).toEqual(['heartbeat'])

    // Idempotent per isolate: the second request from the same worker sends nothing.
    armCronRoom(ctx, namespace, 'app:arm-once', [{ name: 'heartbeat', intervalMinutes: 1 }])
    expect(fetches.length).toBe(1)
  })

  it('does nothing when the app declares no tasks', () => {
    const db = new Database(':memory:')
    const { state } = makeState(db)
    const room = new TestCronRoom(state, {}, { tasks: [] })
    const { namespace, fetches } = makeNamespace(room)
    const { ctx, pending } = makeCtx()

    armCronRoom(ctx, namespace, 'app:no-tasks', [])
    expect(fetches).toEqual([])
    expect(pending).toEqual([])
  })

  it('retries after both a non-2xx response and a rejected fetch', async () => {
    let fetches = 0
    const namespace = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async () => {
          fetches++
          if (fetches === 1) return new Response('not armed', { status: 503 })
          if (fetches === 2) throw new Error('transport failed')
          return Response.json({ tasks: [] })
        },
      }),
    } as unknown as DurableObjectNamespace
    const { ctx, pending } = makeCtx()
    const tasks = [{ name: 'heartbeat', intervalMinutes: 1 }]
    const roomId = 'app:retry-failed-wake'

    armCronRoom(ctx, namespace, roomId, tasks)
    await pending.at(-1)
    armCronRoom(ctx, namespace, roomId, tasks)
    await pending.at(-1)
    armCronRoom(ctx, namespace, roomId, tasks)
    await pending.at(-1)
    expect(fetches).toBe(3)

    // The successful wake remains armed; only failures reopen the retry path.
    armCronRoom(ctx, namespace, roomId, tasks)
    expect(fetches).toBe(3)
  })
})

describe('CronRoom logs one structured line per run', () => {
  it('logs `[cron] <task> ok <ms>ms` on success', async () => {
    const { state } = makeState(new Database(':memory:'))
    const room = new TestCronRoom(state, {}, { tasks: [{ name: 'heartbeat', intervalMinutes: 1 }] })
    room.init()
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await room.dispatch({ type: MSG.CRON_TRIGGER, payload: { taskName: 'heartbeat' } })
      expect(log.mock.calls.map((c) => c[0])).toEqual([
        expect.stringMatching(/^\[cron\] heartbeat ok \d+ms$/),
      ])
    } finally {
      log.mockRestore()
    }
  })

  it('logs the failure message and frames in ONE string, never the Error object', async () => {
    const db = new Database(':memory:')
    const { state } = makeState(db)
    class FailingCronRoom extends TestCronRoom {
      protected onTask(): void {
        throw new Error('task exploded')
      }
    }
    const room = new FailingCronRoom(
      state,
      {},
      { tasks: [{ name: 'heartbeat', intervalMinutes: 1 }] },
    )
    room.init()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await room.dispatch({ type: MSG.CRON_TRIGGER, payload: { taskName: 'heartbeat' } })
      expect(error).toHaveBeenCalledTimes(1)
      // loggableError renders message-first with the frames in the SAME
      // string (message + \n + stack), single console.error argument.
      expect(error.mock.calls[0]).toHaveLength(1)
      const line = error.mock.calls[0][0] as string
      expect(line).toMatch(/^\[cron\] heartbeat failed \d+ms: Error: task exploded/)
      expect(line).toContain('    at ')
    } finally {
      error.mockRestore()
    }
  })
})

describe('CronRoom claims each run before invoking the task', () => {
  // A daily task ahead of an hourly one in the same alarm loop.
  const tasks = [
    { name: 'daily-backup', schedule: '0 3 * * *', timezone: 'UTC' },
    { name: 'report', intervalMinutes: 60 },
  ]
  const nextRunAt = (db: Database.Database, name: string) =>
    (
      db.prepare(`SELECT next_run_at FROM cron_tasks WHERE name = ?`).get(name) as {
        next_run_at: string | null
      }
    ).next_run_at
  const history = (db: Database.Database) =>
    db.prepare(`SELECT task_name, success, completed_at, error FROM cron_history ORDER BY id`).all()
  // The backup's 03:00 slot has passed, so the next alarm runs it ahead of the report.
  const backupOverdue = (db: Database.Database) =>
    db
      .prepare(`UPDATE cron_tasks SET next_run_at = '2026-11-03T03:00:00.000Z' WHERE name = ?`)
      .run('daily-backup')
  // Let pending microtasks (the claim's storage.sync) settle without moving the faked clock.
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  // The isolate is reset while `hangOn` runs: that run never returns.
  const hangingRoom = (hangOn: string) =>
    class extends TestCronRoom {
      protected onTask(taskName: string): void | Promise<void> {
        this.executed.push(taskName)
        if (taskName === hangOn) return new Promise(() => {})
      }
    }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-03T12:00:00.000Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('writes the claim and opens the run, then waits for storage.sync before the task code runs', async () => {
    const db = new Database(':memory:')
    const { state } = makeState(db)
    const order: string[] = []
    let release!: () => void
    vi.spyOn(state.storage, 'sync').mockImplementation(() => {
      const open = db
        .prepare(`SELECT COUNT(*) AS n FROM cron_history WHERE completed_at IS NULL`)
        .get() as { n: number }
      order.push(`sync next_run_at=${nextRunAt(db, 'daily-backup')} open=${open.n}`)
      return new Promise<void>((resolve) => {
        release = resolve
      })
    })
    class ObservingRoom extends TestCronRoom {
      protected onTask(taskName: string): void {
        order.push(`task ${taskName}`)
      }
    }
    const room = new ObservingRoom(state, {}, { tasks })
    room.init()
    vi.spyOn(console, 'log').mockImplementation(() => {})

    const run = room.dispatch({ type: MSG.CRON_TRIGGER, payload: { taskName: 'daily-backup' } })
    await settle()
    expect(order).toEqual(['sync next_run_at=2026-11-04T03:00:00.000Z open=1'])

    release()
    await run
    expect(order).toEqual(['sync next_run_at=2026-11-04T03:00:00.000Z open=1', 'task daily-backup'])
    expect(history(db)).toEqual([
      {
        task_name: 'daily-backup',
        success: 1,
        completed_at: '2026-11-03T12:00:00.000Z',
        error: null,
      },
    ])
  })

  it('a run the isolate never finished is recorded as interrupted, not retried, and the tasks behind it still run', async () => {
    const db = new Database(':memory:')
    const crashed = new (hangingRoom('daily-backup'))(makeState(db).state, {}, { tasks })
    crashed.init()
    backupOverdue(db)
    void crashed.alarm()
    await settle()
    expect(crashed.executed).toEqual(['daily-backup'])
    expect(history(db)).toEqual([
      { task_name: 'daily-backup', success: 0, completed_at: null, error: null },
    ])

    // The runtime retries the alarm on a fresh room over the same storage.
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { state, alarms } = makeState(db)
    const restarted = new TestCronRoom(state, {}, { tasks })
    await restarted.alarm()

    expect(restarted.executed).toEqual(['report'])
    expect(error.mock.calls).toEqual([['[cron] daily-backup interrupted']])
    expect(log.mock.calls.map((c) => c[0])).toEqual([
      expect.stringMatching(/^\[cron\] report ok \d+ms$/),
    ])
    expect(history(db)).toEqual([
      {
        task_name: 'daily-backup',
        success: 0,
        completed_at: '2026-11-03T12:00:00.000Z',
        error: 'interrupted (the run never finished)',
      },
      { task_name: 'report', success: 1, completed_at: '2026-11-03T12:00:00.000Z', error: null },
    ])
    expect(nextRunAt(db, 'daily-backup')).toBe('2026-11-04T03:00:00.000Z')
    expect(nextRunAt(db, 'report')).toBe('2026-11-03T13:00:00.000Z')
    // The next alarm waits for the report's next slot instead of re-firing
    // the backup a second later.
    expect(alarms.at(-1)).toBe(Date.parse('2026-11-03T13:00:00.000Z'))
  })

  it('a run that dies after its next slot has passed does not hold the head of the line', async () => {
    const db = new Database(':memory:')
    const tasks = [
      { name: 'minutely', intervalMinutes: 1 },
      { name: 'report', intervalMinutes: 60 },
    ]
    const HangsOnMinutely = hangingRoom('minutely')
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})

    // The report last ran at 11:00. At 12:00 the minutely task starts and
    // its isolate is reset 70 s in, after its 12:01 slot.
    vi.setSystemTime(new Date('2026-11-03T11:00:00.000Z'))
    const first = new HangsOnMinutely(makeState(db).state, {}, { tasks })
    first.init()
    await first.dispatch({ type: MSG.CRON_TRIGGER, payload: { taskName: 'report' } })
    vi.setSystemTime(new Date('2026-11-03T12:00:00.000Z'))
    void first.alarm()
    await settle()
    expect(first.executed).toEqual(['report', 'minutely'])

    // At 12:01:10 both are due; the report runs before the minutely task dies again.
    vi.setSystemTime(new Date('2026-11-03T12:01:10.000Z'))
    const restarted = new HangsOnMinutely(makeState(db).state, {}, { tasks })
    void restarted.alarm()
    await settle()
    expect(restarted.executed).toEqual(['report', 'minutely'])
    expect(nextRunAt(db, 'report')).toBe('2026-11-03T13:01:10.000Z')
  })

  it('a task that throws is recorded as failed and the next task still runs', async () => {
    const db = new Database(':memory:')
    class ThrowingRoom extends TestCronRoom {
      protected onTask(taskName: string): void {
        this.executed.push(taskName)
        if (taskName === 'daily-backup') throw new Error('backup exploded')
      }
    }
    const room = new ThrowingRoom(makeState(db).state, {}, { tasks })
    room.init()
    backupOverdue(db)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await room.alarm()

    expect(room.executed).toEqual(['daily-backup', 'report'])
    expect(history(db)).toEqual([
      {
        task_name: 'daily-backup',
        success: 0,
        completed_at: '2026-11-03T12:00:00.000Z',
        error: 'backup exploded',
      },
      { task_name: 'report', success: 1, completed_at: '2026-11-03T12:00:00.000Z', error: null },
    ])
    expect(nextRunAt(db, 'daily-backup')).toBe('2026-11-04T03:00:00.000Z')
  })

  it('schedules an interval task from when its run completed', async () => {
    const db = new Database(':memory:')
    class SlowRoom extends TestCronRoom {
      protected onTask(): void {
        vi.setSystemTime(Date.now() + 90_000)
      }
    }
    const room = new SlowRoom(makeState(db).state, {}, { tasks })
    room.init()
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await room.dispatch({ type: MSG.CRON_TRIGGER, payload: { taskName: 'report' } })

    expect(nextRunAt(db, 'report')).toBe('2026-11-03T13:01:30.000Z')
  })

  it('trims history when a run is claimed, so runs that keep dying cannot grow it forever', async () => {
    const db = new Database(':memory:')
    const room = new (hangingRoom('daily-backup'))(makeState(db).state, {}, { tasks })
    room.init()
    const insert = db.prepare(
      `INSERT INTO cron_history (task_name, started_at, completed_at, success, created_at) VALUES (?, ?, ?, 1, ?)`,
    )
    for (let i = 0; i < 600; i++) {
      insert.run(
        'report',
        '2026-11-03T11:00:00.000Z',
        '2026-11-03T11:00:00.000Z',
        '2026-11-03T11:00:00.000Z',
      )
    }

    void room.dispatch({ type: MSG.CRON_TRIGGER, payload: { taskName: 'daily-backup' } })
    await settle()

    expect(db.prepare(`SELECT COUNT(*) AS n, MAX(id) AS newest FROM cron_history`).get()).toEqual({
      n: 500,
      newest: 601,
    })
  })

  it('history and status broadcasts carry finished runs only, so a run in progress never reads as failed', async () => {
    const db = new Database(':memory:')
    const room = new (hangingRoom('daily-backup'))(makeState(db).state, {}, { tasks })
    room.init()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await room.dispatch({ type: MSG.CRON_TRIGGER, payload: { taskName: 'report' } })
    void room.dispatch({ type: MSG.CRON_TRIGGER, payload: { taskName: 'daily-backup' } })
    await settle()

    await room.dispatch({ type: MSG.CRON_HISTORY, payload: {} })
    expect(room.sent.at(-1)).toMatchObject({
      type: MSG.CRON_HISTORY,
      payload: { history: [{ taskName: 'report', success: true }] },
    })
    expect(
      room.broadcasts.map((b) => (b.payload as { recentHistory: unknown[] }).recentHistory.length),
    ).toEqual([1])
  })

  it('a task triggered by hand while the alarm is busy is not run again by that alarm', async () => {
    const db = new Database(':memory:')
    let release!: () => void
    class GatedRoom extends TestCronRoom {
      protected onTask(taskName: string): void | Promise<void> {
        this.executed.push(taskName)
        if (taskName === 'daily-backup' && this.executed.length === 1) {
          return new Promise<void>((resolve) => {
            release = resolve
          })
        }
      }
    }
    const room = new GatedRoom(makeState(db).state, {}, { tasks })
    room.init()
    backupOverdue(db)
    vi.spyOn(console, 'log').mockImplementation(() => {})

    const alarm = room.alarm()
    await settle()
    await room.dispatch({ type: MSG.CRON_TRIGGER, payload: { taskName: 'report' } })
    release()
    await alarm

    expect(room.executed).toEqual(['daily-backup', 'report'])
  })

  it('an open run the live room abandoned is closed as interrupted on the first alarm 16 minutes on', async () => {
    const db = new Database(':memory:')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const room = new (hangingRoom('daily-backup'))(makeState(db).state, {}, { tasks })
    room.init()
    backupOverdue(db)
    void room.alarm()
    await settle()

    vi.setSystemTime(new Date('2026-11-03T12:15:00.000Z'))
    await room.alarm()
    expect(history(db)[0]).toMatchObject({ task_name: 'daily-backup', completed_at: null })

    vi.setSystemTime(new Date('2026-11-03T12:16:00.000Z'))
    await room.alarm()
    expect(history(db)[0]).toEqual({
      task_name: 'daily-backup',
      success: 0,
      completed_at: '2026-11-03T12:16:00.000Z',
      error: 'interrupted (the run never finished)',
    })
    expect(error.mock.calls).toEqual([['[cron] daily-backup interrupted']])
  })
})

describe('CronRoom gives each task its first slot when the room starts', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('runs an interval task at once and a scheduled task at its time, never both at once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-03T12:00:00.000Z'))
    const db = new Database(':memory:')
    const { state, alarms } = makeState(db)
    const room = new TestCronRoom(
      state,
      {},
      {
        tasks: [
          { name: 'heartbeat', intervalMinutes: 5 },
          { name: 'nightly', schedule: '0 3 * * *', timezone: 'UTC' },
        ],
      },
    )
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await room.alarm()

    expect(room.executed).toEqual(['heartbeat'])
    expect(db.prepare(`SELECT name, next_run_at FROM cron_tasks ORDER BY rowid`).all()).toEqual([
      { name: 'heartbeat', next_run_at: '2026-11-03T12:05:00.000Z' },
      { name: 'nightly', next_run_at: '2026-11-04T03:00:00.000Z' },
    ])
    expect(alarms.at(-1)).toBe(Date.parse('2026-11-03T12:05:00.000Z'))
  })

  it('a schedule with no matching day is never due and says so once per start', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-03T12:00:00.000Z'))
    const db = new Database(':memory:')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const room = new TestCronRoom(
      makeState(db).state,
      {},
      {
        tasks: [
          { name: 'feb-30', schedule: '0 0 30 2 *', timezone: 'UTC' },
          { name: 'heartbeat', intervalMinutes: 1 },
        ],
      },
    )

    await room.alarm()
    vi.setSystemTime(new Date('2026-11-03T12:01:00.000Z'))
    await room.alarm()

    expect(room.executed).toEqual(['heartbeat', 'heartbeat'])
    expect(error.mock.calls).toEqual([
      ['[cron] feb-30 never runs: "0 0 30 2 *" has no upcoming time'],
    ])
  })

  it('a redeploy keeps the slot unless the schedule changed', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-03T12:00:00.000Z')) // a Tuesday
    const db = new Database(':memory:')
    const deploy = (schedule: string) => {
      new TestCronRoom(
        makeState(db).state,
        {},
        { tasks: [{ name: 'report', schedule, timezone: 'UTC' }] },
      ).init()
      return db.prepare(`SELECT next_run_at FROM cron_tasks`).get()
    }

    expect(deploy('0 9 * * 1')).toEqual({ next_run_at: '2026-11-09T09:00:00.000Z' })
    expect(deploy('0 9 * * 1')).toEqual({ next_run_at: '2026-11-09T09:00:00.000Z' })
    expect(deploy('0 9 * * *')).toEqual({ next_run_at: '2026-11-04T09:00:00.000Z' })
  })
})
