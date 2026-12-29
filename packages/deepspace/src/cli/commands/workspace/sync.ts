import * as p from '@clack/prompts'
import { defineDeepspaceCommand, Refusal } from '../../lib/command'
import { resolveCommit } from '../../lib/git/repository'
import { statusFiles } from '../../lib/git/safety'
import { ensureSpaceRemote } from '../../lib/vc-remote'
import { createSpinner } from '../../lib/spinner'
import {
  fetchTrunk,
  lineChangedPaths,
  loadWorkspaceLines,
  localTrunkOid,
  overlapsWith,
  printOverlaps,
  trunkOverlapPaths,
} from './analysis'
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

export const syncWorkspaceCommand = defineDeepspaceCommand({
  meta: {
    name: 'sync',
    description: 'Publish this workspace: push its branch + report changed paths',
  },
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
    spinner.start('Preparing workspace sync…')
    const target = await resolveTarget(typeof args.app === 'string' ? args.app : undefined)
    const { appDir, appId, token, api } = target
    const id = inferWorkspaceId(appDir, workspaceArg)
    await assertCheckoutUnlessFinished(target, id, ['deepspace', 'workspace', 'sync', '--app', target.appId, '--workspace', id], () =>
      spinner.stop('Workspace finished.'),
    )
    const headOid = resolveCommit(appDir, 'HEAD')
    if (!headOid) {
      throw new Refusal('The workspace has no commits yet — commit first, then sync.', 'no_commits')
    }

    spinner.message(`Syncing ${id}…`)
    const [{ view: before }, refs] = await Promise.all([
      api.getWorkspace(id),
      api.getRefs().catch(() => null),
    ])
    if (before.workspace.status !== 'active') {
      spinner.stop('Workspace finished.')
      // Routed to `drop`, the one verb that resolves a leftover checkout —
      // "create a new workspace" is not a step this state admits.
      throw workspaceNotActiveRefusal(id, before.workspace.status, dropWorkspaceAction(target, id))
    }
    // The divergence refusal below hands back `git pull --no-rebase`, which
    // needs an identity to write the merge commit — hence the token.
    ensureSpaceRemote(appDir, appId, target.remote, token)
    pushWorkspaceRef(target, before.workspace.ref, headOid, before.tipOid)

    const { changedPaths, trunkOverlap, overlaps } = await syncOverlaps(target, id, {
      baseOid: before.workspace.baseOid,
      headOid,
      trunkHead: refs?.head ?? null,
      refs,
    })
    const upToDate = headOid === before.tipOid
    const view = upToDate ? before : (await api.syncWorkspace(id, { headOid })).view
    const dirty = statusFiles(appDir)
    spinner.stop(syncStopLine(id, headOid, { upToDate, dirty, changedPaths }))
    printOverlaps(overlaps, args.json)
    if (!args.json) reportSyncWarnings(trunkOverlap, dirty, appId)
    return {
      data: {
        status: upToDate ? 'up_to_date' : 'synced',
        workspaceId: id,
        headOid,
        changedPaths: changedPaths ?? null,
        overlaps,
        trunkOverlap,
        uncommitted: dirty,
        view,
      },
    }
  },
})

/**
 * Advisory overlap math, kept current without turning a transient fetch into
 * a sync failure (the local trunk tracking ref still answers). `changedPaths`
 * is undefined when the base is not present locally.
 */
async function syncOverlaps(
  { appDir, token, api, remote }: Target,
  id: string,
  line: { baseOid: string; headOid: string; trunkHead: string | null; refs: Parameters<typeof localTrunkOid>[1] },
) {
  try {
    fetchTrunk(appDir, token, line.trunkHead, remote)
  } catch {
    // localTrunkOid can use the existing tracking ref.
  }
  const trunkOid = localTrunkOid(appDir, line.refs, remote)
  const changed = lineChangedPaths(appDir, line.baseOid, line.headOid, trunkOid)
  const changedPaths = changed?.paths
  const trunkOverlap = changed ? trunkOverlapPaths(appDir, changed.diffBase, trunkOid, changed.paths) : []
  const overlaps =
    changedPaths && changedPaths.length > 0
      ? overlapsWith(changedPaths, await loadWorkspaceLines(appDir, token, api, trunkOid, remote), id)
      : []
  return { changedPaths, trunkOverlap, overlaps }
}

function syncStopLine(
  id: string,
  headOid: string,
  { upToDate, dirty, changedPaths }: { upToDate: boolean; dirty: string[]; changedPaths: string[] | undefined },
): string {
  if (upToDate) {
    const unpublished = dirty.length > 0 ? ` (${dirty.length} uncommitted file(s) remain unpublished)` : ''
    return `Already synced — ${id} is up to date at ${headOid.slice(0, 10)}${unpublished}.`
  }
  if (changedPaths === undefined) {
    return `Synced ${id} → ${headOid.slice(0, 10)} (base not present locally — no overlap report).`
  }
  return `Synced ${id} → ${headOid.slice(0, 10)} (${changedPaths.length} ${changedPaths.length === 1 ? 'file' : 'files'} vs base).`
}

function reportSyncWarnings(trunkOverlap: string[], dirty: string[], appId: string): void {
  if (trunkOverlap.length > 0) {
    p.log.warn(
      `Trunk already changed ${trunkOverlap.length} file(s) you also touch — landed work you haven't merged: ` +
        `${trunkOverlap.slice(0, 5).join(', ')}${trunkOverlap.length > 5 ? ` (+${trunkOverlap.length - 5} more)` : ''}. ` +
        `Merge trunk before landing (\`deepspace workspace status --app ${appId}\` shows the full picture).`,
    )
  }
  if (dirty.length > 0) {
    p.log.warn(
      `${dirty.length} uncommitted ${dirty.length === 1 ? 'file' : 'files'} NOT synced — commit them to this workspace branch (WIP commits are fine — they land with the merge).`,
    )
  }
}
