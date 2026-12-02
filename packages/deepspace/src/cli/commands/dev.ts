/**
 * deepspace dev start [--port N]
 *
 * Starts local development:
 *   1. Ensures you're logged in
 *   2. Writes .dev.vars pointing to the production platform workers
 *   3. Starts vite dev (Cloudflare Vite plugin runs the worker in-process)
 *
 *   deepspace dev start                   # port 5173 (strict)
 *   deepspace dev start --port 5180       # bind to a different port (multi-app dev)
 *   deepspace dev start --host 0.0.0.0    # bind an explicit interface (containers)
 *
 * Port is `--port` > $DEEPSPACE_PORT > a stable linked-worktree port > 5173,
 * so Codex, Claude, and ordinary Git worktrees do not collide with a primary
 * checkout server. We always pass --strictPort to vite so a busy port
 * fails loudly instead of silently jumping to 5174 (which would diverge from
 * anything Playwright/test config is expecting).
 *
 * Defined with the command runtime (lib/command.ts) so every PREFLIGHT failure
 * (no app dir, logged out, port busy, secrets refresh) carries a slug and a
 * `--json` envelope. The server itself is long-running, so `--json` emits TWO
 * envelopes: a readiness line (`{"ok":true,"ready":true,"url":…}`) the moment
 * the port answers — the only moment a caller waiting to drive the server can
 * use — and the runtime's own result envelope once vite exits. Vite's output
 * streams through inherited stdio and is never buffered or suppressed, so the
 * exit envelope is the LAST line, not the only one.
 */

import { registerForLocalRun } from '../lib/app-registration'
import { existsSync, readFileSync, statSync, watch } from 'node:fs'
import { resolve, basename, join, sep } from 'node:path'
import spawn from 'cross-spawn'
import { ensureToken, loginAction } from '../auth'
import { detectAppName, findAppDir, findChildApps } from '../lib/app-context'
import { readAppId } from '../lib/app-identity'
import {
  detectClaudeWorktree,
  detectLinkedWorktree,
  deriveWorktreePort,
  upsertWorktreeLaunchConfig,
  writeLaunchConfigIfMissing,
} from '../lib/launch-config'
import { DEPLOY_URL } from '../env'
import { writeDevVars } from '../lib/dev-vars'
import { decodeJwtPayload } from '../../shared/jwt'
import { isNetworkFailure } from '../lib/cli-errors'
import { ensureInstallReady } from '../lib/install-status'
import { preflightNodeVersion, preflightWindowsWorkerd } from '../lib/preflight'
import { removeMacosJunk } from '../lib/macos-junk'
import { refreshSecretsCache, resolveSecretsConfigName, secretsCacheSource } from '../lib/secrets'
import { lintProjectSchemas, formatSchemaLintFindings } from '../lib/schema-lint'
import {
  DEFAULT_PORT,
  ensurePortFree,
  resolveDevServerPort,
  waitForPortListening,
} from '../lib/port'

/** What vite's bare `--host` means: every interface. */
const DEFAULT_DEV_HOST = '0.0.0.0'

/** Long enough for a cold vite + workerd start, short enough to still be news. */
const READINESS_TIMEOUT_MS = 120_000
import {
  devVarsPathFor,
  prepareWranglerEnvConfig,
  wranglerViteEnv,
  type PreparedWranglerEnvConfig,
} from '../lib/wrangler-env'
import { defineDeepspaceCommand, Refusal } from '../lib/command'

/**
 * The "no wrangler.toml here" refusal, shared verbatim by `dev` and `test` —
 * the same `not_in_app_repo` code every other command gives this state.
 * Multi-line on purpose: the sibling-app suggestions are the whole point of
 * the message, and the runtime appends the slug to its last line.
 */
export function noAppDirRefusal(start: string): Refusal {
  const children = findChildApps(start)
  const lines = [`No wrangler.toml found at or above ${start}.`]
  if (children.length > 0) {
    lines.push('Did you mean to run inside one of these app directories?')
    for (const c of children) lines.push(`  cd ${c}`)
  } else {
    lines.push('Run from a DeepSpace app directory (one containing wrangler.toml).')
  }
  return new Refusal(lines.join('\n'), 'not_in_app_repo')
}

export function devExitSucceeded(code: number | null, stopping: boolean): boolean {
  return stopping || code === null || code === 0
}

/**
 * What `dev start` does when vite exits.
 *
 * Vite exits when it restarts (a wrangler.toml, .dev.vars or documentation
 * domain change) while the Worker graph cannot load, for example on one
 * agent's half-written import in a dev server others share. A server that
 * was serving is therefore restarted once a file changes; one that never
 * came up is a startup failure, so a caller starting a broken app gets
 * `dev_server_failed` rather than a server that waits forever.
 */
export function devExitNext(
  code: number | null,
  stopping: boolean,
  everReady: boolean,
): 'done' | 'failed' | 'restart' {
  if (devExitSucceeded(code, stopping)) return 'done'
  return everReady ? 'restart' : 'failed'
}

/** Paths whose changes cannot fix a crashed Worker graph (generated or vendored). */
const IGNORED_RESTART_PATH =
  /^(?:\.git|\.wrangler|\.deepspace|node_modules|dist|public\/_documentation(?:-root)?|test-results)(?:\/|$)/

/** Resolve true on the first relevant file change in the app, false once `signal` aborts. */
function waitForAppChange(appDir: string, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolveChange) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const watcher = watch(appDir, { recursive: true }, (_event, filename) => {
      if (!filename) return
      if (IGNORED_RESTART_PATH.test(filename.split(sep).join('/'))) return
      if (timer) clearTimeout(timer)
      // Editors write in bursts; restart once the burst settles.
      timer = setTimeout(() => {
        watcher.close()
        resolveChange(true)
      }, 400)
    })
    signal.addEventListener(
      'abort',
      () => {
        if (timer) clearTimeout(timer)
        watcher.close()
        resolveChange(false)
      },
      { once: true },
    )
  })
}

/** The `.dev.vars` an earlier `dev start` wrote, reused because the platform is unreachable. */
export interface OfflineDevVars {
  path: string
  writtenAt: Date
  reason: string
}

/** What this `dev start` selected: the secrets config and the Wrangler env whose app id it runs. */
export interface DevSelection {
  secretsConfig: string
  wranglerEnv?: string
}

/**
 * Whether `dev start` may run on the `.dev.vars` an earlier start wrote,
 * because refreshing it failed only for lack of a network.
 *
 * Refreshing needs auth.deep.space and the deploy service (a fresh session
 * token, the app's secrets, the owner and identity tokens), but serving the
 * app locally needs none of them once `.dev.vars` exists. Refusing to start
 * turned every network blip — routine for developers in mainland China —
 * into a dead dev server for everyone sharing it. A refusal from a service
 * that answered (logged out, no access, unknown app) still stops the start;
 * so does an outage with no `.dev.vars` to fall back on.
 *
 * There is one `.dev.vars` for every Wrangler env, so the file on disk may
 * hold another selection's secrets: a start with `--env staging` after a
 * production one would run the staging slot on production secrets. A file
 * whose secrets block names a different config or app is refused, with the
 * outage as the reason (`network_error`).
 */
export function offlineDevVars(
  err: unknown,
  appDir: string,
  selection: DevSelection,
): OfflineDevVars | null {
  if (!isNetworkFailure(err)) return null
  const path = devVarsPathFor(appDir)
  if (!existsSync(path)) return null
  const reason = err instanceof Error ? err.message : String(err)
  const written = secretsCacheSource(readFileSync(path, 'utf8'))
  if (written) {
    let appId: string | null = null
    try {
      appId = readAppId(appDir, selection.wranglerEnv)
    } catch {
      // An unreadable id cannot vouch for the file; the config check still applies.
    }
    if (written.configName !== selection.secretsConfig || (appId !== null && written.appId !== appId)) {
      throw new Refusal(
        `Could not reach the DeepSpace platform (${reason}). The .dev.vars on disk holds secrets ` +
          `config "${written.configName}" of ${written.appId}, and this start selects config ` +
          `"${selection.secretsConfig}"${appId ? ` of ${appId}` : ''}, so it cannot start offline ` +
          'on it. Reconnect and start again, or start with the --env / --secrets-config that wrote it.',
        'network_error',
      )
    }
  }
  return { path, writtenAt: statSync(path).mtime, reason }
}

export default defineDeepspaceCommand({
  meta: {
    name: 'dev',
    description: 'Start local development server',
  },
  args: {
    dir: {
      type: 'positional',
      description: 'App directory (default: current directory)',
      required: false,
    },
    env: {
      type: 'string',
      alias: 'e',
      description:
        'wrangler.toml [env.<name>] block to run (e.g. --env staging). ' +
        "Applies the env's overrides at build time.",
      required: false,
    },
    'secrets-config': {
      type: 'string',
      description:
        'App secrets config to materialize (default: the --env name, or "prd"). ' +
        'Use this when the service plane and Wrangler app slot are intentionally different.',
      required: false,
    },
    port: {
      type: 'string',
      description: `Port to bind (default ${DEFAULT_PORT}, or $DEEPSPACE_PORT)`,
      required: false,
    },
    host: {
      type: 'string',
      description: `Interface to bind (default ${DEFAULT_DEV_HOST} — reachable from outside a container)`,
      required: false,
    },
    force: {
      type: 'boolean',
      description:
        "Rebuild Vite's dependency cache (node_modules/.vite) before starting — for page loads stuck on /node_modules/.vite/deps after adding a dependency",
      default: false,
    },
  },
  async run({ args }) {
    const say = (line: string) => {
      if (!args.json) console.log(line)
    }
    preflightNodeVersion('dev start')
    const wranglerEnv =
      typeof args.env === 'string' && args.env.trim() ? args.env.trim() : undefined
    const secretsConfig = resolveSecretsConfigName(args['secrets-config'], wranglerEnv)
    const host =
      typeof args.host === 'string' && args.host.trim() ? args.host.trim() : DEFAULT_DEV_HOST

    // Resolve the app root by walking up from the requested dir (default cwd),
    // so running from a subdirectory still works instead of hard-failing.
    const start = resolve((args.dir as string | undefined) ?? '.')
    const appDir = findAppDir(start)
    if (!appDir) {
      throw noAppDirRefusal(start)
    }

    const junk = removeMacosJunk(appDir)
    if (junk > 0) say(`Removed ${junk} macOS metadata file(s) (._*, .DS_Store)`)

    // Inside a Claude Code worktree the desktop preview tool reads only the
    // MAIN repo's launch.json and would serve the main repo's stale code
    // (anthropics/claude-code#56688) — so upsert a cwd-pinned entry there.
    // Explicit --port and $DEEPSPACE_PORT are honored before any derived
    // worktree default. Otherwise a stable per-worktree port (bumped past
    // other Claude launch entries' ports)
    // avoids colliding with a main-repo server. This run binds the same port
    // the entry advertises, so the preview tool can attach to an
    // already-running worktree server instead of spawning a duplicate.
    const worktree = detectClaudeWorktree(appDir)
    const linkedWorktree = detectLinkedWorktree(appDir)
    const explicitPort = Boolean(args.port)
    const configuredPort = explicitPort || Boolean(process.env.DEEPSPACE_PORT)
    let port = resolveDevServerPort({
      arg: args.port as string | undefined,
      worktree: () => (linkedWorktree ? deriveWorktreePort(linkedWorktree.worktreeRoot) : null),
    })
    if (worktree) {
      const upserted = upsertWorktreeLaunchConfig(
        worktree.mainRepoRoot,
        worktree.worktreeName,
        appDir,
        {
          port,
          probePort: !configuredPort,
          extraArgs: [...(wranglerEnv ? ['--env', wranglerEnv] : [])],
        },
      )
      if (upserted) {
        port = upserted.port
        say(
          `Claude worktree detected — preview tool: use preview_start with name "${upserted.entryName}" (port ${upserted.port})`,
        )
      } else if (!args.json) {
        console.warn(
          `Warning: could not update ${join(worktree.mainRepoRoot, '.claude', 'launch.json')} ` +
            `(malformed or unwritable) — the Claude preview tool may serve the main repo's code ` +
            `instead of this worktree.`,
        )
      }
    }

    // Seed an app-local .claude/launch.json (only if absent) so the Claude Code
    // preview tool launches this app on the resolved port, instead of walking
    // up and latching onto an ancestor repo's config. With an explicit --port,
    // also update the existing entry so `kill` and the preview tool track the
    // port we actually bind (DEV-3).
    writeLaunchConfigIfMissing(appDir, detectAppName(appDir) ?? basename(appDir), port, {
      updatePort: explicitPort,
    })

    // Install state BEFORE auth: a live concurrent install must be reported
    // as install_in_progress, not hidden behind not_authenticated on the
    // coldest first run (2026-08-28 coldstart AX F1) — and the heal's work is
    // never wasted on a logged-out user, because the install has to happen
    // before dev can run regardless of how auth turns out.
    ensureInstallReady(appDir)

    // ensureToken's refusal already carries the canonical wording, code, and
    // login action — so it is rethrown untouched, and re-tagging here would
    // mislabel a coded `network_error` transport failure as a logout. Only an
    // unreachable auth service with an earlier `.dev.vars` on disk is
    // absorbed (see offlineDevVars). The decode below keeps its own guard.
    const selection: DevSelection = { secretsConfig, wranglerEnv }
    let offline: OfflineDevVars | null = null
    let token: string | undefined
    try {
      token = await ensureToken()
    } catch (err) {
      offline = offlineDevVars(err, appDir, selection)
      if (!offline) throw err
    }

    let payload: { sub: string; name?: string; email?: string } | undefined
    if (token !== undefined) {
      try {
        payload = decodeJwtPayload<{ sub: string; name?: string; email?: string }>(token)
      } catch {
        throw new Refusal(
          'Malformed session token. Run `deepspace auth login` again.',
          'not_authenticated',
          { action: loginAction() },
        )
      }
    }
    // `--env` selects which `[env.<name>]` block of wrangler.toml we apply
    // (renames the app, swaps vars, etc.). Surface it in the startup log so
    // it's obvious which app slot a session is hitting when it's set.
    if (payload) say(`Logged in as ${payload.name ?? payload.email}`)
    if (wranglerEnv) say(`Wrangler env: ${wranglerEnv}`)
    say(`Secrets config: ${secretsConfig}`)
    say(`Port: ${port}`)
    if (host !== DEFAULT_DEV_HOST) say(`Host: ${host}`)

    // AFTER the heal: the lint esbuild-bundles src/schemas.ts, which needs
    // node_modules — before the reorder, the first run on a fresh clone (the
    // run the heal exists for) always skipped the one check that catches
    // shipping privacy bugs.
    const lintFindings = await lintProjectSchemas(appDir)
    if (lintFindings && lintFindings.length > 0 && !args.json) {
      for (const line of formatSchemaLintFindings(lintFindings)) console.warn(line)
    }

    if (payload && token !== undefined) {
      try {
        // Refresh the app-store secrets cache (config = wrangler env, or
        // 'prd'). An id-less checkout heals here: apps register on first
        // use, so a fresh scaffold's `dev start` needs no `app init` step.
        let generatedSecretsCache: string | undefined
        // Local-first for an EXISTING id; an id-less checkout whose mint
        // failed refuses with the mint's own cause (see registerForLocalRun).
        const appIdForSecrets = await registerForLocalRun(appDir, token, wranglerEnv)
        if (appIdForSecrets) {
          try {
            const refreshed = await refreshSecretsCache(
              DEPLOY_URL,
              token,
              appIdForSecrets,
              wranglerEnv,
              secretsConfig,
            )
            generatedSecretsCache = refreshed.rendered
            if (refreshed.summary) say(refreshed.summary)
          } catch (err: unknown) {
            // An outage is decided by the outer catch; anything else is a
            // real secrets refusal.
            if (isNetworkFailure(err) && existsSync(devVarsPathFor(appDir))) throw err
            throw new Refusal(
              `Failed to refresh app secrets: ${err instanceof Error ? err.message : String(err)}`,
              'secrets_refresh_failed',
            )
          }
        }

        // CLI-001: an unresolvable id surfaces as writeDevVars' own Refusal,
        // already carrying the env-aware `app init` action.
        await writeDevVars(appDir, payload.sub, token, wranglerEnv, {
          generatedSecretsCache,
        })
      } catch (err) {
        offline = offlineDevVars(err, appDir, selection)
        if (!offline) throw err
      }
    }
    if (offline && !args.json) {
      console.warn(
        `Could not reach the DeepSpace platform (${offline.reason}).\n` +
          `Starting with the .dev.vars written ${offline.writtenAt.toLocaleString()}: secrets ` +
          'changed since then are not loaded, and sign-in, AI and integration calls need the ' +
          'network. Restart `deepspace dev start` once the connection is back to refresh it.',
      )
    }
    // Machine form of the same fact, for the readiness and exit envelopes.
    const offlineFields = offline
      ? { offline: true, devVarsWrittenAt: offline.writtenAt.toISOString() }
      : {}
    // prepareWranglerEnvConfig throws typed errors that already carry slugs;
    // let them through untouched rather than flattening them to a message.
    const wranglerConfig: PreparedWranglerEnvConfig = prepareWranglerEnvConfig(appDir, wranglerEnv, {
      localRuntime: true,
    })
    preflightWindowsWorkerd(appDir)

    // Pre-probe the port so a collision gets a friendly remedy instead of
    // vite's raw --strictPort EADDRINUSE stack trace (DEV-5).
    try {
      await ensurePortFree(port, host)
    } catch (err) {
      wranglerConfig.cleanup()
      throw err
    }

    // 0.0.0.0 is a bind address, not an address to fetch — name the loopback
    // the caller can actually open.
    const url = `http://${host === DEFAULT_DEV_HOST ? 'localhost' : host}:${port}`
    say('Starting dev server...\n')

    // --clearScreen false: vite would otherwise wipe the CLI's own preflight
    // output (secrets summary, port choice) the moment it boots.
    const startVite = (force: boolean) =>
      spawn(
        'npx',
        [
          'vite',
          '--port',
          String(port),
          '--strictPort',
          '--host',
          host,
          '--clearScreen',
          'false',
          ...(force ? ['--force'] : []),
        ],
        {
          cwd: appDir,
          stdio: 'inherit',
          // DEEPSPACE_DEV_SUPERVISED: deepspaceBuild() exits on a failed
          // in-place restart (which would otherwise leave a server answering
          // 404) because this loop starts a fresh one.
          env: wranglerViteEnv(process.env, wranglerConfig, {
            DEEPSPACE_PORT: String(port),
            DEEPSPACE_DEV_SUPERVISED: '1',
          }),
        },
      )
    let vite = startVite(Boolean(args.force))
    // The readiness envelope. `--json` used to emit nothing until the server
    // had already exited, which is the one moment a caller waiting to drive it
    // cannot use. Printed the instant the port answers; the runtime's exit
    // envelope still lands last, as documented above.
    //
    // A timeout emits a REFUSAL rather than nothing: a caller blocking on this
    // line has no other signal, so silence would hang it for as long as vite
    // stays up. Not fatal — vite may still come up late, and the exit envelope
    // remains authoritative.
    //
    // The poller must not outlive vite: the runtime no longer force-exits
    // (lib/command.ts), so its ref'd probe socket/timer would hold the process
    // open for up to READINESS_TIMEOUT_MS after a vite that died before the
    // port ever answered. Aborted on vite close — silently, exactly like the
    // old process.exit: vite's exit envelope is the caller's signal then.
    //
    // The same probe tells supervision whether this server ever served.
    let everReady = false
    const readiness = new AbortController()
    void waitForPortListening(port, host, READINESS_TIMEOUT_MS, readiness.signal).then(
      (ready) => {
        if (readiness.signal.aborted) return
        everReady = ready
        if (args.json) {
          console.log(
            JSON.stringify(
              ready
                ? { ok: true, ready: true, url, port, host, appDir, ...offlineFields }
                : {
                    ok: false,
                    code: 'dev_server_not_ready',
                    error: `The dev server did not answer on ${url} within ${READINESS_TIMEOUT_MS / 1000}s.`,
                    url,
                    port,
                    host,
                    appDir,
                  },
            ),
          )
        }
      },
    )
    let stopping = false
    const stopped = new AbortController()
    // A generated config (an `--env` run, or one without manifest-only
    // bindings) is what the Cloudflare plugin watches, so carry wrangler.toml
    // edits into it; the plugin then restarts as it does for wrangler.toml.
    let configTimer: ReturnType<typeof setTimeout> | undefined
    const configWatcher = wranglerConfig.configPath
      ? watch(join(appDir, 'wrangler.toml'), () => {
          if (configTimer) clearTimeout(configTimer)
          configTimer = setTimeout(() => {
            try {
              wranglerConfig.refresh()
            } catch (err) {
              console.error(
                `[deepspace] wrangler.toml change not applied: ${err instanceof Error ? err.message : String(err)}`,
              )
            }
          }, 200)
        })
      : undefined
    const stop = () => {
      stopping = true
      stopped.abort()
      vite.kill()
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)

    // `dev` runs until vite exits for good (Ctrl-C, or a crash before it ever
    // served). Await that instead of exiting from the close handler: the
    // runtime owns exit codes now, and a body that called process.exit would
    // skip the envelope entirely.
    let code: number | null
    while (true) {
      const running = vite
      code = await new Promise<number | null>((res) => running.on('close', res))
      if (devExitNext(code, stopping, everReady) !== 'restart') break
      if (!args.json) {
        console.warn(
          `\n[deepspace] The dev server stopped (exit code ${code}), usually because the Worker ` +
            'could not load during a restart (an import of a missing file, a syntax error). ' +
            'Fix the error above: it starts again on the next file change.\n',
        )
      }
      if (!(await waitForAppChange(appDir, stopped.signal))) break
      say('[deepspace] Restarting the dev server...\n')
      vite = startVite(false)
    }
    if (configTimer) clearTimeout(configTimer)
    configWatcher?.close()
    wranglerConfig.cleanup()
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    readiness.abort()
    // A signal-terminated vite reports code null — that's Ctrl-C, i.e. the
    // normal way this command ends, so it stays a success.
    if (!devExitSucceeded(code, stopping)) {
      throw new Refusal(`Dev server exited with code ${code}.`, 'dev_server_failed', {
        extra: { port, appDir, exitCode: code },
      })
    }
    return {
      data: {
        port,
        host,
        url,
        appDir,
        wranglerEnv: wranglerEnv ?? null,
        secretsConfig,
        ...offlineFields,
      },
    }
  },
})
