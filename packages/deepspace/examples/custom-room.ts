// Copy into the app Worker, declare LIVE as a SQLite Durable Object namespace
// for CustomRoom and export CustomRoom from worker.ts. See PITFALLS.md.
// The socket starts public. Only the socket that received a one-use challenge
// can become a member. Authentication stays on the app's HTTPS POST.

type Grant = { userId: string; expiresAt: number }

export async function roomRoute(
  request: Request,
  rooms: DurableObjectNamespace,
  authorize: (request: Request, roomId: string) => Promise<Grant | null>,
): Promise<Response> {
  const url = new URL(request.url)
  if (url.protocol !== 'https:' || request.headers.get('Origin') !== url.origin)
    return new Response(null, { status: 403 })
  const match = /^\/api\/live\/([A-Za-z0-9_-]{1,64})\/(watch|join|confirm)$/.exec(url.pathname)
  if (!match || url.search) return new Response(null, { status: 404 })
  const [, roomId, action] = match
  const room = rooms.get(rooms.idFromName(roomId))
  // Construct fresh internal requests. Never forward cookies, a bearer,
  // client-supplied identity headers or a client-chosen internal URL.
  if (action === 'confirm') {
    if (request.method !== 'POST' || request.headers.has('Upgrade'))
      return new Response(null, { status: 405 })
    const challenge = request.headers.get('X-Room-Challenge')
    if (!challenge || !/^[0-9a-f-]{36}$/.test(challenge)) return new Response(null, { status: 400 })
    const grant = await authorize(request, roomId)
    if (!grant?.userId || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now())
      return new Response(null, { status: 403 })
    return room.fetch('https://internal/confirm', {
      method: 'POST',
      body: JSON.stringify({ challenge, userId: grant.userId, expiresAt: grant.expiresAt }),
    })
  }
  if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket')
    return new Response(null, { status: 426 })
  return room.fetch('https://internal/' + action, { headers: { Upgrade: 'websocket' } })
}

type Attachment =
  | { kind: 'observer' }
  | { kind: 'pending'; deadline: number }
  | ({ kind: 'member' } & Grant)

export class CustomRoom {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname
    if (path === '/confirm' && request.method === 'POST') {
      const grant = (await request.json()) as Grant & { challenge: string }
      const [socket] = this.state.getWebSockets(grant.challenge)
      const current = socket?.deserializeAttachment() as Attachment | undefined
      // Consume synchronously. A second confirmation cannot rebind this socket.
      if (
        !socket ||
        current?.kind !== 'pending' ||
        current.deadline <= Date.now() ||
        grant.expiresAt <= Date.now()
      )
        return new Response(null, { status: 409 })
      socket.serializeAttachment({
        kind: 'member',
        userId: grant.userId,
        expiresAt: grant.expiresAt,
      })
      socket.send('member')
      return new Response(null, { status: 204 })
    }
    if ((path !== '/watch' && path !== '/join') || request.headers.get('Upgrade') !== 'websocket')
      return new Response(null, { status: 404 })
    const [client, server] = Object.values(new WebSocketPair())
    if (path === '/join') {
      const challenge = crypto.randomUUID()
      this.state.acceptWebSocket(server, [challenge])
      server.serializeAttachment({ kind: 'pending', deadline: Date.now() + 30_000 })
      server.send(challenge)
    } else {
      this.state.acceptWebSocket(server)
      server.serializeAttachment({ kind: 'observer' })
      server.send('observer')
    }
    return new Response(null, { status: 101, webSocket: client })
  }

  webSocketClose(socket: WebSocket) {
    socket.close()
  }

  webSocketError(socket: WebSocket) {
    socket.close(1011, 'Socket error')
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    const session = socket.deserializeAttachment() as Attachment
    if (message === 'status') return socket.send('public status')
    if (session.kind !== 'member' || session.expiresAt <= Date.now())
      return socket.close(1008, 'Sign in again')
    // Recheck current permissions before any sensitive action. Send private
    // data only to this socket. Never broadcast identities or challenges.
    if (message === 'account') socket.send('signed in')
  }
}
