/**
 * App registration — minting the server-registered id and stamping it into
 * wrangler.toml. Nothing registers "at the beginning": the ONE chokepoint
 * every verb resolves its local app through ({@link ensureAppRegistered}, via
 * `resolveAppTarget`) heals an id-less checkout by registering it on first
 * use, so `npm create` → `secrets set` → `deploy` (in any order) never needs
 * an explicit `deepspace app init`. `app init` remains the explicit spelling,
 * and the only path that can REPLACE an id (`--new-id` forks).
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { processAlive } from './install-status'
import { Refusal } from './cli-errors'
import { join } from 'node:path'
import { DEEPSPACE_ENV, DEPLOY_URL } from '../env'
import { decodeJwtPayload } from '../../shared/jwt'
import { ApiError, apiFetch } from './api'
import { APP_ID_RE, APP_ID_PLACEHOLDER, planAppIdWrite, readAppIdentity } from './app-identity'
import { appStateDir } from './app-state'
import { runGit } from './git/process'
import { ensureGitIdentity } from './vc-remote'
import { parse as parseToml } from 'smol-toml'
import { readAppIdVar, type WranglerConfig } from './wrangler-env'

interface RegistrationOptions {
  commitScaffold?: boolean
  // Only explicit init may replace an id or adopt a non-scaffold config.
  explicit?: { force: boolean; expected: unknown }
}

/** Persist the intent before contacting the registry. A lost response or
 * interrupted local write replays the same mint on the next invocation. */
function registrationIntent(
  appDir: string,
  token: string,
  env: string | undefined,
  current: unknown,
) {
  let subject: string | undefined
  try {
    subject = decodeJwtPayload<{ sub?: string }>(token).sub
  } catch {
    // Opaque credentials are still isolated by the server's authenticated owner.
  }
  const scope = createHash('sha256')
    .update(JSON.stringify([DEPLOY_URL, subject, env, current]))
    .digest('hex')
  const file = join(appStateDir(appDir), 'mint-' + scope)
  if (existsSync(file)) {
    const key = readFileSync(file, 'utf8')
    if (!/^[0-9a-f-]{36}$/.test(key))
      throw new Refusal('Invalid pending registration key.', 'invalid_key')
    return { file, key }
  }
  const key = randomUUID()
  const temp = file + '.' + key
  try {
    writeFileSync(temp, key, { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
  return { file, key }
}

// A committed placeholder would register a different app in each clone.
// Inspect only the selected environment. Other slots are independent apps.
export function hasCommittedPlaceholder(appDir: string, env?: string): boolean {
  try {
    const file = runGit(appDir, ['show', 'HEAD:./wrangler.toml'], { allowFail: true })
    if (file.status !== 0) return false
    const config = parseToml(file.stdout.toString('utf8')) as WranglerConfig
    return readAppIdVar(config, env) === APP_ID_PLACEHOLDER
  } catch {
    // No Git history or no parseable committed config.
    return false
  }
}

/** The registering account, named: registration spends that account's quota
 *  slot, and on a machine with two logins the hazard the announcement exists
 *  to catch — registering under the wrong one — is invisible without the
 *  email (v0.26.0 AX, both host lanes). Falls back to the generic phrase for
 *  an undecodable token. One helper so `app init` and the first-use resolver
 *  announce identically. */
export function accountLabel(token: string): string {
  try {
    return decodeJwtPayload<{ email?: string }>(token).email ?? 'your account'
  } catch {
    return 'your account'
  }
}

/** Only explicit init can adopt an undeclared slot or replace a previous id.
 * First use requires an uncommitted placeholder in the selected environment.
 * Recheck eligibility after taking the lock so overlapping invocations agree. */
export async function ensureAppRegistered(
  appDir: string,
  token: string,
  wranglerEnv?: string,
  opts: RegistrationOptions = {},
): Promise<{ appId: string; minted: boolean; committedScaffold: boolean } | null> {
  const { explicit } = opts
  if (!explicit?.force) {
    const { appId, placeholder } = readAppIdentity(appDir, wranglerEnv)
    if (appId) return { appId, minted: false, committedScaffold: false }
    if (!explicit && !placeholder) return null
  }
  const release = await acquireMintLock(appDir)
  try {
    const plan = planAppIdWrite(appDir, wranglerEnv, explicit?.force)
    if (plan.existing) return { appId: plan.existing, minted: false, committedScaffold: false }
    if (!explicit && (plan.current !== APP_ID_PLACEHOLDER || hasCommittedPlaceholder(appDir, wranglerEnv))) {
      return null
    }
    if (explicit && !isDeepStrictEqual(explicit.expected, plan.current)) {
      throw new Refusal(
        'The selected app changed during registration. Review wrangler.toml and retry.',
        'config_changed',
      )
    }
    const intent = registrationIntent(appDir, token, wranglerEnv, plan.current)
    const response = await apiFetch<{ appId?: unknown }>(DEPLOY_URL, token, '/api/apps/mint', {
      method: 'POST',
      headers: { 'Idempotency-Key': intent.key },
      signal: AbortSignal.timeout(30_000),
    }).catch((error: unknown) => {
      // Only a definitive rejection invalidates the key. Keep it on timeouts,
      // generic conflicts and malformed replies so retries cannot double mint.
      if (!(error instanceof ApiError && error.status === 409 && error.code === 'registration_inactive')) {
        throw error
      }
      rmSync(intent.file, { force: true })
      throw new Refusal(
        'The previous registration was transferred or undeployed. No replacement was created. ' +
          'Check the account and app. Retry only if you want to register a new app.',
        error.code,
      )
    })
    const appId = response?.appId
    if (typeof appId !== 'string' || !APP_ID_RE.test(appId)) {
      throw new Refusal('Registration returned an invalid app id.', 'invalid_response')
    }
    try {
      plan.write(appId)
    } catch (error) {
      throw new Refusal(
        `Registered ${appId}, but could not update wrangler.toml: ${error instanceof Error ? error.message : String(error)} Review the file and retry with the same account.`,
        'registration_write_failed',
        { extra: { appId, wranglerEnv } },
      )
    }
    rmSync(intent.file, { force: true })
    const committedScaffold = opts.commitScaffold === true && commitScaffoldIfUnborn(appDir, token)
    if (!explicit) {
      process.stderr.write(
        `Registered ${appId}${wranglerEnv ? ` (env: ${wranglerEnv})` : ''} on ${DEEPSPACE_ENV} to ` +
          `${accountLabel(token)} — apps register on first use` +
          (committedScaffold ? '; initial scaffold commit created' : '') +
          '.\n',
      )
    }
    return { appId, minted: true, committedScaffold }
  } finally {
    release()
  }
}

/** Never mint without owning the lock. A unique owner file prevents a
 * concurrent stale-lock cleanup from unlinking the next holder's lock. */
async function acquireMintLock(appDir: string): Promise<() => void> {
  const dir = join(appStateDir(appDir), 'register.lock')
  const owner = process.pid + '-' + randomUUID()
  // Publish only a nonempty directory. A crash between mkdir and writing the
  // marker must never leave an anonymous lock behind.
  const pending = dir + '.' + owner
  mkdirSync(pending)
  let acquired = false
  try {
    writeFileSync(join(pending, owner), '', { flag: 'wx' })
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      try {
        renameSync(pending, dir)
        acquired = true
        return () => {
          renameSync(dir, pending)
          rmSync(pending, { recursive: true, force: true })
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        // Windows refuses renaming onto a directory with EPERM/EACCES.
        if (
          code !== 'EEXIST' &&
          code !== 'ENOTEMPTY' &&
          !((code === 'EPERM' || code === 'EACCES') && existsSync(dir))
        )
          throw error
      }
      try {
        const files = readdirSync(dir)
        const holder = files.length === 1 && /^(\d+)-[0-9a-f-]{36}$/.exec(files[0])
        if (!files.length || (holder && !processAlive(Number(holder[1])))) {
          if (holder) rmSync(join(dir, holder[0]))
          rmdirSync(dir)
          continue
        }
      } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? ''))
          throw error
      }
      await sleep(100)
    }
    throw new Refusal(
      'Another registration holds .deepspace/register.lock. Retry when it has finished.',
      'registration_in_progress',
    )
  } finally {
    if (!acquired) rmSync(pending, { recursive: true, force: true })
  }
}

/** True exactly when the post-init `git commit … wrangler.toml` action would
 *  succeed. Asked of git itself via `--dry-run` rather than parsed out of
 *  porcelain codes: an untracked pathspec, a clean file, and a mid-merge
 *  partial commit (which git refuses even when wrangler.toml is not the
 *  conflicted file) all fail the dry run the same way they would fail the
 *  offered command, so the predicate cannot drift from git's behavior. */
export function wranglerConfigUncommitted(appDir: string): boolean {
  if (!existsSync(join(appDir, '.git'))) return false
  const dryRun = runGit(appDir, ['commit', '--dry-run', '-m', 'x', '--', 'wrangler.toml'], {
    allowFail: true,
  })
  return dryRun.status === 0
}

/**
 * Complete a scaffold that arrived with an UNBORN HEAD: the scaffolder
 * git-inits the repo but the initial commit waits for the app's identity, so
 * it happens here, with the id in place. Commits only in that exact state —
 * a repo with any history is the user's to commit.
 */
export function commitScaffoldIfUnborn(appDir: string, token: string): boolean {
  try {
    if (!existsSync(join(appDir, '.git'))) return false
    if (runGit(appDir, ['rev-parse', '--verify', 'HEAD'], { allowFail: true }).status === 0) {
      return false
    }
    // The one PRE-REMOTE identity write in the CLI: this runs before any
    // `space` remote exists. Every remote-bound verb gets its identity
    // through `ensureSpaceRemote`, which folds this in.
    ensureGitIdentity(appDir, token)
    if (runGit(appDir, ['add', '-A'], { allowFail: true }).status !== 0) return false
    // The commit takes the WHOLE worktree — on the normal flow the user has
    // already built their app before the first deploy, so calling it
    // "scaffold" misdescribed their own code as generated output, and the
    // silence made deploy #1 (auto-commits everything, reports dirty:false)
    // read inconsistent with deploy #2 (refuses dirty_worktree) — r1 linux
    // AX F-3. Say what is happening, name the count, keep one commit.
    const staged = runGit(appDir, ['diff', '--cached', '--name-only'], { allowFail: true })
    const count =
      staged.status === 0 ? staged.stdout.toString('utf-8').split('\n').filter(Boolean).length : 0
    process.stderr.write(
      `Creating the initial commit (${count} file${count === 1 ? '' : 's'} — the scaffold plus everything currently in the worktree).\n`,
    )
    const commit = runGit(
      appDir,
      ['commit', '-m', 'Initial commit (DeepSpace scaffold + working tree)', '--no-verify'],
      { allowFail: true },
    )
    return commit.status === 0
  } catch {
    // No git on PATH (or an unreadable repo): identity is registered either
    // way; the commit is a convenience, never a failure of registration.
    return false
  }
}
