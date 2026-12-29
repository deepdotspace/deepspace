/** Build and deploy a DeepSpace app through the platform deploy worker. */

import { claimLocalServer } from '../lib/local-server'
import { MAX_BINDING_NAME_LENGTH } from '../../server/rooms/binding-manifest'
import * as p from '@clack/prompts'
import { progress, withProgress } from '../lib/progress'
import { defineCommand } from 'citty'
import { join, resolve } from 'node:path'
import { ensureToken, refreshTokenFromSession, sessionClaims } from '../auth'
import { DEPLOY_URL } from '../env'
import { commitScaffoldIfUnborn, ensureAppRegistered } from '../lib/app-registration'
import { decodeJwtPayload } from '../../shared/jwt'
import { appInitCommand, deployCommand, humanCommand } from '../lib/cli-format'
import { appTargetMissingError, parseWranglerEnvArg } from '../lib/app-target'
import { readAppId } from '../lib/app-identity'
import type { CliAction } from '../lib/output'
import { preflightNodeVersion } from '../lib/preflight'
import { createSpinner } from '../lib/spinner'
import {
  stillServingRelease,
  wakeWorker,
  waitForBinding,
  waitForDataPlane,
  waitForLiveRelease,
} from '../lib/edge-propagation'
import {
  DEFAULT_MAX_TOTAL_DEPLOY_BYTES,
  MAX_DEPLOY_ASSET_FILE_BYTES,
  formatBytes,
} from '../../shared/app-files'
import {
  hasWranglerConfig,
  noWranglerConfigMessage,
  readWranglerConfig,
  resolveAppNameForEnv,
  type WranglerConfig,
} from '../lib/wrangler-env'
import {
  buildDeployBundle,
  ensureDeployInstallReady,
  oversizedAssetRefusal,
  publicAssetsForReadiness,
} from './deploy/build'
import {
  syncOneTimeProducts,
  syncSubscriptionPlans,
  validateAgentCommerce,
} from './deploy/commerce'
import { createDeployOutput, type DeployOutput } from './deploy/output'
import { ApiError } from '../lib/api'
import { CliExit, Refusal, errorCode, formatCliError } from '../lib/cli-errors'
import {
  deployBuiltBundle,
  renamePromptMessage,
  renameRefusalMessage,
  requireDeployCapabilities,
  requireWorkerModulesCapability,
  STALE_DISPLAY_NAME_LOCATIONS,
} from './deploy/request'
// Re-exported so the rename wording keeps one import site for tests and callers.
export { renamePromptMessage, renameRefusalMessage }
import { deploymentTarget, preflightDeployRepository, syncDeployRepository } from './deploy/repository'
import { getAppSource } from '../lib/source-api'
import { resolveSecretsConfigName } from '../lib/secrets'
import { loadDeploySecrets } from './deploy/secrets'
import { acquireDeployLock } from './deploy/lock'

/** Leave enough bearer lifetime for source sync + asset upload before the
 * final commit's exact 401 recovery takes over. Fresh CLI JWTs last 15m. */
const DEPLOY_TOKEN_MIN_VALIDITY_MS = 10 * 60 * 1000
const POST_DEPLOY_TOKEN_MIN_VALIDITY_MS = 2 * 60 * 1000

export default defineCommand({
  meta: {
    name: 'deploy',
    description:
      `Build and deploy your DeepSpace app (assets: ${formatBytes(MAX_DEPLOY_ASSET_FILE_BYTES)} per file, ` +
      `${formatBytes(DEFAULT_MAX_TOTAL_DEPLOY_BYTES)} total by default after deduplication)`,
  },
  args: {
    dir: {
      type: 'positional',
      description: 'App directory (default: current directory)',
      required: false,
    },
    env: {
      type: 'string',
      alias: 'e',
      description:
        'wrangler.toml [env.<name>] block to deploy (e.g. --env staging). ' +
        'Omit to deploy the top-level config.',
      required: false,
    },
    rename: {
      type: 'boolean',
      description:
        'Confirm that a changed wrangler `name` renames this app (its URL moves; data, secrets, and collaborators travel). Without this flag an interactive prompt asks.',
      default: false,
    },
    'probe-bindings': {
      type: 'string',
      description: 'Check up to four comma-separated custom DO bindings registered with registerBindingReadiness after deploy.',
    },
    'claim-released': {
      type: 'boolean',
      description:
        'Platform admins only: claim an app name still inside its 30-day release cooldown. ' +
        'The previous owner permanently loses their reserved reclaim. ' +
        'Non-admin accounts are refused.',
      default: false,
    },
    // --no-push negates the push option.
    push: {
      type: 'boolean',
      description:
        'Sync DeepSpace source before deploying. GitHub source always deploys the local ' +
        'working tree without Git operations; --no-push opts DeepSpace source out of sync.',
      default: true,
    },
    'ignore-stale': {
      type: 'boolean',
      description:
        'Deploy even if someone released a newer version since you last synced (skips the ' +
        'stale-base guard).',
      default: false,
    },
    json: {
      type: 'boolean',
      description:
        'Emit a single-line JSON result for scripts/agents (human output goes to stderr)',
      default: false,
    },
  },
  async run({ args }) {
    const output = createDeployOutput(args.json === true)
    try {
      await withProgress(output.json, () => runDeploy(args, output))
    } catch (error) {
      if (error instanceof CliExit) throw error
      // A Refusal keeps its action, tier, and machine fields (the lock's
      // holder, a stale-base's release) on the way out — the door must not
      // strip what the refusal was built to say.
      const refusal = error instanceof Refusal ? error : undefined
      output.die(formatCliError(error), errorCode(error) ?? 'deploy_failed', {
        action: refusal?.action,
        actionRequired: refusal?.actionRequired,
        extra: refusal?.extra ?? (error instanceof ApiError ? error.details : undefined),
      })
    }
  },
})

/** The parsed flags `runDeploy` reads (citty's own type is inferred inline). */
interface DeployArgs {
  dir?: string
  env?: string | boolean
  json?: boolean
  push?: boolean
  rename?: boolean
  'ignore-stale'?: boolean
  'claim-released'?: boolean
  'probe-bindings'?: string
}

async function runDeploy(args: DeployArgs, output: DeployOutput): Promise<void> {
  preflightNodeVersion('deploy')
  const probeBindings = resolveProbeBindings(args['probe-bindings'])
  const selectorRefusal = blankSelectorRefusal(args)
  if (selectorRefusal) output.die(selectorRefusal.error, selectorRefusal.code)
  const appDir = resolve(args.dir ?? '.')
  const envName = typeof args.env === 'string' ? args.env.trim() : undefined

  if (!hasWranglerConfig(appDir)) {
    output.die(noWranglerConfigMessage(join(appDir, 'wrangler.toml')), 'not_in_app_repo')
  }
  // One deploy per checkout: taken before any work, released on every exit.
  // The dependency heal runs INSIDE it (see runLockedDeploy) — two deploys
  // must not race two package managers into one node_modules.
  const releaseLock = acquireDeployLock(appDir)
  try {
    // Deploy refreshes the same .dev.vars and builds with the same Vite config.
    using checkout = claimLocalServer(appDir, 'deploy', 0)
    await runLockedDeploy(args, output, checkout.appDir, envName, probeBindings)
  } finally {
    releaseLock()
  }
}

async function runLockedDeploy(
  args: DeployArgs,
  output: DeployOutput,
  appDir: string,
  envName: string | undefined,
  probeBindings: string[],
): Promise<void> {
  if (!output.json) p.intro('Deploying DeepSpace app')
  output.showIntro()
  // A deploy always uses the environment's default secrets config. Reject
  // an invalid name before first use could register an undeployable app.
  resolveSecretsConfigName(undefined, envName)
  await validateAgentCommerce(appDir)
  const appName = canonicalAppName(output, appDir, envName)
  // Before auth and install, as before: a malformed id is refused here
  // (`invalid_app_id`), not after a login prompt and a full install.
  const declaredAppId = readAppId(appDir, envName)
  progress.info(envName ? `App: ${appName}  (env: ${envName})` : `App: ${appName}`)
  const { token, ownerId } = await authenticate(appDir, output)
  const appId = await deployableAppId(output, appDir, envName, token, declaredAppId)
  const target = deploymentTarget(appDir, appName, appId, envName)
  progress.info(`Id: ${appId} · platform ${target.platform} · ${target.host} · secrets ${target.secretsConfig} · DeepSpace remote ${target.spaceRemote}`)
  for (const difference of target.configDifferences) progress.warn(`Compared with the root app: ${difference}.`)
  const sourceState = await registeredSourceState(output, appId, envName, token)
  const capabilities = await requireDeployCapabilities(DEPLOY_URL, null, output)
  const { configName: secretsConfig } = await loadDeploySecrets({ deployUrl: DEPLOY_URL, appDir, appId, envName, ownerId, token, output })
  announceOwnership(output, sourceState, envName)
  const rename = await settleRename(args, output, sourceState, appName, envName)

  const repositoryPreflight = preflightDeployRepository({ appDir, appId, push: args.push !== false, source: sourceState.source })
  if ('error' in repositoryPreflight) return output.die(repositoryPreflight.error, repositoryPreflight.code)

  // Build and size-check BEFORE the push. The push is the irreversible step
  // (it advances the cloud repo), and an asset the platform will refuse is
  // knowable from the local build, so refusing here leaves the repo where
  // the caller left it instead of one commit ahead of a failed release.
  const spinner = createSpinner()
  const bundle = await buildDeployBundle({ appDir, appName, appId, envName, output, spinner })
  requireWorkerModulesCapability({ deployUrl: DEPLOY_URL, spinner, output }, capabilities, bundle)
  const missing = probeBindings.filter((name) => !bundle.doManifest?.some(({ binding }) => binding === name))
  if (missing.length) {
    spinner.stop('Deploy failed')
    output.die(`Undeclared DO bindings in --probe-bindings: ${missing.join(', ')}.`, 'invalid_probe_bindings')
  }
  const oversized = oversizedAssetRefusal(bundle.assets)
  if (oversized) {
    spinner.stop('Deploy failed')
    output.die(oversized, 'assets_too_large')
  }

  // Building is the longest unauthenticated phase; the token from before it
  // may be near expiry, so re-check against the work still ahead.
  const { token: deployToken, ownerId: deployOwner } = await authenticate(appDir, output, DEPLOY_TOKEN_MIN_VALIDITY_MS)
  if (ownerId !== deployOwner || readAppId(appDir, envName) !== appId || canonicalAppName(output, appDir, envName) !== appName) {
    return output.die('The selected account or app changed during the build. Review the target and deploy again.', 'deploy_target_changed')
  }
  const repository = await syncDeployRepository({
    deployUrl: DEPLOY_URL,
    appDir,
    appId,
    token: deployToken,
    snapshot: repositoryPreflight.snapshot,
    envName,
    push: args.push !== false,
    ignoreStale: Boolean(args['ignore-stale']),
    output,
    sourceState,
  })
  const body = await deployBuiltBundle({
    deployUrl: DEPLOY_URL,
    appDir,
    appId,
    appName,
    token: deployToken,
    refreshToken: refreshTokenFromSession,
    rename: rename.confirmed,
    claimReleased: args['claim-released'] === true,
    ignoreStale: Boolean(args['ignore-stale']),
    bundle,
    secretsConfig,
    envName,
    repository,
    output,
    spinner,
  })
  await reportRelease({ target, probeBindings, output, spinner, appDir, appId, appName, bundle, repository, body, renamedFromHost: rename.fromHost })
}

/** The app's name for this env, refused unless wrangler.toml already spells it canonically. */
function canonicalAppName(output: DeployOutput, appDir: string, envName: string | undefined): string {
  const wranglerConfig: WranglerConfig = readWranglerConfig(appDir)
  const nameResult = resolveAppNameForEnv(wranglerConfig, envName)
  if (!nameResult.ok) return output.die(nameResult.reason, nameResult.code ?? 'invalid_app_name')
  const declaredName = envName ? wranglerConfig.env?.[envName]?.name : wranglerConfig.name
  if (declaredName !== nameResult.name) {
    const location = envName ? `[env.${envName}].name` : '`name`'
    output.die(
      `wrangler.toml: ${location} "${declaredName}" is not in canonical form. Update it to "${nameResult.name}" and re-run.`,
      'invalid_app_name',
    )
  }
  return nameResult.name
}

/**
 * Dependencies installed and an app id in place. The install runs after auth
 * (a logged-out user must not sit through it only to hit not_authenticated)
 * and inside the deploy lock. First use registers: the id must exist before
 * the build (the client bundle bakes it in), so an absent one is minted here.
 */
async function deployableAppId(
  output: DeployOutput,
  appDir: string,
  envName: string | undefined,
  token: string,
  declaredAppId: string | null | undefined,
): Promise<string> {
  try {
    ensureDeployInstallReady(appDir, envName)
  } catch (error: unknown) {
    const refusal = error as { message?: string; code?: string; action?: CliAction }
    return output.die(refusal.message ?? String(error), refusal.code ?? 'install_failed', { action: refusal.action })
  }
  // `readAppId` already refused a malformed value, so this only ever fills a
  // genuinely absent slot.
  let appId = declaredAppId
  if (!appId) {
    const ensured = await ensureAppRegistered(appDir, token, envName, { commitScaffold: true })
    if (!ensured) throw appTargetMissingError(appDir, envName)
    if (ensured.committedScaffold) return ensured.appId
    appId = ensured.appId
  }
  // Always: another verb (`secrets set`, `dev start`) may have registered
  // first without authoring a commit, leaving a real id and an unborn HEAD
  // that the DeepSpace preflight would refuse as dirty. No-op once HEAD exists.
  commitScaffoldIfUnborn(appDir, token)
  return appId
}

/**
 * The platform's view of the app, before anything with a cost. Registration
 * is the cheapest, most specific precondition: refused here, not later as a
 * raw git 404 from the repo transport. The capability handshake follows, so
 * an old server refuses with the repo untouched.
 */
async function registeredSourceState(output: DeployOutput, appId: string, envName: string | undefined, token: string) {
  const sourceState = await getAppSource(DEPLOY_URL, token, appId).catch((error: unknown) => {
    // The server's `forbidden` is a bare "Not authorized"; who is signed in
    // and whose app this is are known here, so say them.
    if (errorCode(error) === 'forbidden') output.die(forbiddenDeployMessage(appId, token, envName), 'forbidden')
    throw error
  })
  if (!sourceState.registered) {
    output.die(
      `${appId} is not registered. If this repo's id came from an older SDK's scaffold, run ` +
        `\`${appInitCommand(envName, true)}\` to register it as a fresh app; a brand-new app dir registers with ` +
        `\`${appInitCommand(envName)}\`.`,
      'app_not_registered',
    )
  }
  return sourceState
}

type SourceState = Awaited<ReturnType<typeof registeredSourceState>>

/**
 * What a non-owner should know before shipping: a refusal the platform would
 * reach only at commit (no owner token to inherit), that the app is someone
 * else's, and that a rotation left its owner token revoked.
 */
function announceOwnership(output: DeployOutput, sourceState: SourceState, envName?: string): void {
  const ownerJwtRefusal = ownerJwtMissingRefusal(sourceState, envName)
  if (ownerJwtRefusal) output.die(ownerJwtRefusal.error, ownerJwtRefusal.code)
  if (!sourceState.onBehalf) return
  process.stderr.write('Deploying on behalf of the owner — this app belongs to another account.\n')
  if (sourceState.onBehalf.ownerTokenRevoked) {
    process.stderr.write(
      "Warning: this app's credentials were rotated after the owner's last deploy. Owner-billed " +
        'integrations, AI calls and cron keep failing until the owner runs `' + deployCommand(envName) + '`.\n',
    )
  }
}

/** A changed `name` moves the live URL: confirmed by `--rename` or a prompt that defaults to no. */
async function settleRename(
  args: DeployArgs,
  output: DeployOutput,
  sourceState: SourceState,
  appName: string,
  envName?: string,
): Promise<{ confirmed: boolean; fromHost?: string }> {
  const rename = pendingRename(sourceState.registeredHost, appName)
  if (!rename || args.rename === true) return { confirmed: args.rename === true, fromHost: rename?.fromHost }
  if (output.nonInteractive) output.die(renameRefusalMessage(rename, envName), 'rename_required')
  const confirmed = await p.confirm({ message: renamePromptMessage(rename, envName), initialValue: false })
  if (p.isCancel(confirmed) || !confirmed) output.die('Deploy cancelled.', 'rename_declined')
  return { confirmed: true, fromHost: rename.fromHost }
}

/**
 * Wait for the edge (and then the data plane) to serve the release, then say
 * what was confirmed, on both surfaces. A release with no URL (an older
 * platform) can't be checked from here and says so.
 */
async function reportRelease(release: {
  target: ReturnType<typeof deploymentTarget>
  probeBindings: string[]
  output: DeployOutput
  spinner: ReturnType<typeof createSpinner>
  appDir: string
  appId: string
  appName: string
  bundle: Awaited<ReturnType<typeof buildDeployBundle>>
  repository: Awaited<ReturnType<typeof syncDeployRepository>>
  body: Awaited<ReturnType<typeof deployBuiltBundle>>
  renamedFromHost?: string
}): Promise<void> {
  const { output, spinner, appDir, appId, body, repository } = release
  // A rename settled before the build or by the commit-time 409; the display
  // name doesn't travel with it.
  const renamedFrom = release.renamedFromHost ?? body.renamedFrom ?? null
  if (renamedFrom) {
    progress.warn(
      `Renamed from ${renamedFrom}. The display name did NOT travel — it is still the old ` +
        `name in ${STALE_DISPLAY_NAME_LOCATIONS.join(' and ')}; update both and redeploy.`,
    )
  }
  const started = Date.now()
  const label = body.releaseId ?? 'this release'
  spinner.message(`Committed ${label}. Checking the edge…`)
  const timer = setInterval(() => {
    spinner.message(`Still checking ${label} (${Math.round((Date.now() - started) / 1000)}s)…`)
  }, 10_000)
  let readiness
  try {
    readiness = await waitForRelease(spinner, body, appId, release.bundle, release.probeBindings)
  } finally {
    clearInterval(timer)
  }
  const readinessElapsedMs = Date.now() - started
  const { serving, dataPlane } = readiness
  const liveCommit = serving === 'confirmed' && repository.dirty === false && repository.recoverable
    ? repository.commitOid : null
  if (liveCommit) progress.info(`Confirmed release ${label} at commit ${liveCommit} in ${readinessElapsedMs}ms.`)
  if (serving === 'confirmed') {
    spinner.stop(`Deployed! (edge${dataPlane === 'confirmed' ? ' + app record room' : ''} confirmed in ${Math.round((Date.now() - started) / 1000)}s)`)
    // Verified from here; other regions may still be rolling over (lib/edge-propagation.ts).
    progress.success(`Live at: ${body.url}`)
  } else {
    spinner.stop(serving === 'unconfirmed' ? 'Deployed — readiness could not be confirmed from here' : 'Deployed — serving could not be verified from here')
    progress.warn(
      !releaseUrl(body.url)
        ? 'The platform returned no usable URL for this release, so the CLI cannot check what the edge serves.'
        : serving === 'unconfirmed'
          ? 'The CLI could not confirm the new release marker and client assets. The edge may still be ' +
              'rolling out, or this environment may be unable to reach it. Check the live URL before retrying deployment.'
          : 'This release carries no serving stamp (older platform, or a resumed deploy), so the ' +
            'CLI cannot tell which release the edge answers with.',
    )
    if (body.url) progress.info(`URL: ${body.url}`)
  }
  for (const check of readiness.bindingReadiness) {
    const evidence = 'attempts' in check
      ? ` · ${check.operation} · ${check.attempts} checks in ${check.elapsedMs}ms` +
        (check.locations.length ? ` · ${check.locations.join(', ')}` : '') +
        (check.firstFailure ? ` · failure on check ${check.firstFailure.attempt}` : '')
      : ''
    const message = `${label} · ${check.binding}: ${check.status}${evidence}`
    if (check.status === 'confirmed') progress.info(message)
    else {
      const reason = 'reason' in check && check.reason ? ` (${check.reason})` : ''
      const status = 'httpStatus' in check && check.httpStatus ? ` HTTP ${check.httpStatus}` : ''
      const hint = 'reason' in check && check.reason === 'route_not_found'
        ? ' Check registerBindingReadiness before registerPlatformProxyRoutes.'
        : ''
      progress.warn(`${message}${reason}${status}. Verify this binding before writing. The release is committed.${hint}`)
    }
  }
  if (readiness.uncheckedBindings.length) {
    progress.info(`DO bindings without a probe: ${readiness.uncheckedBindings.join(', ')}`)
  }
  await syncPostDeployCommerce(appDir, appId, output.nonInteractive)
  if (!output.json) {
    p.outro('Done')
    return
  }
  output.emitJson({
    ok: true,
    appId,
    appName: release.appName,
    target: release.target,
    commitOid: repository.commitOid,
    liveCommit,
    readinessElapsedMs,
    url: body.url ?? null,
    // Always present, so a caller branches on one field instead of inferring
    // success from an absent one. The data plane is its own field: the edge
    // can serve a release before its Durable Object bindings do.
    ...readiness,
    releaseId: body.releaseId ?? null,
    releaseOperationId: body.releaseOperationId ?? null,
    bundleRetained: body.bundleRetained ?? null,
    recoverable: repository.recoverable,
    // What tree shipped. Under GitHub source this is the only record of it
    // (that path ships the working tree, uncommitted edits included).
    branch: repository.branch,
    dirty: repository.dirty,
    source: shippedSourceEvidence(repository),
    ...(renamedFrom ? { renamedFrom, staleDisplayName: [...STALE_DISPLAY_NAME_LOCATIONS] } : {}),
    ...staleBaseGuardFields(body),
    ...(body.warning ? { warning: body.warning } : {}),
  })
}

/** Bound the fan-out and refuse typos before publishing any source or release. */
export function resolveProbeBindings(raw: string | undefined): string[] {
  if (raw === undefined) return []
  const names =
    typeof raw === 'string' ? [...new Set(raw.split(',').map((name) => name.trim()))] : []
  if (
    !names.length ||
    names.length > 4 ||
    names.some((name) => name.length > MAX_BINDING_NAME_LENGTH || !/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(name))
  ) {
    throw new Refusal(
      'Pass one to four comma-separated DO binding names from the built Wrangler configuration to --probe-bindings.',
      'invalid_probe_bindings',
    )
  }
  return names
}

function releaseUrl(url: string | undefined): url is string {
  return typeof url === 'string' && /^https?:\/\//i.test(url) && URL.canParse(url)
}

export async function waitForRelease(
  spinner: ReturnType<typeof createSpinner>,
  body: { url?: string; releaseStamp?: string; releaseOperationId?: string },
  appId: string,
  bundle: Pick<Awaited<ReturnType<typeof buildDeployBundle>>, 'assets' | 'doManifest'>,
  probeBindings: string[],
) {
  const { url, releaseStamp, releaseOperationId } = body
  const uncheckedBindings = (bundle.doManifest ?? [])
    .map(({ binding }) => binding)
    .filter((name) => name !== 'RECORD_ROOMS' && !probeBindings.includes(name))
  const unverified = (state: 'unconfirmed' | 'unverifiable') => ({
      serving: state,
      dataPlane: 'unconfirmed' as const,
      uncheckedBindings,
      bindingReadiness: probeBindings.map((binding) => ({
        binding,
        status: 'unverifiable' as const,
      })),
  })
  if (!releaseUrl(url) || !releaseStamp) return unverified('unverifiable')
  const serving = await waitForLiveRelease(url, releaseStamp, 90_000, publicAssetsForReadiness(bundle.assets))
  if (serving !== 'confirmed') return unverified(serving)
  spinner.message(
    `Checking the app record room${probeBindings.length ? ' and ' + probeBindings.join(', ') : ''}…`,
  )
  const [result, bindingReadiness] = await Promise.all([
    waitForDataPlane(url, appId, 30_000),
    Promise.all(
      probeBindings.map((binding) => waitForBinding(url, appId, binding, releaseOperationId, 30_000)),
    ),
  ])
  await wakeWorker(url)
  if (!(await stillServingRelease(url, releaseStamp))) {
    // Do not credit a superseded release. Keep observed failures actionable.
    return {
      ...unverified('unconfirmed'),
      bindingReadiness: bindingReadiness.map((check) => ({ ...check, status: 'unverifiable' as const })),
    }
  }
  if (result.dataPlane === 'unverifiable' && [401, 403].includes(result.dataPlaneHttpStatus)) {
    progress.warn(
      `The app refused the public readiness check (HTTP ${result.dataPlaneHttpStatus}). ` +
        'Sign in to the live app and verify its backend before reporting it ready.',
    )
  } else if (result.dataPlane === 'unconfirmed') {
    progress.warn(
      'The edge serves the new release, but the CLI could not confirm its app record room. ' +
        'The worker may still be rolling out, or the CLI may be unable to reach it. ' +
        'Open the live app and verify its backend before reporting it ready.',
    )
  }
  return { serving, ...result, bindingReadiness, uncheckedBindings }
}

async function syncCommerce(
  appDir: string,
  appId: string,
  token: string,
  nonInteractive: boolean,
): Promise<void> {
  await syncSubscriptionPlans(appDir, appId, token, nonInteractive)
  await syncOneTimeProducts(appDir, appId, token)
}

/** Commerce metadata follows a successful release, so auth trouble here must
 * never relabel an already-live deploy as failed or invite a duplicate retry. */
async function syncPostDeployCommerce(
  appDir: string,
  appId: string,
  nonInteractive: boolean,
): Promise<void> {
  try {
    const token = await ensureToken({ minimumValidityMs: POST_DEPLOY_TOKEN_MIN_VALIDITY_MS })
    await syncCommerce(appDir, appId, token, nonInteractive)
  } catch (error) {
    progress.warn(`Deployed successfully, but commerce sync was skipped: ${errorMessage(error)}`)
  }
}

/** The source evidence a deploy's `--json` envelope carries — the same shape
 *  `releases --json` uses; `inferred: true` marks unclaimed-GitHub evidence.
 *  Pure + exported for tests. */
export function shippedSourceEvidence(repository: {
  source: { provider: 'deepspace' } | { provider: 'github'; repository: string } | null
  observedRepository: string | null
}): { provider: 'github'; repository: string; inferred?: true } | { provider: 'deepspace' } | null {
  if (repository.source?.provider === 'github') {
    return { provider: 'github', repository: repository.source.repository }
  }
  if (repository.source?.provider === 'deepspace') return { provider: 'deepspace' }
  if (repository.observedRepository) {
    return { provider: 'github', repository: repository.observedRepository, inferred: true }
  }
  return null
}

/**
 * A collaborator's (or admin's) deploy of an app the owner has never deployed:
 * the platform cannot preserve secrets it has no live version to inherit them
 * from, so the deploy is refused — at commit time, after the whole bundle was
 * built and uploaded. The pre-build `/source` response answers the same
 * question, so refuse here instead.
 *
 * The sentence is the deploy worker's own (`cloudflare-deploy.ts`, pinned by
 * `tests/docker/collaborators.sh`); `owner_jwt_missing` is the machine code
 * both sides now send.
 */
export function ownerJwtMissingRefusal(state: {
  onBehalf?: { ownerJwtLive?: boolean; ownerTokenRevoked?: boolean }
  registeredHost?: string | null
}, envName?: string): { code: string; error: string } | null {

  // Absent means the platform did not answer (older platform, or Cloudflare
  // was unreadable). Unknown is not "missing": let the deploy proceed to the
  // server's authoritative guard.
  if (state.onBehalf?.ownerJwtLive !== false) return null
  // Never deployed at all (no live host) vs. a live deployment predating the
  // owner JWT: the first is the collaborator-first path v0.26.0 opened, and
  // "redeploy"/"existing secrets" named things that had never happened —
  // advice a fresh agent cannot act on (v0.26.0 collab AX).
  if (state.registeredHost == null) {
    return {
      code: 'owner_jwt_missing',
      error:
        'This app has no live deployment to inherit an owner credential from (it has never been ' +
        'deployed, or is currently undeployed). The owner must run `' + deployCommand(envName) + '` first; ' +
        'after that, collaborators can deploy it.',
    }
  }
  return {
    code: 'owner_jwt_missing',
    error:
      'Cannot preserve the existing secrets: this app has no live deployment ' +
      'carrying an APP_OWNER_JWT. Ask the owner to redeploy.',
  }
}

/**
 * The rename this deploy would perform, comparing the wrangler `name` against
 * the host the registry currently serves. Null when nothing moves: no live
 * subdomain yet (first deploy), or the same label.
 */
export function pendingRename(
  registeredHost: string | null | undefined,
  appName: string,
): { fromHost: string; toHost: string } | null {
  if (!registeredHost) return null
  const [label, ...domain] = registeredHost.split('.')
  if (label === appName) return null
  return { fromHost: registeredHost, toHost: [appName, ...domain].join('.') }
}

/** Refuse explicit blank selectors before auth so they cannot fall back to production/cwd. */
export function blankSelectorRefusal(args: {
  dir?: unknown
  env?: unknown
}): { code: string; error: string } | null {
  const { error } = parseWranglerEnvArg(args.env)
  if (error) return { code: 'invalid_env', error }
  if (args.dir !== undefined && (typeof args.dir !== 'string' || !args.dir.trim())) {
    return {
      code: 'invalid_dir',
      error:
        'The app directory argument was empty — pass a directory, or omit it to deploy the current directory.',
    }
  }
  return null
}

export function staleBaseGuardFields(body: {
  staleBaseGuard?: unknown
}): { staleBaseGuard: 'skipped' } | Record<string, never> {
  return body.staleBaseGuard === 'skipped' ? { staleBaseGuard: 'skipped' } : {}
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `forbidden` on deploy means the app is registered to another account. */
export function forbiddenDeployMessage(appId: string, token: string, envName?: string): string {
  let who = 'this account'
  let email: string | undefined
  try {
    const claims = decodeJwtPayload<{ email?: string; sub?: string }>(token)
    email = claims.email
    who = email ?? claims.sub ?? who
  } catch {
    // An undecodable bearer still names the app; the account stays generic.
  }
  // `collaborators add` takes an email, so the quoted command is only
  // copyable when the token carries one; otherwise name the step, not a
  // command that would not run.
  const grant = email
    ? `run \`${humanCommand(['deepspace', 'app', 'collaborators', 'add', email, '--app', appId])}\``
    : 'add your email as a collaborator'
  return (
    `${appId} belongs to another account — you are signed in as ${who}, who is neither its owner nor a ` +
    `collaborator. Ask the owner to ${grant} (collaborators can deploy), or log in as the owner; ` +
    `to publish this code as your OWN app instead, run \`${appInitCommand(envName, true)}\`.`
  )
}

async function authenticate(
  appDir: string,
  output: DeployOutput,
  minimumValidityMs?: number,
): Promise<{ token: string; ownerId: string }> {
  try {
    const token = await ensureToken({ minimumValidityMs })
    return { token, ownerId: sessionClaims(token).sub }
  } catch (error: unknown) {
    if (errorCode(error) !== 'not_authenticated') throw error
    output.die(errorMessage(error), 'not_authenticated', {
      action: { cwd: appDir, argv: ['deepspace', 'auth', 'login'] },
    })
  }
}
