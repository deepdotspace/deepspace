import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  ensureToken: vi.fn(async () => 'token'),
  resolveAppTarget: vi.fn(async () => 'app_01HZXYABCDEFGHJKMNPQRSTVWX'),
}))
vi.mock('../../auth', () => ({ ensureToken: mocks.ensureToken }))
vi.mock('../../lib/app-target', () => ({
  resolveAppTarget: mocks.resolveAppTarget,
  assertAppTargetResolvable: () => {},
  parseWranglerEnvArg: () => ({ wranglerEnv: undefined }),
}))

import rollback, { pickPreviousRelease, unavailableDoGuardRefusal } from '../rollback'

describe('pickPreviousRelease (default rollback target)', () => {
  // Regression: the two default-rollback rejections must carry stable machine
  // `code`s parallel to the explicit-id `not_found` path, so release automation
  // can distinguish empty history from a single-release repo without scraping.
  it('empty history → no_releases code', () => {
    expect(pickPreviousRelease([])).toEqual({
      error: expect.stringContaining('No releases recorded yet'),
      code: 'no_releases',
    })
  })

  it('exactly one release → no_previous_release code', () => {
    expect(pickPreviousRelease([{ id: 'rel_1' }])).toEqual({
      error: expect.stringContaining('Only one release exists'),
      code: 'no_previous_release',
    })
  })

  it('two+ releases → the previous release id, no error', () => {
    expect(pickPreviousRelease([{ id: 'rel_current' }, { id: 'rel_prev' }])).toEqual({
      releaseId: 'rel_prev',
    })
  })

  it('skips resumes: their source is the release already live', () => {
    const resumed = (id: string, rolledBackTo: string) => ({
      id,
      kind: 'rollback',
      config: { rolledBackTo, resumed: true },
    })
    // Newest first: a deploy, a resume of it, a pause-era resume, the deploy before.
    expect(
      pickPreviousRelease([
        resumed('rel_resume2', 'rel_current'),
        { id: 'rel_current', config: null },
        resumed('rel_resume1', 'rel_prev'),
        { id: 'rel_prev', config: { rolledBackTo: 'rel_older' } },
      ]),
    ).toEqual({ releaseId: 'rel_prev' })
  })

  it('a release and only its resumes → no_previous_release, saying why', () => {
    expect(
      pickPreviousRelease([
        { id: 'rel_resume', kind: 'rollback', config: { rolledBackTo: 'rel_1', resumed: true } },
        { id: 'rel_1', config: null },
      ]),
    ).toEqual({
      error: expect.stringContaining('only resumed this one after a billing pause'),
      code: 'no_previous_release',
    })
  })
})

describe('pickPreviousRelease after a deploy that resumed a paused app', () => {
  it('counts that deploy as the current release, not as a resume', () => {
    // v0, v1, then v2: a deploy that resumed the app. It shipped new code, so
    // rolling back goes to v1.
    expect(
      pickPreviousRelease([
        { id: 'rel_v2', kind: 'deploy', config: { appMigrations: [], resumed: true } },
        { id: 'rel_v1', kind: 'deploy', config: null },
        { id: 'rel_v0', kind: 'deploy', config: null },
      ]),
    ).toEqual({ releaseId: 'rel_v1' })
  })
})

describe('unavailableDoGuardRefusal', () => {
  it('does not turn a judgment-dependent outage into a mandatory retry loop', () => {
    const refusal = unavailableDoGuardRefusal('Could not verify live classes.')

    expect(refusal).toMatchObject({
      code: 'do_guard_unavailable',
      action: undefined,
      actionRequired: false,
    })
    expect(refusal.message).toContain('--allow-do-deletion')
  })
})

describe('rollback consent gate', () => {
  // AX S2 (docs/audits/2026-09-01): a bare `deepspace rollback` probe
  // silently rolled production back, while undeploy demanded consent.
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    process.exitCode = undefined
  })

  it('refuses confirmation_required under --json without --yes, before any mutation', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const lines: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => lines.push(String(line)))
    const releaseId = `rel_${'0'.repeat(26)}`
    const command = rollback as unknown as {
      run: (ctx: { args: Record<string, unknown> }) => Promise<unknown>
    }
    await command.run({ args: { release: releaseId, json: true } })

    expect(JSON.parse(lines[0]!)).toMatchObject({
      ok: false,
      code: 'confirmation_required',
      appId: 'app_01HZXYABCDEFGHJKMNPQRSTVWX',
      releaseId,
    })
    expect(process.exitCode).toBe(1)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  const runRollback = async (fetchSpy: ReturnType<typeof vi.fn>) => {
    vi.stubGlobal('fetch', fetchSpy)
    const lines: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => lines.push(String(line)))
    const command = rollback as unknown as {
      run: (ctx: { args: Record<string, unknown> }) => Promise<unknown>
    }
    await command.run({ args: { release: `rel_${'0'.repeat(26)}`, json: true, yes: true } })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    return JSON.parse(lines[0]!) as Record<string, unknown>
  }

  it('says a rollback may be live when the service stopped before answering', async () => {
    // A heartbeat stream that ends before its answer: the service stopped mid-work.
    const out = await runRollback(
      vi.fn(async () => new Response('\n\n', { headers: { 'X-DeepSpace-Heartbeat': '1' } })),
    )
    expect(out).toMatchObject({ ok: false, code: 'server_error' })
    expect(JSON.stringify(out)).toMatch(/may already be live.*deepspace releases/)
  })

  it('says the same when the connection goes silent and the CLI stops waiting', async () => {
    vi.useFakeTimers()
    // One beat, then nothing: a dead connection nothing reports as closed.
    const fetchSpy = vi.fn(async (_url: string, init: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start: (c) => {
          c.enqueue(new TextEncoder().encode('\n'))
          init.signal!.addEventListener('abort', () => c.error(init.signal!.reason))
        },
      })
      return new Response(body, { headers: { 'X-DeepSpace-Heartbeat': '1' } })
    })
    const result = runRollback(fetchSpy)
    await vi.advanceTimersByTimeAsync(61_000)
    const out = await result
    expect(out).toMatchObject({ ok: false, code: 'timeout' })
    expect(JSON.stringify(out)).toMatch(/may already be live.*deepspace releases/)
    expect(JSON.stringify(out)).not.toMatch(/Could not reach/)
  })
})
