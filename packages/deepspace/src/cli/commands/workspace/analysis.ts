import * as p from '@clack/prompts'
import { diffNameOnly, isAncestor, mergeBase, resolveCommit } from '../../lib/git/repository'
import type { RemoteRefsResult, RemoteWorkspaceView, RepoApi } from '../../lib/repo-api'
import { runGitRemote, SPACE_REMOTE, sourcePrivateRef, spaceTrackingRef } from '../../lib/vc-remote'

const MAX_OVERLAP_PATHS = 20
const peerPrefix = (remote: string) => `${sourcePrivateRef('peers', remote)}/`

/** How a checkout stands against the workspace's published tip. */
export type WorkspaceSyncRelation = 'in_sync' | 'ahead' | 'behind' | 'diverged' | 'unknown'

/**
 * Classify a checkout against the published tip by ANCESTRY — shared by
 * `workspace status` (human + `--json syncRelation`) and `attach`, so every
 * surface prescribes the recovery the relation admits (`sync` when ahead;
 * `git pull` first when behind or diverged). Ancestry is the only input that
 * can name `behind`: a strictly behind checkout holds nothing unpublished, so
 * an "is there unpublished work?" predicate never reaches that arm. `unknown`
 * whenever the tip's object is unreachable locally — never a guess.
 */
export function workspaceSyncRelation(
  dir: string | null,
  headOid: string | null,
  publishedTip: string | null,
): WorkspaceSyncRelation {
  if (dir === null || headOid === null || publishedTip === null) return 'unknown'
  if (headOid === publishedTip) return 'in_sync'
  if (resolveCommit(dir, publishedTip) === null) return 'unknown'
  if (isAncestor(dir, headOid, publishedTip)) return 'behind'
  if (isAncestor(dir, publishedTip, headOid)) return 'ahead'
  return 'diverged'
}

export function peerWorkspaceRef(workspaceId: string, remote = SPACE_REMOTE): string {
  return `${peerPrefix(remote)}${workspaceId}`
}

export interface WorkspaceOverlap {
  workspaceId: string
  task: string
  paths: string[]
  morePaths: number
}

export function formatCount(count: { count: number; capped: boolean } | null): string {
  if (!count) return '?'
  return count.capped ? `${count.count}+` : String(count.count)
}

export function fetchTrunk(
  appDir: string,
  token: string,
  head: string | null,
  remote = SPACE_REMOTE,
): { branch: string; ref: string; oid: string } | null {
  if (!head?.startsWith('refs/heads/')) return null
  const branch = head.slice('refs/heads/'.length)
  const remoteRef = spaceTrackingRef(branch, remote)
  runGitRemote(appDir, token, ['fetch', '--quiet', remote, `+${head}:${remoteRef}`])
  const oid = resolveCommit(appDir, remoteRef)
  return oid ? { branch, ref: remoteRef, oid } : null
}

export function localTrunkOid(appDir: string, refs: RemoteRefsResult | null, remote = SPACE_REMOTE): string | null {
  const head = refs?.head
  if (!head?.startsWith('refs/heads/')) return null
  const advertised = refs?.refs.find((ref) => ref.name === head)?.oid ?? null
  if (advertised && resolveCommit(appDir, advertised)) return advertised
  return resolveCommit(appDir, spaceTrackingRef(head.slice('refs/heads/'.length), remote))
}

function fetchPeerWorkspaceRefs(appDir: string, token: string, remote: string): void {
  try {
    runGitRemote(appDir, token, [
      'fetch',
      '--quiet',
      '--prune',
      remote,
      `+refs/deepspace/ws/*:${peerPrefix(remote)}*`,
    ])
  } catch {
    // Overlap reporting is advisory and can use already-fetched refs offline.
  }
}

export function lineChangedPaths(
  appDir: string,
  baseOid: string,
  tipOid: string,
  trunkOid: string | null,
): { diffBase: string; paths: string[] } | null {
  if (!resolveCommit(appDir, baseOid) || !resolveCommit(appDir, tipOid)) return null
  let diffBase = baseOid
  if (trunkOid && resolveCommit(appDir, trunkOid)) {
    const candidate = mergeBase(appDir, tipOid, trunkOid)
    if (candidate && candidate !== diffBase && isAncestor(appDir, diffBase, candidate)) {
      diffBase = candidate
    }
  }
  return { diffBase, paths: diffNameOnly(appDir, diffBase, tipOid) }
}

export function trunkOverlapPaths(
  appDir: string,
  diffBase: string,
  trunkOid: string | null,
  myPaths: string[],
): string[] {
  if (!trunkOid || trunkOid === diffBase || myPaths.length === 0) return []
  if (!resolveCommit(appDir, trunkOid) || !isAncestor(appDir, diffBase, trunkOid)) return []
  const trunkChanged = new Set(diffNameOnly(appDir, diffBase, trunkOid))
  return myPaths.filter((path) => trunkChanged.has(path))
}

function changedPathsByWorkspace(
  appDir: string,
  views: RemoteWorkspaceView[],
  trunkOid: string | null,
  remote: string,
): Map<string, { task: string; paths: string[] }> {
  const lines = new Map<string, { task: string; paths: string[] }>()
  for (const view of views) {
    const workspace = view.workspace
    if (workspace.status !== 'active') continue
    const tip = resolveCommit(appDir, peerWorkspaceRef(workspace.id, remote)) ?? view.tipOid
    if (!tip) continue
    const line = lineChangedPaths(appDir, workspace.baseOid, tip, trunkOid)
    if (line?.paths.length) lines.set(workspace.id, { task: workspace.task, paths: line.paths })
  }
  return lines
}

export function overlapsWith(
  myPaths: string[],
  lines: Map<string, { task: string; paths: string[] }>,
  selfId: string | null,
): WorkspaceOverlap[] {
  const mine = new Set(myPaths)
  const overlaps: WorkspaceOverlap[] = []
  for (const [workspaceId, line] of lines) {
    if (workspaceId === selfId) continue
    const shared = line.paths.filter((path) => mine.has(path))
    if (!shared.length) continue
    overlaps.push({
      workspaceId,
      task: line.task,
      paths: shared.slice(0, MAX_OVERLAP_PATHS),
      morePaths: Math.max(0, shared.length - MAX_OVERLAP_PATHS),
    })
  }
  return overlaps
}

export async function loadWorkspaceLines(
  appDir: string,
  token: string,
  api: RepoApi,
  trunkOid: string | null,
  remote = SPACE_REMOTE,
): Promise<Map<string, { task: string; paths: string[] }>> {
  try {
    const { views } = await api.listWorkspaces()
    fetchPeerWorkspaceRefs(appDir, token, remote)
    return changedPathsByWorkspace(appDir, views, trunkOid, remote)
  } catch {
    return new Map()
  }
}

export function printOverlaps(overlaps: WorkspaceOverlap[], json: boolean): void {
  if (json) return
  for (const overlap of overlaps) {
    const sample = overlap.paths.slice(0, 5).join(', ')
    const more = overlap.paths.length - 5 + overlap.morePaths
    p.log.warn(
      `Overlap: ${overlap.workspaceId} ("${overlap.task}") also modified ${sample}${more > 0 ? ` (+${more} more)` : ''} — coordinate before landing.`,
    )
  }
}
