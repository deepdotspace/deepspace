export class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  readyState = 0 // CONNECTING
  binaryType = ''
  sent: string[] = []
  sentBinary: Uint8Array[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event?: { code?: number; reason?: string }) => void) | null = null
  onerror: (() => void) | null = null

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this)
  }

  send(data: string | Uint8Array): void {
    if (typeof data === 'string') this.sent.push(data)
    else this.sentBinary.push(data)
  }

  close(): void {
    this.readyState = 3 // CLOSED
    this.onclose?.()
  }

  // test drivers
  serverOpen(): void {
    this.readyState = 1 // OPEN
    this.onopen?.()
  }

  serverMessage(type: string, payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify({ type, payload }) })
  }

  /** Simulate a server-initiated close with a specific code (e.g. 1012). */
  serverClose(code: number, reason = ''): void {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }

  serverDrop(): void {
    this.readyState = 3
    this.onclose?.()
  }

  sentOfType(type: string): Array<{ type: string; payload: Record<string, unknown> }> {
    return this.sent
      .map((s) => JSON.parse(s) as { type: string; payload: Record<string, unknown> })
      .filter((m) => m.type === type)
  }
}
