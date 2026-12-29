/**
 * `deepspace status` — one screenful of present-tense truth, so an agent
 * re-orients from a single command after any context loss instead of
 * reconstructing state from five reads and memory.
 *
 * State, not story: session, app, deps, branch/workspace position, live
 * and release. No narrative, no summarization — interpretation is the agent's
 * job. Recovery commands belong to the operation that refuses, not to a
 * centralized cross-product of every possible status fact. Live coordination
 * facts stream separately through `deepspace activity --follow`.
 *
 * Network sections are fetched in parallel and degrade PER LINE to
 * `(unreachable)` — status must never fail to report the local facts it has.
 * Informational throughout: exit 0 whenever the report itself was produced.
 */

import { defineCommand } from 'citty'
import { displayLines } from '../lib/cli-format'
import * as p from '@clack/prompts'
import { existsSync, readFileSync } from 'node:fs'
import { SESSION_PATH, TOKEN_PATH, ensureToken } from '../auth'
import { readAgentCredential } from '../agent-credentials'
import { DEEPSPACE_ENV, effectivePlatformUrls } from '../env'
import { decodeJwtPayload } from '../../shared/jwt'
import { findAppDir, detectAppName } from '../lib/app-context'
import { readAppId } from '../lib/app-identity'
import { currentBranch, isAncestor, resolveCommit } from '../lib/git/repository'
import { statusFiles } from '../lib/git/safety'
import { workspaceIdFromBranch } from '../lib/workspace-id'
import { deployBaseUrl } from '../lib/vc-remote'
import {
  releaseSourceLabel,
  repoApi,
  type RemoteRelease,
  type RemoteWorkspaceView,
} from '../lib/repo-api'
import { errorCode, isNetworkFailure } from '../lib/cli-errors'
import { deploymentTarget, externalGitSource, observedGitHubRepository } from './deploy/repository'
import { installState } from '../lib/install-status'
import { installCommand } from '../lib/package-manager'
import { createSpinner } from '../lib/spinner'
import { InputError } from '../lib/cli-errors'
import { readWranglerConfig, resolveAppNameForEnv } from '../lib/wrangler-env'
import { getAppSource } from '../lib/source-api'
import { parseWranglerEnvArg, listApps, liveAppUrl, type AppListEntry } from '../lib/app-target'

function timeAgo(iso: string): string {
  const ms = Date.now() - Date.parse(iso)
  if (!Number.isFinite(ms) || ms < 0) return iso
  const m = Math.floor(ms / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

const UNREACHABLE = '(unreachable)'

/** An unusable session, in the shape every other unavailability in this file
 *  reports — so a consumer branching on `code` (per the contract) sees one
 *  thing whether the session was never there or has expired. */
const sessionError = (error: string) =>
  ({ state: 'unavailable', error, code: 'not_authenticated' }) as const

type RemoteResult<T> = { ok: true; value: T } | { ok: false; error: unknown }

const observeRemote = <T>(promise: Promise<T>): Promise<RemoteResult<T>> =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error }),
  )

export function statusRemoteFailure(error: unknown): {
  human: string
  json: { state: 'unavailable'; error: string; code?: string }
} {
  const message = error instanceof Error ? error.message : String(error)
  const code = errorCode(error)
  const suffix = code ? ` [${code}]` : ''
  return {
    human:
      code === 'network_error' ? `${UNREACHABLE} — ${message}${suffix}` : `${message}${suffix}`,
    json: { state: 'unavailable', error: message, ...(code ? { code } : {}) },
  }
}

export function resolveStatusApp(
  appDir: string,
  wranglerEnv?: string,
): { appName: string; appId: string | null; appIdError?: string } {
  let appName: string
  if (!wranglerEnv) {
    appName = detectAppName(appDir) ?? '(unnamed)'
  } else {
    const resolved = resolveAppNameForEnv(readWranglerConfig(appDir), wranglerEnv)
    if (!resolved.ok) throw new InputError(resolved.reason, 'invalid_env')
    appName = resolved.name
  }
  // `status` is the command you run to find out what is wrong, so a
  // malformed id (`invalid_app_id` from readAppId) is the App line's
  // diagnostic, not the end of the report.
  try {
    return { appName, appId: readAppId(appDir, wranglerEnv) }
  } catch (err) {
    if ((err as { code?: string }).code !== 'invalid_app_id') throw err
    return { appName, appId: null, appIdError: (err as Error).message }
  }
}

type TrunkState = 'in_sync' | 'local_ahead' | 'local_behind' | 'diverged' | 'differs' | 'unknown'

/** The report being assembled: human rows, the JSON mirror, and the facts later sections read. */
class StatusReport {
  readonly lines: Array<[string, string]> = []
  readonly json: Record<string, unknown> = { ok: true }
  readonly facts = {
    loggedIn: false,
    workspaceId: null as string | null,
    dirtyFiles: 0,
    unsynced: false,
    aheadOfBase: 0,
    trunkState: 'unknown' as TrunkState,
  }

  row(label: string, text: string): void {
    this.lines.push([label, text])
  }

  remoteFailure(label: string, key: string, error: unknown): void {
    const failure = statusRemoteFailure(error)
    this.row(label, failure.human)
    this.json[key] = failure.json
  }

  /** A session that cannot act: never logged in, expired, or unusable. */
  notLoggedIn(error: string): void {
    this.facts.loggedIn = false
    this.json.loggedIn = false
    this.json.sessionError = sessionError(error)
  }
}

export default defineCommand({
  meta: {
    name: 'status',
    description:
      'One screenful of current state — always names the platform plane (env, services) — plus session, app, workspace, and live release',
  },
  args: {
    json: {
      type: 'boolean',
      description: 'Emit a single-line JSON result for scripts/agents',
      default: false,
    },
    env: {
      type: 'string',
      alias: 'e',
      description: 'wrangler.toml [env.<name>] slot — reads that environment’s app identity',
      required: false,
    },
  },
  async run({ args }) {
    const { wranglerEnv, error: envError } = parseWranglerEnvArg(args.env)
    if (envError) throw new InputError(envError, 'invalid_env')
    const report = new StatusReport()
    reportEnvironment(report)
    const userId = await reportSession(report)
    const appDir = findAppDir()
    if (!appDir) {
      report.row('App', 'not inside a DeepSpace app directory')
      report.json.inApp = false
    } else {
      const { appId } = reportApp(report, appDir, wranglerEnv)
      const branch = reportGitPosition(report, appDir)
      if (report.facts.loggedIn && appId) {
        const spinner = createSpinner({ quiet: Boolean(args.json) })
        spinner.start('Checking cloud state…')
        await reportCloud(report, { appDir, appId, branch, userId })
        spinner.stop('Cloud state checked.')
      }
    }

    if (args.json) {
      console.log(JSON.stringify(report.json))
      return
    }
    const width = Math.max(...report.lines.map(([k]) => k.length))
    // The one exit every row leaves by, so no row can be composed from remote
    // text (a branch name, a workspace task) and printed unescaped — a bidi
    // override in any of them reorders the rest of the line.
    for (const [k, v] of report.lines) p.log.message(displayLines(`${k.padEnd(width)}  ${v}`))
  },
})

/**
 * Always. "Which plane am I about to mutate?" is the first thing an agent
 * has to know, and production is the answer that matters most, so it is
 * never elided. Service URLs are listed only when they are not the plain
 * preset (staging, or a per-service override).
 */
function reportEnvironment(report: StatusReport): void {
  const urlOverrides = [
    'DEEPSPACE_DEPLOY_URL',
    'DEEPSPACE_AUTH_URL',
    'DEEPSPACE_API_URL',
    'DEEPSPACE_PLATFORM_URL',
  ].filter((k) => process.env[k])
  const urls = effectivePlatformUrls()
  report.row('Env', [DEEPSPACE_ENV, ...urlOverrides.map((k) => `${k} set`)].join(' · '))
  report.json.env = DEEPSPACE_ENV
  report.json.services = urls
  if (DEEPSPACE_ENV === 'production' && urlOverrides.length === 0) return
  report.row(
    'Services',
    `auth ${urls.auth} · api ${urls.api} · platform ${urls.platform} · deploy ${urls.deploy}`,
  )
  if (urlOverrides.length > 0) report.json.urlOverrides = urlOverrides
}

/**
 * Local only — never blocks on the network, except to heal an unreadable
 * cached token. EITHER file is a usable session: the rest of the CLI mints a
 * token from `session`, and `token` on its own is a live credential. Keying
 * on `session` alone contradicts `auth whoami` in both directions, and an
 * agent that reads `loggedIn: false` starts an interactive browser OAuth
 * nobody is there to complete. Returns the signed-in user id, when known.
 */
async function reportSession(report: StatusReport): Promise<string | null> {
  if (process.env.DEEPSPACE_AGENT_CREDENTIAL_FILE !== undefined) return reportAgentSession(report)
  report.facts.loggedIn = existsSync(SESSION_PATH) || existsSync(TOKEN_PATH)
  if (!report.facts.loggedIn) {
    report.row('Session', 'not logged in')
    report.notLoggedIn('Not logged in. Run `deepspace auth login` first.')
    return null
  }
  const cached = readCachedIdentity()
  // An undecodable cached token is resolved the way every other verb does:
  // ensureToken() ignores it and re-mints from the session (rewriting the
  // file). Only a real auth failure is a dead session.
  const identity = cached.undecodable ? await healedIdentity(report) : cached
  if (!identity) return null
  report.row('Session', `${identity.who ?? 'logged in'} · renews on use (re-login only after 30 idle days)`)
  report.json.loggedIn = true
  // `user` is an email in every run that has an identity, so a placeholder
  // string there would silently fail an identity comparison. Omit the key
  // when the identity is genuinely unknown.
  if (identity.who) report.json.user = identity.who
  return identity.userId
}

function reportAgentSession(report: StatusReport): string | null {
  report.json.accountType = 'agent'
  try {
    const identity = readAgentCredential()
    const userId = identity?.userId ?? null
    report.facts.loggedIn = !!userId
    report.json.loggedIn = report.facts.loggedIn
    report.json.userId = userId
    const verificationRequired = !identity?.verifiedUntil || Date.parse(identity.verifiedUntil) <= Date.now()
    report.json.verificationRequired = verificationRequired
    if (!identity || !userId) {
      report.row('Session', 'Agent signup required')
      report.json.sessionError = { code: 'agent_not_registered', error: 'Use deepspace auth agent register.' }
      return null
    }
    report.row('Session', `${identity.name} (agent); verification ${verificationRequired ? 'required' : 'current'}`)
    return userId
  } catch (error) {
    report.json.loggedIn = false
    report.json.sessionError = {
      code: errorCode(error),
      error: error instanceof Error ? error.message : String(error),
    }
    report.row('Session', 'Agent credential unavailable')
    return null
  }
}

interface SessionIdentity {
  who: string | null
  userId: string | null
}

function identityFromToken(token: string): SessionIdentity {
  const payload = decodeJwtPayload<{ email?: string; sub?: string }>(token)
  return { who: payload.email || null, userId: payload.sub ?? null }
}

/**
 * An ABSENT token file is fine — the session still mints on next use. A
 * PRESENT one that does not decode is suspect, but not sentence-worthy on
 * its own: the file is a non-atomically-written CACHE, and a truncated one
 * beside a VALID session self-heals.
 */
function readCachedIdentity(): SessionIdentity & { undecodable: boolean } {
  try {
    return { ...identityFromToken(readFileSync(TOKEN_PATH, 'utf-8').trim()), undecodable: false }
  } catch {
    return { who: null, userId: null, undecodable: existsSync(TOKEN_PATH) }
  }
}

/**
 * Offline stays "logged in, unverified" — the same rule the cloud section
 * applies. This is what makes a garbage credential PAIR read as the
 * not_authenticated every other verb reports, without lying about the
 * healable state. Null when the session row was written here.
 */
async function healedIdentity(report: StatusReport): Promise<SessionIdentity | null> {
  try {
    return identityFromToken(await ensureToken())
  } catch (err) {
    if (isNetworkFailure(err)) {
      report.row('Session', 'logged in · stored token unreadable, could not verify offline')
      report.json.loggedIn = true
    } else {
      report.row('Session', 'stored credentials unusable — run `deepspace auth login`')
      report.notLoggedIn('Stored credentials are unusable. Run `deepspace auth login`.')
    }
    return null
  }
}

const DEPS_LABEL: Record<string, string> = {
  ready: 'installed',
  installing: 'dependency installation is still running',
  missing: 'missing — any command that needs them installs on first use',
}

function reportApp(
  report: StatusReport,
  appDir: string,
  wranglerEnv: string | undefined,
): { appId: string | null } {
  const { appName, appId, appIdError } = resolveStatusApp(appDir, wranglerEnv)
  const identity = appId
    ? ` (${appId})`
    : appIdError
      ? ` — ${appIdError}`
      : ' — no DEEPSPACE_APP_ID yet; it registers on first use (deploy, secrets, dev…)'
  report.row('App', `${appName}${wranglerEnv ? ` [env.${wranglerEnv}]` : ''}${identity}`)
  report.json.inApp = true
  report.json.appName = appName
  report.json.appId = appId
  if (appIdError) report.json.appIdError = appIdError
  if (wranglerEnv) report.json.wranglerEnv = wranglerEnv
  if (appId) {
    const target = deploymentTarget(appDir, appName, appId, wranglerEnv)
    report.json.target = target
    report.row('Target', `${target.host ?? 'unknown host'} · secrets ${target.secretsConfig} · DeepSpace remote ${target.spaceRemote}`)
    for (const difference of target.configDifferences) report.row('Config', difference)
  }

  const deps = installState(appDir)
  report.row(
    'Deps',
    DEPS_LABEL[deps] ??
      `failed — retried automatically by the next dev/test/deploy (or run ${installCommand(appDir)})`,
  )
  report.json.deps = deps
  return { appId }
}

/** The local git position. Returns the branch, null when detached or not a repository. */
function reportGitPosition(report: StatusReport, appDir: string): string | null {
  const { facts, json } = report
  try {
    const branch = currentBranch(appDir)
    facts.dirtyFiles = statusFiles(appDir).length
    facts.workspaceId = workspaceIdFromBranch(branch)
    report.row('Branch', `${branch ?? '(detached)'}${facts.workspaceId ? ` → workspace ${facts.workspaceId}` : ''}`)
    report.row(
      'Worktree',
      facts.dirtyFiles === 0
        ? 'clean'
        : `${facts.dirtyFiles} uncommitted file${facts.dirtyFiles === 1 ? '' : 's'}`,
    )
    json.branch = branch
    json.workspaceId = facts.workspaceId
    json.dirtyFiles = facts.dirtyFiles
    return branch
  } catch {
    report.row('Branch', 'not a git repository')
    json.branch = null
    return null
  }
}

interface CloudContext {
  appDir: string
  appId: string
  branch: string | null
  userId: string | null
}

/** Network facts, fetched in parallel, each degrading alone. */
async function reportCloud(report: StatusReport, cloud: CloudContext): Promise<void> {
  const token = await cloudToken(report)
  if (!token) return
  const { appDir, appId } = cloud
  const api = repoApi(deployBaseUrl(), token, appId)
  const source = reportSource(report, appDir, await observeRemote(getAppSource(deployBaseUrl(), token, appId)))
  const workspaceId = report.facts.workspaceId
  // Reads are suppressed only for CLAIMED GitHub apps: an UNCLAIMED checkout
  // with a GitHub remote may still be a live DeepSpace workspace worktree (a
  // mirror remote is not evidence), so its refs/workspace state must stay
  // visible even while the trunk row below is labeled as inferred-external.
  const [refsResult, wsResult, releaseResult, appsResult] = await Promise.all([
    source.github ? Promise.resolve({ ok: true, value: null } as const) : observeRemote(api.getRefs()),
    workspaceId && !source.github
      ? observeRemote(api.getWorkspace(workspaceId).then((r) => r.view))
      : Promise.resolve({ ok: true, value: null } as const),
    observeRemote(api.latestRelease().then((r) => r.release)),
    observeRemote(listApps(deployBaseUrl(), token)),
  ] as const)
  reportWorkspacePosition(report, cloud, source, wsResult)
  reportTrunk(report, cloud, source, refsResult)
  // Live state. The release log is append-only history — undeploy never
  // touches it — so what is SERVING comes from the registry entry, the same
  // row `deepspace app list` prints. The release only describes WHICH build
  // that is.
  if (!releaseResult.ok) report.remoteFailure('Live', 'live', releaseResult.error)
  else if (!appsResult.ok) report.remoteFailure('Live', 'live', appsResult.error)
  else reportLive(report, cloud.userId, releaseResult.value, appsResult.value.find((a) => a.appId === appId))
}

/**
 * Offline is NOT a dead session, and reporting it as "expired" both lies and
 * obscures every local fact status already gathered. Only a real auth
 * failure clears loggedIn.
 */
async function cloudToken(report: StatusReport): Promise<string | null> {
  try {
    return await ensureToken()
  } catch (err) {
    if (isNetworkFailure(err)) {
      report.row('Cloud', `${UNREACHABLE} — local facts only`)
      report.json.cloudUnreachable = true
      return null
    }
    report.row('Cloud', 'session expired — run `deepspace auth login`')
    report.json.sessionExpired = true
    // An expired session is not logged in, and the identity read from an
    // expired token compares equal to a live one — so a consumer asking "am
    // I still acting as X" must not find `user` here. This is the path where
    // a session actually dies, so it carries the same coded shape as the
    // never-logged-in one.
    report.notLoggedIn('Session expired. Run `deepspace auth login`.')
    delete report.json.user
    return null
  }
}

/** Whether the app's Git is owned outside DeepSpace: claimed GitHub, or inferred from the checkout. */
interface SourceOwnership {
  github: boolean
  external: boolean
}

type AppSourceRead = Awaited<ReturnType<typeof getAppSource>>

function reportSource(report: StatusReport, appDir: string, result: RemoteResult<AppSourceRead>): SourceOwnership {
  if (!result.ok) {
    report.remoteFailure('Source', 'source', result.error)
    return { github: false, external: false }
  }
  const { source, revision } = result.value
  if (source?.provider === 'github') {
    report.row('Source', `GitHub · ${source.repository} (manual Git ownership)`)
    report.json.source = { ...source, revision }
    return { github: true, external: true }
  }
  if (source?.provider === 'deepspace') {
    report.row('Source', `DeepSpace · packaged Git (revision ${revision})`)
    report.json.source = { ...source, revision }
    return { github: false, external: false }
  }
  // Unclaimed = pre-first-release: the FIRST deploy or push latches the
  // source, permanently — a GitHub remote in the checkout latches github,
  // none latches deepspace. Inferred-GitHub is external too: comparing the
  // checkout against the DeepSpace cloud repo (not the app's authority) and
  // reporting `differs` invents a trunk this app does not have. The row names
  // the repository the latch would record.
  const inferredGithub = source === null && externalGitSource(appDir, null)
  const observed = inferredGithub ? observedGitHubRepository(appDir) : null
  report.row(
    'Source',
    `unclaimed · ${
      inferredGithub
        ? `first release claims GitHub${observed ? ` (${observed})` : ''} from this checkout’s remote, permanently`
        : 'first deploy or push claims DeepSpace, permanently'
    }`,
  )
  report.json.source = null
  // The machine mirror of the prose above — `source: null` alone would know
  // less than the human line.
  report.json.sourceInference = inferredGithub ? 'github' : 'deepspace'
  return { github: false, external: inferredGithub }
}

function reportWorkspacePosition(
  report: StatusReport,
  { appDir, branch }: CloudContext,
  source: SourceOwnership,
  result: RemoteResult<RemoteWorkspaceView | null>,
): void {
  const { facts, json } = report
  if (!facts.workspaceId) return
  if (source.github) {
    report.row('Workspace', 'DeepSpace workspaces are disabled for GitHub source')
    json.workspace = { state: 'disabled', provider: 'github' }
    return
  }
  if (!result.ok) {
    report.remoteFailure('Workspace', 'workspace', result.error)
    return
  }
  const view = result.value
  if (!view) return
  const localTip = branch ? resolveCommit(appDir, `refs/heads/${branch}`) : null
  facts.unsynced = localTip !== null && view.tipOid !== localTip
  facts.aheadOfBase = view.aheadOfBase?.count ?? 0
  const behind = view.behindTrunk?.count ?? 0
  report.row(
    'Workspace',
    `"${view.workspace.task}" · ${facts.unsynced ? 'has UNSYNCED local commits' : 'synced'} · ` +
      `${facts.aheadOfBase} commit${facts.aheadOfBase === 1 ? '' : 's'} ahead of base · ` +
      (behind === 0 ? 'trunk unchanged since base' : `trunk moved ${behind} since base`),
  )
  json.workspace = {
    task: view.workspace.task,
    unsynced: facts.unsynced,
    aheadOfBase: facts.aheadOfBase,
    behindTrunk: behind,
  }
}

type RepoRefs = Awaited<ReturnType<ReturnType<typeof repoApi>['getRefs']>>

function defaultBranchOf(refs: RepoRefs | null | undefined): string | null {
  const head = refs?.head
  return head?.startsWith('refs/heads/') ? head.slice('refs/heads/'.length) : null
}

/**
 * The default branch, then the current branch's sync position (only off a
 * workspace branch). The default branch is reported on every checkout,
 * workspace ones included — that is exactly where "what does `workspace
 * land` merge into?" is the question. Absent, rather than null, when the
 * refs read failed or the source is external: unknown is not "there is no
 * default".
 */
function reportTrunk(
  report: StatusReport,
  cloud: CloudContext,
  source: SourceOwnership,
  result: RemoteResult<RepoRefs | null>,
): void {
  const defaultBranch = result.ok ? defaultBranchOf(result.value) : null
  if (!source.external && defaultBranch) report.json.defaultBranch = defaultBranch
  if (report.facts.workspaceId || !cloud.branch) return
  reportBranchSync(report, { ...cloud, branch: cloud.branch }, source, { result, defaultBranch })
}

/**
 * Labeled "Trunk" ONLY when the branch IS the default branch — calling a
 * feature branch's sync state "Trunk in_sync" misreads as "local trunk
 * matches cloud trunk". With the default branch unknown (GitHub-owned
 * source, refs unfetched, or a repo with no HEAD yet) `isTrunk` is null and
 * the label stays 'Trunk' — asserted true/false only where it is derivable.
 */
function reportBranchSync(
  report: StatusReport,
  { appDir, branch }: CloudContext & { branch: string },
  source: SourceOwnership,
  { result, defaultBranch }: { result: RemoteResult<RepoRefs | null>; defaultBranch: string | null },
): void {
  const isTrunk = defaultBranch === null ? null : branch === defaultBranch
  const label = isTrunk === false ? 'Branch sync' : 'Trunk'
  if (source.external) {
    report.row(label, `${branch} is owned through normal Git/GitHub${source.github ? '' : ' (inferred from this checkout)'}`)
    report.json.trunk = {
      state: 'external',
      provider: 'github',
      branch,
      isTrunk,
      ...(source.github ? {} : { inferred: true }),
    }
    return
  }
  // NAME the trunk when this checkout is not on it; the rows below only
  // describe `branch`.
  if (isTrunk === false && defaultBranch) report.row('Trunk', `${defaultBranch} (this checkout is on ${branch})`)
  if (!result.ok) {
    report.remoteFailure(label, 'trunk', result.error)
    return
  }
  const remoteOid = result.value?.refs.find((r) => `refs/heads/${branch}` === r.name)?.oid ?? null
  const localOid = resolveCommit(appDir, `refs/heads/${branch}`)
  const state = trunkState(appDir, localOid, remoteOid)
  report.facts.trunkState = state
  report.row(label, branchSyncText(branch, state, localOid, remoteOid))
  report.json.trunk = { state, localOid, remoteOid, branch, isTrunk }
}

function branchSyncText(branch: string, state: TrunkState, localOid: string | null, remoteOid: string | null): string {
  if (remoteOid === null) return `cloud repo has no ${branch} yet`
  if (state === 'in_sync') return `${branch} in sync with the cloud repo (${remoteOid.slice(0, 10)})`
  return `${branch} ${state.replace('_', ' ')} relative to the cloud repo (local ${localOid?.slice(0, 10) ?? 'none'}, cloud ${remoteOid.slice(0, 10)})`
}

/** How the local branch tip relates to the cloud's; `differs` when the cloud tip isn't known locally. */
function trunkState(appDir: string, localOid: string | null, remoteOid: string | null): TrunkState {
  if (remoteOid === null && localOid === null) return 'unknown'
  if (remoteOid === localOid) return 'in_sync'
  if (!remoteOid || !localOid || resolveCommit(appDir, remoteOid) === null) return 'differs'
  if (isAncestor(appDir, remoteOid, localOid)) return 'local_ahead'
  if (isAncestor(appDir, localOid, remoteOid)) return 'local_behind'
  return 'diverged'
}

function reportLive(
  report: StatusReport,
  userId: string | null,
  rel: RemoteRelease | null,
  entry: AppListEntry | undefined,
): void {
  if (rel === null) {
    report.row('Live', 'never deployed')
    report.json.live = null
    return
  }
  const byYou = userId !== null && rel.actor === userId
  const release =
    `release #${rel.seq} (${rel.kind} of ${releaseSourceLabel(rel)}, ` +
    `${timeAgo(rel.createdAt)}${byYou ? ', by you' : ''})`
  const details = {
    seq: rel.seq,
    kind: rel.kind,
    commitOid: rel.commitOid,
    createdAt: rel.createdAt,
    byYou,
    source: rel.source,
    sourceRevision: rel.sourceRevision,
    // The human line can say "dirty worktree"; the machine mirror must be
    // able to say the same.
    sourceDirty: rel.sourceDirty ?? null,
  }
  // The listing answered, but not about this app. An admin acting on someone
  // else's app sees exactly this, and it is NOT evidence the app is down — so
  // report the release and say liveness is unknown rather than inventing
  // "unregistered".
  if (!entry) {
    report.row('Live', `${release} · serving state not visible from your account`)
    report.json.live = { ...details, serving: null, url: null }
    return
  }
  // A paused app's URL answers with the paused page, not the app.
  if (entry.pauseState) {
    report.row('Live', `not serving — ${entry.pauseState}, last ${release}`)
    report.json.live = { ...details, serving: false, url: null, pauseState: entry.pauseState }
    return
  }
  const url = liveAppUrl(entry)
  report.row('Live', url ? `${release} · ${url}` : `not serving — ${entry.status}, last ${release}`)
  report.json.live = { ...details, serving: url !== null, url }
}
