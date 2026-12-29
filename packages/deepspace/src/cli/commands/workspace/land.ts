import * as p from '@clack/prompts'
import { errorCode } from '../../lib/cli-errors'
import { defineDeepspaceCommand, Refusal } from '../../lib/command'
import { executableAction, type CliAction } from '../../lib/output'
import { runGit } from '../../lib/git/process'
import {
  isAncestor,
  isPlausibleBranchName,
  isWorkTreeClean,
  listWorktrees,
  resolveCommit,
} from '../../lib/git/repository'
import { committedSecretRefusal, unmergedIndexRefusal } from '../../lib/git/safety'
import {
  classifyRejection,
  parseRefusalCode,
  pushFailureMessage,
  pushToSpace,
} from '../../lib/vc-push'
import {
  ensureSpaceRemote,
  runGitRemote,
  spaceTrackingRef,
} from '../../lib/vc-remote'
import { resolveValidationCommand, runValidationCommand } from '../../lib/validation'
import { createSpinner, type Spinner } from '../../lib/spinner'
import { humanCommand } from '../../lib/cli-format'
import {
  cleanupIncompleteRefusal,
  cleanupJson,
  cleanupWorkspaceLocal,
  inOwnLinkedWorktree,
  reportCleanupHuman,
} from './local'
import {
  APP_ARG,
  assertCheckoutUnlessFinished,
  assertExplicitWorkspaceId,
  dropWorkspaceAction,
  inferWorkspaceId,
  pushWorkspaceRef,
  resolveTarget,
  workspaceNotActiveRefusal,
  type Target,
} from './runtime'

export function hasLeftoverConflictMarkers(diffCheckOutput: string): boolean {
  return /leftover conflict marker/.test(diffCheckOutput)
}

/** The files `git diff --check` flagged, so the refusal can name them. */
export function conflictMarkerFiles(diffCheckOutput: string): string[] {
  const files = new Set<string>()
  for (const line of diffCheckOutput.split('\n')) {
    const match = /^(.+?):\d+: leftover conflict marker/.exec(line)
    if (match) files.add(match[1])
  }
  return [...files]
}

/**
 * The runnable twin of the "catch up" line — the interpreter/entry is pinned
 * HERE (executableAction), because the caller builds it before cleanup, which
 * can delete the npx-installed entry this process is running from; resolving
 * at print time in the shared output runtime is too late.
 */
export function staleTrunkPullAction(
  trunkCheckoutDir: string,
  intoBranch: string,
  appArg?: string,
): CliAction {
  return executableAction({
    cwd: trunkCheckoutDir,
    argv: [
      'deepspace',
      'pull',
      '-b',
      intoBranch,
      // The trunk checkout is a DIFFERENT directory; carry `-a` when the
      // caller named an app, or the action could resolve a different one
      // from that cwd.
      ...(appArg && appArg.trim() ? ['-a', appArg.trim()] : []),
    ],
  })
}

/**
 * The checkout holding `intoBranch` when a land just moved that branch past
 * it, or null — the one fact behind land's "catch up" line and its `deepspace
 * pull` action.
 *
 * Names the worktree actually ON the branch, not the primary checkout:
 * `deepspace pull` refuses inside a workspace worktree (it is on a `ws/*`
 * branch), so pointing there would prescribe a command that cannot run.
 *
 * Strictly BEHIND only — pull fast-forwards, so an AHEAD or DIVERGED local
 * trunk is a different conversation and gets no action rather than one that
 * would be refused.
 */
export function staleTrunkCheckout(
  appDir: string,
  intoBranch: string,
  landedOid: string,
): string | null {
  // `listWorktrees` already drops entries whose directory is gone, so `dir` is
  // a cwd git calls can run in.
  const dir = listWorktrees(appDir).find((worktree) => worktree.branch === intoBranch)?.path ?? null
  if (dir === null) return null
  const localTip = resolveCommit(dir, `refs/heads/${intoBranch}`)
  if (localTip === null || localTip === landedOid) return null
  return isAncestor(dir, localTip, landedOid) ? dir : null
}

export interface LandArgs {
  workspace?: string
  into?: string
  validate?: boolean
  'keep-worktree'?: boolean
}

/** Rebuild land argv so every resumable refusal preserves the caller's safety flags. */
export function landResumeArgv(args: LandArgs): string[] {
  const argv = ['deepspace', 'workspace', 'land']
  const workspace = args.workspace?.trim()
  if (workspace) argv.push('-w', workspace)
  const into = args.into?.trim()
  if (into) argv.push('--into', into)
  if (args.validate) argv.push('--validate')
  if (args['keep-worktree']) argv.push('--keep-worktree')
  return argv
}

export const landWorkspaceCommand = defineDeepspaceCommand({
  meta: { name: 'land', description: 'Merge this workspace into trunk (both sides retained)' },
  args: {
    into: {
      type: 'string',
      description: 'Target branch (default: the cloud repo default branch)',
      required: false,
    },
    workspace: {
      type: 'string',
      alias: 'w',
      description: 'Workspace id (default: inferred from the ws/<id> branch)',
      required: false,
    },
    'keep-worktree': {
      type: 'boolean',
      description: 'Keep the local worktree and branch after landing',
      default: false,
    },
    validate: {
      type: 'boolean',
      description:
        'Run the project validation on the merged tree before publishing trunk (exit 2 on failure)',
      default: false,
    },
    app: APP_ARG,
  },
  async run({ args }) {
    const options = landOptions(args)
    assertExplicitWorkspaceId(options.workspace)
    const spinner = createSpinner({ quiet: Boolean(args.json) })
    spinner.start('Preparing workspace land…')
    const land = landContext(await resolveTarget(options.app), options, spinner)
    const { appDir, id } = land
    await assertCheckoutUnlessFinished(land, id, land.recoveryAction.argv, () => spinner.stop('Workspace finished.'))
    const headBefore = resolveCommit(appDir, 'HEAD')
    if (!headBefore) {
      throw new Refusal('The workspace has no commits — nothing to land.', 'no_commits')
    }
    refuseUncommittedLand(land)

    spinner.message(`Landing ${id}…`)
    const { view, intoBranch } = await publishWorkspaceLine(land, headBefore)
    const intoRef = `refs/heads/${intoBranch}`
    const remoteRef = spaceTrackingRef(intoBranch, land.remote)
    runGitRemote(appDir, land.token, ['fetch', '--quiet', land.remote, `+${intoRef}:${remoteRef}`], {
      allowFail: true,
    })
    const remoteTip = resolveCommit(appDir, remoteRef)
    const trunk: Trunk = { branch: intoBranch, ref: intoRef, workspaceRef: view.workspace.ref }
    if (remoteTip && !isAncestor(appDir, remoteTip, 'HEAD')) mergeTrunk(land, trunk, remoteRef)
    refuseConflictMarkers(land, trunk)

    const landedOid = resolveCommit(appDir, 'HEAD')!
    const validation = options.validate ? validateMergedTree(land, trunk, landedOid) : null
    pushToTrunk(land, trunk, remoteTip, landedOid)
    await recordLand(land, trunk, landedOid)
    spinner.stop(`Landed ${id} into ${intoBranch} at ${landedOid.slice(0, 10)}.`)
    return finishLand(land, options, { intoBranch, landedOid, validation })
  },
})

interface LandOptions extends LandArgs {
  app: string | undefined
  json: boolean
}

function landOptions(args: Record<string, unknown>): LandOptions {
  if (args.into !== undefined) {
    const branch = String(args.into).trim()
    if (!branch) throw new Refusal('--into was given an empty branch name.', 'invalid_branch')
    if (!isPlausibleBranchName(branch)) {
      throw new Refusal(`--into "${branch}" is not a valid git branch name.`, 'invalid_branch')
    }
  }
  return {
    into: typeof args.into === 'string' ? args.into : undefined,
    workspace: typeof args.workspace === 'string' ? args.workspace : undefined,
    validate: Boolean(args.validate),
    'keep-worktree': Boolean(args['keep-worktree']),
    app: typeof args.app === 'string' ? args.app : undefined,
    json: Boolean(args.json),
  }
}

/** One land in progress: the target, the workspace, and how every refusal resumes. */
interface LandContext extends Target {
  id: string
  /** `--into`, trimmed; else the cloud repo's default branch. */
  into: string | undefined
  spinner: Spinner
  /** The command that resumes this land with the caller's flags, as text. */
  resumeNext: string
  /** The same command as the action a resumable refusal ships. */
  recoveryAction: CliAction
  /** Cleanup for a checkout whose workspace has already finished. */
  dropAction: CliAction
}

function landContext(target: Target, options: LandOptions, spinner: Spinner): LandContext {
  const id = inferWorkspaceId(target.appDir, options.workspace)
  const resumeArgv = [...landResumeArgv({ ...options, workspace: id }), '--app', target.appId]
  return {
    ...target,
    id,
    into: options.into?.trim() || undefined,
    spinner,
    resumeNext: humanCommand(resumeArgv),
    recoveryAction: { cwd: target.appDir, argv: resumeArgv },
    dropAction: dropWorkspaceAction(target, id),
  }
}

/** The trunk a land merges into, and the workspace line it keeps intact. */
interface Trunk {
  branch: string
  ref: string
  workspaceRef: string
}

function refuseUncommittedLand({ appDir, id, resumeNext }: LandContext): void {
  if (isWorkTreeClean(appDir)) return
  // An UNRESOLVED merge is a dirty tree, but "commit them" would commit the
  // conflict markers and land them (sync's merge_conflict action led here,
  // and this refusal's advice would have published `<<<<<<<`). Same
  // merge-aware seam deploy uses.
  const conflicted = unmergedIndexRefusal(appDir, {
    ours: 'The merge the last workspace sync started',
    resume: resumeNext,
  })
  if (conflicted) {
    throw new Refusal(conflicted.message, conflicted.code, {
      extra: { workspaceId: id, conflict: true, operation: conflicted.operation },
    })
  }
  throw new Refusal(
    `The worktree has uncommitted changes, and landing publishes committed HEAD only. Commit them to this workspace branch, then re-run \`${resumeNext}\`.`,
    'dirty_worktree',
    { extra: { workspaceId: id } },
  )
}

/**
 * Refuse a finished workspace, publish the workspace line (unless this is a
 * conflict retry), and name the branch it lands into: `--into`, else the
 * cloud repo's default branch.
 */
async function publishWorkspaceLine(land: LandContext, headBefore: string) {
  const { appDir, appId, token, api, id, spinner } = land
  const [{ view }, refs] = await Promise.all([api.getWorkspace(id), api.getRefs()])
  if (view.workspace.status !== 'active') {
    spinner.stop('Workspace finished.')
    throw workspaceNotActiveRefusal(id, view.workspace.status, land.dropAction)
  }
  ensureSpaceRemote(appDir, appId, land.remote, token)
  // A conflict retry keeps the pure workspace line immutable: HEAD's first parent is its tip.
  const isResumedMerge =
    resolveCommit(appDir, 'HEAD^2') !== null &&
    view.tipOid !== null &&
    resolveCommit(appDir, 'HEAD^') === view.tipOid
  if (!isResumedMerge) {
    // `view.tipOid` is what the cloud already holds for this workspace ref:
    // it bounds the secret scan to the commits this publish actually
    // uploads, and it is what lets the refusal tell "strictly behind" from a
    // real divergence. Without it the scan degrades to the tip tree alone.
    pushWorkspaceRef(land, view.workspace.ref, headBefore, view.tipOid)
  }
  const intoBranch = landIntoBranch(land, refs?.head)
  return { view, intoBranch }
}

function landIntoBranch(land: LandContext, head: string | null | undefined): string {
  const intoBranch = land.into ?? (head?.startsWith('refs/heads/') ? head.slice('refs/heads/'.length) : null)
  if (intoBranch) return intoBranch
  land.spinner.stop('No trunk.')
  throw new Refusal(
    `The cloud repo has no default branch yet. From the trunk checkout, run \`deepspace push --app ${land.appId}\`, then land.`,
    'no_default_branch',
  )
}

/** Commits without an identity fall back to the workspace's own, so a fresh clone can still merge. */
function mergeIdentityEnv(appDir: string): Record<string, string> {
  if (runGit(appDir, ['config', 'user.email'], { allowFail: true }).status === 0) return {}
  return {
    GIT_AUTHOR_NAME: 'DeepSpace Workspace',
    GIT_AUTHOR_EMAIL: 'workspace@deep.space',
    GIT_COMMITTER_NAME: 'DeepSpace Workspace',
    GIT_COMMITTER_EMAIL: 'workspace@deep.space',
  }
}

/** Trunk moved past the workspace's base: merge it in locally, refusing on a failure or a conflict. */
function mergeTrunk(land: LandContext, trunk: Trunk, remoteRef: string): void {
  const { appDir, id, spinner, resumeNext } = land
  const merge = runGit(appDir, ['merge', '--no-edit', remoteRef], { allowFail: true, env: mergeIdentityEnv(appDir) })
  if (merge.status === 0) return
  const conflicted = runGit(appDir, ['ls-files', '-u'], { allowFail: true }).stdout.toString('utf-8').trim() !== ''
  if (!conflicted) {
    runGit(appDir, ['merge', '--abort'], { allowFail: true })
    spinner.stop('Merge failed.')
    throw new Refusal(
      `Merging trunk (${trunk.branch}) failed (not a conflict): ${merge.stderr.toString('utf-8').trim() || 'unknown git error'}.`,
      'merge_failed',
    )
  }
  spinner.stop('Merge conflict.')
  throw new Refusal(
    `Merging trunk (${trunk.branch}) hit conflicts. Resolve them, \`git add\` + \`git commit\` (validate the merged tree — a marker-free merge can still be semantically wrong), then re-run \`${resumeNext}\`. Your original line is safe on ${trunk.workspaceRef}.`,
    'merge_conflict',
    { actionRequired: true, action: land.recoveryAction, extra: { workspaceId: id, conflict: true } },
  )
}

function refuseConflictMarkers(land: LandContext, trunk: Trunk): void {
  const { appDir, id } = land
  if (resolveCommit(appDir, 'HEAD^2') === null) return
  const markerOutput = runGit(appDir, ['diff', '--check', 'HEAD^', 'HEAD'], { allowFail: true }).stdout.toString('utf-8')
  if (!hasLeftoverConflictMarkers(markerOutput)) return
  const files = conflictMarkerFiles(markerOutput)
  land.spinner.stop('Conflict markers in merge.')
  throw new Refusal(
    `The merge commit still contains unresolved conflict markers (<<<<<<< / ======= / >>>>>>>)${files.length ? ` in ${files.join(', ')}` : ''}. Fix the marked files, commit the correction, then re-run \`${land.resumeNext}\`. Nothing was pushed to ${trunk.branch}.`,
    'conflict_markers',
    {
      actionRequired: true,
      action: land.recoveryAction,
      extra: { workspaceId: id, conflict: true, ...(files.length ? { files } : {}) },
    },
  )
}

interface ValidationResult {
  passed: boolean
  command: string
  durationMs: number
  outputTail?: string
}

/** `--validate`: the project validation must pass on the merged tree and leave it untouched. */
function validateMergedTree(land: LandContext, trunk: Trunk, landedOid: string): ValidationResult {
  const { appDir, id, spinner, resumeNext } = land
  const command = resolveValidationCommand(appDir)
  if (!command) {
    spinner.stop('No validation command.')
    throw new Refusal(
      'No validation command for --validate. Add a "validate" script to package.json (e.g. "vitest run"), or land without --validate.',
      'no_validate_command',
    )
  }
  spinner.message(`Validating: ${command}`)
  const run = runValidationCommand(appDir, command)
  const headAfter = resolveCommit(appDir, 'HEAD')
  const dirtyAfter = !isWorkTreeClean(appDir)
  const outputTail = run.output.slice(-2000) || run.summary || undefined
  if (!run.passed) {
    spinner.stop('Validation failed.')
    throw new Refusal(
      `Validation FAILED on the merged tree (exit ${run.exitStatus ?? '?'}) — the merge is local and nothing was pushed to ${trunk.branch}. Fix it, commit, then re-run \`${resumeNext}\`. Your original line is safe on ${trunk.workspaceRef}.`,
      'validation_failed',
      { actionRequired: true, action: land.recoveryAction, extra: { workspaceId: id, passed: false, outputTail } },
    )
  }
  if (headAfter !== landedOid || dirtyAfter) {
    spinner.stop('Validation changed the tree.')
    throw new Refusal(
      `Validation modified the working tree or HEAD (a formatter, \`eslint --fix\`, codegen, or a snapshot update). ` +
        `Nothing was pushed to ${trunk.branch}: landing would publish ${landedOid.slice(0, 10)} and exclude those changes. ` +
        `Review and commit them (or revert), then re-run \`${resumeNext}\`. Your original line is safe on ${trunk.workspaceRef}.`,
      'validation_mutated_tree',
      { actionRequired: true, action: land.recoveryAction, extra: { workspaceId: id } },
    )
  }
  return { passed: true, command, durationMs: run.durationMs }
}

/** Scan what the merge carries onto trunk, then push it there. */
function pushToTrunk(land: LandContext, trunk: Trunk, remoteTip: string | null, landedOid: string): void {
  const { appDir, token, id, spinner } = land
  const trunkSecret = committedSecretRefusal(appDir, landedOid, {
    action: `land onto ${trunk.branch}`,
    then: 're-run the land',
    // The fetched trunk tip is what this push uploads against, so the scan
    // covers exactly the commits the merge carries onto trunk — the same
    // range the server scans.
    base: remoteTip,
    remote: land.remote,
  })
  if (trunkSecret) {
    spinner.stop('Secret in history.')
    throw new Refusal(trunkSecret.message, trunkSecret.code, { extra: { workspaceId: id } })
  }
  const push = pushToSpace(appDir, token, `${landedOid}:${trunk.ref}`, { remote: land.remote })
  if (push.status === 'ref_conflict' || push.status === 'non_fast_forward') {
    spinner.stop('Trunk moved.')
    const reason = push.reason ?? push.summary
    throw new Refusal(
      // The machine token belongs in `code`, not mid-sentence: the reason
      // arrives as `<code>: <sentence>`.
      `${trunk.branch} moved while you merged (${parseRefusalCode(reason)?.sentence ?? reason}). Re-run \`${land.resumeNext}\` to integrate the new tip.`,
      'trunk_moved',
      { actionRequired: true, action: land.recoveryAction, extra: { workspaceId: id } },
    )
  }
  if (push.status === 'rejected') {
    spinner.stop('Push rejected.')
    // Same classification `push` and `workspace sync` use: the reason text
    // carries the stably-distinguishable conditions.
    throw new Refusal(
      pushFailureMessage('The land push', push, appDir),
      classifyRejection(push.reason ?? push.summary ?? '', appDir).code,
    )
  }
}

/**
 * The push already moved trunk. If recording it fails — a network blip, a
 * racing land — the CLI must say so: reporting a bare failure here would
 * claim nothing happened while trunk carries the work.
 */
async function recordLand(land: LandContext, trunk: Trunk, landedOid: string): Promise<void> {
  const { api, id, spinner } = land
  try {
    await api.landWorkspace(id, { landedOid, intoRef: trunk.ref })
  } catch (err) {
    const finished = errorCode(err) === 'workspace_not_active' ? await finishedStatus(land) : null
    if (finished) {
      spinner.stop('Workspace finished.')
      // A concurrent land or drop won the race while we merged: re-running
      // could never record it. Exit 2 with the drop action: trunk DID move
      // (the contract keeps partial-success claims out of exit 1), and
      // cleaning up the leftover checkout is the one deterministic step that
      // remains — drop's trunk-tip proof accepts a branch the merge contains.
      throw new Refusal(
        `${trunk.branch} took the land push (${landedOid.slice(0, 10)}), and the workspace is already ${finished} — a concurrent land or drop finished first, so there is nothing left to record. This checkout is a leftover; \`deepspace workspace drop ${id} --app ${land.appId}\` cleans it up.`,
        'workspace_not_active',
        {
          actionRequired: true,
          action: land.dropAction,
          extra: { workspaceId: id, into: trunk.branch, landedOid, pushed: true, status: finished },
        },
      )
    }
    spinner.stop('Landed; not recorded.')
    const detail = err instanceof Error ? err.message : String(err)
    throw new Refusal(
      `The land push succeeded (${trunk.branch} was at ${landedOid.slice(0, 10)}), but recording the land failed (${detail}). Resolve that, then re-run \`${land.resumeNext}\` — it re-checks the merge (a no-op when already pushed) and records it.`,
      'land_unrecorded',
      {
        actionRequired: true,
        action: land.recoveryAction,
        extra: { workspaceId: id, into: trunk.branch, landedOid, pushed: true },
      },
    )
  }
}

/** The workspace's status when it has finished; the re-read keeps an unrelated failure from reading as finished. */
async function finishedStatus({ api, id }: LandContext): Promise<string | null> {
  const status = await api
    .getWorkspace(id)
    .then((r) => r.view.workspace.status)
    .catch(() => null)
  return status && status !== 'active' ? status : null
}

function finishLand(
  land: LandContext,
  options: LandOptions,
  landed: { intoBranch: string; landedOid: string; validation: ValidationResult | null },
) {
  const { appDir, id } = land
  const { intoBranch, landedOid, validation } = landed
  // Read the trunk checkout's state BEFORE cleanup: cleanup can remove the
  // very worktree we are standing in, and a git call afterwards runs with a
  // deleted cwd — which surfaces as ENOENT and would report a SUCCESSFUL
  // land (trunk moved, workspace recorded) as a hard failure.
  const trunkCheckoutDir = staleTrunkCheckout(appDir, intoBranch, landedOid)
  // Pin the continuation NOW as well: cleanup can also remove the managed
  // worktree holding the npx-installed entry this process runs from, and the
  // shared output runtime resolves the action's interpreter only at print
  // time — too late.
  const action = trunkCheckoutDir ? staleTrunkPullAction(trunkCheckoutDir, intoBranch, land.appId) : null
  const keepWorktree = Boolean(options['keep-worktree'])
  const cleanup = keepWorktree ? null : cleanupWorkspaceLocal(appDir, id, intoBranch, { expectedBranchOid: landedOid, remote: land.remote })
  const inOwnWorktree = !cleanup && inOwnLinkedWorktree(appDir, id)
  const retainedWorktree = cleanup?.worktreeRetained ?? (keepWorktree || inOwnWorktree ? appDir : null)
  const data = {
    workspaceId: id,
    into: intoBranch,
    landedOid,
    ...(trunkCheckoutDir ? { localTrunkBehind: true } : {}),
    ...(validation ? { validation } : {}),
    ...(retainedWorktree ? { worktree: retainedWorktree } : {}),
    ...(cleanup ? { cleanup: cleanupJson(cleanup) } : {}),
  }
  if (!options.json) reportLandHuman({ appId: land.appId, cleanup, retainedWorktree, intoBranch, trunkCheckoutDir })
  if (cleanup?.error) throw cleanupIncompleteRefusal({ ...cleanup, error: cleanup.error }, data)
  return { data, ...(action ? { action } : {}) }
}

function reportLandHuman({
  appId,
  cleanup,
  retainedWorktree,
  intoBranch,
  trunkCheckoutDir,
}: {
  appId: string
  cleanup: ReturnType<typeof cleanupWorkspaceLocal> | null
  retainedWorktree: string | null
  intoBranch: string
  trunkCheckoutDir: string | null
}): void {
  if (cleanup && !cleanup.error) reportCleanupHuman(cleanup)
  else if (retainedWorktree) p.log.info(`Retained checkout: ${retainedWorktree}`)
  if (trunkCheckoutDir) {
    p.log.info(
      `Local ${intoBranch} in ${trunkCheckoutDir} is behind the landed merge — run \`${humanCommand(['deepspace', 'pull', '-b', intoBranch, '-a', appId])}\` there to catch up.`,
    )
  }
}
