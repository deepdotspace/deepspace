/**
 * `app resume`: what each answer of `POST /api/deploy/:appId/resume` prints
 * and exits with, and the billing-pause guidance in cli-errors.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

const APP = 'app_01HZXYABCDEFGHJKMNPQRSTVWX'

const mocks = vi.hoisted(() => ({
  ensureToken: vi.fn(async () => 'token'),
  resolveAppTarget: vi.fn(async () => 'app_01HZXYABCDEFGHJKMNPQRSTVWX'),
}))
vi.mock('../../auth', () => ({ ensureToken: mocks.ensureToken }))
vi.mock('../../lib/app-target', () => ({
  resolveAppTarget: mocks.resolveAppTarget,
  assertAppTargetResolvable: () => {},
}))

import resume from '../resume'
import { ApiError } from '../../lib/api'
import { formatCliError, pauseGuidance } from '../../lib/cli-errors'
import { formatDeployWorkerError } from '../deploy/request'

const command = resume as unknown as {
  run: (ctx: { args: Record<string, unknown> }) => Promise<unknown>
}

async function runResume(response: Response, args: Record<string, unknown> = {}) {
  const fetchSpy = vi.fn(async () => response)
  vi.stubGlobal('fetch', fetchSpy)
  const lines: string[] = []
  vi.spyOn(console, 'log').mockImplementation((line?: unknown) => lines.push(String(line)))
  await command.run({ args: { json: true, ...args } })
  return { fetchSpy, out: JSON.parse(lines[0]!) as Record<string, unknown> }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  process.exitCode = undefined
})

describe('app resume', () => {
  it('posts an empty resume for the resolved app and reports the release', async () => {
    const { fetchSpy, out } = await runResume(
      Response.json({
        success: true,
        resumed: true,
        releaseId: 'rel_1',
        url: 'https://x.app.space',
      }),
      { app: 'pulseboard' },
    )

    expect(mocks.resolveAppTarget).toHaveBeenCalledWith(expect.any(String), 'token', 'pulseboard', {
      wranglerEnv: undefined,
    })
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toMatch(new RegExp(`/api/deploy/${APP}/resume$`))
    expect(init.method).toBe('POST')
    expect(init.body ?? null).toBeNull()
    expect(out).toEqual({
      ok: true,
      appId: APP,
      resumed: true,
      releaseId: 'rel_1',
      url: 'https://x.app.space',
    })
    expect(process.exitCode).toBe(0)
  })

  it('says so when the app is not paused, and succeeds', async () => {
    const { out } = await runResume(Response.json({ success: true, resumed: false }))
    expect(out).toEqual({ ok: true, appId: APP, resumed: false })
    expect(process.exitCode).toBe(0)
  })

  it('refuses while the owner owes, naming the amount', async () => {
    const { out } = await runResume(
      Response.json(
        { error: 'Owner owes credits', code: 'owner_in_debt', owed: 1250.4 },
        { status: 402 },
      ),
    )
    expect(out).toMatchObject({
      ok: false,
      code: 'owner_in_debt',
      error: "The app owner's account owes 1,250.4 credits. Once the owner adds credits, try again.",
      owed: 1250.4,
    })
    expect(process.exitCode).toBe(1)
  })

  it('points at a deploy when the stored release cannot be re-activated', async () => {
    const { out } = await runResume(
      Response.json({ error: 'Bundle missing', code: 'resume_needs_deploy' }, { status: 409 }),
    )
    expect(out).toMatchObject({ ok: false, code: 'resume_needs_deploy' })
    expect(String(out.error)).toContain('run `deepspace deploy` from its directory')
    expect(process.exitCode).toBe(1)
  })

  it('tells the caller to retry on a 503', async () => {
    const { out } = await runResume(
      Response.json(
        { error: 'Pause still settling.', code: 'lifecycle_reconciliation_pending' },
        { status: 503 },
      ),
    )
    expect(out).toMatchObject({ ok: false, code: 'lifecycle_reconciliation_pending' })
    expect(String(out.error)).toContain(`Run \`deepspace app resume ${APP}\` again in a moment.`)
    expect(process.exitCode).toBe(1)
  })

  it('does not read a malformed 2xx as a resume', async () => {
    const { out } = await runResume(Response.json({}))
    expect(out).toMatchObject({ ok: false, code: 'invalid_response' })
    expect(process.exitCode).toBe(1)
  })
})

describe('billing-pause guidance', () => {
  it('replaces the server sentence on app_paused when owed is present', () => {
    const err = new ApiError('This app is paused.', 402, 'app_paused', '/api/deploy/x', {
      owed: 7,
    })
    // Collaborators and on-behalf admins get this refusal too: never "your account".
    expect(formatCliError(err)).toBe(
      "This app is paused because its owner's account owes 7 credits. Once the owner adds credits, the owner can run `deepspace app resume`, or anyone who can deploy it can deploy again.",
    )
  })

  it("falls back to the server's error when owed is missing", () => {
    const err = new ApiError('This app is paused: your account owes 7 credits.', 402, 'app_paused')
    expect(formatCliError(err)).toBe('This app is paused: your account owes 7 credits.')
    expect(pauseGuidance('owner_in_debt', { owed: 0 })).toBeNull()
    expect(pauseGuidance('something_else', { owed: 5 })).toBeNull()
  })

  it('reaches the deploy commit path too', () => {
    expect(formatDeployWorkerError(402, 'paused', 'app_paused', { owed: 0.4 })).toBe(
      "This app is paused because its owner's account owes 0.4 credits. Once the owner adds credits, the owner can run `deepspace app resume`, or anyone who can deploy it can deploy again.",
    )
    expect(formatDeployWorkerError(402, 'Owner owes credits', 'owner_in_debt', {})).toBe(
      'Owner owes credits',
    )
  })
})
