import { projectArtifactForm } from '../../../shared/project-build'
import * as p from '@clack/prompts'
import { appInitCommand } from '../../lib/cli-format'
import { progress } from '../../lib/progress'
import { lookupOwn } from '../../../shared/lookup-own'
import { readFileSync } from 'node:fs'
import { ApiError } from '../../lib/api'
import { pauseGuidance } from '../../lib/cli-errors'
import { fetchWithTransientRetry, isTransientResponse } from '../../lib/fetch-retry'
import { type CliAction } from '../../lib/output'
import type { Spinner } from '../../lib/spinner'
import type { DeployAsset, DeployBundle } from './build'
import type { DeployOutput } from './output'
import { shouldSendLineage, type DeployRepositoryState } from './repository'
import { secretsConfigCreateAction } from './secrets'

// Kept as this module's public name for existing callers and tests.
export const postWithRetry = fetchWithTransientRetry

/**
 * Every place a rename leaves the OLD display name behind. The rename moves the
 * host and everything keyed to the app id; these two files still spell the
 * previous name and no deploy rewrites them, so a renamed app serves its old
 * name in its own nav (`src/constants.ts`) and in `env.APP_NAME` (wrangler's
 * `[vars]`) until someone edits them. Both sentences below and the `--rename`
 * success envelope are built from this list, so none of them can drift.
 */
export const STALE_DISPLAY_NAME_LOCATIONS = [
  'src/constants.ts:APP_NAME',
  'wrangler.toml:[vars].APP_NAME',
] as const

/** What a rename does and does not carry. Both sentences below say it — the
 *  half an agent reads used to omit it entirely. */
const RENAME_CONSEQUENCES =
  'The URL changes and the old one stops serving right away; data, secrets, and collaborators ' +
  'travel with it — the display name does NOT: update it yourself in ' +
  `${STALE_DISPLAY_NAME_LOCATIONS.join(' and ')}.`

/**
 * The two rename sentences — ONE source for the pre-build check in deploy.ts
 * and the commit-time 409 path below, so an agent meets the same text either
 * way. Non-interactive refusal:
 */
export function renameRefusalMessage(rename: { fromHost: string; toHost: string }, envName?: string): string {
  return (
    `This deploy renames the app: ${rename.fromHost} → ${rename.toHost}. ` +
    `${RENAME_CONSEQUENCES} ` +
    'Confirmation needs an interactive terminal — re-run with --rename to approve the ' +
    `rename, or \`${appInitCommand(envName, true)}\` if you meant a separate app.`
  )
}

/** Interactive rename confirmation. */
export function renamePromptMessage(rename: { fromHost: string; toHost: string }, envName?: string): string {
  return (
    `This deploy renames the app: ${rename.fromHost} → ${rename.toHost}. ` +
    `${RENAME_CONSEQUENCES} ` +
    `(Meant a separate app? Run \`${appInitCommand(envName, true)}\` instead.) Rename?`
  )
}

const CLOUDFLARE_DEPLOY_ERROR_HINT =
  "Deployment reached the DeepSpace deploy worker, but Cloudflare's deployment " +
  'control-plane API failed. This is often caused by a Cloudflare Dashboard/API ' +
  'incident or Workers for Platforms entitlement outage. Already deployed apps ' +
  'should keep serving; wait for Cloudflare to recover and retry.'

const DEPLOY_SERVICE_LIMIT_HINT =
  'The DeepSpace deploy service stopped before it could answer this deploy, ' +
  'most likely at a resource limit. This is not a Cloudflare incident. Run ' +
  'the deploy again; if it keeps happening, report the app id and asset count.'

/**
 * The deploy-worker capabilities this CLI hard-requires from /api/health
 * before doing anything. Bespoke handshake pending the general CLI-staleness
 * check; each entry names a protocol, not a version bump.
 *
 *  - assetTransport: the content-addressed plan/stream/manifest upload path.
 *  - secretsSource: the platform reads the app's secrets store at commit (the
 *    form names a config, carries no values). An older server would read the
 *    ABSENCE of the retired `userSecrets` field as an upload carrying no
 *    secret bindings: an owner deploy would strip EVERY live user secret
 *    (only on-behalf deploys keep_bindings them) — so refuse it up front.
 */
const REQUIRED_ASSET_TRANSPORT = 'content-addressed-v1'
const REQUIRED_SECRETS_SOURCE = 'store-read-v1'
const REQUIRED_WORKER_MODULE_TRANSPORT = 'multipart-v1'

/** Parallel asset uploads. Small files pay a full round trip each, so the
 *  pool width — not bandwidth — dominates a many-file first deploy (474
 *  files at width 4 measured ~3 minutes; the bytes were 22 MiB). The asset
 *  PUT route applies no server-side rate limit. */
const UPLOAD_CONCURRENCY = 16

/**
 * Asset bodies can legitimately spend minutes in flight on constrained links.
 * Keep control-plane requests on the shared one-minute bound, but give each
 * replayable content-addressed PUT a generous budget. Short 503s can use
 * more attempts within the same five-minute window for sending bytes.
 * The final confirmation plan has its own control-plane timeout.
 */
export const ASSET_UPLOAD_ATTEMPT_TIMEOUT_MS = 150_000
export const ASSET_UPLOAD_ATTEMPTS = 2
const UNAVAILABLE_UPLOAD_ATTEMPTS = 4

/**
 * Waits before each retry of a commit whose upload may be live but whose
 * release is not on record yet. The platform finishes it on a request with the
 * same key and contents, and what it was waiting for usually clears in seconds.
 */
export const RECONCILE_RETRY_DELAYS_MS = [5_000, 10_000, 20_000]

export type DeployTokenRefresh = () => Promise<string | null>

interface DeployAuthSession {
  request(run: (token: string) => Promise<Response>): Promise<Response>
}

/**
 * Retry exactly one server-confirmed 401 with one freshly exchanged bearer.
 * Concurrent asset requests share the refresh promise, so an expired token
 * causes one session exchange rather than an authentication stampede.
 */
function createDeployAuthSession(
  initialToken: string,
  refreshToken: DeployTokenRefresh | undefined,
): DeployAuthSession {
  let currentToken = initialToken
  let refreshInFlight: Promise<string | null> | null = null

  const recover = async (rejectedToken: string): Promise<string | null> => {
    if (currentToken !== rejectedToken) return currentToken
    if (!refreshToken) return null
    if (!refreshInFlight) {
      refreshInFlight = refreshToken()
        .then((freshToken) => {
          if (freshToken && freshToken !== currentToken) currentToken = freshToken
          return freshToken
        })
        .finally(() => {
          refreshInFlight = null
        })
    }
    return await refreshInFlight
  }

  return {
    async request(run): Promise<Response> {
      const rejectedToken = currentToken
      const response = await run(rejectedToken)
      if (response.status !== 401) return response
      const freshToken = await recover(rejectedToken)
      return freshToken && freshToken !== rejectedToken ? await run(freshToken) : response
    },
  }
}

export interface DeployCommitResponse {
  success?: boolean
  url?: string
  error?: string
  code?: string
  fromHost?: string
  toHost?: string
  /** Client-observed, not from the wire: the host this call renamed away from,
   *  set only when the rename was settled by the commit-time 409 below (an
   *  older platform that sends no `registeredHost`, so deploy's pre-build check
   *  could not see it coming). deploy.ts reports the rename from whichever of
   *  the two paths fired. */
  renamedFrom?: string
  staleBaseGuard?: string
  releaseId?: string
  bundleRetained?: boolean
  /** This upload's release-stamp nonce; lets the wait prove WHICH release the
   *  edge serves. Absent from an older platform or a resumed activation. */
  releaseStamp?: string
  releaseOperationId?: string
  /** A deploy that succeeded but leaves something broken (`owner_redeploy_required`). */
  warning?: { code: string; message: string }
  /** Why another release of this app, still running or left unfinished, blocks
   *  this one. The `error` sentence already says it and what ends it. Absent
   *  from an older platform. */
  blocked?: string
}

export interface DeployCommitOptions {
  deployUrl: string
  appDir: string
  appId: string
  appName: string
  token: string
  refreshToken?: DeployTokenRefresh
  rename: boolean
  claimReleased: boolean
  ignoreStale: boolean
  bundle: DeployBundle
  /** Name of the secrets config the platform reads at commit. */
  secretsConfig: string
  envName: string | undefined
  repository: DeployRepositoryState
  output: DeployOutput
  spinner: Spinner
}

/**
 * Upload the bundle's assets and commit the release. A commit-time rename
 * refusal (an older platform that sends no `registeredHost`) is confirmed
 * and retried once; any other refusal leaves through `output.die`.
 */
export async function deployBuiltBundle(options: DeployCommitOptions): Promise<DeployCommitResponse> {
  const { deployUrl, appId, appName, bundle, output, spinner } = options
  const auth = createDeployAuthSession(options.token, options.refreshToken)
  spinner.start(`Deploying ${appName}...`)
  if (bundle.extraRoutes === true) progress.info('Worker-first routing: all requests')
  else if (bundle.extraRoutes.length) progress.info(`Custom worker-first routes: ${bundle.extraRoutes.join(', ')}`)

  await uploadDeployAssetsWithAuth({ deployUrl, appId, assets: bundle.assets, output, spinner }, auth)
  spinner.message(`Deploying ${appName}...`)

  const fail = (refusal: CommitRefusal, stopLabel: string | null = 'Deploy failed'): never => {
    if (stopLabel !== null) spinner.stop(stopLabel)
    return output.die(refusal.message, refusal.code, { actionRequired: refusal.actionRequired ?? false, action: refusal.action })
  }
  const started = Date.now()
  let commit = await postCommit(options, auth, options.rename, fail)
  let renamedFrom: string | undefined
  if (commit.response.status === 409 && commit.body.code === 'rename_required' && !options.rename) {
    spinner.stop('Rename confirmation needed')
    const rename = { fromHost: commit.body.fromHost ?? '', toHost: commit.body.toHost ?? '' }
    if (output.nonInteractive) fail({ message: renameRefusalMessage(rename, options.envName), code: 'rename_required' }, null)
    const confirmed = await p.confirm({ message: renamePromptMessage(rename, options.envName) })
    if (p.isCancel(confirmed) || !confirmed) fail({ message: 'Deploy cancelled.', code: 'rename_declined' }, null)
    renamedFrom = rename.fromHost
    spinner.start(`Deploying ${appName}...`)
    commit = await postCommit(options, auth, true, fail)
  }
  commit = await awaitReconciliation(options, auth, options.rename || renamedFrom !== undefined, commit)
  const refusal = commitRefusal(commit.response, commit.body, options)
  if (refusal) fail(refusal)

  progress.info(`Platform commit: ${Math.round((Date.now() - started) / 1000)}s`)
  warnAboutCommit(commit.body)
  return renamedFrom ? { ...commit.body, renamedFrom } : commit.body
}

interface CommitRefusal {
  message: string
  code: string
  actionRequired?: boolean
  action?: CliAction
}

type CommitAnswer = { response: Response; body: DeployCommitResponse }
type DeployAuth = ReturnType<typeof createDeployAuthSession>

/**
 * The commit does real provisioning work server-side: copying a many-file
 * deploy to Cloudflare alone can take minutes. A platform that streams a
 * heartbeat gets up to HEARTBEAT_LIMITS per attempt (a minute of silence, 20
 * minutes in all); a plain answer gets 240 s. A timed-out attempt retries
 * once, not three times: a re-POST records another release, so hammering a
 * slow service multiplies ledger rows for one intent.
 */
async function postCommit(
  options: DeployCommitOptions,
  auth: DeployAuth,
  confirmRename: boolean,
  fail: (refusal: CommitRefusal) => never,
): Promise<CommitAnswer> {
  try {
    return await sendCommit(options, auth, confirmRename, 2)
  } catch (error: unknown) {
    return fail({
      message: error instanceof ApiError ? errorMessage(error) : `Deploy request failed: ${errorMessage(error)}`,
      code: (error instanceof ApiError ? error.code : undefined) ?? 'deploy_request_failed',
    })
  }
}

async function sendCommit(
  options: DeployCommitOptions,
  auth: DeployAuth,
  confirmRename: boolean,
  attempts: number,
): Promise<CommitAnswer> {
  const response = await auth.request((bearer) =>
    postWithRetry(
      `${options.deployUrl}/api/deploy/${options.appId}`,
      () => ({ method: 'POST', headers: { Authorization: `Bearer ${bearer}` }, body: deployForm(options, confirmRename) }),
      { retryServerErrors: false, attempts, timeoutMs: 240_000, heartbeat: true },
    ),
  )
  return { response, body: (await response.json().catch(() => ({}))) as DeployCommitResponse }
}

/**
 * A commit whose upload may be live but whose release is not on record yet
 * (503 `release_reconciliation_pending`): the platform finishes it on a
 * request with the same key and contents, and what it waits for usually
 * clears in seconds, so ask again a few times. Only an answer about this same
 * release replaces the original: any other refusal would hide that the
 * upload may be live.
 */
async function awaitReconciliation(
  options: DeployCommitOptions,
  auth: DeployAuth,
  confirmRename: boolean,
  commit: CommitAnswer,
): Promise<CommitAnswer> {
  let current = commit
  for (const [index, delay] of RECONCILE_RETRY_DELAYS_MS.entries()) {
    if (current.response.status !== 503 || current.body.code !== 'release_reconciliation_pending') break
    options.spinner.message(
      `The platform has not finished recording this release; asking again ` +
        `(retry ${index + 1} of ${RECONCILE_RETRY_DELAYS_MS.length})...`,
    )
    await new Promise((resolve) => setTimeout(resolve, delay))
    const retried = await sendCommit(options, auth, confirmRename, 1).catch(() => null)
    if (retried && (retried.response.ok || retried.body.code === 'release_reconciliation_pending')) current = retried
  }
  return current
}

/** The commit's multipart form. Exported for tests. */
export function deployForm(options: DeployCommitOptions, confirmRename: boolean): FormData {
  const { repository } = options
  const form = projectArtifactForm(options.bundle)
  form.append('secretsConfig', options.secretsConfig)
  form.append('name', options.appName)
  if (confirmRename) form.append('confirmRename', 'true')
  if (options.claimReleased) form.append('claimReleased', 'true')
  if (shouldSendLineage(repository.commitOid, repository.recoverable)) form.append('commitOid', repository.commitOid as string)
  if (repository.source) {
    form.append('sourceProvider', repository.source.provider)
    form.append('sourceRevision', String(repository.sourceRevision))
    if (repository.source.provider === 'github') form.append('sourceRepository', repository.source.repository)
  }
  // A GitHub-source release records no commit, so this flag is the ledger's
  // only trace of whether the shipped tree was clean.
  if (repository.dirty !== null) form.append('sourceDirty', repository.dirty ? 'true' : 'false')
  // Inferred-GitHub evidence rides its own field (never `sourceProvider`,
  // which a 0.25.0 worker would trust as claimed source); an older worker
  // ignores it.
  if (repository.observedRepository) form.append('observedRepository', repository.observedRepository)
  if (options.ignoreStale) form.append('ignoreStale', 'true')
  form.append('deployKey', repository.deployKey)
  return form
}

/** The refusals a commit can answer with, worded for what the caller can do next. */
const COMMIT_CONFLICTS: Record<string, (body: DeployCommitResponse, options: DeployCommitOptions) => CommitRefusal> = {
  // No action, deliberately: integrating the live tip (`pull` on trunk,
  // `workspace land` from a workspace branch) or `--ignore-stale` is a
  // decision. It keeps exit 2 (`actionRequired`), since a local step remains.
  stale_base: (body, { appId }) => ({
    message:
      body.error ??
      `A newer release landed while you worked. Integrate it — \`deepspace pull --app ${appId}\` when the live ` +
        'commit is on trunk, or land/`--ignore-stale` past a workspace-branch release — then redeploy.',
    code: 'stale_base',
    actionRequired: true,
  }),
  // The config was deleted between the pre-deploy check and the server's
  // read. Our own sentence: the server can't know the wrangler env, so its
  // remedy would create the config on the wrong app.
  secrets_config_missing: (_body, { appDir, secretsConfig, envName }) => ({
    message:
      `Secrets config "${secretsConfig}" does not exist on the platform (it was ` +
      'deleted after the pre-deploy check). Create it explicitly before deploying' +
      (envName ? ` (run the action below — plain \`configs create\` targets the top-level app)` : '') +
      '.',
    code: 'secrets_config_missing',
    actionRequired: true,
    action: secretsConfigCreateAction(appDir, secretsConfig, envName),
  }),
  // Another checkout's deploy of this app is between prepared and live.
  // Retrying once it lands is the whole remedy, so it is exit 2 with the
  // retry as the action.
  release_in_progress: (body, { appId }) => ({
    message: body.blocked
      ? // Another release is uploading now or was left unfinished; the
        // platform's sentence says which and what ends it.
        `${body.error} This run built and uploaded fine but did not release.`
      : `${body.error ?? 'Another deploy of this app is already in progress'}. It is committing now — ` +
        'this run built and uploaded fine but did not release. Wait a moment and run the same deploy ' +
        `again. If it keeps refusing for more than a couple of minutes, check \`deepspace releases --app ${appId}\`.`,
    code: 'release_in_progress',
    actionRequired: true,
    action: { cwd: process.cwd(), argv: ['deepspace', ...process.argv.slice(2)] },
  }),
}

/** The refusal a commit answer stands for, or null for a release. Exported for tests. */
export function commitRefusal(response: Response, body: DeployCommitResponse, options: DeployCommitOptions): CommitRefusal | null {
  const conflict = response.status === 409 && body.code ? lookupOwn(COMMIT_CONFLICTS, body.code) : undefined
  if (conflict) return conflict(body, options)
  if (response.ok && body.success) return null
  // Cloudflare control-plane failures arrive as prose with no `code`; every
  // refusal still gets a stable one.
  return {
    message: formatDeployWorkerError(response.status, body.error, body.code, { ...body }),
    code: body.code ?? 'deploy_failed',
  }
}

function warnAboutCommit(body: DeployCommitResponse): void {
  if (body.staleBaseGuard === 'skipped') {
    progress.warn(
      'The stale-base guard was skipped (repo store unavailable) — this deploy was NOT ' +
        "checked against the live release. Verify you're not clobbering newer work.",
    )
  }
  if (body.bundleRetained === false) {
    progress.warn('This deploy is live, but its rollback bundle was not retained because the app storage quota is full.')
  }
  if (body.warning) progress.warn(body.warning.message)
}

export function assetManifest(
  assets: DeployAsset[],
): Array<{ path: string; hash: string; size: number }> {
  return assets.map((asset) => ({ path: asset.path, hash: asset.hash, size: asset.size }))
}

type DeployCapabilities = {
  assetTransport?: unknown
  secretsSource?: unknown
  workerModules?: unknown
}

/** Where a capability refusal is reported. */
interface CapabilityGate {
  deployUrl: string
  spinner: Spinner | null
  output: DeployOutput
}

interface CapabilityRequirement {
  field: keyof DeployCapabilities
  name: string
  required: string
  code: string
  /** Only arms where an older CLI actually helps name a version — pinning
   *  the last pre-cutover CLI (0.23) fixes a missing secretsSource, but it
   *  requires assetTransport just the same, so that arm must not suggest it. */
  pinHint?: string
}

/** Checked before anything costs: the secrets refresh, the build, the repo push. */
const PRE_BUILD_REQUIREMENTS: CapabilityRequirement[] = [
  {
    field: 'assetTransport',
    name: 'asset transport',
    required: REQUIRED_ASSET_TRANSPORT,
    code: 'asset_transport_unsupported',
  },
  {
    field: 'secretsSource',
    name: 'secrets source',
    required: REQUIRED_SECRETS_SOURCE,
    code: 'secrets_source_unsupported',
    pinHint: ', or pin the last pre-cutover CLI (`npm i -g deepspace@0.23`)',
  },
]

async function probeDeployCapabilities(
  deployUrl: string,
  spinner: Spinner | null,
  output: DeployOutput,
): Promise<DeployCapabilities> {
  let capabilities: DeployCapabilities = {}
  try {
    // Bounded and retried like every other deploy call — otherwise one
    // transient blip hard-refuses the deploy and a hung service stalls the
    // CLI for undici's ~5 minutes.
    const response = await postWithRetry(`${deployUrl}/api/health`, () => ({}), {
      attempts: 2,
      timeoutMs: 10_000,
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const body = (await response.json()) as { capabilities?: DeployCapabilities }
    capabilities = body.capabilities ?? {}
  } catch (error: unknown) {
    spinner?.stop('Deploy failed')
    output.die(
      `Could not reach the DeepSpace deploy service at ${deployUrl} to check its ` +
        `capabilities: ${errorMessage(error)}`,
      'deploy_service_unreachable',
    )
  }
  return capabilities
}

function foundCapability(advertised: unknown): string {
  return advertised === undefined ? 'none' : `"${String(advertised)}"`
}

function requireCapability(
  { deployUrl, spinner, output }: CapabilityGate,
  capabilities: DeployCapabilities,
  need: CapabilityRequirement,
): void {
  const advertised = capabilities[need.field]
  if (advertised === need.required) return
  spinner?.stop('Deploy failed')
  output.die(
    `The DeepSpace deploy service at ${deployUrl} does not support this CLI's ${need.name} ` +
      `(needs "${need.required}", found ${foundCapability(advertised)}). ` +
      `Wait for the platform to finish updating${need.pinHint ?? ''}.`,
    need.code,
  )
}

/**
 * Refuse to start against a deploy service missing a required capability.
 * Failing here costs nothing; failing halfway through an upload wastes the
 * user's bandwidth — and an old server would misread the new secrets shape
 * silently rather than fail at all. deploy.ts calls this BEFORE the secrets
 * refresh, the build, and the repo push.
 */
export async function requireDeployCapabilities(
  deployUrl: string,
  spinner: Spinner | null,
  output: DeployOutput,
): Promise<DeployCapabilities> {
  const capabilities = await probeDeployCapabilities(deployUrl, spinner, output)
  for (const need of PRE_BUILD_REQUIREMENTS) {
    requireCapability({ deployUrl, spinner, output }, capabilities, need)
  }
  return capabilities
}

/** Only the built graph tells us whether this deploy needs multiple Worker modules. */
export function requireWorkerModulesCapability(
  gate: CapabilityGate,
  capabilities: DeployCapabilities,
  bundle: DeployBundle,
): void {
  if (bundle.worker.modules.length <= 1) return
  requireCapability(gate, capabilities, {
    field: 'workerModules',
    name: 'multiple Worker module transport',
    required: REQUIRED_WORKER_MODULE_TRANSPORT,
    code: 'worker_module_transport_unsupported',
  })
}

/** Ask which content the platform is missing, then upload only that. */
interface UploadDeployAssetsOptions {
  deployUrl: string
  appId: string
  assets: DeployAsset[]
  output: DeployOutput
  spinner: Spinner
}

export async function uploadDeployAssets(
  options: UploadDeployAssetsOptions & {
    token: string
    refreshToken?: DeployTokenRefresh
  },
): Promise<void> {
  return await uploadDeployAssetsWithAuth(
    options,
    createDeployAuthSession(options.token, options.refreshToken),
  )
}

async function requestAssetPlan(
  options: UploadDeployAssetsOptions,
  auth: DeployAuthSession,
  assets: Map<string, DeployAsset>,
): Promise<DeployAsset[]> {
  const { deployUrl, appId } = options
  const response = await auth.request((bearer) =>
    postWithRetry(`${deployUrl}/api/deploy/${appId}/asset-plan`, () => ({
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assets: [...assets.values()].map(({ hash, size }) => ({ hash, size })),
      }),
    })).catch((error) => {
      throw new Error(`Asset plan request failed: ${transferError(error)}. Re-run the deploy to resume.`)
    }),
  )
  const plan = (await response.json().catch(() => null)) as {
    missing?: string[]
    error?: string
    code?: string
  } | null
  if (!response.ok) {
    throw new ApiError(
      formatDeployWorkerError(response.status, plan?.error, plan?.code, plan ?? {}),
      response.status,
      plan?.code ?? 'upload_failed',
    )
  }
  // Only an explicit missing list can confirm a PUT whose reply was lost.
  if (!Array.isArray(plan?.missing)) {
    throw new Error('The deploy service returned an invalid asset plan. Re-run the deploy.')
  }
  return [...new Set(plan.missing)].map((hash) => {
    const asset = assets.get(hash)
    if (!asset) {
      throw new Error(
        `The deploy service asked for asset ${hash}, which is not part of this build. ` +
          'Re-run the deploy. If it persists, report the app id.',
      )
    }
    return asset
  })
}

function transferError(error: unknown): string {
  // Node fetch wraps connection errors in TypeError("fetch failed"). Report the
  // underlying code without dumping the request, URL, credentials or headers.
  const cause = error instanceof Error ? error.cause : undefined
  if (cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string') {
    return `${errorMessage(error)} (${cause.code})`
  }
  return errorMessage(error)
}

async function uploadAsset(
  options: UploadDeployAssetsOptions,
  auth: DeployAuthSession,
  asset: DeployAsset,
): Promise<void> {
  const url = `${options.deployUrl}/api/deploy/${options.appId}/assets/${asset.hash}`
  // Both a socket disconnect and a gateway error can hide a completed PUT.
  // Ask about this hash even on the final attempt, before reporting failure.
  async function storedAfterInterruption(reason: string): Promise<boolean> {
    try {
      const missing = await requestAssetPlan(options, auth, new Map([[asset.hash, asset]]))
      return missing.length === 0
    } catch (planError) {
      if (planError instanceof ApiError) throw planError
      throw new Error(
        `Upload of ${asset.path} interrupted (${reason}). ` +
          `Could not confirm storage. ${errorMessage(planError)}`,
      )
    }
  }

  const deadline = Date.now() + ASSET_UPLOAD_ATTEMPTS * ASSET_UPLOAD_ATTEMPT_TIMEOUT_MS
  const retryDelay = (attempt: number) => 500 * 2 ** (attempt - 1)
  for (let attempt = 1; ; attempt++) {
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, retryDelay(attempt - 1)))
    // A whole buffer gives the server the Content-Length it checked in the plan.
    const body = readFileSync(asset.sourcePath)
    let response: Response
    try {
      response = await auth.request(async (bearer) => {
        const remaining = deadline - Date.now()
        if (remaining <= 0) throw new Error('Asset upload timed out')
        return fetch(url, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/octet-stream' },
          body,
          signal: AbortSignal.timeout(Math.min(ASSET_UPLOAD_ATTEMPT_TIMEOUT_MS, remaining)),
        })
      })
    } catch (error) {
      if (error instanceof ApiError) throw error
      if (await storedAfterInterruption(transferError(error))) return
      if (attempt >= ASSET_UPLOAD_ATTEMPTS || Date.now() + retryDelay(attempt) >= deadline) {
        throw new Error(
          `Upload of ${asset.path} (${asset.size} bytes) failed after ${attempt} attempts: ` +
            `${transferError(error)}. Re-run the deploy to resume missing files.`,
        )
      }
      continue
    }
    // Consume the small PUT receipt so the connection can serve another file.
    const receipt = (await response.json().catch(() => null)) as {
      error?: string
      code?: string
    } | null
    if (response.ok) return
    if ([502, 503, 504].includes(response.status)) {
      if (await storedAfterInterruption(`HTTP ${response.status}`)) return
    }
    const timeLeft = Date.now() + retryDelay(attempt) < deadline
    // A 503 here can be storage rejecting a PUT. No Worker activation has
    // been requested, so the generic Cloudflare control-plane advice misleads.
    if (response.status === 503) {
      if (timeLeft && attempt < UNAVAILABLE_UPLOAD_ATTEMPTS) continue
      throw new ApiError(
        `Upload of ${asset.path} (${asset.size} bytes) failed after ${attempt} attempt(s) ` +
          `(HTTP 503). ${receipt?.error ?? 'Asset storage unavailable.'} Re-run the deploy to resume missing files.`,
        response.status,
        receipt?.code ?? 'upload_failed',
      )
    }
    if (!timeLeft || !isTransientResponse(response) || attempt >= ASSET_UPLOAD_ATTEMPTS) {
      const message = receipt?.error ?? `Upload of ${asset.path} failed: HTTP ${response.status}`
      throw new ApiError(
        formatDeployWorkerError(response.status, message, receipt?.code),
        response.status,
        receipt?.code ?? 'upload_failed',
      )
    }
  }
}

async function uploadDeployAssetsWithAuth(
  options: UploadDeployAssetsOptions,
  auth: DeployAuthSession,
): Promise<void> {
  const { assets, spinner, output } = options
  const byHash = new Map(assets.map((asset) => [asset.hash, asset]))
  spinner.message('Checking which assets are already uploaded...')
  try {
    const missing = await requestAssetPlan(options, auth, byHash)
    const total = missing.length
    if (!total) {
      progress.info(`Assets: ${byHash.size} file(s), all already uploaded`)
      return
    }
    const missingBytes = missing.reduce((sum, asset) => sum + asset.size, 0)
    progress.info(
      `Assets: ${byHash.size} file(s), uploading ${total} ` +
        `(${Math.ceil(missingBytes / 1024)} KiB); the rest are already stored`,
    )

    const uploadStarted = Date.now()
    let uploaded = 0
    const worker = async (): Promise<void> => {
      for (let asset = missing.pop(); asset; asset = missing.pop()) {
        await uploadAsset(options, auth, asset)
        spinner.message(`Uploading assets — ${++uploaded}/${total}...`)
      }
    }
    const workers = Array.from({ length: Math.min(UPLOAD_CONCURRENCY, total) }, worker)
    try {
      await Promise.all(workers)
    } catch (error) {
      // Stop assigning new work and drain in-flight requests before the CLI
      // writes the final error or releases this app's deployment lock.
      missing.length = 0
      await Promise.allSettled(workers)
      throw error
    }
    progress.info(`Uploaded ${total} file(s) in ${Math.round((Date.now() - uploadStarted) / 1000)}s`)
  } catch (error) {
    spinner.stop('Deploy failed')
    const code = error instanceof ApiError ? error.code : undefined
    output.die(errorMessage(error), code ?? 'upload_failed')
  }
}

/**
 * Cloudflare's 1101/1102 interstitials are HTML from the edge, not a relayed
 * API error: they mean OUR deploy worker died (exception or CPU/memory limit).
 * Reporting them as a Cloudflare incident sent users to a status page for a
 * DeepSpace bug, so they get their own message.
 */
export function isDeployServiceResourceLimit(status: number, error: string | undefined): boolean {
  if (!error) return status === 500 || status === 502
  return /\b110[12]\b/.test(error) && /worker|error code/i.test(error)
}

export function formatDeployWorkerError(
  status: number,
  error: string | undefined,
  code?: string,
  /** The refusal's other fields, e.g. `owed` on a billing-pause refusal. */
  details?: Record<string, unknown>,
): string {
  const guidance = pauseGuidance(code, details)
  if (guidance) return guidance
  const detail = error ?? `Deployment error (${status})`
  // The platform's own instruction is the whole message; wrapping it in
  // incident boilerplate would bury the one action that fixes it. The 503s
  // secrets_read_failed (DeepSpace store fault) and
  // release_reconciliation_pending ("rerun the same deploy unchanged" is the
  // server's whole instruction) are not Cloudflare incidents — the same
  // misattribution the 1101/1102 guard below exists to prevent. Nor does
  // live_script_unreadable need the incident advice: it says nothing was
  // uploaded and to retry.
  if (
    code === 'cli_outdated' ||
    code === 'secrets_read_failed' ||
    code === 'release_reconciliation_pending' ||
    code === 'live_script_unreadable' ||
    // Cloudflare deterministically rejected this upload; the sentence already
    // names the input to fix, and incident boilerplate would prescribe an
    // infinite wait-and-retry loop (AX S1, docs/audits/2026-09-01).
    code === 'worker_upload_rejected'
  ) {
    return detail
  }
  if (isDeployServiceResourceLimit(status, error)) {
    return `${DEPLOY_SERVICE_LIMIT_HINT}\n\nUnderlying error: ${detail}`
  }
  if (
    status < 500 &&
    ![
      'Upload session failed',
      'Asset upload failed',
      'Worker deploy failed',
      'entitlements.not_available',
      'Internal Server Error',
    ].some((needle) => error?.includes(needle))
  ) {
    return detail
  }
  return `${CLOUDFLARE_DEPLOY_ERROR_HINT}\n\nUnderlying error: ${detail}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
