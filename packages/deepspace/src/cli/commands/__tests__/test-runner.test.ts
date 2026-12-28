import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { spawnSyncMock } = vi.hoisted(() => ({ spawnSyncMock: vi.fn() }))
vi.mock('cross-spawn', () => ({ sync: spawnSyncMock }))

import testCommand, {
  DEFAULT_SUITE_SPECS,
  PLAYWRIGHT_OUTPUT_DIR,
  playwrightTestArgs,
  runVitest,
  skippedTestsFromPlaywrightJson,
  specsSkippedByDefaultSuite,
} from '../test'
import * as appContext from '../../lib/app-context'
import { Refusal } from '../../lib/command'
import * as authModule from '../../auth'
import * as devVarsModule from '../../lib/dev-vars'
import { claimLocalServer, stopLocalDev } from '../../lib/local-server'
import { prepareLocalRun } from '../../lib/local-run'
import * as secrets from '../../lib/secrets'
import * as installStatusModule from '../../lib/install-status'
import * as playwrightModule from '../../lib/playwright'
import { childStdio } from '../../lib/playwright'
import * as portModule from '../../lib/port'
import * as preflightModule from '../../lib/preflight'
import * as testAccountModule from '../../lib/test-account-service'

const STAGING_ID = 'app_01JG8QK4M2N7P9RSTVWXYZ0456'
const DEFAULT_ID = 'app_01JG8QK4M2N7P9RSTVWXYZ0123'

let appDir: string | undefined

afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = undefined
  if (appDir) rmSync(appDir, { recursive: true, force: true })
  appDir = undefined
  spawnSyncMock.mockReset()
})

function makeAppWithSpecs(specs: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'ds-test-skipped-'))
  writeFileSync(join(dir, 'wrangler.toml'), `name = "demo"\n[vars]\nDEEPSPACE_APP_ID = "${DEFAULT_ID}"\n`)
  for (const spec of specs) {
    mkdirSync(join(dir, spec, '..'), { recursive: true })
    writeFileSync(join(dir, spec), 'test.skip("x", () => {})\n')
  }
  appDir = dir
  return dir
}

async function runDefaultSuite(
  dir: string,
  json: boolean,
  extraArgs: Record<string, unknown> = {},
) {
  const lines: string[] = []
  const logLines: string[] = []
  vi.spyOn(appContext, 'findAppDir').mockReturnValue(dir)
  vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
    logLines.push(String(line))
    lines.push(String(line))
  })
  // Human-mode asides print on stderr (the suite runner owns stdout) — the
  // harness collects both for `lines`, while the JSON envelope still parses
  // from stdout alone.
  vi.spyOn(console, 'error').mockImplementation((line?: unknown) => lines.push(String(line)))
  vi.spyOn(preflightModule, 'preflightNodeVersion').mockImplementation(() => {})
  vi.spyOn(preflightModule, 'preflightWindowsWorkerd').mockImplementation(() => {})
  vi.spyOn(installStatusModule, 'ensureInstallReady').mockImplementation(() => {})
  let preflightStdio: ReturnType<typeof childStdio> | undefined
  vi.spyOn(playwrightModule, 'ensurePlaywright').mockImplementation(() => {
    preflightStdio = childStdio()
  })
  vi.spyOn(portModule, 'ensurePortFree').mockResolvedValue(undefined)
  vi.spyOn(testAccountModule, 'syncTestAccountStore').mockResolvedValue({
    accounts: [],
    removed: 0,
  })
  vi.spyOn(devVarsModule, 'writeDevVars').mockResolvedValue(undefined)
  if (!vi.isMockFunction(secrets.refreshSecretsCache)) {
    vi.spyOn(secrets, 'refreshSecretsCache').mockResolvedValue({ pulled: null, rendered: '', summary: null })
  }
  // sub = the id decodeJwtPayload reads to mint the local dev vars.
  const payload = Buffer.from(JSON.stringify({ sub: 'user_1' })).toString('base64url')
  vi.spyOn(authModule, 'ensureToken').mockResolvedValue(`h.${payload}.s`)
  spawnSyncMock.mockReturnValue({ status: 0 })

  // The runtime prints the envelope and returns nothing (lib/command.ts),
  // so under --json the last log line IS the machine-readable result.
  const command = testCommand as unknown as {
    run: (ctx: { args: Record<string, unknown> }) => Promise<unknown>
  }
  process.exitCode = undefined
  await command.run({ args: { json, ...extraArgs } })
  return {
    preflightStdio,
    lines,
    envelope: json ? (JSON.parse(logLines[logLines.length - 1]) as Record<string, unknown>) : null,
  }
}

/**
 * The default suite is a quick check that used to claim more than it ran: the
 * scaffold's own `collab.spec.ts` (and every spec an agent adds) never
 * executed, and the green summary said nothing about it.
 */
describe('default-suite disclosure', () => {
  it('lists every spec the default suite leaves out, and nothing it runs', () => {
    const dir = makeAppWithSpecs([
      ...DEFAULT_SUITE_SPECS,
      'tests/collab.spec.ts',
      'tests/nested/billing.spec.ts',
      'tests/helpers/global-setup.ts',
    ])
    expect(specsSkippedByDefaultSuite(dir)).toEqual([
      'tests/collab.spec.ts',
      'tests/nested/billing.spec.ts',
    ])
  })

  it('is empty when the app only has the two default specs', () => {
    expect(specsSkippedByDefaultSuite(makeAppWithSpecs([...DEFAULT_SUITE_SPECS]))).toEqual([])
  })

  it('prints the skipped specs and carries them in the JSON envelope', async () => {
    const dir = makeAppWithSpecs([...DEFAULT_SUITE_SPECS, 'tests/collab.spec.ts'])

    const human = await runDefaultSuite(dir, false)
    expect(human.lines).toContain(
      "skipped 1 spec file(s) not in smoke+api (tests/collab.spec.ts) — run 'deepspace test run all'",
    )

    vi.restoreAllMocks()
    const machine = await runDefaultSuite(dir, true)
    // --json suppresses the prose, so the envelope has to carry it.
    expect(machine.envelope).toMatchObject({
      ok: true,
      suite: 'default',
      skippedSpecs: ['tests/collab.spec.ts'],
    })
  })

  it('says nothing when the default suite is the whole suite', async () => {
    const dir = makeAppWithSpecs([...DEFAULT_SUITE_SPECS])
    const { lines } = await runDefaultSuite(dir, false)
    expect(lines.join('\n')).not.toContain('skipped')

    vi.restoreAllMocks()
    const { envelope } = await runDefaultSuite(dir, true)
    expect(envelope).toMatchObject({ ok: true, skippedSpecs: [] })
  })
})

/** The stdio the suite runner spawned Playwright with. */
function suiteSpawnStdio(): unknown {
  const call = spawnSyncMock.mock.calls.find(
    (args: unknown[]) => Array.isArray(args[1]) && args[1][0] === 'playwright',
  )
  return (call?.[2] as { stdio: unknown } | undefined)?.stdio
}

describe('--json output routing', () => {
  it('routes every child a run spawns, preflight included, off stdout', async () => {
    const dir = makeAppWithSpecs([...DEFAULT_SUITE_SPECS])
    const { preflightStdio } = await runDefaultSuite(dir, true)
    expect(suiteSpawnStdio()).toEqual(['inherit', 2, 2])
    expect(preflightStdio).toEqual(['inherit', 2, 2])
    // The routing belongs to the command, not to future invocations.
    expect(childStdio()).toBe('inherit')
  })

  it('leaves child output on stdout when the caller wants to watch it', async () => {
    const dir = makeAppWithSpecs([...DEFAULT_SUITE_SPECS])
    await runDefaultSuite(dir, false)

    expect(suiteSpawnStdio()).toBe('inherit')
    expect(childStdio()).toBe('inherit')
  })

  it('keeps Wrangler registry state inside the app workspace', async () => {
    const dir = makeAppWithSpecs([...DEFAULT_SUITE_SPECS])
    await runDefaultSuite(dir, false)

    const call = spawnSyncMock.mock.calls.find(
      (args: unknown[]) => Array.isArray(args[1]) && args[1][0] === 'playwright',
    )
    const env = (call?.[2] as { env: NodeJS.ProcessEnv } | undefined)?.env
    expect(env?.WRANGLER_REGISTRY_PATH).toBe(join(dir, '.deepspace', 'wrangler-registry'))
    expect(env?.XDG_CONFIG_HOME).toBe(join(dir, '.deepspace', 'config'))
  })
})

/**
 * The suites are a fixed vocabulary, so this refusal fires exactly when someone
 * wants to run one spec — the moment to name the two ways to do it.
 */
describe('suite validation before registration', () => {
  it('rejects a missing spec path before login or local writes', async () => {
    const dir = makeAppWithSpecs([])
    const { envelope } = await runDefaultSuite(dir, true, { suite: 'tests/missing.spec.ts' })
    expect(envelope).toMatchObject({ code: 'spec_not_found' })
    expect(authModule.ensureToken).not.toHaveBeenCalled()
    expect(devVarsModule.writeDevVars).not.toHaveBeenCalled()
  })

  it('names the spec-file form and --grep, not just the suite list', async () => {
    const dir = makeAppWithSpecs([...DEFAULT_SUITE_SPECS])
    const { lines } = await runDefaultSuite(dir, true, { suite: 'probe' })

    const envelope = JSON.parse(lines[lines.length - 1]) as { code: string; error: string }
    expect(authModule.ensureToken).not.toHaveBeenCalled()
    expect(envelope.code).toBe('unknown_suite')
    expect(envelope.error).toContain('smoke, api, e2e, unit, all')
    expect(envelope.error).toContain('tests/<name>.spec.ts')
    expect(envelope.error).toContain('--grep <pattern>')
  })
})

describe('outside an app directory', () => {
  it('refuses not_in_app_repo — the one code every command gives this state (was no_app_dir)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ds-test-noapp-'))
    appDir = dir
    const lines: string[] = []
    vi.spyOn(appContext, 'findAppDir').mockReturnValue(null)
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => lines.push(String(line)))
    vi.spyOn(preflightModule, 'preflightNodeVersion').mockImplementation(() => {})
    const command = testCommand as unknown as {
      run: (ctx: { args: Record<string, unknown> }) => Promise<unknown>
    }
    await command.run({ args: { json: true } })
    const envelope = JSON.parse(lines[lines.length - 1]) as { code: string; error: string }
    expect(envelope.code).toBe('not_in_app_repo')
    expect(envelope.error).toMatch(/No wrangler.toml found at or above/)
    expect(process.exitCode).toBe(1)
  })
})

describe('Playwright server ownership', () => {
  it('identifies the dev supervisor before auth even on another port and releases the test claim', async () => {
    const dir = makeAppWithSpecs([...DEFAULT_SUITE_SPECS])
    const dev = claimLocalServer(dir, 'dev', 5198)
    try {
      const { envelope } = await runDefaultSuite(dir, true, { suite: 'all', port: '5199' })
      expect(envelope).toMatchObject({
        ok: false,
        code: 'local_server_in_use',
        owner: 'deepspace dev start',
        pid: process.pid,
        port: 5198,
        error: expect.stringContaining('deepspace dev stop'),
      })
      expect(authModule.ensureToken).not.toHaveBeenCalled()
      expect(
        spawnSyncMock.mock.calls.every(
          ([command, args]) => command === 'git' && args[0] === 'check-ignore',
        ),
      ).toBe(true)
    } finally {
      dev[Symbol.dispose]()
    }
    const tests = claimLocalServer(dir, 'test', 5199)
    try {
      expect(await stopLocalDev(dir)).toEqual({ stopped: false })
      expect(() => claimLocalServer(dir, 'dev', 5198)).toThrow(/test run/)
    } finally {
      tests[Symbol.dispose]()
    }
  })

  it('protects dev credentials even when the requested test suite has no server', async () => {
    const dir = makeAppWithSpecs([])
    const vars = join(dir, '.dev.vars')
    writeFileSync(vars, 'OWNER_USER_ID=test\n')
    using dev = claimLocalServer(dir, 'dev', 5198)
    const { envelope } = await runDefaultSuite(dir, true, { suite: 'unit', env: 'staging' })
    expect(envelope).toMatchObject({ code: 'local_server_in_use', port: dev.port })
    expect(authModule.ensureToken).not.toHaveBeenCalled()
    expect(devVarsModule.writeDevVars).not.toHaveBeenCalled()
    expect(readFileSync(vars, 'utf8')).toBe('OWNER_USER_ID=test\n')
  })

  it('only asks the owning supervisor in this checkout to stop and waits for release', async () => {
    const dir = makeAppWithSpecs([])
    const other = join(dir, 'other')
    const dev = claimLocalServer(dir, 'dev', 5198)
    const sibling = claimLocalServer(other, 'dev', 5199)
    const onStop = vi.fn(() => dev[Symbol.dispose]())
    const otherStop = vi.fn()
    try {
      dev.setPort(5200)
      dev.onStop(onStop)
      sibling.onStop(otherStop)
      expect(await stopLocalDev(dir)).toEqual({ stopped: true, pid: process.pid, port: 5200 })
      expect(onStop).toHaveBeenCalledOnce()
      expect(otherStop).not.toHaveBeenCalled()
      expect(await stopLocalDev(dir)).toEqual({ stopped: false })
    } finally {
      dev[Symbol.dispose]()
      sibling[Symbol.dispose]()
    }
  })

  it('keeps ownership while Vite survives its supervisor, without signalling the recorded PID', async () => {
    const dir = makeAppWithSpecs([])
    using dev = claimLocalServer(dir, 'dev', 5198)
    const child = 12345678
    dev.setChild(child)
    const alive = vi.spyOn(installStatusModule, 'processAlive').mockImplementation((pid) => pid === child)
    await expect(stopLocalDev(dir)).rejects.toMatchObject({ code: 'dev_stop_pending' })
    expect(() => claimLocalServer(dir, 'deploy', 0)).toThrow(/Vite/)
    alive.mockReturnValue(false)
    expect(await stopLocalDev(dir)).toEqual({ stopped: false })
  })

  it('refuses a busy port before installing or spawning Playwright', async () => {
    const dir = makeAppWithSpecs([...DEFAULT_SUITE_SPECS])
    const lines: string[] = []
    vi.spyOn(appContext, 'findAppDir').mockReturnValue(dir)
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => lines.push(String(line)))
    vi.spyOn(preflightModule, 'preflightNodeVersion').mockImplementation(() => {})
    vi.spyOn(installStatusModule, 'ensureInstallReady').mockImplementation(() => {})
    const ensurePlaywright = vi.spyOn(playwrightModule, 'ensurePlaywright')
    vi.spyOn(portModule, 'ensurePortFree').mockRejectedValue(
      new Refusal('Port 5199 is already in use.', 'port_in_use', { extra: { port: 5199 } }),
    )

    const command = testCommand as unknown as {
      run: (ctx: { args: Record<string, unknown> }) => Promise<unknown>
    }
    await command.run({ args: { json: true, port: '5199' } })

    expect(ensurePlaywright).not.toHaveBeenCalled()
    expect(
      spawnSyncMock.mock.calls.every(
        ([command, args]) => command === 'git' && args[0] === 'check-ignore',
      ),
    ).toBe(true)
    expect(JSON.parse(lines.at(-1) ?? '{}')).toMatchObject({
      ok: false,
      code: 'port_in_use',
      port: 5199,
    })
  })

  it('does not probe a port for unit tests', async () => {
    const dir = makeAppWithSpecs([])
    const probe = vi.spyOn(portModule, 'ensurePortFree')
    await runDefaultSuite(dir, true, { suite: 'unit' })
    expect(probe).not.toHaveBeenCalled()
  })
})

describe('Playwright artifact routing', () => {
  it('keeps CLI-run artifacts inside the already-ignored .deepspace directory', () => {
    expect(playwrightTestArgs(['tests/smoke.spec.ts'])).toEqual([
      'playwright',
      'test',
      '--config',
      'tests/playwright.config.ts',
      '--output',
      PLAYWRIGHT_OUTPUT_DIR,
      '--reporter=list,json',
      'tests/smoke.spec.ts',
    ])
    expect(PLAYWRIGHT_OUTPUT_DIR).toMatch(/^\.deepspace\//)
  })

  it('threads --grep/--project/--headed through, ahead of the file filters', () => {
    expect(
      playwrightTestArgs(['tests/smoke.spec.ts'], {
        grep: 'presence',
        project: 'chromium',
        headed: true,
      }),
    ).toEqual([
      'playwright',
      'test',
      '--config',
      'tests/playwright.config.ts',
      '--output',
      PLAYWRIGHT_OUTPUT_DIR,
      '--reporter=list,json',
      '--grep',
      'presence',
      '--project',
      'chromium',
      '--headed',
      'tests/smoke.spec.ts',
    ])
  })

  it('omits forwarded flags that were not set', () => {
    expect(playwrightTestArgs([], { headed: false })).toEqual([
      'playwright',
      'test',
      '--config',
      'tests/playwright.config.ts',
      '--output',
      PLAYWRIGHT_OUTPUT_DIR,
      '--reporter=list,json',
    ])
  })
})

/**
 * `deepspace test run --env staging` is ONE command, and both of its halves
 * must be testing the same app. The client resolves its app id from the
 * wrangler config the run points at (deepspace/build), so a runner spawned
 * without that env resolves the DEFAULT environment's id — which had the unit
 * half running against production's id while the Playwright half used
 * staging's.
 */
describe('suite runners resolve --env', () => {
  it('rejects a blank environment before authentication or writing local secrets', async () => {
    const { envelope } = await runDefaultSuite(makeApp(), true, { env: '   ' })
    expect(envelope).toMatchObject({ ok: false, code: 'invalid_env' })
    expect(authModule.ensureToken).not.toHaveBeenCalled()
    expect(devVarsModule.writeDevVars).not.toHaveBeenCalled()
  })

  function makeApp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'ds-test-runner-'))
    writeFileSync(
      join(dir, 'wrangler.toml'),
      [
        'name = "demo"',
        '[vars]',
        `DEEPSPACE_APP_ID = "${DEFAULT_ID}"`,
        '[env.staging]',
        'name = "demo-staging"',
        '[env.staging.vars]',
        `DEEPSPACE_APP_ID = "${STAGING_ID}"`,
        '',
      ].join('\n'),
    )
    appDir = dir
    return dir
  }

  it.each(['dev', 'test'] as const)('keeps a registration refusal intact in %s', async (mode) => {
    const dir = makeApp()
    writeFileSync(join(dir, 'wrangler.toml'), '[vars]\nDEEPSPACE_APP_ID = "__APP_ID__"\n')
    const write = vi.spyOn(devVarsModule, 'writeDevVars').mockResolvedValue(undefined)
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(
      { error: 'Registration limit reached', code: 'app_quota_exceeded', activeApps: 3 },
      { status: 409 },
    )))
    try {
      await expect(
        prepareLocalRun({ appDir: dir, secretsConfig: 'prd' }, 'token', 'user_1', mode, vi.fn()),
      ).rejects.toMatchObject({ code: 'app_quota_exceeded', details: { activeApps: 3 } })
      expect(write).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('allows only dev to consider cached secrets during an outage', async () => {
    const dir = makeApp()
    const cache = join(dir, '.dev.vars')
    writeFileSync(cache, 'OWNER_USER_ID=user_1\n')
    const outage = new TypeError('fetch failed')
    const refresh = vi.spyOn(secrets, 'refreshSecretsCache').mockRejectedValue(outage)
    const { envelope } = await runDefaultSuite(dir, true, { env: 'staging' })
    expect(envelope).toMatchObject({ ok: false, code: 'secrets_refresh_failed' })
    expect(playwrightModule.ensurePlaywright).not.toHaveBeenCalled()
    expect(suiteSpawnStdio()).toBeUndefined()
    const selection = { appDir: dir, wranglerEnv: 'staging', secretsConfig: 'staging' }
    await expect(prepareLocalRun(selection, 'token', 'user_1', 'dev', vi.fn())).rejects.toBe(outage)
    expect(refresh.mock.calls.map((args) => args.slice(2))).toEqual([
      [STAGING_ID, 'staging', 'staging'],
      [STAGING_ID, 'staging', 'staging'],
    ])
    expect(devVarsModule.writeDevVars).not.toHaveBeenCalled()
    expect(readFileSync(cache, 'utf8')).toBe('OWNER_USER_ID=user_1\n')
  })

  /**
   * The generated config is deleted as the run unwinds, so the child's view of
   * it has to be taken from inside the spawn — which is also the only place
   * that proves what the runner would actually have built against.
   */
  function captureSpawnedConfig(): { value: string | null } {
    const captured: { value: string | null } = { value: null }
    spawnSyncMock.mockImplementation(
      (_command: string, _argv: string[], options: { env: NodeJS.ProcessEnv }) => {
        const path = options.env.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH
        captured.value = path ? readFileSync(path, 'utf8') : null
        return { status: 0 }
      },
    )
    return captured
  }

  it('runs vitest against the environment the run selected', () => {
    const dir = makeApp()
    const captured = captureSpawnedConfig()

    expect(runVitest(dir, 'staging')).toBe(0)

    expect(captured.value).toContain(STAGING_ID)
    expect(captured.value).not.toContain(DEFAULT_ID)
  })

  it('leaves the environment alone when no --env was asked for', () => {
    const dir = makeApp()
    spawnSyncMock.mockReturnValue({ status: 0 })

    expect(runVitest(dir)).toBe(0)

    const options = spawnSyncMock.mock.calls[0][2] as { env: NodeJS.ProcessEnv }
    expect(options.env.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH).toBeUndefined()
  })
})

describe('skippedTestsFromPlaywrightJson (runtime skips reach the summary)', () => {
  // AX C3 (docs/audits/2026-09-01): `test run --json` said skippedSpecs: []
  // while Playwright skipped 3 tests, and the scaffold's authored reason
  // ("create 2 test accounts …") was swallowed by the list reporter.
  it('extracts skipped tests and their authored reasons from the json report', () => {
    const report = JSON.stringify({
      suites: [
        {
          specs: [
            {
              file: 'tests/collab.spec.ts',
              title: 'two users see each other',
              tests: [
                {
                  status: 'skipped',
                  annotations: [
                    { type: 'skip', description: 'Needs 2 usable test accounts, found 0.' },
                  ],
                },
              ],
            },
            {
              file: 'tests/smoke.spec.ts',
              title: 'loads',
              tests: [{ status: 'expected' }],
            },
          ],
          suites: [
            {
              specs: [
                {
                  file: 'tests/collab.spec.ts',
                  title: 'presence updates live',
                  tests: [{ status: 'skipped' }],
                },
              ],
            },
          ],
        },
      ],
    })
    expect(skippedTestsFromPlaywrightJson(report)).toEqual([
      {
        spec: 'tests/collab.spec.ts',
        title: 'two users see each other',
        reason: 'Needs 2 usable test accounts, found 0.',
      },
      { spec: 'tests/collab.spec.ts', title: 'presence updates live', reason: null },
    ])
  })

  it('treats a missing or unparseable report as no known skips, never a failure', () => {
    expect(skippedTestsFromPlaywrightJson('')).toEqual([])
    expect(skippedTestsFromPlaywrightJson('not json')).toEqual([])
  })
})
