/**
 * `deepspace pull` — bring cloud-repo history into the local git repo.
 *
 * A real `git fetch` moves what's missing into `.git/objects` and updates
 * the environment-private remote-tracking ref; then integrate
 * conservatively: fast-forward when that's all it takes, otherwise leave the
 * merge to the caller (`git merge refs/remotes/<source>/<branch>` — the objects
 * are already local, so that merge needs no network). Never touches a dirty
 * worktree.
 */

import * as p from '@clack/prompts'
import { realpathSync } from 'node:fs'
import { ensureToken } from '../auth'
import { findAppDir } from '../lib/app-context'
import { noWranglerConfigMessage } from '../lib/wrangler-env'
import { resolveAppTarget, assertAppTargetResolvable, parseWranglerEnvArg } from '../lib/app-target'
import {
  assertNoOperationInProgress,
  assertSyncableRepo,
  checkoutHead,
  currentBranch,
  fastForwardCurrentBranch,
  isAncestor,
  isWorkTreeClean,
  listWorktrees,
  resolveCommit,
  updateRef,
  isPlausibleBranchName,
} from '../lib/git/repository'
import { workspaceIdFromBranch } from '../lib/workspace-id'
import { shQuote } from '../lib/cli-format'
import {
  deployBaseUrl,
  ensureSpaceRemote,
  runGitRemote,
  SPACE_REMOTE,
  spaceTrackingRef,
} from '../lib/vc-remote'
import { repoApi } from '../lib/repo-api'
import { createSpinner, type Spinner } from '../lib/spinner'
import { defineDeepspaceCommand, Refusal } from '../lib/command'
import type { CliAction } from '../lib/output'

type Integration =
  | 'up_to_date'
  | 'local_ahead'
  | 'fast_forwarded'
  | 'branch_created'
  | 'fetched_only_diverged'
  | 'fetched_only_dirty'
  | 'fetched_only_unborn'
  | 'fetched_only_worktree'

function targetedVcAction(
  command: 'push' | 'pull',
  cwd: string,
  appId: string,
  branch: string,
): CliAction {
  return {
    cwd,
    argv: ['deepspace', command, '--app', appId, '--branch', branch],
  }
}

function targetedVcCommand(command: 'push' | 'pull', appId: string, branch: string): string {
  return `deepspace ${command} --app ${shQuote(appId)} --branch ${shQuote(branch)}`
}

/** A `ws/<id>` branch is a workspace line, not an ordinary branch: trunk does
 *  not fast-forward into it — it integrates by MERGE, and the two lines stay
 *  distinct until `workspace land`. A plain pull would either bypass that model
 *  or fail confusingly, so refuse with the exact manual merge. Null on any
 *  ordinary branch (no behavior change). Pure + exported for tests. */
export function workspaceBranchPullRefusal(
  branch: string | null,
  trunkBranch: string | null,
): { code: 'workspace_branch'; trunk: string; error: string } | null {
  const id = workspaceIdFromBranch(branch)
  if (!id) return null
  const trunk = trunkBranch || 'main'
  // Git allows branch names with shell metacharacters ($(), ;, &, spaces); quote
  // the interpolated ref so an agent copy-pasting this "run this" line can't
  // shell-expand a collaborator-controlled name. Never a machine contract.
  const merge = `git merge ${spaceTrackingRef(shQuote(trunk))}`
  return {
    code: 'workspace_branch',
    trunk,
    error:
      `"${branch}" is a workspace branch (${id}). Trunk integrates into a workspace by MERGE, not ` +
      `fast-forward — the two lines stay distinct until \`deepspace workspace land\`. Bring trunk in ` +
      `with \`${merge}\` after it is fetched (then resolve/commit), or land the workspace when it's ready.`,
  }
}

/** The path of ANOTHER worktree (not `selfPath`) that has `branch` checked out,
 *  or null. Pull must not move a branch ref while a linked worktree holds it:
 *  that worktree's HEAD would advance while its index and files stay at the old
 *  commit, fabricating deletions/modifications. Pure + exported for tests. */
export function worktreeHoldingBranch(
  worktrees: { path: string; branch: string | null }[],
  branch: string,
  selfPath: string,
): string | null {
  const real = (pth: string): string => {
    try {
      return realpathSync(pth)
    } catch {
      return pth
    }
  }
  const self = real(selfPath)
  for (const w of worktrees) {
    if (w.branch === branch && real(w.path) !== self) return w.path
  }
  return null
}

/**
 * The next-step advice for a diverged pull. `git merge` always merges INTO
 * the checked-out branch. When the selected branch is checked out in ANY
 * worktree, merge there; only an unowned branch needs a checkout first. Pure +
 * exported for tests.
 */
export function divergedMergeAdvice(branch: string, hasSelectedCheckout: boolean): string {
  // Shell-quote the interpolated branch — Git permits $(), ;, &, and spaces in
  // branch names, so an unquoted "run this" line could mis-parse or expand a
  // collaborator-controlled name. Human rendering only, never a machine contract.
  const b = shQuote(branch)
  return hasSelectedCheckout
    ? `git merge ${spaceTrackingRef(b)}`
    : `git checkout ${b} && git merge ${spaceTrackingRef(b)}`
}

export default defineDeepspaceCommand({
  meta: {
    name: 'pull',
    description:
      "Fetch the app's cloud repo and fast-forward the local branch " +
      '(exit 2 only when one executable local continuation remains)',
  },
  args: {
    branch: {
      type: 'string',
      alias: 'b',
      description: 'Branch to pull (default: the current branch)',
      required: false,
    },
    app: {
      type: 'string',
      alias: 'a',
      description:
        'App id or subdomain name (default: DEEPSPACE_APP_ID from the nearest wrangler.toml)',
      required: false,
    },
    env: {
      type: 'string',
      alias: 'e',
      description:
        "wrangler.toml [env.<name>] block — pulls that environment's app (r1 AX: pull was the one checkout verb without it)",
      required: false,
    },
  },
  async run({ args }) {
    const branchArg = args.branch === undefined ? undefined : String(args.branch)
    const appDir = findAppDir()
    if (!appDir) throw new Refusal(noWranglerConfigMessage(process.cwd()), 'not_in_app_repo')
    const branch = pullBranch(appDir, branchArg)
    const spinner = createSpinner({ quiet: Boolean(args.json) })
    spinner.start(`Preparing to pull ${branch}…`)
    const { token, appId } = await resolvePullApp({ app: args.app, env: args.env })
    const pull: PullContext = { appDir, appId, token, branch, refName: `refs/heads/${branch}`, spinner }

    // JSON refs first: "no repo" and "no such branch" get actionable messages
    // instead of git's couldn't-find-remote-ref stderr — and a GitHub-source
    // app is refused by the SERVER at this read (`source_managed_by_github`,
    // one registry field check in repoAccess) BEFORE the `space` remote is
    // written into the user's .git/config. Read-only verbs must not leave a
    // push-capable remote behind on a refusal. Source latches permanently at
    // the app's first release, so an unclaimed app here has no history yet
    // and falls to `no_cloud_repo`.
    spinner.message(`Checking the cloud ${branch} ref…`)
    const remote = await repoApi(deployBaseUrl(), token, appId).getRefs()
    if (!remote || remote.refs.length === 0) throw noCloudHistory(pull)
    // The token goes in: a diverged pull hands back `git merge
    // refs/remotes/space/<branch>`, which writes a commit — and a fresh clone
    // with no global git identity dies on `unable to auto-detect email
    // address`. `ensureSpaceRemote` is the identity seam. After the empty-repo
    // decision above: a refusal must not mutate the checkout it refuses.
    ensureSpaceRemote(appDir, appId, undefined, token)

    // A workspace branch can't be pulled like an ordinary branch — refuse
    // BEFORE the branch-existence check (its visible ref usually doesn't even
    // exist on the cloud repo). Exit 2 with the one manual merge to run instead.
    const trunkBranch = remote.head?.startsWith('refs/heads/') ? remote.head.slice('refs/heads/'.length) : null
    const wsRefusal = workspaceBranchPullRefusal(branch, trunkBranch)
    if (wsRefusal) throw workspaceBranchRefusal(pull, wsRefusal)
    if (!remote.refs.some((r) => r.name === pull.refName)) throw branchNotFound(pull, remote.refs)

    const remoteOid = fetchBranch(pull)
    // Resolve the owner immediately after fetch, before BOTH fast-forward and
    // divergence handling, so the action reflects the live worktree layout.
    const checkout = selectedBranchCheckout(pull)
    const integration = integrate(pull, remoteOid, checkout)
    const outcome = describeIntegration(pull, integration, { remoteOid, checkout })
    spinner.stop(outcome.code ? `Fetched ${SPACE_REMOTE}/${branch}.` : outcome.line)
    // Completeness: appId and the fetched remote oid are --json facts the
    // summary line doesn't always carry — say them in the text too.
    if (!args.json) p.log.info(`App: ${appId} · ${SPACE_REMOTE}/${branch} at ${remoteOid.slice(0, 10)}`)
    if (outcome.code) {
      // Every blocked integration is ok:false. Only one with an executable
      // continuation adds actionRequired and exits 2; judgment states exit 1.
      // Dirty or unavailable checkout states require judgment and remain
      // ordinary, actionless refusals even though the fetch itself succeeded.
      throw new Refusal(outcome.line, outcome.code, {
        actionRequired: outcome.recoveryAction !== undefined,
        action: outcome.recoveryAction,
        extra: {
          status: integration,
          ...(checkout.path ? { worktreePath: checkout.path } : {}),
          appId,
          branch,
          remoteOid,
        },
      })
    }
    return { data: { status: integration, appId, branch, remoteOid }, action: outcome.successAction }
  },
})

/** One pull: the checkout, the app and the branch being pulled. */
interface PullContext {
  appDir: string
  appId: string
  token: string
  branch: string
  refName: string
  spinner: Spinner
}

/**
 * An explicitly-blank --branch must not silently fall back to the current
 * branch (an unset `--branch "$VAR"` would pull the wrong ref). The argument
 * is validated before repository state so a shallow checkout cannot mask this
 * pre-repository input error.
 */
function pullBranch(appDir: string, branchArg: string | undefined): string {
  if (branchArg !== undefined) {
    const b = branchArg.trim()
    if (!b) throw new Refusal('--branch was given an empty branch name.', 'invalid_branch')
    if (!isPlausibleBranchName(b)) throw new Refusal(`--branch "${b}" is not a valid git branch name.`, 'invalid_branch')
  }
  assertSyncableRepo(appDir)
  assertNoOperationInProgress(appDir)
  const branch = branchArg?.trim() || currentBranch(appDir)
  if (!branch) throw new Refusal('HEAD is detached — pass --branch <name> to choose what to pull.', 'detached_head')
  return branch
}

/**
 * Blank --app / missing app context is a client-side error — reject it
 * BEFORE the token read so it never surfaces as not_authenticated.
 */
async function resolvePullApp(args: { app?: unknown; env?: unknown }): Promise<{ token: string; appId: string }> {
  const appArg = typeof args.app === 'string' ? args.app : undefined
  const { wranglerEnv, error: envError } = parseWranglerEnvArg(typeof args.env === 'string' ? args.env : undefined)
  if (envError) throw new Refusal(envError, 'invalid_env')
  assertAppTargetResolvable(appArg, { wranglerEnv })
  const token = await ensureToken()
  const appId = await resolveAppTarget(deployBaseUrl(), token, appArg, { wranglerEnv })
  return { token, appId }
}

/**
 * One code for both empty shapes (absent repo, zero refs), matching `clone`
 * — the same state once read as `no_cloud_repo` from clone and
 * `branch_not_found` from pull. Refusing here mutates nothing.
 */
function noCloudHistory({ appDir, appId, branch, spinner }: PullContext): Refusal {
  spinner.stop('No cloud repo history yet.')
  return new Refusal(
    `This app has no cloud repo history yet — run \`${targetedVcCommand('push', appId, branch)}\` from the repo that has the history.`,
    'no_cloud_repo',
    { action: targetedVcAction('push', appDir, appId, branch) },
  )
}

function branchNotFound({ branch, spinner }: PullContext, refs: Array<{ name: string }>): Refusal {
  spinner.stop('Branch not found.')
  const branches = refs.filter((r) => r.name.startsWith('refs/heads/')).map((r) => r.name.slice('refs/heads/'.length))
  return new Refusal(
    `The cloud repo has no branch "${branch}".` +
      (branches.length ? ` Available: ${branches.join(', ')}.` : ' It is empty — push first.'),
    'branch_not_found',
  )
}

/** Where the branch is checked out: here, in another worktree, or nowhere. */
interface BranchCheckout {
  onCurrent: boolean
  path: string | null
}

function selectedBranchCheckout({ appDir, branch }: PullContext): BranchCheckout {
  const onCurrent = currentBranch(appDir) === branch
  return { onCurrent, path: onCurrent ? appDir : worktreeHoldingBranch(listWorktrees(appDir), branch, appDir) }
}

/** Fetch trunk and refuse with the one step that integrates it into this workspace branch. */
function workspaceBranchRefusal(
  pull: PullContext,
  wsRefusal: NonNullable<ReturnType<typeof workspaceBranchPullRefusal>>,
): Refusal {
  const { appDir, appId, token, branch, spinner } = pull
  const trunkTrackingRef = spaceTrackingRef(wsRefusal.trunk)
  runGitRemote(appDir, token, ['fetch', '--quiet', SPACE_REMOTE, `+refs/heads/${wsRefusal.trunk}:${trunkTrackingRef}`])
  spinner.stop('Workspace branch.')
  const { path: branchWorktreePath } = selectedBranchCheckout(pull)
  const workspaceId = workspaceIdFromBranch(branch)
  if (!workspaceId) throw new Error(`Workspace branch did not contain an id: ${branch}`)
  const pullCommand = targetedVcCommand('pull', appId, branch)
  const localBranchExists = resolveCommit(appDir, pull.refName) !== null
  const selectedCheckoutClean = branchWorktreePath !== null && isWorkTreeClean(branchWorktreePath)
  const canCheckoutHere = branchWorktreePath === null && localBranchExists && isWorkTreeClean(appDir)
  let step: string
  let action: CliAction | undefined
  if (branchWorktreePath && selectedCheckoutClean) {
    step = `Merge the fetched trunk in the checkout that owns ${branch} (${branchWorktreePath}).`
    action = { cwd: branchWorktreePath, argv: ['git', 'merge', trunkTrackingRef] }
  } else if (branchWorktreePath) {
    step = `The checkout that owns ${branch} (${branchWorktreePath}) is dirty. Commit or stash there, then rerun \`${pullCommand}\` from that checkout.`
  } else if (canCheckoutHere) {
    step = `The branch is not checked out. Check it out here, then rerun \`${pullCommand}\` to receive the merge step.`
    action = { cwd: appDir, argv: ['git', 'checkout', branch] }
  } else if (localBranchExists) {
    step = `The branch is not checked out and this checkout is dirty. Commit or stash first (or use a clean worktree), check out ${shQuote(branch)}, then rerun \`${pullCommand}\`.`
  } else {
    step = `This clone has not attached the workspace. Attach ${workspaceId}, then rerun \`${pullCommand}\` from its checkout.`
    action = { cwd: appDir, argv: ['deepspace', 'workspace', 'attach', workspaceId, '--app', appId] }
  }
  return new Refusal(`${wsRefusal.error} ${step}`, wsRefusal.code, {
    actionRequired: action !== undefined,
    action,
    extra: { appId, branch, ...(branchWorktreePath ? { worktreePath: branchWorktreePath } : {}) },
  })
}

/**
 * Real git does the transfer; `+` force-updates the tracking ref (a
 * remote-tracking ref always mirrors the remote, rewrites included).
 */
function fetchBranch({ appDir, token, branch, refName, spinner }: PullContext): string {
  spinner.message(`Fetching ${branch} from the cloud repo…`)
  const trackingRef = spaceTrackingRef(branch)
  runGitRemote(appDir, token, ['fetch', '--quiet', SPACE_REMOTE, `+${refName}:${trackingRef}`])
  const remoteOid = resolveCommit(appDir, trackingRef)
  if (remoteOid) return remoteOid
  spinner.stop('Fetch failed.')
  throw new Refusal(
    `Fetched, but ${trackingRef} did not materialize — retry; if it persists, report it with \`deepspace feedback\`.`,
    'fetch_incomplete',
  )
}

/** Integrate — conservatively. Only safe moves are made; anything else is reported. */
function integrate({ appDir, refName }: PullContext, remoteOid: string, checkout: BranchCheckout): Integration {
  const localOid = resolveCommit(appDir, refName)
  if (localOid === remoteOid) return 'up_to_date'
  if (localOid === null) {
    // The branch doesn't exist locally yet. Creating the ref is always safe;
    // materializing the worktree only is when nothing can collide.
    updateRef(appDir, refName, remoteOid)
    if (!checkout.onCurrent) return 'branch_created'
    if (!isWorkTreeClean(appDir)) return 'fetched_only_unborn'
    checkoutHead(appDir)
    return 'branch_created'
  }
  if (isAncestor(appDir, localOid, remoteOid)) return fastForward(appDir, { refName, remoteOid, checkout })
  // Local already CONTAINS the cloud tip — ordinary unpushed work, not a
  // divergence. There is nothing to integrate, so the fetch succeeded and the
  // next step is `push` (`status` classifies it the same way).
  if (isAncestor(appDir, remoteOid, localOid)) return 'local_ahead'
  return 'fetched_only_diverged'
}

function fastForward(
  appDir: string,
  { refName, remoteOid, checkout }: { refName: string; remoteOid: string; checkout: BranchCheckout },
): Integration {
  if (checkout.onCurrent) {
    if (!isWorkTreeClean(appDir)) return 'fetched_only_dirty'
    fastForwardCurrentBranch(appDir, remoteOid)
    return 'fast_forwarded'
  }
  // Fast-forwarding a NON-current branch writes its ref directly — but if
  // another linked worktree has it checked out, moving the ref desyncs that
  // worktree (its HEAD advances while its index/files stay put, fabricating
  // deletions). Leave the ref alone and send the agent to pull from there.
  if (checkout.path) return 'fetched_only_worktree'
  updateRef(appDir, refName, remoteOid)
  return 'fast_forwarded'
}

/** What one integration says, and the refusal code and action it carries when it stopped short. */
interface IntegrationOutcome {
  line: string
  code?: string
  recoveryAction?: CliAction
  successAction?: CliAction
}

/**
 * Rendered once, exhaustively: summary, refusal code and structured action
 * belong to the same outcome so they cannot drift.
 */
function describeIntegration(
  pull: PullContext,
  integration: Integration,
  fetched: { remoteOid: string; checkout: BranchCheckout },
): IntegrationOutcome {
  const { appDir, appId, branch } = pull
  const { remoteOid } = fetched
  const qBranch = shQuote(branch)
  switch (integration) {
    case 'up_to_date':
      return { line: `${branch} is already up to date.` }
    case 'local_ahead':
      // Success, not a refusal: nothing to receive. Exit 0 may still carry the
      // one deterministic continuation.
      return {
        line:
          `${branch} already contains ${SPACE_REMOTE}/${branch} at ${remoteOid.slice(0, 10)} — ` +
          `nothing to pull. Local work is not on the cloud repo yet: run \`${targetedVcCommand('push', appId, branch)}\`.`,
        successAction: targetedVcAction('push', appDir, appId, branch),
      }
    case 'fast_forwarded':
      return { line: `Fast-forwarded ${branch} to ${remoteOid.slice(0, 10)}.` }
    case 'branch_created':
      return { line: `Created ${branch} at ${remoteOid.slice(0, 10)}.` }
    case 'fetched_only_diverged':
      return divergedOutcome(pull, fetched.checkout)
    case 'fetched_only_dirty':
      // A commit diverges the branch, while a stash preserves fast-forward.
      return {
        code: 'dirty_worktree',
        line:
          `Fetched ${SPACE_REMOTE}/${branch}, but the worktree is dirty. Either stash → \`git merge --ff-only ${spaceTrackingRef(qBranch)}\` → ` +
          `\`git stash pop\`, or commit first → \`git merge ${spaceTrackingRef(qBranch)}\` (or \`git rebase\`).`,
      }
    case 'fetched_only_unborn':
      // The branch was CREATED at the remote tip before this prints, so the
      // files read as "dirty" only because the index has not adopted it —
      // committing everything first would author a redundant
      // duplicate-content commit on top. `reset --mixed` adopts the created
      // branch; the caution stays for files that genuinely differ.
      return {
        code: 'dirty_worktree',
        line:
          `Fetched ${SPACE_REMOTE}/${branch} and created ${branch} at the remote tip. The uncommitted ` +
          `files here are likely the SAME content — run \`git reset --mixed ${branch}\` and check ` +
          `\`git status\`; commit or stash only what still shows as changed. Do not blindly commit ` +
          `everything first (that authors a redundant duplicate commit), and do not run reset --hard ` +
          `until \`git status\` confirms nothing worth keeping remains.`,
      }
    case 'fetched_only_worktree':
      return worktreeOutcome(pull, fetched.checkout)
    default: {
      const exhaustive: never = integration
      throw new Error(`Unhandled pull integration: ${exhaustive}`)
    }
  }
}

function divergedOutcome(pull: PullContext, { path }: BranchCheckout): IntegrationOutcome {
  const { appDir, appId, branch } = pull
  const pullCommand = targetedVcCommand('pull', appId, branch)
  const fetched = `Fetched ${SPACE_REMOTE}/${branch}. ${branch} and the cloud repo diverged`
  if (path && isWorkTreeClean(path)) {
    return {
      code: 'diverged',
      line:
        `${fetched} — run \`${divergedMergeAdvice(branch, true)}\` in ${path} (no network needed), then ` +
        `\`${targetedVcCommand('push', appId, branch)}\`.`,
      recoveryAction: { cwd: path, argv: ['git', 'merge', spaceTrackingRef(branch)] },
    }
  }
  if (path) {
    return {
      code: 'diverged',
      line: `${fetched}, but its checkout (${path}) is dirty. Commit or stash there, then rerun \`${pullCommand}\` from that checkout.`,
    }
  }
  if (isWorkTreeClean(appDir)) {
    return {
      code: 'diverged',
      line: `${fetched}, but ${branch} is not checked out. Check it out here, then rerun \`${pullCommand}\` to receive the merge step.`,
      recoveryAction: { cwd: appDir, argv: ['git', 'checkout', branch] },
    }
  }
  return {
    code: 'diverged',
    line:
      `${fetched}, but ${branch} is not checked out and this checkout is dirty. Commit or stash first (or use a clean ` +
      `worktree), check out ${shQuote(branch)}, then rerun \`${pullCommand}\`.`,
  }
}

function worktreeOutcome({ appId, branch }: PullContext, { path }: BranchCheckout): IntegrationOutcome {
  const pullCommand = targetedVcCommand('pull', appId, branch)
  if (path && isWorkTreeClean(path)) {
    return {
      code: 'branch_in_worktree',
      line:
        `Fetched ${SPACE_REMOTE}/${branch}, but ${branch} is checked out in another worktree ` +
        `(${path}) — its ref was left untouched to keep that worktree in sync. Run \`${pullCommand}\` from there.`,
      recoveryAction: targetedVcAction('pull', path, appId, branch),
    }
  }
  return {
    code: 'branch_in_worktree',
    line:
      `Fetched ${SPACE_REMOTE}/${branch}, but its checkout (${path ?? 'a linked worktree'}) is dirty, so the ref and worktree were ` +
      `left untouched. Commit or stash there, then run \`${pullCommand}\` from that checkout.`,
  }
}
