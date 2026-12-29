import * as p from '@clack/prompts'
import { humanCommand } from '../../lib/cli-format'
import { defineDeepspaceCommand } from '../../lib/command'
import { isAncestor, listWorktrees, resolveCommit, revListCount } from '../../lib/git/repository'
import { statusFiles } from '../../lib/git/safety'
import { ensureSpaceRemote, runGitRemote } from '../../lib/vc-remote'
import { createSpinner } from '../../lib/spinner'
import { resolveWorkspaceWorktree } from '../../lib/workspace-id'
import {
  fetchTrunk,
  lineChangedPaths,
  loadWorkspaceLines,
  overlapsWith,
  peerWorkspaceRef,
  printOverlaps,
  trunkOverlapPaths,
  workspaceSyncRelation,
} from './analysis'
import { APP_ARG, assertExplicitWorkspaceId, inferWorkspaceId, resolveTarget, workspacePullArgv } from './runtime'
import type { RemoteWorkspaceView } from '../../lib/repo-api'

export const workspaceStatusCommand = defineDeepspaceCommand({
  meta: { name: 'status', description: 'This workspace: base staleness, overlaps, sync state' },
  args: {
    workspace: {
      type: 'string',
      alias: 'w',
      description: 'Workspace id (default: inferred from the ws/<id> branch)',
      required: false,
    },
    app: APP_ARG,
  },
  async run({ args }) {
    const workspaceArg = typeof args.workspace === 'string' ? args.workspace : undefined
    assertExplicitWorkspaceId(workspaceArg)
    const spinner = createSpinner({ quiet: Boolean(args.json) })
    spinner.start('Preparing workspace status…')
    const { appDir, appId, token, api, remote } = await resolveTarget(
      typeof args.app === 'string' ? args.app : undefined,
    )
    const id = inferWorkspaceId(appDir, workspaceArg)
    spinner.message(`Checking ${id}…`)
    ensureSpaceRemote(appDir, appId, remote)
    const [{ view }, refs] = await Promise.all([api.getWorkspace(id), api.getRefs()])
    const trunk = fetchTrunk(appDir, token, refs?.head ?? null, remote)
    const trunkOid = trunk?.oid ?? null
    const checkout = readCheckout(appDir, token, id, view, trunkOid, remote)

    const lines = await loadWorkspaceLines(appDir, token, api, trunkOid, remote)
    const myTip = checkout.headOid ?? resolveCommit(appDir, peerWorkspaceRef(id, remote)) ?? view.tipOid
    const line = myTip ? lineChangedPaths(appDir, view.workspace.baseOid, myTip, trunkOid) : null
    const trunkOverlap = line ? trunkOverlapPaths(appDir, line.diffBase, trunkOid, line.paths) : []
    const overlaps = overlapsWith(line?.paths ?? [], lines, id)

    spinner.stop(`Workspace ${id} (${view.workspace.status}).`)
    if (!args.json) reportWorkspaceStatus(id, view, checkout, trunkOverlap, overlaps, appId)
    return { data: workspaceStatusData(id, view, checkout, { trunkOverlap, overlaps }) }
  },
})

/** What this clone holds of the workspace. */
interface CheckoutState {
  /** The workspace's own worktree in this clone, when it is checked out here. */
  workspaceDir: string | null
  headOid: string | null
  /** Trunk commits since the base, when both are local. */
  behindExact: number | null
  /** Workspace commits since the base, when both are local. */
  aheadExact: number | null
  /** HEAD holds commits not in the published (or landed) line. */
  unsynced: boolean
  dirty: string[]
  relation: ReturnType<typeof workspaceSyncRelation>
}

/**
 * Checkout-only state is read from this workspace's actual worktree;
 * object-level graph queries can safely use appDir even when status is
 * invoked elsewhere.
 */
function readCheckout(
  appDir: string,
  token: string,
  id: string,
  view: RemoteWorkspaceView,
  trunkOid: string | null,
  remote: string,
): CheckoutState {
  const { workspace } = view
  const workspaceDir = resolveWorkspaceWorktree(listWorktrees(appDir), id)
  const headOid = workspaceDir ? resolveCommit(workspaceDir, 'HEAD') : null
  const baseLocal = resolveCommit(appDir, workspace.baseOid) !== null
  // A finished workspace's ref is gone (tipOid null), but a checkout whose
  // HEAD is CONTAINED in what was published or landed has nothing
  // unpublished — calling it unsynced sends agents to a sync that
  // deterministically refuses. Containment, not equality: landedOid is the
  // merge commit ON TRUNK, which equals HEAD only when the land ran from this
  // checkout. Commits truly beyond the published line still read as unsynced.
  const publishedTip = view.tipOid ?? workspace.landedOid
  // Every relation below is ancestry against the published tip, and that
  // object is routinely absent in exactly the checkout that needs the answer
  // (a peer that never fetched what the author synced). `--refmap=` leaves
  // the tracking refs untouched.
  if (publishedTip !== null && resolveCommit(appDir, publishedTip) === null) {
    runGitRemote(appDir, token, ['fetch', '--quiet', '--refmap=', remote, workspace.ref], {
      allowFail: true,
    })
  }
  return {
    workspaceDir,
    headOid,
    behindExact: trunkOid && baseLocal ? revListCount(appDir, workspace.baseOid, trunkOid) : null,
    aheadExact: headOid && baseLocal ? revListCount(appDir, workspace.baseOid, headOid) : null,
    unsynced: headOid !== null && !headPublished(workspaceDir, headOid, publishedTip),
    dirty: workspaceDir ? statusFiles(workspaceDir) : [],
    // One relation drives the human line AND `--json syncRelation`. Classified
    // by ANCESTRY, never from `unsynced`: a strictly behind checkout holds
    // nothing unpublished. A finished workspace answers `unknown`: its
    // checkout is a leftover, not a line to reconcile.
    relation:
      workspace.status === 'active' && workspaceDir
        ? workspaceSyncRelation(workspaceDir, headOid, view.tipOid)
        : 'unknown',
  }
}

function headPublished(workspaceDir: string | null, headOid: string, publishedTip: string | null): boolean {
  if (publishedTip === null) return false
  if (publishedTip === headOid) return true
  return (
    workspaceDir !== null &&
    resolveCommit(workspaceDir, publishedTip) !== null &&
    isAncestor(workspaceDir, headOid, publishedTip)
  )
}

function workspaceStatusData(
  id: string,
  view: RemoteWorkspaceView,
  checkout: CheckoutState,
  { trunkOverlap, overlaps }: { trunkOverlap: string[]; overlaps: ReturnType<typeof overlapsWith> },
) {
  const { workspace } = view
  const attached = checkout.workspaceDir !== null
  return {
    workspaceId: id,
    task: workspace.task,
    status: workspace.status,
    baseOid: workspace.baseOid,
    syncedTip: view.tipOid,
    landedOid: workspace.landedOid,
    trunkCommitsSinceBase: checkout.behindExact,
    aheadOfBase:
      attached && checkout.aheadExact !== null ? { count: checkout.aheadExact, capped: false } : view.aheadOfBase,
    attached,
    ...(attached
      ? {
          headOid: checkout.headOid,
          unsynced: checkout.unsynced,
          // The human line distinguishes behind/diverged/ahead; the machine
          // mirror must too, or a JSON caller can't tell a fast-forward from
          // a real divergence.
          syncRelation: checkout.relation,
          uncommitted: checkout.dirty,
          trunkOverlap,
        }
      : {}),
    overlaps,
  }
}

function reportWorkspaceStatus(
  id: string,
  view: RemoteWorkspaceView,
  checkout: CheckoutState,
  trunkOverlap: string[],
  overlaps: ReturnType<typeof overlapsWith>,
  appId: string,
): void {
  const { workspace } = view
  p.log.info(`Task: ${workspace.task}`)
  p.log.info(
    `Base: ${workspace.baseOid.slice(0, 10)} · ahead ${checkout.aheadExact ?? '?'} commit(s) · trunk moved ${checkout.behindExact ?? '?'} commit(s) since your base`,
  )
  if (checkout.workspaceDir === null) {
    // Attaching a FINISHED workspace refuses `workspace_not_active`, so
    // advising it there would prescribe a command that cannot succeed.
    p.log.info(
      workspace.status === 'active'
        ? `Not checked out in this clone — showing the published state (local HEAD/uncommitted unavailable). Attach it with \`deepspace workspace attach ${id} <dir> --app ${appId}\`.`
        : `Not checked out in this clone — showing the recorded state (the workspace is ${workspace.status}).`,
    )
  }
  const hint = syncHint(id, view, checkout, appId)
  if (hint) p.log[hint.level](hint.message)
  if (checkout.dirty.length > 0) p.log.warn(`${checkout.dirty.length} uncommitted file(s) in the worktree.`)
  if (trunkOverlap.length > 0) {
    p.log.warn(
      `Trunk also modified: ${trunkOverlap.slice(0, 5).join(', ')}${trunkOverlap.length > 5 ? ` (+${trunkOverlap.length - 5} more)` : ''} — expect merge attention at land time.`,
    )
  }
  printOverlaps(overlaps, false)
}

/**
 * The RIGHT fact per state: `sync` deterministically refuses on a finished
 * workspace and on a diverged line, so prescribing it unconditionally sends
 * agents into a refusal loop. A finished workspace's checkout is a leftover
 * whether or not it is "unsynced" — the drop hint must not hide behind that
 * flag.
 */
function syncHint(
  id: string,
  { workspace, tipOid }: RemoteWorkspaceView,
  { workspaceDir, headOid, relation, unsynced }: CheckoutState,
  appId: string,
): { level: 'info' | 'warn'; message: string } | null {
  if (workspaceDir === null) return null
  const pull = () => {
    const [git, ...args] = workspacePullArgv(appId, workspace.ref)
    return humanCommand([git, '-C', workspaceDir, ...args])
  }
  const sync = `deepspace workspace sync --app ${appId} --workspace ${id}`
  if (workspace.status === 'landed') {
    return {
      level: 'info',
      message:
        `Already landed${workspace.landedOid ? ` at ${workspace.landedOid.slice(0, 10)}` : ''} — this checkout is a leftover; \`deepspace workspace drop ${id} --app ${appId}\` cleans it up.` +
        (unsynced ? ' It has commits beyond the landed tip — nothing can publish them now.' : ''),
    }
  }
  if (workspace.status === 'dropped') {
    return {
      level: 'info',
      message: `Already dropped — this checkout is a leftover; \`deepspace workspace drop ${id} --app ${appId}\` cleans it up.`,
    }
  }
  // Behind is NOT unsynced — nothing of yours is unpublished — but it is
  // stale, and saying nothing renders a checkout missing a peer's work as
  // perfectly healthy.
  if (relation === 'behind') {
    return {
      level: 'warn',
      message: `Local HEAD ${headOid!.slice(0, 10)} is BEHIND the published tip ${tipOid!.slice(0, 10)} (another checkout synced ahead) — fast-forward first (\`${pull()}\`).`,
    }
  }
  if (relation === 'diverged') {
    return {
      level: 'warn',
      message: `Local HEAD ${headOid!.slice(0, 10)} has DIVERGED from the published tip ${tipOid!.slice(0, 10)} — integrate it first (\`${pull()}\`), then \`${sync}\`.`,
    }
  }
  if (!unsynced) return null
  return {
    level: 'warn',
    message: `Local HEAD ${headOid?.slice(0, 10)} is not synced (server has ${tipOid?.slice(0, 10) ?? 'nothing'}) — run \`${sync}\`.`,
  }
}
