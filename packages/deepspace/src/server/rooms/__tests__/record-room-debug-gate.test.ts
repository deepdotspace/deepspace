/** Verify the local-only boundary even when an old app proxy forwards a request. */

import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import { RecordRoom } from '../record-room'
;(globalThis as { WebSocketRequestResponsePair?: unknown }).WebSocketRequestResponsePair ??= class {
  constructor(_req: string, _resp: string) {}
}

// ---------------------------------------------------------------------------
// SqlStorage shim over better-sqlite3 (same shape as canvas-room.test.ts)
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
        const rows = stmt.all(...(bindings as never[]))
        return { toArray: () => rows }
      }
      stmt.run(...(bindings as never[]))
      return { toArray: () => [] }
    },
    get databaseSize(): number {
      return 0
    },
  } as unknown as SqlStorage
}

function makeState(db: Database.Database): DurableObjectState {
  return {
    // Record room stubs are addressed with `idFromName(scopeId)`, so a real
    // state always carries the scope as `id.name`. Handlers read it to name
    // the room when a caller asks for a collection from another scope.
    id: { name: 'app:debug-gate-test', toString: () => 'app:debug-gate-test' },
    storage: {
      sql: makeSql(db),
      setAlarm() {},
    },
    setWebSocketAutoResponse() {},
    getWebSockets(): WebSocket[] {
      return []
    },
    acceptWebSocket() {},
  } as unknown as DurableObjectState
}

function makeRoom(env: unknown): RecordRoom {
  return new RecordRoom(makeState(new Database(':memory:')), env)
}

/** A deployed RecordRoom can pin debug off regardless of its environment. */
class ShieldedRoom extends RecordRoom {
  protected get debugRoutesEnabled(): boolean {
    return false
  }
}

const debugSql = () =>
  new Request('https://do/api/debug/sql?scopeId=app:debug-gate-test', { method: 'GET' })
const debugStatus = () =>
  new Request('https://do/api/debug/status?scopeId=app:debug-gate-test', { method: 'GET' })

// ---------------------------------------------------------------------------

describe('RecordRoom: debug route gating', () => {
  it('returns 404 for /api/debug/* outside dev/test', async () => {
    const res = await makeRoom({}).fetch(debugSql())
    expect(res.status).toBe(404)
  })

  it.each(['sql', 'status', 'user-role', 'set-role', 'records/users', 'query'])(
    'returns 404 for %s even when an old deployment has the debug secret',
    async (route) => {
      const room = makeRoom({ ALLOW_DEBUG_ROUTES: 'true' })
      const res = await room.fetch(new Request('https://do/api/debug/' + route, { method: 'POST' }))
      expect(res.status).toBe(404)
    },
  )

  it('serves debug during a local dev/test run', async () => {
    const res = await makeRoom({ DEEPSPACE_DEV: 'true' }).fetch(debugStatus())
    expect(res.status).toBe(200)
    const body = (await res.json()) as { users: unknown[]; connections: unknown[] }
    expect(Array.isArray(body.users)).toBe(true)
    expect(Array.isArray(body.connections)).toBe(true)
  })

  it('a subclass that pins debug off returns 404 even with the flag set', async () => {
    const room = new ShieldedRoom(makeState(new Database(':memory:')), {
      DEEPSPACE_DEV: 'true',
    })
    const res = await room.fetch(debugStatus())
    expect(res.status).toBe(404)
  })

  it('leaves non-debug /api/ routes reachable (gate is debug-only)', async () => {
    // /api/tools/list is unauthenticated-safe and returns the tool catalog.
    const res = await makeRoom({}).fetch(
      new Request('https://do/api/tools/list?scopeId=app:debug-gate-test', { method: 'GET' }),
    )
    expect(res.status).toBe(200)
  })
})
