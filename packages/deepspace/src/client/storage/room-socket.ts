import { createAppHold, withAppWaitFlag } from '../platform/app-availability'
import { appOrigin } from '../platform/origin'
import { reconnectDelay, STABLE_CONNECTION_MS } from './record-matching'
import { wsLog } from './ws-log'

export type JsonRoom = 'canvas' | 'cron' | 'jobs' | 'presence'

interface SocketEvents {
  beforeConnect?(): void
  open(socket: WebSocket): void
  message(socket: WebSocket, data: string | ArrayBuffer, ready: () => void): void
  disconnect(): void
  /** A document deletion stops retries, including a later browser online event. */
  terminal?(event?: CloseEvent): boolean
}

/** Own the socket, its in-flight token read, app holds and reconnect timer as a unit. */
export function connectRoom(
  kind: JsonRoom | 'yjs',
  roomId: string,
  tokenProvider: () => Promise<string | null>,
  events: SocketEvents,
): () => void {
  const label = `${kind}:${roomId}`
  const hold = createAppHold()
  let ws: WebSocket | null = null
  let retry: ReturnType<typeof setTimeout> | undefined
  let online = typeof navigator === 'undefined' || navigator.onLine !== false
  let alive = true
  let connecting = false
  let failures = 0

  function delay() {
    return kind === 'yjs' ? reconnectDelay(failures++) : 1000
  }

  async function connect() {
    if (!alive || !online || connecting || ws) return
    clearTimeout(retry)
    hold.stopWaiting()
    events.beforeConnect?.()
    connecting = true
    let socket: WebSocket
    try {
      const token = await tokenProvider()
      if (!alive || !online) return
      const url = new URL(
        `/ws/${kind}/${encodeURIComponent(roomId)}`,
        appOrigin().replace(/^http/, 'ws'),
      )
      if (token) url.searchParams.set('token', token)
      withAppWaitFlag(url)
      wsLog('connecting', label)
      socket = new WebSocket(url.toString())
    } catch {
      if (alive && online) retry = setTimeout(connect, delay())
      return
    } finally {
      connecting = false
    }

    ws = socket
    socket.binaryType = 'arraybuffer'
    let readySince: number | undefined
    function ready() {
      readySince ??= Date.now()
    }
    socket.onopen = () => {
      if (ws !== socket || !online) return
      wsLog('connected', label)
      events.open(socket)
    }
    socket.onmessage = (event) => {
      if (ws !== socket || !online) return
      if (hold.frame(event.data, (code) => socket.close(code))) {
        wsLog('held', label)
        events.disconnect()
        return
      }
      events.message(socket, event.data, ready)
    }
    socket.onclose = (event?: CloseEvent) => {
      if (ws !== socket) return
      wsLog('disconnected', label)
      ws = null
      events.disconnect()
      const after = hold.closed(event)
      if (events.terminal?.(event)) alive = false
      if (!alive || !online) return
      if (
        after !== 'backoff' ||
        (readySince !== undefined && Date.now() - readySince >= STABLE_CONNECTION_MS)
      ) {
        failures = 0
      }
      if (after === 'wait') hold.wait(() => void connect())
      else retry = setTimeout(connect, after === 'now' ? 0 : delay())
    }
    socket.onerror = () => socket.close()
  }

  function handleOffline() {
    online = false
    events.disconnect()
    ws?.close()
  }
  function handleOnline() {
    online = true
    failures = 0
    void connect()
  }

  window.addEventListener('offline', handleOffline)
  window.addEventListener('online', handleOnline)
  void connect()
  return () => {
    alive = false
    clearTimeout(retry)
    hold.end()
    window.removeEventListener('offline', handleOffline)
    window.removeEventListener('online', handleOnline)
    if (ws) {
      wsLog('closing', label)
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null
      ws.close()
      ws = null
    }
  }
}
