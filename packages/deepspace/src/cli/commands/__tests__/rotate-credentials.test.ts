import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  ensureToken: vi.fn(async () => 'token'),
  resolveAppSelector: vi.fn(async (_url: string, _token: string, app: string) => app),
}))

vi.mock('../../auth', () => ({ ensureToken: mocks.ensureToken }))
vi.mock('../../lib/app-target', () => ({ resolveAppSelector: mocks.resolveAppSelector }))
vi.mock('@clack/prompts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@clack/prompts')>()
  return { ...actual, outro: vi.fn(), confirm: vi.fn(async () => false) }
})

import rotateCredentials from '../rotate-credentials'

const APP_ID = 'app_01HZXYABCDEFGHJKMNPQRSTVWX'
const command = rotateCredentials as unknown as {
  run: (ctx: { args: Record<string, unknown> }) => Promise<unknown>
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  process.exitCode = undefined
})

function captureJson(): string[] {
  const lines: string[] = []
  vi.spyOn(console, 'log').mockImplementation((line?: unknown) => lines.push(String(line)))
  return lines
}

describe('deepspace app rotate-credentials', () => {
  it('rotates and points at a redeploy', async () => {
    const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ appId: APP_ID, credentialsGeneration: 1, redeployRequired: true }),
    )
    vi.stubGlobal('fetch', fetchSpy)
    const lines = captureJson()
    await command.run({ args: { name: APP_ID, json: true, yes: true } })
    expect(String(fetchSpy.mock.calls[0][0])).toMatch(new RegExp(`/api/apps/${APP_ID}/rotate-credentials$`))
    expect(fetchSpy.mock.calls[0][1]?.method).toBe('POST')
    const envelope = JSON.parse(lines[0])
    expect(envelope).toMatchObject({ ok: true, appId: APP_ID, credentialsGeneration: 1, redeployRequired: true })
    expect(JSON.stringify(envelope.action)).toContain('deploy')
  })

  it('needs explicit consent under --json', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const lines = captureJson()
    await command.run({ args: { name: APP_ID, json: true, yes: false } })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(JSON.parse(lines[0])).toMatchObject({ ok: false })
  })

  it("passes on the server's refusal", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Only the app owner can rotate its credentials.', code: 'forbidden' }, { status: 403 })))
    const lines = captureJson()
    await command.run({ args: { name: APP_ID, json: true, yes: true } })
    expect(process.exitCode).toBe(1)
    expect(JSON.parse(lines[0])).toMatchObject({ ok: false, code: 'forbidden' })
  })
})
