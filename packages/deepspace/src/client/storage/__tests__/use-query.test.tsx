// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MSG } from '../../../shared/protocol/constants'
import { act, StrictMode } from 'react'
import { clearAuthToken } from '../../auth'
import { useYjsField } from '../hooks/useYjs'
import { useMutations } from '../hooks/useMutations'
import { createRoot } from 'react-dom/client'
import { FakeWebSocket } from './fake-record-socket'
import { RecordProvider, useRecordContext } from '../context'
import { RecordScope } from '../RecordScope'
import { useQuery } from '../hooks/useQuery'

let reader: string | null = null
vi.mock('../../auth', () => ({
  useAuth: () => ({ isLoaded: true, isSignedIn: reader !== null, userId: reader, sessionId: null }),
  clearAuthToken: vi.fn(),
  getAuthToken: async () => (reader ? `test.${btoa(JSON.stringify({ sub: reader }))}.test` : null),
}))
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const schema = [
  {
    name: 'todos',
    columns: [{ name: 'done', storage: 'number' as const, interpretation: 'boolean' as const }],
    permissions: {},
  },
]
let root: ReturnType<typeof createRoot>
beforeEach(() => {
  reader = null
  root = createRoot(document.createElement('div'))
  FakeWebSocket.instances = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})
let firstQuery: ReturnType<typeof useQuery>
let sharedQuery: ReturnType<typeof useQuery>
let scope: ReturnType<typeof useRecordContext>
function Filtered({ filter }: { filter: boolean }) {
  scope = useRecordContext()
  firstQuery = useQuery('todos', { where: { done: filter } })
  return null
}
function Shared() {
  sharedQuery = useQuery('todos', { where: { done: false } })
  return null
}
async function render(room = 'one', filter = false, showShared = true) {
  await act(async () => {
    root.render(
      <RecordProvider allowAnonymous>
        <RecordScope schemas={schema} roomId={room} wsUrl="https://example.test">
          <Filtered filter={filter} />
          {showShared && <Shared />}
        </RecordScope>
      </RecordProvider>,
    )
  })
}
async function open() {
  const ws = FakeWebSocket.instances.at(-1)!
  await act(async () => ws.serverOpen())
  expect(ws.sentOfType(MSG.SUBSCRIBE)).toHaveLength(1)
  return ws
}
describe('useQuery subscription lifetime', () => {
  it('keeps a shared subscription live after the first subscriber changes its filter', async () => {
    await render()
    const ws = await open()
    await render('one', true)
    expect(ws.sentOfType(MSG.SUBSCRIBE)).toHaveLength(2)
    await act(async () =>
      ws.serverMessage(MSG.RECORD_CHANGE, {
        collection: 'todos',
        record: { recordId: 'r1', data: { done: false } },
        changeType: 'create',
      }),
    )
    expect(sharedQuery.records.map((x) => x.recordId)).toEqual(['r1'])
    expect(firstQuery.records).toEqual([])
    expect(ws.sentOfType(MSG.UNSUBSCRIBE)).toHaveLength(0)
    await render('one', true, false)
    expect(ws.sentOfType(MSG.UNSUBSCRIBE)).toHaveLength(1)
  })
  it('ignores old responses when a sole subscriber changes filter', async () => {
    await render('one', false, false)
    const ws = await open()
    const first = ws.sentOfType(MSG.SUBSCRIBE)[0].payload.subscriptionId
    await render('one', true, false)
    await act(async () =>
      ws.serverMessage(MSG.QUERY_RESULT, {
        subscriptionId: first,
        records: [{ recordId: 'stale', data: { done: false } }],
      }),
    )
    expect(firstQuery.records).toHaveLength(0)
  })
  it('drops snapshots when the signed-in reader changes within a room', async () => {
    reader = 'first'
    await render()
    const ws = await open()
    await act(async () => {
      ws.serverMessage(MSG.QUERY_RESULT, {
        subscriptionId: ws.sentOfType(MSG.SUBSCRIBE)[0].payload.subscriptionId,
        records: [{ recordId: 'private', data: { done: false } }],
      })
    })
    expect(firstQuery.records).toHaveLength(1)
    reader = 'second'
    await act(async () => scope.refetchUserProfile())
    expect(scope.userProfile?.id).toBe('second')
    expect(ws.readyState).toBe(3)
    expect(firstQuery).toEqual({ status: 'loading', records: [] })
    await open()
  })

  it('does not present the previous room records as ready', async () => {
    await render('one')
    const ws = await open()
    await act(async () =>
      ws.serverMessage(MSG.QUERY_RESULT, {
        subscriptionId: ws.sentOfType(MSG.SUBSCRIBE)[0].payload.subscriptionId,
        records: [{ recordId: 'first', data: { done: false } }],
      }),
    )
    await act(async () => {
      ws.serverMessage(MSG.USER_INFO, { role: 'member' })
      ws.serverMessage(MSG.USER_LIST, { users: [{ id: 'first-user' }] })
    })
    expect(scope.ready).toBe(true)
    expect(firstQuery.records).toHaveLength(1)
    await render('two')
    expect(scope).toMatchObject({ ready: false, roomRole: null, allUsers: [], usersLoaded: false })
    expect(FakeWebSocket.instances.at(-1)!.url).toContain('/two?')
    expect({ status: firstQuery.status, records: firstQuery.records }).toEqual({
      status: 'loading',
      records: [],
    })
  })
})

describe('scope ownership', () => {
  it('switches directly between signed-in readers without waiting for the profile poll', async () => {
    reader = 'first'
    await render()
    const previous = await open()
    await act(async () => previous.serverMessage(MSG.USER_INFO, { role: 'member' }))
    reader = 'second'
    await render()
    expect(previous.readyState).toBe(3)
    expect(scope.userProfile?.id).toBe('second')
    expect(scope.ready).toBe(false)
    await open()
  })

  it('clears cached credentials when a signed-in-only provider hides its children', async () => {
    vi.stubGlobal('DEEPSPACE_DEV', false)
    reader = 'first'
    const app = () => (
      <RecordProvider>
        <RecordScope roomId="private" schemas={schema} wsUrl="https://example.test">
          <Shared />
        </RecordScope>
      </RecordProvider>
    )
    await act(async () => root.render(app()))
    vi.mocked(clearAuthToken).mockClear()
    reader = null
    await act(async () => root.render(app()))
    expect(clearAuthToken).toHaveBeenCalledOnce()
  })

  it('joins collaborative fields in the room that owns their collection', async () => {
    function Field() {
      useYjsField('todos', 'id', 'content')
      return null
    }
    const app = (roomId: string) => (
      <RecordProvider allowAnonymous>
        <RecordScope
          roomId="primary"
          schemas={[]}
          sharedScopes={[{ roomId, schemas: [...schema] }]}
          wsUrl="https://example.test"
        >
          <Field />
        </RecordScope>
      </RecordProvider>
    )
    await act(async () => root.render(app('shared')))
    const primary = FakeWebSocket.instances.find((ws) => ws.url.includes('/primary?'))!
    const shared = FakeWebSocket.instances.find((ws) => ws.url.includes('/shared?'))!
    const handshake = async (socket: FakeWebSocket) => {
      await act(async () => {
        socket.serverOpen()
        socket.serverMessage(MSG.USER_INFO, { role: 'member' })
      })
    }
    await handshake(primary)
    await handshake(shared)
    expect(primary.sentOfType(MSG.YJS_JOIN)).toHaveLength(0)
    expect(shared.sentOfType(MSG.YJS_JOIN)).toHaveLength(1)
    await act(async () => root.render(app('shared')))
    expect(shared.sentOfType(MSG.YJS_JOIN)).toHaveLength(1)
    await act(async () => root.render(app('next')))
    expect(shared.readyState).toBe(3)
    const next = FakeWebSocket.instances.at(-1)!
    await handshake(next)
    expect(next.sentOfType(MSG.YJS_JOIN)).toHaveLength(1)
    expect(primary.sentOfType(MSG.YJS_JOIN)).toHaveLength(0)
  })

  it('keeps shared queries and write readiness on the shared room in Strict Mode', async () => {
    let ready = false
    function SharedTasks() {
      ready = useMutations('todos').ready
      sharedQuery = useQuery('todos')
      return null
    }
    await act(async () => {
      root.render(
        <StrictMode>
          <RecordProvider allowAnonymous>
            <RecordScope
              roomId="primary"
              schemas={[]}
              sharedScopes={[{ roomId: 'shared', schemas: schema }]}
              wsUrl="https://example.test"
            >
              <SharedTasks />
            </RecordScope>
          </RecordProvider>
        </StrictMode>,
      )
    })
    const primary = FakeWebSocket.instances.find((ws) => ws.url.includes('/primary?'))!
    const shared = FakeWebSocket.instances.find((ws) => ws.url.includes('/shared?'))!
    await act(async () => {
      primary.serverOpen()
      shared.serverOpen()
    })
    expect(primary.sentOfType(MSG.SUBSCRIBE)).toHaveLength(0)
    expect(shared.sentOfType(MSG.SUBSCRIBE)).toHaveLength(1)
    await act(async () => shared.serverMessage(MSG.USER_INFO, { role: 'member' }))
    expect(ready).toBe(true)
    await act(async () => shared.serverDrop())
    expect(ready).toBe(false)
  })
})
