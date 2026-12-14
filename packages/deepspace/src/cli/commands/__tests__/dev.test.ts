import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { writeDevVars } from '../../lib/dev-vars'
import { devExitNext, devExitSucceeded, offlineDevVars } from '../dev'
import { ApiError } from '../../lib/api'
import { Refusal } from '../../lib/command'

describe('development server exit handling', () => {
  it('treats an interrupt exit as success only after this process received the signal', () => {
    expect(devExitSucceeded(null, false)).toBe(true)
    expect(devExitSucceeded(0, false)).toBe(true)
    expect(devExitSucceeded(130, true)).toBe(true)
    expect(devExitSucceeded(130, false)).toBe(false)
    expect(devExitSucceeded(143, true)).toBe(true)
    expect(devExitSucceeded(1, false)).toBe(false)
  })

  it('restarts a server that was serving, and still fails one that never came up', () => {
    // A crash after serving (a restart that could not load the Worker graph).
    expect(devExitNext(1, false, true)).toBe('restart')
    // A broken app on first start must not leave the caller waiting.
    expect(devExitNext(1, false, false)).toBe('failed')
    // Ctrl-C and a clean exit end the command either way.
    expect(devExitNext(130, true, true)).toBe('done')
    expect(devExitNext(0, false, true)).toBe('done')
    expect(devExitNext(null, false, false)).toBe('done')
  })
})

describe('starting offline on an earlier .dev.vars', () => {
  const PRD = { secretsConfig: 'prd' }
  const APP_A = 'app_01JG8QK4M2N7P9RSTVWXYZ0123'
  const APP_B = 'app_01JG8QK4M2N7P9RSTVWXYZ0456'

  function withApp(fn: (dir: string) => void, devVars = true): void {
    const dir = mkdtempSync(join(tmpdir(), 'deepspace-dev-offline-'))
    try {
      if (devVars) writeFileSync(join(dir, '.dev.vars'), 'OWNER_USER_ID=u\n')
      fn(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('falls back when the auth or deploy service is unreachable', () => {
    withApp((dir) => {
      const authDown = new Refusal(
        'Could not reach the auth service at https://auth.deep.space: fetch failed.',
        'network_error',
      )
      const deployDown = new ApiError('Could not reach the deploy service', 0, 'network_error')
      const rawFetch = new TypeError('fetch failed')
      for (const err of [authDown, deployDown, rawFetch]) {
        const offline = offlineDevVars(err, dir, PRD)
        expect(offline?.path).toBe(join(dir, '.dev.vars'))
        expect(offline?.writtenAt).toBeInstanceOf(Date)
      }
    })
  })

  it('still refuses when a reachable service refused, or a bug threw', () => {
    withApp((dir) => {
      expect(offlineDevVars(new Refusal('Not logged in', 'not_authenticated'), dir, PRD)).toBeNull()
      expect(offlineDevVars(new ApiError('nope', 403, 'not_app_owner'), dir, PRD)).toBeNull()
      expect(offlineDevVars(new TypeError("Cannot read properties of undefined"), dir, PRD)).toBeNull()
    })
  })

  it('still refuses an outage when there is no earlier .dev.vars to start from', () => {
    withApp((dir) => {
      expect(offlineDevVars(new TypeError('fetch failed'), dir, PRD)).toBeNull()
    }, false)
  })

  // One .dev.vars serves every Wrangler env, so the file on disk can hold
  // another selection's secrets (a `--env staging` start after a production one).
  function withSecrets(configName: string, appId: string, fn: (dir: string) => void): void {
    withApp((dir) => {
      writeFileSync(
        join(dir, 'wrangler.toml'),
        `name = "demo"\n[vars]\nDEEPSPACE_APP_ID = "${APP_A}"\n[env.staging]\nname = "demo-staging"\n[env.staging.vars]\nDEEPSPACE_APP_ID = "${APP_B}"\n`,
      )
      writeFileSync(
        join(dir, '.dev.vars'),
        `OWNER_USER_ID=u\n\n# App secrets · config ${configName} · app ${appId}\nSTRIPE_KEY=sk_live_x\n`,
      )
      fn(dir)
    })
  }

  it("refuses a .dev.vars that holds another config's or another app's secrets", () => {
    const outage = new TypeError('fetch failed')
    withSecrets('prd', APP_A, (dir) => {
      expect(() => offlineDevVars(outage, dir, { secretsConfig: 'staging', wranglerEnv: 'staging' }))
        .toThrow(expect.objectContaining({ code: 'network_error', message: expect.stringContaining('config "prd"') }))
      // Same config name, but the file was written for the other env's app.
      expect(() => offlineDevVars(outage, dir, { secretsConfig: 'prd', wranglerEnv: 'staging' }))
        .toThrow(expect.objectContaining({ code: 'network_error' }))
    })
  })

  it('starts on a .dev.vars written for the same selection', () => {
    const outage = new TypeError('fetch failed')
    withSecrets('prd', APP_A, (dir) => {
      expect(offlineDevVars(outage, dir, PRD)?.path).toBe(join(dir, '.dev.vars'))
    })
    withSecrets('staging', APP_B, (dir) => {
      expect(
        offlineDevVars(outage, dir, { secretsConfig: 'staging', wranglerEnv: 'staging' })?.path,
      ).toBe(join(dir, '.dev.vars'))
    })
  })
})

describe('app_not_found remedy is env-scoped', () => {
  it.each([
    { env: undefined, flags: [] },
    { env: 'staging', flags: ['--env', 'staging'] },
    { env: '-test', flags: ['--env=-test'] },
  ])('keeps the selected slot on the app-init action for $env', async ({ env, flags }) => {
    const dir = mkdtempSync(join(tmpdir(), 'deepspace-dev-target-'))
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/jwks')) return Response.json({ publicKey: 'fixture' })
      if (url.endsWith('/mint-app-token')) return Response.json({ token: 'fixture' })
      if (url.endsWith('/identity-token')) {
        return Response.json({ code: 'app_not_found' }, { status: 404 })
      }
      throw new Error('Unexpected request ' + url)
    })
    try {
      await expect(
        writeDevVars(dir, 'owner', 'token', env, { appId: 'app_01JG8QK4M2N7P9RSTVWXYZ0123' }),
      ).rejects.toMatchObject({
        code: 'app_not_found',
        actionRequired: true,
        action: { cwd: dir, argv: ['deepspace', 'app', 'init', ...flags] },
      })
    } finally {
      vi.unstubAllGlobals()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('no caller re-builds its own app-init remedy', () => {
    for (const file of ['../../lib/local-run.ts', '../dev.ts', '../test.ts', '../secrets.ts', '../deploy/secrets.ts']) {
      const source = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8')
      expect(source, file).not.toMatch(/'app',\s*'init'/)
    }
  })
})
