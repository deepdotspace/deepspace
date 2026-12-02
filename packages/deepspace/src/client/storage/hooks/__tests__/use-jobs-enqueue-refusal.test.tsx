// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getAuthToken } from '../../../auth'
import { useJobs, type UseJobsResult } from '../useJobs'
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

    const refused = expect(hook!.enqueue('grant-credits')).rejects.toThrow('not enqueued by clients')
    const { requestId } = (JSON.parse(socket.sent[0]!) as { payload: { requestId: string } }).payload
    await act(async () => {
      socket.onmessage?.(
        new MessageEvent('message', {
          data: encode(serverBuild.ackFailure(requestId, 'JOB_ENQUEUE refused: not enqueued by clients')),
        }),
      )
    })
    await refused
  })
})
