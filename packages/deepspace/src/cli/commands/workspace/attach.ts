import * as p from '@clack/prompts'
import { existsSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { findAppDir } from '../../lib/app-context'
import { defineDeepspaceCommand, Refusal } from '../../lib/command'
import { runGit } from '../../lib/git/process'
import { listWorktrees, resolveCommit, switchToNewBranch } from '../../lib/git/repository'
import { isWorkspaceId, resolveWorkspaceWorktree, workspaceBranchName } from '../../lib/workspace-id'
import {
  ensureSpaceRemote,
  runGitRemote,
  appSourceRemote,
  repoUrl,
  sourcePrivateRef,
} from '../../lib/vc-remote'
import type { RemoteWorkspaceView, RepoApi } from '../../lib/repo-api'
import { createSpinner, type Spinner } from '../../lib/spinner'
import { errorCode } from '../../lib/cli-errors'
import type { CliAction } from '../../lib/output'
import { detectPackageManager } from '../../lib/package-manager'
import {
  appDirInWorktree,
  defaultWorkspaceRoot,
  materializeWorkspaceWorktree,
  rematerializeWorkspaceWorktree,
} from './local'
import { workspaceSyncRelation } from './analysis'
import { humanCommand } from '../../lib/cli-format'
import { APP_ARG, resolveApiOnly, resolveTarget, workspacePullArgv } from './runtime'

/** Same directory, symlinks resolved — git canonicalizes worktree paths on
 *  every platform (macOS `/tmp/x` lists as `/private/tmp/x`; a Linux
 *  container's bind-mounted `/workspace` likewise resolves), so a literal
 *  compare would refuse an attach that names the worktree it already has. */
function samePath(a: string, b: string): boolean {
  const real = (p: string): string => {
    try {
      return realpathSync(p)
    } catch {
      return resolve(p)
    }
  }
  return real(a) === real(b)
}

/** Explain why a finished workspace cannot be attached. */
export function finishedWorkspaceMessage(id: string, view: RemoteWorkspaceView): string {
  const workspace = view.workspace
  if (workspace.status === 'landed') {
    return (
      `Workspace ${id} landed at ${workspace.landedOid?.slice(0, 10) ?? 'an unrecorded commit'} and its ref was deleted — ` +
      `its whole line is reachable through that merge commit (\`git log ${workspace.landedOid ?? '<oid>'}\`). ` +
      `Attach only works on active workspaces; start a new one for follow-up work.`
    )
  }
  return (
    `Workspace ${id} is ${workspace.status} — its ref is retained briefly (fetch ${workspace.ref} to inspect), ` +
    `but attach only works on active workspaces.`
  )
}

/**
 * Reap a failed fresh attach only when the target still contains nothing but
 * the repository metadata this command created. Any checkout file or
 * concurrent write makes the directory user-owned and therefore untouchable.
 */
export function cleanFailedFreshAttachDir(dir: string): string[] {
  if (!existsSync(dir)) return []
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return ['<unreadable>']
  }
  if (entries.length > 0 && !(entries.length === 1 && entries[0] === '.git')) {
    return entries
  }
  try {
    rmSync(dir, { recursive: true, force: true })
    return []
  } catch {
    return entries.length > 0 ? entries : ['<cleanup-failed>']
  }
}

export const attachWorkspaceCommand = defineDeepspaceCommand({
  meta: {
    name: 'attach',
    description: 'Resume a workspace here (another machine or a fresh sandbox)',
  },
  args: {
    id: { type: 'positional', description: 'Workspace id (ws_…)', required: true },
    dir: {
      type: 'positional',
      description: 'Directory (worktree or fresh clone target)',
      required: false,
    },
    app: APP_ARG,
  },
  async run({ args }) {
    const id = String(args.id).trim()
    if (!isWorkspaceId(id)) {
      throw new Refusal(`Invalid workspace id: ${id} (expected ws_<ULID>).`, 'invalid_workspace')
    }
    const insideRepo = findAppDir()
    const appArg = typeof args.app === 'string' ? args.app : undefined
    if (!insideRepo && appArg === undefined) {
      throw new Refusal(
        'Not inside an app repo — pass the app explicitly: deepspace workspace attach <ws_id> [dir] -a <app id or name>.',
        'not_in_app_repo',
      )
    }
    const spinner = createSpinner({ quiet: Boolean(args.json) })
    spinner.start(`Preparing to attach ${id}…`)
    const attach: AttachRequest = {
      id,
      branch: workspaceBranchName(id),
      dirArg: typeof args.dir === 'string' ? args.dir.trim() : '',
      json: Boolean(args.json),
      spinner,
    }
    return insideRepo ? attachInCheckout(attach, appArg) : attachFreshClone(attach, appArg)
  },
})

interface AttachRequest {
  id: string
  branch: string
  /** The requested directory, trimmed; empty for the default. */
  dirArg: string
  json: boolean
  spinner: Spinner
}

/** The workspace, refused when it has already finished. */
async function activeWorkspace(api: RepoApi, { id, spinner }: AttachRequest): Promise<RemoteWorkspaceView> {
  const { view } = await api.getWorkspace(id)
  if (view.workspace.status === 'active') return view
  spinner.stop('Workspace finished.')
  throw new Refusal(finishedWorkspaceMessage(id, view), 'workspace_not_active', {
    extra: { status: view.workspace.status },
  })
}

/** Fetch the workspace's hidden ref into `repoDir` and return the tip to check out (null when it didn't arrive). */
function fetchWorkspaceTip(repoDir: string, token: string, id: string, view: RemoteWorkspaceView, remote: string): string | null {
  runGitRemote(repoDir, token, ['fetch', '--quiet', remote, `+${view.workspace.ref}:${sourcePrivateRef(`workspaces/${id}`, remote)}`])
  const tip = view.tipOid ?? view.workspace.baseOid
  return resolveCommit(repoDir, tip) ? tip : null
}

const fetchFailedMessage = (view: RemoteWorkspaceView) =>
  `Could not fetch ${view.workspace.ref} from the cloud repo. Retry; if it persists, report it with \`deepspace feedback\`.`

function reportAttached(attach: AttachRequest, task: string, lines: string[], warning?: string | null): void {
  if (attach.json) return
  p.log.info(`Task: ${task}`)
  for (const line of lines) p.log.info(line)
  if (warning) p.log.warn(warning)
}

async function attachInCheckout(attach: AttachRequest, appArg: string | undefined) {
  const { id, branch, spinner } = attach
  const { appDir, appId, api, token, remote } = await resolveTarget(appArg)
  spinner.message(`Attaching ${id}…`)
  const view = await activeWorkspace(api, attach)
  // The checkout (and every worktree sharing its .git) is about to commit on
  // this line, so the token goes in: ensureSpaceRemote gives it an identity.
  ensureSpaceRemote(appDir, appId, remote, token)
  const tip = fetchWorkspaceTip(appDir, token, id, view, remote)
  if (!tip) {
    spinner.stop('Fetch failed.')
    throw new Refusal(fetchFailedMessage(view), 'fetch_failed')
  }
  const worktreeRoot = attach.dirArg
    ? isAbsolute(attach.dirArg)
      ? attach.dirArg
      : resolve(appDir, attach.dirArg)
    : defaultWorkspaceRoot(appDir, id)
  const dir = appDirInWorktree(appDir, worktreeRoot)
  const localTip = resolveCommit(appDir, `refs/heads/${branch}`)
  if (localTip) return reattachExistingBranch(attach, { appDir, appId, view, tip, localTip, worktreeRoot, dir })

  materializeWorkspaceWorktree(appDir, { root: worktreeRoot, branch, workspaceId: id }, tip)
  spinner.stop(`Attached ${id}.`)
  reportAttached(attach, view.workspace.task, [`Work in: cd ${dir}`])
  return {
    data: {
      workspaceId: id,
      mode: 'worktree',
      dir,
      worktreeRoot,
      branch,
      tipOid: tip,
      remoteTip: tip,
      // Freshly materialized at the published tip — trivially in sync; every
      // attach outcome carries the same shape.
      syncRelation: 'in_sync',
      task: view.workspace.task,
    },
    action: { cwd: dir, argv: [detectPackageManager(dir), 'install'] } satisfies CliAction,
  }
}

/**
 * Attach is a "get me this workspace's checkout" verb — when the checkout
 * already exists, pointing at it IS success. Refusing here dead-ended every
 * stale `workspace attach` action another verb had emitted before the
 * worktree existed. A branch with no checkout is re-materialized.
 */
function reattachExistingBranch(
  attach: AttachRequest,
  found: {
    appId: string
    appDir: string
    view: RemoteWorkspaceView
    tip: string
    localTip: string
    worktreeRoot: string
    dir: string
  },
) {
  const { id, branch, spinner } = attach
  const { appDir, view, tip, localTip, worktreeRoot } = found
  // `git worktree list` keeps listing an rm -rf'd worktree (prunable) —
  // verify the directory is real before claiming it, and prune so
  // re-materializing can work.
  let existing = resolveWorkspaceWorktree(listWorktrees(appDir), id)
  if (existing && !existsSync(existing)) {
    runGit(appDir, ['worktree', 'prune'], { allowFail: true })
    existing = null
  }
  // The checkout can trail or diverge from the published tip, and the
  // relation decides the one recovery that actually works from there: `sync`
  // publishes when ahead, but deterministically refuses a behind/diverged
  // line — that one needs the pull first.
  const relation = workspaceSyncRelation(appDir, localTip, tip)
  const sync = syncRecovery(relation, view.workspace.ref, found.appId, id)
  const data = (dir: string, root: string, flag: { alreadyAttached: true } | { rematerialized: true }) => ({
    workspaceId: id,
    mode: 'worktree',
    dir,
    worktreeRoot: root,
    branch,
    tipOid: localTip,
    remoteTip: tip,
    syncRelation: relation,
    task: view.workspace.task,
    ...flag,
  })
  if (existing && (!attach.dirArg || samePath(existing, worktreeRoot))) {
    const existingDir = appDirInWorktree(appDir, existing)
    // The truthful tip is the WORKTREE's, not the server's: this verb moved
    // nothing, and reporting a remote tip that is not checked out anywhere
    // here would send an agent to judge the wrong tree.
    spinner.stop(`Already attached: ${id}.`)
    reportAttached(
      attach,
      view.workspace.task,
      [`Work in: cd ${existingDir}`],
      sync && `The checkout is at ${localTip.slice(0, 10)} but the workspace's published tip is ${tip.slice(0, 10)} — ${sync.advice}.`,
    )
    return {
      data: data(existingDir, existing, { alreadyAttached: true }),
      ...(sync ? { action: sync.action(existingDir) } : {}),
    }
  }
  if (existing) {
    spinner.stop('Branch exists.')
    throw new Refusal(
      `Workspace ${id} is already checked out at ${existing} — continue there (or drop that worktree before attaching it elsewhere).`,
      'branch_exists',
    )
  }
  // Branch present, checkout gone — what `git worktree remove` (or a failed
  // cleanup) leaves behind. The branch is this workspace's own line, so
  // re-materialize it; the fast-forward publish rule already protects any
  // unpublished commits it carries.
  const failure = rematerializeWorkspaceWorktree(appDir, { root: worktreeRoot, branch, workspaceId: id })
  if (failure) {
    spinner.stop('Branch exists.')
    // The usual cause is git's own stale worktree registration (a
    // hand-deleted directory still registered) — git's embedded error even
    // names `git worktree prune`; hand it back as the action.
    throw new Refusal(
      `Branch ${branch} exists locally with no worktree, and re-materializing it failed: ${failure}. If a deleted worktree is still registered, prune it and re-run; otherwise inspect the branch (\`git log ${branch}\`) and check it out yourself.`,
      'branch_exists',
      { action: { cwd: appDir, argv: ['git', 'worktree', 'prune'] } },
    )
  }
  const { dir } = found
  spinner.stop(`Re-attached ${id}.`)
  reportAttached(
    attach,
    view.workspace.task,
    [`Work in: cd ${dir}`],
    sync &&
      `The re-materialized checkout is at ${localTip.slice(0, 10)} but the workspace's published tip is ${tip.slice(0, 10)} — after installing, ${sync.advice}.`,
  )
  return {
    data: data(dir, worktreeRoot, { rematerialized: true }),
    action: { cwd: dir, argv: [detectPackageManager(dir), 'install'] } satisfies CliAction,
  }
}

/** What to do about a checkout that is not in sync with the published tip; null when it is. */
function syncRecovery(
  relation: ReturnType<typeof workspaceSyncRelation>,
  workspaceRef: string,
  appId: string,
  id: string,
): { advice: string; action: (cwd: string) => CliAction } | null {
  if (relation === 'in_sync') return null
  if (relation === 'behind' || relation === 'diverged') {
    const argv = workspacePullArgv(appId, workspaceRef)
    return {
      advice: `integrate the published tip first (\`${humanCommand(argv)}\`)`,
      action: (cwd) => ({ cwd, argv }),
    }
  }
  return {
    advice: `run \`deepspace workspace sync --app ${appId} --workspace ${id}\` from it`,
    action: (cwd) => ({ cwd, argv: ['deepspace', 'workspace', 'sync', '--app', appId, '--workspace', id] }),
  }
}

/** Fresh-clone mode materializes only this workspace's hidden ref. */
async function attachFreshClone(attach: AttachRequest, appSelector: string | undefined) {
  const { id, branch, spinner } = attach
  const { token, appId, api } = await resolveApiOnly(appSelector)
  spinner.message(`Attaching ${id} into a fresh clone…`)
  const view = await activeWorkspace(api, attach)
  const dir = resolve(process.cwd(), attach.dirArg || `ws-${id.slice(3).toLowerCase()}`)
  if (existsSync(dir)) {
    spinner.stop('Target exists.')
    throw new Refusal(`${dir} already exists — pass a different directory.`, 'dir_exists')
  }
  const tip = cloneWorkspace(attach, { dir, appId, token, view })
  spinner.stop(`Attached ${id}.`)
  reportAttached(attach, view.workspace.task, ['Pull app secrets after install if this workspace needs them.'])
  return {
    data: {
      workspaceId: id,
      mode: 'clone',
      dir,
      branch,
      tipOid: tip,
      remoteTip: tip,
      syncRelation: 'in_sync',
      task: view.workspace.task,
    },
    action: { cwd: dir, argv: [detectPackageManager(dir), 'install'] } satisfies CliAction,
  }
}

/** A new repo at `dir` on the workspace branch; a failure removes what it created and names any leftovers. */
function cloneWorkspace(
  { branch, spinner }: AttachRequest,
  { dir, appId, token, view }: { dir: string; appId: string; token: string; view: RemoteWorkspaceView },
): string {
  const fail = (message: string, code?: string): never => {
    const leftovers = cleanFailedFreshAttachDir(dir)
    const cleanupNote =
      leftovers.length > 0 ? ` The failed attach left ${dir} in place because it contains: ${leftovers.join(', ')}.` : ''
    throw new Refusal(message + cleanupNote, code ?? 'attach_failed', {
      extra: leftovers.length > 0 ? { leftovers } : undefined,
    })
  }
  try {
    runGit(process.cwd(), ['init', '--quiet', dir])
    // Only the materialized config can tell us whether this is a named
    // app. Fetch directly so we never register it as the root by accident.
    runGitRemote(dir, token, ['fetch', '--quiet', repoUrl(appId), view.workspace.ref])
    const tip = resolveCommit(dir, view.tipOid ?? view.workspace.baseOid)
    if (!tip) {
      spinner.stop('Fetch failed.')
      return fail(fetchFailedMessage(view), 'fetch_failed')
    }
    switchToNewBranch(dir, branch, tip)
    ensureSpaceRemote(dir, appId, appSourceRemote(dir, appId), token)
    return tip
  } catch (error) {
    if (error instanceof Refusal) throw error
    return fail(error instanceof Error ? error.message : String(error), errorCode(error))
  }
}
