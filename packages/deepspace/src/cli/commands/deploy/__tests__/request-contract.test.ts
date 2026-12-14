/**
 * Pins on the deploy request module's cross-service contracts: the capability
 * handshake (the one thing standing between a new CLI and a pre-cutover
 * server stripping every live user secret from an owner deploy), and the
 * error classifier's
 * platform-refusal allowlist (codes whose message must never be dressed as a
 * Cloudflare incident).
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  commitRefusal,
  deployForm,
  formatDeployWorkerError,
  requireDeployCapabilities,
  requireWorkerModulesCapability,
  type DeployCommitOptions,
} from '../request'
import { secretsConfigCreateAction } from '../secrets'
import { unavailableDoGuardRefusal } from '../../rollback'
import type { DeployOutput } from '../output'

class Died extends Error {
  constructor(readonly code: string) {
    super(`died:${code}`)
  }
}

/** die() that throws so the test can observe the refusal code. */
function fakeOutput(): DeployOutput {
  return {
    die: (_message: string, code: string) => {
      throw new Died(code)
    },
  } as unknown as DeployOutput
}

afterEach(() => {
  vi.unstubAllGlobals()
})

function commitOptions(overrides: Partial<DeployCommitOptions> = {}): DeployCommitOptions {
  return {
    deployUrl: 'https://deploy.test',
    appDir: '/app',
    appId: 'app_0000000000000000000000TEST',
    appName: 'my-app',
    token: 't',
    rename: false,
    claimReleased: false,
    ignoreStale: false,
    bundle: {
      worker: { main: 'index.js', modules: [{ name: 'index.js', content: 'export default {}' }] },
      assets: [],
      assetConfig: {},
      doManifest: [],
      customBindings: [],
      appMigrations: [],
      extraRoutes: [],
      compatibilityDate: null,
      compatibilityFlags: [],
      notFoundHandling: null,
    } as unknown as DeployCommitOptions['bundle'],
    secretsConfig: 'prd',
    envName: 'staging',
    repository: {
      commitOid: null,
      recoverable: false,
      deployKey: 'dk',
      source: null,
      sourceRevision: 0,
      branch: null,
      dirty: null,
      observedRepository: null,
    } as DeployCommitOptions['repository'],
    output: fakeOutput(),
    spinner: {} as DeployCommitOptions['spinner'],
    ...overrides,
  }
}

describe('deploy wire field names', () => {
  it('names the secrets config with the field the server dispatches on', () => {
    // input.ts dispatches on 'secretsConfig'; a rename on the CLI side would
    // pass every unit suite and only surface as a runtime 410.
    const form = deployForm(commitOptions(), false)
    expect(form.get('secretsConfig')).toBe('prd')
    expect(form.get('deployKey')).toBe('dk')
    expect(form.get('confirmRename')).toBeNull()
    expect(deployForm(commitOptions(), true).get('confirmRename')).toBe('true')
  })
})

describe('commit-time refusals', () => {
  const conflict = (body: Record<string, unknown>) => new Response(JSON.stringify(body), { status: 409 })

  it('answers a secrets config deleted after the pre-deploy check with its own sentence and an env-aware action', () => {
    // The server's prose can't know the wrangler env; following it would
    // create the config on the wrong app.
    const refusal = commitRefusal(
      conflict({}),
      { code: 'secrets_config_missing', error: 'Run `deepspace secrets configs create prd`' },
      commitOptions(),
    )
    expect(refusal).toMatchObject({ code: 'secrets_config_missing', actionRequired: true })
    expect(refusal!.message).toMatch(/^Secrets config "prd" does not exist on the platform/)
    expect(refusal!.message).not.toContain('Run `deepspace')
    expect(refusal!.action).toEqual(secretsConfigCreateAction('/app', 'prd', 'staging'))
  })

  it('keeps exit 2 for a stale base and a release in progress, and a code on every other failure', () => {
    expect(commitRefusal(conflict({}), { code: 'stale_base' }, commitOptions())).toMatchObject({ code: 'stale_base', actionRequired: true })
    expect(commitRefusal(conflict({}), { code: 'release_in_progress' }, commitOptions())).toMatchObject({
      code: 'release_in_progress',
      actionRequired: true,
    })
    expect(commitRefusal(new Response('', { status: 502 }), { error: 'boom' }, commitOptions())).toMatchObject({ code: 'deploy_failed' })
    // A conflict code named after an inherited property is not a known refusal.
    expect(commitRefusal(conflict({}), { code: 'constructor' }, commitOptions())).toMatchObject({ code: 'constructor' })
    expect(commitRefusal(new Response('{}', { status: 200 }), { success: true }, commitOptions())).toBeNull()
  })
})

describe('secretsConfigCreateAction', () => {
  it('is env-aware: --env rides exactly when an env is set', () => {
    expect(secretsConfigCreateAction('/app', 'prd', 'staging')).toEqual({
      cwd: '/app',
      argv: ['deepspace', 'secrets', 'configs', 'create', 'prd', '--env', 'staging'],
    })
    expect(secretsConfigCreateAction('/app', 'prd', undefined)).toEqual({
      cwd: '/app',
      argv: ['deepspace', 'secrets', 'configs', 'create', 'prd'],
    })
  })
})

describe('requireDeployCapabilities', () => {
  function stubHealth(body: unknown, ok = true) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => (ok ? Response.json(body) : new Response('', { status: 503 }))),
    )
  }

  it('checks the built module count against the original health response', async () => {
    stubHealth({
      capabilities: { assetTransport: 'content-addressed-v1', secretsSource: 'store-read-v1' },
    })
    const gate = { deployUrl: 'https://deploy.test', spinner: null, output: fakeOutput() }
    const capabilities = await requireDeployCapabilities(gate.deployUrl, gate.spinner, gate.output)
    const { bundle } = commitOptions()
    expect(() => requireWorkerModulesCapability(gate, capabilities, bundle)).not.toThrow()
    bundle.worker.modules.push({ name: 'other.js', content: 'export const value = 1' })
    expect(() => requireWorkerModulesCapability(gate, capabilities, bundle)).toThrow(
      'worker_module_transport_unsupported',
    )
    expect(() =>
      requireWorkerModulesCapability(gate, { ...capabilities, workerModules: 'multipart-v1' }, bundle),
    ).not.toThrow()
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('the probe is retried and bounded — one 503 blip is not a refusal', async () => {
    // postWithRetry wiring, pinned: a bare fetch here would refuse on the
    // first transient 503 (and, unbounded, ride undici's ~5-minute default
    // against a hung service). Two calls prove the retry path is live.
    const fetchMock = vi.fn(async () => new Response('', { status: 503 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      requireDeployCapabilities('https://deploy.test', null, fakeOutput()),
    ).rejects.toMatchObject({ code: 'deploy_service_unreachable' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('scopes the pin-the-old-CLI hint to the secretsSource arm only', async () => {
    // deepspace@0.23 requires assetTransport just the same, so suggesting the
    // pin for a missing asset transport would send users to a CLI that also
    // fails. The hint belongs to the secretsSource arm alone.
    const messages: string[] = []
    const output = {
      die: (message: string, code: string) => {
        messages.push(message)
        throw new Died(code)
      },
    } as unknown as DeployOutput

    stubHealth({ capabilities: { secretsSource: 'store-read-v1' } })
    await expect(
      requireDeployCapabilities('https://deploy.test', null, output),
    ).rejects.toMatchObject({ code: 'asset_transport_unsupported' })
    expect(messages[0]).not.toContain('deepspace@0.23')

    stubHealth({ capabilities: { assetTransport: 'content-addressed-v1' } })
    await expect(
      requireDeployCapabilities('https://deploy.test', null, output),
    ).rejects.toMatchObject({ code: 'secrets_source_unsupported' })
    expect(messages[1]).toContain('deepspace@0.23')
  })

  it('dies secrets_source_unsupported against a pre-cutover server', async () => {
    // Without this refusal, a new CLI would deploy with no `userSecrets`
    // field and the old server would upload no secret bindings at all —
    // stripping EVERY live user secret behind a green owner deploy (only
    // on-behalf deploys keep_bindings the existing ones).
    stubHealth({ capabilities: { assetTransport: 'content-addressed-v1' } })
    await expect(
      requireDeployCapabilities('https://deploy.test', null, fakeOutput()),
    ).rejects.toMatchObject({ code: 'secrets_source_unsupported' })
  })

  it('dies deploy_service_unreachable when health cannot be read', async () => {
    stubHealth(null, false)
    await expect(
      requireDeployCapabilities('https://deploy.test', null, fakeOutput()),
    ).rejects.toMatchObject({ code: 'deploy_service_unreachable' })
  })
})

describe('formatDeployWorkerError', () => {
  it("passes platform refusals through verbatim — they are not Cloudflare's fault", () => {
    for (const code of [
      'cli_outdated',
      'secrets_read_failed',
      'release_reconciliation_pending',
      'live_script_unreadable',
    ]) {
      expect(formatDeployWorkerError(503, 'The platform said exactly this.', code)).toBe(
        'The platform said exactly this.',
      )
    }
  })

  it('still wraps an uncoded 5xx in the incident hint', () => {
    const rendered = formatDeployWorkerError(503, 'Worker deploy failed', undefined)
    expect(rendered).toContain('Underlying error: Worker deploy failed')
    expect(rendered).not.toBe('Worker deploy failed')
  })
})

describe('unavailableDoGuardRefusal', () => {
  it('surfaces the server-supplied cause on its own line', () => {
    const refusal = unavailableDoGuardRefusal(
      'Could not verify.',
      'Cloudflare bindings read failed (403)',
    )
    expect(refusal.message).toContain('Cause: Cloudflare bindings read failed (403)')
    expect(refusal.code).toBe('do_guard_unavailable')
  })

  it('omits the cause line when the server sent none', () => {
    const refusal = unavailableDoGuardRefusal('Could not verify.')
    expect(refusal.message).not.toContain('Cause:')
  })
})
