// @vitest-environment jsdom

import { usePresenceRoom } from '../usePresenceRoom'
import { useCanvas } from '../useCanvas'
import { useCronMonitor } from '../useCronMonitor'
import { act, useLayoutEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getAuthToken } from '../../../auth'
import { useJobs, type UseJobsResult } from '../useJobs'
import { MSG } from '../../../../shared/protocol/constants'
import { encode, serverBuild } from '../../../../shared/protocol/messages'

vi.mock('../../../auth', () => ({ getAuthToken: vi.fn() }))
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
let sockets: FakeWebSocket[]
let hook: UseJobsResult | undefined

class FakeWebSocket {
  static readonly OPEN = 1
  static readonly CLOSED = 3
  readyState = FakeWebSocket.OPEN
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null

  constructor(_url: string) {
    sockets.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.()
  }
}

function Probe() {
  hook = useJobs('app:test')
  return null
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  sockets = []
  hook = undefined
  vi.mocked(getAuthToken).mockResolvedValue(null)
  vi.stubGlobal('WebSocket', FakeWebSocket)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

describe('useJobs enqueue', () => {
  it("rejects with the room's reason when the enqueue is refused", async () => {
    await act(async () => {
      root.render(<Probe />)
      await Promise.resolve()
    })
    const socket = sockets[0]!
    await act(async () => socket.onopen?.())

    const refused = expect(hook!.enqueue('grant-credits')).rejects.toThrow(
      'not enqueued by clients',
    )
    const { requestId } = (JSON.parse(socket.sent[0]!) as { payload: { requestId: string } })
      .payload
    await act(async () => {
      socket.onmessage?.(
        new MessageEvent('message', {
          data: encode(
            serverBuild.ackFailure(requestId, 'JOB_ENQUEUE refused: not enqueued by clients'),
          ),
        }),
      )
    })
    await refused
  })
})

describe('JSON room connection lifetime', () => {
  for (const useRoom of [useCanvas, useJobs, useCronMonitor, usePresenceRoom]) {
    it(useRoom.name + ' does not open after unmount', async () => {
      let resolveToken!: (value: string) => void
      vi.mocked(getAuthToken).mockReturnValueOnce(
        new Promise((resolve) => {
          resolveToken = resolve
        }),
      )
      function Room() {
        useRoom('a')
        return null
      }
      await act(async () => {
        root.render(<Room />)
      })
      await act(async () => {
        root.render(null)
      })
      await act(async () => {
        resolveToken('old')
      })
      expect(sockets.length).toBe(0)
    })
  }
  it('ignores delayed callbacks from a closed socket after a room switch', async () => {
    let canvas!: ReturnType<typeof useCanvas>
    function Room({ id }: { id: string }) {
      canvas = useCanvas(id)
      return null
    }
    await act(async () => root.render(<Room id="old" />))
    const receive = sockets[0].onmessage!
    const auth = new MessageEvent('message', {
      data: encode({ type: MSG.AUTH, payload: { canWrite: true } }),
    })
    await act(async () => receive(auth))
    expect(canvas.canWrite).toBe(true)
    await act(async () => root.render(<Room id="new" />))
    await act(async () => receive(auth))
    expect(canvas.canWrite).toBe(false)
    expect(sockets[0].readyState).toBe(FakeWebSocket.CLOSED)
    expect(sockets).toHaveLength(2)
  })

  it('sends jobs to the latest room if the prior token resolves late', async () => {
    let resolveFirst!: (value: string) => void
    vi.mocked(getAuthToken).mockReturnValueOnce(
      new Promise((res) => {
        resolveFirst = res
      }),
    )
    function Room({ room }: { room: string }) {
      hook = useJobs(room)
      return null
    }
    await act(async () => root.render(<Room room="old" />))
    await act(async () => root.render(<Room room="new" />))
    const current = sockets[0]
    await act(async () => {
      current.onopen?.()
      resolveFirst('previous')
    })
    const pending = expect(hook!.enqueue('report')).rejects.toThrow('useJobs unmounted')
    expect(sockets.map((socket) => socket.sent.length)).toEqual([1])
    await act(async () => root.render(null))
    await pending
  })
})

describe('JSON room ownership', () => {
  it('never commits the previous canvas or its write access under the next id', async () => {
    const commits: unknown[] = []
    function Canvas({ id }: { id: string }) {
      const { shapes, connected, canWrite } = useCanvas(id)
      useLayoutEffect(() => {
        if (id === 'next') commits.push({ shapes, connected, canWrite })
      })
      return null
    }
    await act(async () => root.render(<Canvas id="first" />))
    await act(async () => {
      const socket = sockets[0]
      socket.onopen?.()
      for (const message of [
        { type: MSG.AUTH, payload: { canWrite: true } },
        serverBuild.canvasShapes([{ id: 'private' }], []),
      ]) {
        socket.onmessage?.(new MessageEvent('message', { data: JSON.stringify(message) }))
      }
    })
    await act(async () => root.render(<Canvas id="next" />))
    expect(commits[0]).toEqual({ shapes: [], connected: false, canWrite: false })
  })

  it('never delivers an old jobs callback to the new room', async () => {
    let jobs!: UseJobsResult
    function Jobs({ id }: { id: string }) {
      jobs = useJobs(id)
      return null
    }
    await act(async () => root.render(<Jobs id="first" />))
    await act(async () => sockets[0].onopen?.())
    const cancel = jobs.cancel
    await act(async () => root.render(<Jobs id="second" />))
    await act(async () => sockets[1].onopen?.())
    cancel('first-job')
    expect(sockets[1].sent).toHaveLength(0)
    jobs.cancel('second-job')
    expect(sockets[1].sent).toHaveLength(1)
  })
})
