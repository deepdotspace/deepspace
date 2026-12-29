/**
 * Remote URL, bearer auth, credential-helper setup, and session-derived Git
 * identity for the platform source remotes — the auth ↔ git-config bridge.
 * The transfer itself is real Git; push protocol parsing lives in `vc-push.ts`.
 */

import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, relative, resolve } from 'node:path'
import { DEEPSPACE_ENV, PLATFORM_URLS, type DeepSpaceEnvironment } from '../env'
import { decodeJwtPayload } from '../../shared/jwt'
import { shQuote } from './cli-format'
import { gitLine, runGit } from './git/process'
import { declaredAppIds, readAppId } from './app-identity'
import { InputError } from './cli-errors'

/** Resolve the source remote without allowing staging to re-aim production state. */
export function spaceRemoteName(environment: DeepSpaceEnvironment = DEEPSPACE_ENV): string {
  if (environment === 'staging') return 'space-staging'
  if (environment === 'production') return 'space'
  return 'space-invalid'
}

/** The source remote for this CLI process. */
export const SPACE_REMOTE = spaceRemoteName()

/** A named Wrangler slot is a separate app even on the same platform.
 * Explicit --app recovery commands must select the same remote as --env. */
export function appSourceRemote(cwd: string, appId: string): string {
  return declaredAppIds(cwd).has(appId) && readAppId(cwd) !== appId
    ? `${SPACE_REMOTE}-${appId}`
    : SPACE_REMOTE
}

export function sourcePrivateRef(path: string, remote: string): string {
  return spacePrivateRef(remote === SPACE_REMOTE ? path : `apps/${remote}/${path}`)
}

// The root remote name is reusable across app forks. A legacy unscoped
// push record cannot prove that this checkout published to this app.
export function pushedRef(branch: string, appId: string): string {
  return spacePrivateRef(`apps/${appId}/pushed/${branch}`)
}

/** The environment-private tracking ref corresponding to a cloud branch. */
export function spaceTrackingRef(branch: string, remote = SPACE_REMOTE): string {
  return `refs/remotes/${remote}/${branch}`
}

/** Keep client-only source bookkeeping separate between production and staging. */
export function spacePrivateRef(
  path: string,
  environment: DeepSpaceEnvironment = DEEPSPACE_ENV,
): string {
  const root = environment === 'production'
    ? 'refs/deepspace'
    : `refs/deepspace/${environment}`
  return `${root}/${path}`
}

/** The deploy worker base URL, honoring the per-command override convention. */
export function deployBaseUrl(): string {
  return process.env.DEEPSPACE_DEPLOY_URL ?? PLATFORM_URLS.deploy
}

/** The app's smart-HTTP remote URL — clonable/pushable by real Git. */
export function repoUrl(appId: string, base: string = deployBaseUrl()): string {
  return `${base.replace(/\/+$/, '')}/api/repo/${encodeURIComponent(appId)}`
}

/**
 * Auth env for CLI-driven Git invocations. The bearer header is scoped to the
 * platform base URL and travels only in the child environment, never argv or
 * disk. Existing `GIT_CONFIG_*` entries are preserved.
 */
export function gitAuthEnv(token: string, base: string = deployBaseUrl()): Record<string, string> {
  const existing = Number(process.env.GIT_CONFIG_COUNT ?? '0')
  const index = Number.isInteger(existing) && existing > 0 ? existing : 0
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: `http.${base.replace(/\/+$/, '')}.extraHeader`,
    [`GIT_CONFIG_VALUE_${index}`]: `Authorization: Bearer ${token}`,
  }
}

/** Run Git with bearer-auth configuration injected via its environment. */
export function runGitRemote(
  cwd: string,
  token: string,
  args: string[],
  opts: { input?: string | Buffer; allowFail?: boolean; env?: Record<string, string> } = {},
): { stdout: Buffer; stderr: Buffer; status: number } {
  return runGit(cwd, args, { ...opts, env: { ...gitAuthEnv(token), ...(opts.env ?? {}) } })
}

/**
 * Whether the running CLI entry is ephemeral. A credential helper pinned into
 * global Git config must not point at an npm cache or app-local install that
 * can disappear.
 */
function entryIsTransient(cwd: string): boolean {
  const entry = process.argv[1]
  if (!entry) return true
  function transient(root: string, file: string): boolean {
    const rel = relative(root, file)
    return /[\\/]_npx[\\/]/.test(file) || file.startsWith(tmpdir()) ||
      (!isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel))
  }
  // A launcher symlink may be inside the checkout or point into it.
  return transient(cwd, entry) || transient(realpathSync(cwd), realpathSync(entry))
}

/** Does an existing pinned helper entry still point at usable files? */
function helperEntryUsable(command: string): boolean {
  // Quoted paths containing a single quote deliberately fall through to false;
  // re-aiming that rare form is simpler and safer than partially parsing shell.
  const match = /^!(?:DEEPSPACE_ENV=(production|staging) )?'([^']*)' '([^']*)' git-credential$/.exec(command)
  const expectedEnvironment = DEEPSPACE_ENV === 'production' ? undefined : DEEPSPACE_ENV
  if (!match || match[1] !== expectedEnvironment) return false
  return existsSync(match[2]) && existsSync(match[3])
}

/**
 * Pin the exact node binary and CLI entry, avoiding PATH and stale global CLI
 * shadowing. `shQuote` neutralizes every shell metacharacter in those paths.
 */
export function credentialHelperCommand(environment: DeepSpaceEnvironment = DEEPSPACE_ENV): string {
  const entry = process.argv[1]
  if (!entry) throw new Error('CLI entry path is unavailable')
  const environmentPrefix = environment === 'staging' ? 'DEEPSPACE_ENV=staging ' : ''
  return `!${environmentPrefix}${shQuote(process.execPath)} ${shQuote(entry)} git-credential`
}

/**
 * Best-effort host-scoped credential-helper installation. Wrapped commands
 * inject auth themselves; this setup exists so plain `git push space` and
 * `git clone <app-url>` work afterward.
 */
function installCredentialHelper(cwd: string, url: string): void {
  try {
    const origin = new URL(url)
    const key = `credential.${origin.protocol}//${origin.host}.helper`
    const helper = credentialHelperCommand()
    // The empty first value resets inherited helpers. Otherwise Git's approve
    // step could persist the short-lived DeepSpace bearer in an OS keychain.
    const wanted = ['', helper]
    const transient = entryIsTransient(cwd)
    const scope = transient ? '--worktree' : '--global'
    if (transient) {
      // Repository-local config is shared by every linked worktree. Never pin
      // an ephemeral Codex/Claude/app-local CLI path there: deleting that
      // checkout would break plain Git in all siblings. Git's worktree config
      // keeps the helper beside the checkout whose executable it references.
      // Enabling the extension makes shared core.bare and core.worktree
      // apply to *every* linked checkout. Leave layouts requiring migration
      // (and explicit opt-outs) alone. Wrapped commands already carry auth.
      // Git reads repository format directly. A conditional include can
      // mask core.bare for this command while leaving siblings broken.
      const local = (key: string) =>
        runGit(cwd, ['config', '--local', '--no-includes', '--type=bool', '--get-all', key], {
          allowFail: true,
        })
      const extension = local('extensions.worktreeConfig')
      if (extension.status === 1) {
        const bare = local('core.bare')
        if (bare.status !== 1 && (bare.status !== 0 || bare.stdout.toString().trim() !== 'false')) return
        const worktree = runGit(cwd, ['config', '--local', '--no-includes', '--get-all', 'core.worktree'], {
          allowFail: true,
        })
        if (worktree.status !== 1) return
        // Activating a dormant config.worktree anywhere can silently change
        // a sibling's Git root, credentials or hooks.
        const common = resolve(cwd, gitLine(cwd, ['rev-parse', '--git-common-dir']))
        const siblings = resolve(common, 'worktrees')
        if (existsSync(resolve(common, 'config.worktree'))) return
        if (existsSync(siblings) && readdirSync(siblings).some((id) =>
          existsSync(resolve(siblings, id, 'config.worktree')))) return
        runGit(cwd, ['config', '--local', 'extensions.worktreeConfig', 'true'])
      } else if (extension.status !== 0 || extension.stdout.toString().trim() !== 'true') {
        return
      }
      // The empty first value resets inherited helpers in this checkout.
      // Never delete another checkout's shared helper.
    }
    const current = runGit(cwd, ['config', scope, '--get-all', key], { allowFail: true })
    if (current.status === 0) {
      const existing = current.stdout
        .toString('utf-8')
        .split('\n')
        .filter((_, index, lines) => index < lines.length - 1)
      if (existing.length === wanted.length && existing.every((value, i) => value === wanted[i])) {
        return
      }
      // Leave another usable checkout's helper alone so parallel checkouts do
      // not ping-pong global config. Rewrite only malformed or stale entries.
      if (
        existing.length === wanted.length &&
        existing[0] === '' &&
        helperEntryUsable(existing[1])
      ) {
        return
      }
      runGit(cwd, ['config', scope, '--unset-all', key], { allowFail: true })
    }
    runGit(cwd, ['config', scope, '--add', key, ''])
    runGit(cwd, ['config', scope, '--add', key, helper])
    if (scope === '--global' && !process.argv.includes('--json')) {
      process.stderr.write(
        `note: added a git credential helper for ${origin.host} to your global git config so ` +
          `plain \`git clone\`/\`git push\` to DeepSpace authenticate. ` +
          `Undo with: git config --global --unset-all ${key}\n`,
      )
    }
  } catch {
    // Best effort: wrapped transfers remain authenticated without the helper.
  }
}

/**
 * Point one platform source remote at this app, install its host-scoped
 * credential helper, and — when the caller hands over its session token —
 * fill in the checkout's git identity.
 *
 * `token` is what marks a verb that will go on to COMMIT (or hand back a
 * committing recovery): those are the only ones allowed to write
 * `.git/config`, and every one of them already resolves a token before it gets
 * here. Read-only verbs pass none and nothing is written. Folding the identity
 * step in is what makes it a chokepoint — as a separate call it was an
 * adjacent line each caller had to remember.
 */
export function ensureSpaceRemote(
  cwd: string,
  appId: string,
  remote = SPACE_REMOTE,
  token?: string,
): string {
  const url = repoUrl(appId)
  const exists = checkSpaceRemote(cwd, appId, remote)
  if (!exists) {
    runGit(cwd, ['remote', 'add', remote, url])
    checkSpaceRemote(cwd, appId, remote)
  }
  if (token) ensureGitIdentity(cwd, token)
  installCredentialHelper(cwd, url)
  return url
}

// Git config and tracking refs are shared across linked worktrees. Never
// rewrite an existing destination, including silent pushurl overrides.
// Do not include remote URLs in errors: they can contain credentials.
export function checkSpaceRemote(cwd: string, appId: string, remote: string): boolean {
  const url = repoUrl(appId)
  const current = runGit(cwd, ['remote', 'get-url', '--all', remote], { allowFail: true })
  const existing = current.status === 0 ? current.stdout.toString().trimEnd() : null
  if (existing !== url) {
    const owned = declaredAppIds(cwd)
    if (owned.size > 0 && !owned.has(appId)) {
      throw new InputError(
        `This checkout declares ${[...owned].join(', ')}, but this command targets ${appId}. ` +
          `Work on ${appId} from its own checkout (\`deepspace clone ${appId}\` into a new directory), ` +
          'or fork this checkout with `deepspace app init --new-id`.',
        'app_checkout_mismatch',
      )
    }
    if (existing === null) {
      if (remote === SPACE_REMOTE && appSourceRemote(cwd, appId) !== remote)
        throw new InputError('This command requires a dedicated checkout for a named app.', 'app_checkout_mismatch')
      return false
    }
  }
  const push = runGit(cwd, ['remote', 'get-url', '--push', '--all', remote], { allowFail: true })
  if (existing !== url || push.status !== 0 || push.stdout.toString().trimEnd() !== url)
    throw new InputError(
      `Git remote '${remote}' has a different or additional destination. It is shared by linked worktrees. ` +
        `Inspect its fetch and push URLs and explicitly rename the existing remote before targeting ${appId}. No push was attempted.`,
      'remote_destination_conflict',
    )
  return true
}

/** Remove only this exact app's now-obsolete cloud remote. */
export function removeSpaceRemote(cwd: string, appId: string, remote: string): boolean {
  if (!checkSpaceRemote(cwd, appId, remote)) return false
  runGit(cwd, ['remote', 'remove', remote])
  return true
}

/**
 * Fill in whichever half of the checkout's Git identity is missing, from the
 * caller's session token. A checkout on a machine with no global identity —
 * or a half-configured one (a global user.name and no email dies on the same
 * "unable to auto-detect email address") — cannot commit or merge, including
 * the `git pull` a divergence refusal hands back as its recovery.
 *
 * Called from `ensureSpaceRemote` — which passes the token exactly for the
 * verbs that go on to commit — and once pre-remote from `init`, for the
 * scaffold's first commit. `--local` scope — shared by every linked
 * worktree of the checkout, which is what land-from-a-worktree needs — and per
 * key, so anything the user set is never overwritten.
 *
 * `user.useConfigOnly=true` is respected: that flag means "never guess my
 * identity", and guessing anyway — silently, in a repo the user deliberately
 * left unconfigured — is precisely what it exists to prevent.
 */
export function ensureGitIdentity(cwd: string, token: string): void {
  try {
    const configured = (key: string): boolean =>
      runGit(cwd, ['config', '--get', key], { allowFail: true }).stdout.toString('utf-8').trim() !==
      ''
    const missingName = !configured('user.name')
    const missingEmail = !configured('user.email')
    if (!missingName && !missingEmail) return
    // `--type=bool` because git accepts true|yes|on|1 and a bare key; a
    // literal string compare would honor only `= true` and quietly overwrite
    // every other spelling of the same intent.
    if (
      runGit(cwd, ['config', '--get', '--type=bool', 'user.useConfigOnly'], { allowFail: true })
        .stdout.toString('utf-8')
        .trim() === 'true'
    ) {
      return
    }
    const payload = decodeJwtPayload<{ email?: string; name?: string }>(token)
    if (!payload.email) return
    if (missingName) {
      runGit(cwd, ['config', '--local', 'user.name', payload.name || payload.email], {
        allowFail: true,
      })
    }
    if (missingEmail) {
      runGit(cwd, ['config', '--local', 'user.email', payload.email], { allowFail: true })
    }
    // Say it out loud, with the undo — this writes to a file the user owns.
    // To STDERR, always: `--json` promises exactly one document on stdout, and
    // a chatty repair on the commonest bootstrap path (the first `--json` call
    // in a fresh clone) makes that document unparseable. The undo names only
    // the keys THIS call wrote (a hand-set user.name must survive the paste),
    // and quotes the path so it survives a checkout with spaces in it.
    const wrote = [...(missingEmail ? ['user.email'] : []), ...(missingName ? ['user.name'] : [])]
    const dir = /^[A-Za-z0-9_./:@-]+$/.test(cwd) ? cwd : shQuote(cwd)
    const undo = wrote.map((key) => `git -C ${dir} config --local --unset ${key}`).join(' && ')
    process.stderr.write(
      `Git identity for this checkout set from your DeepSpace login (${payload.email}).\n` +
        `  Undo with: ${undo}\n`,
    )
  } catch {
    // Undecodable token, unreadable config, or a non-repo cwd — leave Git as it is.
  }
}
