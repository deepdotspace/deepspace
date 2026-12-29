/**
 * DEV-5: `dev` and `test run` pre-probe the port with ensurePortFree so a
 * collision gets a friendly remedy instead of vite's raw EADDRINUSE stack.
 */
import { describe, it, expect } from 'vitest'
import { createServer, type Server } from 'node:net'
import {
  ensurePortFree,
  isPortListening,
  resolvePort,
  waitForPortListening,
  DEFAULT_PORT,
} from '../port'

function listenOnEphemeral(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer()
    server.listen(0, '0.0.0.0', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({ server, port })
    })
  })
}

describe('ensurePortFree (DEV-5)', () => {
  it('passes a free port through silently', async () => {
    const { server, port } = await listenOnEphemeral()
    await new Promise((r) => server.close(r))
    await expect(ensurePortFree(port, '0.0.0.0')).resolves.toBeUndefined()
  })

  it('refuses a port held by a live HTTP server, without waiting', async () => {
    const { createServer: createHttpServer } = await import('node:http')
    const httpServer = createHttpServer((_req, res) => res.end('ok'))
    const port = await new Promise<number>((resolve) => {
      httpServer.listen(0, '0.0.0.0', () => {
        const addr = httpServer.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })
    try {
      const started = Date.now()
      const refusal = await ensurePortFree(port, '0.0.0.0').catch((error) => error)
      expect(refusal).toMatchObject({
        code: 'port_in_use',
        action: undefined,
        extra: { port, suggestedPort: expect.any(Number) },
      })
      const next = refusal.extra.suggestedPort
      expect(refusal.message).toContain(`--port ${next}`)
      expect(next).not.toBe(port)
      expect(await isPortListening(next, '0.0.0.0')).toBe(false)
      expect(await isPortListening(port, '0.0.0.0')).toBe(true)
      // A live server never frees itself — the refusal must not burn the
      // shutting-down grace window first.
      expect(Date.now() - started).toBeLessThan(5_000)
    } finally {
      await new Promise((r) => httpServer.close(r))
    }
  })

  it('waits out a non-HTTP holder that frees the port (back-to-back runs)', async () => {
    const { server, port } = await listenOnEphemeral()
    // Free the port shortly after the probe starts, like a previous run's
    // server finishing its shutdown.
    setTimeout(() => server.close(), 700)
    await expect(ensurePortFree(port, '0.0.0.0')).resolves.toBeUndefined()
  }, 15_000)
})

describe('resolvePort', () => {
  it('defaults to DEFAULT_PORT with no arg or env', () => {
    delete process.env.DEEPSPACE_PORT
    expect(resolvePort()).toBe(DEFAULT_PORT)
  })
  it('parses a valid explicit port', () => {
    expect(resolvePort('8790')).toBe(8790)
  })
})

/**
 * The readiness and pre-flight probes must answer "is a server listening
 * here", and only a CONNECT probe does. A bind probe answers "can I bind this
 * exact address", which on macOS/BSD returns true for 127.0.0.1 while a server
 * holds 0.0.0.0 — so `dev start --json` never saw its own server come up, and
 * the port pre-check waved through a port vite then failed to take.
 */
describe('isPortListening', () => {
  it('detects a server bound to 0.0.0.0 (bind probes do not)', async () => {
    const { server, port } = await listenOnEphemeral()
    try {
      expect(await isPortListening(port, '0.0.0.0')).toBe(true)
      expect(await isPortListening(port, '127.0.0.1')).toBe(true)
    } finally {
      server.close()
    }
  })

  it('reports nothing listening on a free port', async () => {
    const { server, port } = await listenOnEphemeral()
    await new Promise((resolve) => server.close(resolve))
    expect(await isPortListening(port, '127.0.0.1')).toBe(false)
  })
})

describe('waitForPortListening', () => {
  it('returns as soon as the server answers', async () => {
    const { server, port } = await listenOnEphemeral()
    try {
      expect(await waitForPortListening(port, '0.0.0.0', 5_000)).toBe(true)
    } finally {
      server.close()
    }
  })

  it('gives up and reports failure rather than hanging', async () => {
    const { server, port } = await listenOnEphemeral()
    await new Promise((resolve) => server.close(resolve))
    expect(await waitForPortListening(port, '127.0.0.1', 600)).toBe(false)
  })
})
