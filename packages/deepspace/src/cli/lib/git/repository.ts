import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { InputError } from '../cli-errors'
import { gitLine, gitMeetsFloor, parseGitVersion, runGit, splitNulFields } from './process'

/** Conservative client-side approximation of `git check-ref-format --branch`. */
export function isPlausibleBranchName(name: string): boolean {
  if (!name || name === 'HEAD' || name === '@') return false
  if (name.startsWith('/') || name.startsWith('-') || name.startsWith('.')) return false
  if (name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false
  if (name.includes('/.') || name.includes('.lock/')) return false
  // eslint-disable-next-line no-control-regex
  return !/(\.\.|\/\/|@\{|[\x00-\x20\x7f~^:?*[\\])/.test(name)
}

/** An explicit blank must never silently select the current branch. */
export function syncBranch(cwd: string, raw: string | undefined, verb: 'push' | 'pull'): string {
  // Pull has historically diagnosed malformed input even in an unsyncable checkout.
  function checkCheckout() {
    assertSyncableRepo(cwd)
    assertNoOperationInProgress(cwd)
  }
  if (verb === 'push') checkCheckout()
  const name = raw?.trim()
  if (name === '') throw new InputError('--branch was given an empty branch name.', 'invalid_branch')
  if (name && !isPlausibleBranchName(name)) {
    throw new InputError(`--branch "${name}" is not a valid git branch name.`, 'invalid_branch')
  }
  if (verb === 'pull') checkCheckout()
  const branch = name ?? currentBranch(cwd)
  if (!branch) throw new InputError(`HEAD is detached — pass --branch <name> to choose what to ${verb}.`, 'detached_head')
  return branch
}

/** Require a full, SHA-1 Git repository supported by the cloud repo protocol. */
export function assertSyncableRepo(cwd: string): void {
  const inside = runGit(cwd, ['rev-parse', '--is-inside-work-tree'], { allowFail: true })
  if (inside.status !== 0 || inside.stdout.toString().trim() !== 'true') {
    throw new InputError(
      `${cwd} is not a git repository. DeepSpace apps are scaffolded as git repos — run \`git init\` first.`,
      'not_git_repo',
    )
  }

  const versionOutput = runGit(cwd, ['--version'], { allowFail: true })
    .stdout.toString('utf-8')
    .trim()
  if (!gitMeetsFloor(parseGitVersion(versionOutput))) {
    throw gitTooOld(versionOutput)
  }

  const formatResult = runGit(cwd, ['rev-parse', '--show-object-format'], { allowFail: true })
  const format = formatResult.stdout.toString('utf-8').trim()
  if (formatResult.status !== 0 || format.startsWith('--')) throw gitTooOld(versionOutput)
  if (format !== 'sha1') {
    throw new InputError(
      `This repo uses object format "${format}" — DeepSpace version control supports sha1 repos only (git's default) for now.`,
      'unsupported_object_format',
    )
  }
  if (gitLine(cwd, ['rev-parse', '--is-shallow-repository']) === 'true') {
    throw new InputError(
      'This is a shallow clone. Run `git fetch --unshallow` before pushing to DeepSpace.',
      'shallow_repo',
    )
  }
}

function gitTooOld(versionOutput: string): InputError {
  return new InputError(
    `DeepSpace version control needs git ≥ 2.29 — found ${versionOutput || 'an unknown git version'}. Upgrade git and retry.`,
    'git_too_old',
  )
}

/**
 * Refuse a worktree that is in the middle of a merge, rebase, cherry-pick or
 * revert. HEAD is the PRE-operation commit then, so `push` would publish a
 * commit that carries none of the in-flight work and report success, and
 * `pull` would report `up_to_date` having touched nothing while `MERGE_HEAD`
 * stays behind. Deploy's dirty-tree guard happened to catch this state (the
 * conflicted paths are unstaged); push and pull, which deliberately allow a
 * dirty tree, had no guard at all. Two remedies exist (finish or abort), so
 * the refusal names both and ships no single action.
 */
export function assertNoOperationInProgress(cwd: string): void {
  const gitDir = gitLine(cwd, ['rev-parse', '--git-dir'])
  const inProgress = (
    [
      ['MERGE_HEAD', 'merge', 'git merge --continue', 'git merge --abort'],
      ['CHERRY_PICK_HEAD', 'cherry-pick', 'git cherry-pick --continue', 'git cherry-pick --abort'],
      ['REVERT_HEAD', 'revert', 'git revert --continue', 'git revert --abort'],
      ['rebase-merge', 'rebase', 'git rebase --continue', 'git rebase --abort'],
      ['rebase-apply', 'rebase', 'git rebase --continue', 'git rebase --abort'],
    ] as const
  ).find(([marker]) => existsSync(join(resolve(cwd, gitDir), marker)))
  if (!inProgress) return
  const [, kind, finish, abort] = inProgress
  throw new InputError(
    `A ${kind} is in progress in this worktree, so HEAD is the pre-${kind} commit and none of the ` +
      `in-flight work is committed yet. Resolve it and \`${finish}\`, or \`${abort}\`, then retry.`,
    'merge_in_progress',
  )
}

/** The repository's top-level worktree directory. */
export function repoToplevel(cwd: string): string {
  return gitLine(cwd, ['rev-parse', '--show-toplevel'])
}

/**
 * The interrupted git operation this checkout is in the middle of, if any.
 *
 * A rebase/merge/cherry-pick in progress detaches HEAD, which every
 * branch-derived inference then reads as "not a workspace" — advice that would
 * have sent an agent to create a SECOND workspace and strand the one it was
 * standing in. Naming the real state lets the refusal name the real fix.
 */
export function interruptedGitOperation(
  cwd: string,
): 'rebase' | 'am' | 'merge' | 'cherry-pick' | 'revert' | 'bisect' | null {
  const gitDir = runGit(cwd, ['rev-parse', '--git-path', 'HEAD'], { allowFail: true })
  if (gitDir.status !== 0) return null
  const dir = dirname(resolve(cwd, gitDir.stdout.toString('utf-8').trim()))
  // `git am` and `git rebase --apply` share the rebase-apply directory, and
  // git itself refuses the wrong verb for the other ("It looks like 'git am'
  // is in progress. Cannot rebase."). The `applying` marker is how git tells
  // them apart, so prescribing `git rebase --continue` for an interrupted
  // `am` handed back a command that cannot run.
  if (existsSync(join(dir, 'rebase-apply', 'applying'))) return 'am'
  if (existsSync(join(dir, 'rebase-merge')) || existsSync(join(dir, 'rebase-apply'))) return 'rebase'
  if (existsSync(join(dir, 'MERGE_HEAD'))) return 'merge'
  if (existsSync(join(dir, 'CHERRY_PICK_HEAD'))) return 'cherry-pick'
  if (existsSync(join(dir, 'REVERT_HEAD'))) return 'revert'
  if (existsSync(join(dir, 'BISECT_LOG'))) return 'bisect'
  return null
}

/** Current branch short name, or null when HEAD is detached. */
export function currentBranch(cwd: string): string | null {
  const result = runGit(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'], { allowFail: true })
  const name = result.stdout.toString('utf-8').trim()
  return result.status === 0 && name ? name : null
}

/** Resolve a ref or oid to a commit oid. */
export function resolveCommit(cwd: string, ref: string): string | null {
  const result = runGit(cwd, ['rev-parse', '-q', '--verify', `${ref}^{commit}`], {
    allowFail: true,
  })
  const oid = result.stdout.toString('utf-8').trim()
  return result.status === 0 && /^[0-9a-f]{40}$/.test(oid) ? oid : null
}

export function isWorkTreeClean(cwd: string): boolean {
  return gitLine(cwd, ['status', '--porcelain']) === ''
}

/** Unmerged index entries — a merge, cherry-pick, revert or stash-pop stopped
 *  at a conflict. `git pull` refuses outright in this state, and "commit
 *  them" is unfollowable until the conflict is resolved. */
export function hasUnmergedEntries(cwd: string): boolean {
  return gitLine(cwd, ['ls-files', '-u']) !== ''
}

export function updateRef(cwd: string, ref: string, oid: string): void {
  runGit(cwd, ['update-ref', ref, oid])
}

export function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  return (
    runGit(cwd, ['merge-base', '--is-ancestor', ancestor, descendant], { allowFail: true })
      .status === 0
  )
}

export function mergeBase(cwd: string, left: string, right: string): string | null {
  const result = runGit(cwd, ['merge-base', left, right], { allowFail: true })
  if (result.status !== 0) return null
  const oid = result.stdout.toString('utf-8').trim()
  return /^[0-9a-f]{40}$/.test(oid) ? oid : null
}

export function fastForwardCurrentBranch(cwd: string, oid: string): void {
  runGit(cwd, ['merge', '--ff-only', oid])
}

export function initRepo(dir: string, branch: string): void {
  runGit(dir, ['init', '--quiet', '-b', branch])
}

export function checkoutHead(cwd: string): void {
  runGit(cwd, ['reset', '--hard', '--quiet'])
}

export function switchToNewBranch(cwd: string, name: string, oid: string): void {
  runGit(cwd, ['switch', '--quiet', '-c', name, oid])
}

/** Changed paths between commits, with rename detection disabled so both sides remain visible. */
export function diffNameOnly(cwd: string, base: string, head: string): string[] {
  return splitNulFields(
    runGit(cwd, [
      '-c',
      'core.quotePath=false',
      'diff',
      '--name-only',
      '--no-renames',
      '-z',
      base,
      head,
    ]).stdout,
  )
}

export function revListCount(cwd: string, exclude: string, include: string): number {
  const count = Number(gitLine(cwd, ['rev-list', '--count', `${exclude}..${include}`]))
  return Number.isFinite(count) ? count : 0
}

export function addWorktreeNewBranch(cwd: string, dir: string, branch: string, oid: string): void {
  runGit(cwd, ['worktree', 'add', '--quiet', '-b', branch, dir, oid])
}

export interface GitWorktree {
  path: string
  branch: string | null
}

/**
 * Worktrees that still EXIST on disk. `git worktree list` keeps listing one
 * whose directory was deleted — flagged `prunable`, but listed — until someone
 * prunes. Callers use the result to pick a directory to send someone to, so a
 * prunable entry would turn a recovery into a path that cannot be entered.
 */
export function listWorktrees(cwd: string): GitWorktree[] {
  const result = runGit(cwd, ['worktree', 'list', '--porcelain'], { allowFail: true })
  if (result.status !== 0) return []
  const worktrees: GitWorktree[] = []
  let current: GitWorktree | null = null
  for (const line of result.stdout.toString('utf-8').split('\n')) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), branch: null }
      worktrees.push(current)
    } else if (line.startsWith('branch ') && current) {
      const ref = line.slice('branch '.length)
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
    }
  }
  return worktrees.filter((worktree) => existsSync(worktree.path))
}

/** Add a pattern to the repository's shared, local-only info/exclude file. */
export function ensureLocalExclude(cwd: string, pattern: string): void {
  const commonDir = resolve(cwd, gitLine(cwd, ['rev-parse', '--git-common-dir']))
  const excludePath = join(commonDir, 'info', 'exclude')
  let current = ''
  try {
    current = readFileSync(excludePath, 'utf-8')
  } catch {
    // The append below creates an absent file.
  }
  if (current.split('\n').some((line) => line.trim() === pattern)) return
  try {
    mkdirSync(dirname(excludePath), { recursive: true })
    appendFileSync(
      excludePath,
      `${current.endsWith('\n') || current === '' ? '' : '\n'}${pattern}\n`,
    )
  } catch {
    // Best-effort: a failed exclude makes status noisy but does not break the worktree.
  }
}

/**
 * Keep a path the CLI generates inside a project (`.dev.vars`, `.deepspace/`)
 * out of its Git status. Scaffolds ignore these in `.gitignore`; a raw,
 * recovered or hand-built project may not, and then deploy's dirty-worktree
 * refusal tells the caller to commit them, live tokens included. Only an
 * unignored path in a Git checkout gains a rule, in the repo-local
 * `.git/info/exclude`: editing `.gitignore` would itself dirty the worktree.
 */
export function keepLocalPathIgnored(cwd: string, path: string): void {
  try {
    // 0: already ignored. 1: a checkout that does not ignore it. 128: not Git.
    if (runGit(cwd, ['check-ignore', '-q', '--', path], { allowFail: true }).status === 1)
      ensureLocalExclude(cwd, path)
  } catch {
    // Best-effort: without Git there is no history for the path to leak into.
  }
}
