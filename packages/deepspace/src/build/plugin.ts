/**
 * `deepspaceBuild()` — the one Vite plugin entry an app's build config needs.
 *
 * It carries the build-time wiring that is identical in every DeepSpace app
 * and belongs to the SDK's contract rather than to app code:
 *
 *   1. the app id `define` (see ./app-id) — so the browser is keyed to the
 *      environment THIS build targets, never a literal frozen at scaffold time;
 *   2. removing the preview `.dev.vars` the Cloudflare plugin drops beside the
 *      built worker — DeepSpace has one local runtime, so that second plaintext
 *      copy is not kept (`removeBuildDevVars` below; `deepspace deploy` calls
 *      the same function on the artifact it ships);
 *   3. the client `dedupe` hint — two copies of React (or better-auth) break
 *      the SDK's hooks, and which packages must be single-instance is the SDK's
 *      knowledge, not the app's;
 *   4. wasm imported through a package export (`pkg/wasm?module`) — see
 *      `resolveWasmModuleExport` below;
 *   5. a dev-server restart that fails — see `reportFailedRestarts` below;
 *   6. the CSS links each prerendered page needs — see ./prerendered-css.
 *
 * Housing these here means a future fix to any of them ships in an SDK version
 * bump, with no edit to — and no migration of — a single app.
 *
 * The return is a structural Vite plugin: typing it against `vite` would make
 * the SDK carry a Vite dependency it otherwise does not need, and Vite's
 * plugin hooks are optional and method-shaped, so a compatible object is
 * assignable to `PluginOption` where an app composes it.
 */

import { existsSync, lstatSync, readdirSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { appIdDefine } from './app-id'
import type { ResolveAppIdOptions } from './app-id'
import { prerenderedCss } from './prerendered-css'
import type { PrerenderedCssPlugin } from './prerendered-css'

/**
 * Delete Cloudflare's preview-only `.dev.vars` copy from ONE built worker dir.
 * Returns whether a file was removed; throws rather than following a symlink
 * or unlinking a directory, so a booby-trapped build output cannot make this
 * delete something else.
 *
 * TWO call sites, deliberately, and this is the single implementation they
 * share (they used to have one each, with only the CLI's carrying the symlink
 * guard):
 *
 *   1. `closeBundle` below — every `vite build` of an app that uses
 *      `deepspaceBuild()`, including plain `npm run build` in CI, so a generic
 *      archive step cannot pick the plaintext file up.
 *   2. `cli/commands/deploy/build.ts` — the AUTHORITATIVE one: it runs against
 *      the exact worker dir the deploy is about to read, covers apps that do
 *      not use this plugin, and fails the deploy (`build_output_unsafe`) when
 *      the path is unsafe.
 *
 * Neither subsumes the other — they have different lifetimes (any build vs.
 * the artifact that ships). See `docs/migrations/build-preview-secrets.md`.
 */
export function removeBuildDevVars(workerDir: string): boolean {
  const path = join(workerDir, '.dev.vars')
  if (!existsSync(path)) return false
  // lstat, not stat: a symlink reports as a link, not as its target's file.
  if (!lstatSync(path).isFile()) {
    throw new Error(`Refusing unsafe build secret path: ${path}`)
  }
  unlinkSync(path)
  return true
}

/**
 * Packages that must resolve to a single instance in the client graph. Two
 * Reacts throw "Cannot read properties of null (reading 'useState')"; two
 * better-auth clients split the session. The SDK owns this list because it is
 * the SDK's hooks and auth client that break when it is wrong.
 */
export const CLIENT_DEDUPE: readonly string[] = ['react', 'react-dom', 'better-auth']

/** The subset of Vite's `Plugin` this helper implements — declared locally so
 *  `deepspace/build` needs no `vite` dependency. Assignable to `PluginOption`. */
interface VitePluginLike {
  name: string
  enforce?: 'pre' | 'post'
  config(): { define: Record<string, string>; resolve: { dedupe: string[] } }
  resolveId: {
    order: 'pre'
    filter: { id: RegExp }
    handler(
      this: ResolveContextLike,
      source: string,
      importer: string | undefined,
      options: Record<string, unknown>,
    ): Promise<ResolvedIdLike | null>
  }
  configureServer(server: RestartableServerLike): void
  closeBundle(): void
}

/** The part of Vite's dev server `reportFailedRestarts` touches. */
interface RestartableServerLike {
  config: { logger: { error(message: string): void } }
  restart(forceOptimize?: boolean): Promise<void>
}

/** Exit code for "the dev server could not restart" — EX_TEMPFAIL. */
export const DEV_RESTART_FAILED_EXIT_CODE = 75

/**
 * Make a failed dev-server restart visible, and recoverable under
 * `deepspace dev`.
 *
 * Vite restarts in place when the Cloudflare plugin sees a wrangler config or
 * `.dev.vars` change. If the Worker cannot load at that moment (an import of
 * a missing file, a syntax error), Vite logs "server restart failed" and keeps
 * the old server — but its Worker runtime was already handed to the failed
 * instance, so every request answers 404 even after the file is fixed, until
 * someone restarts the process by hand. That wedged the dev server several
 * agents shared. A successful restart replaces `server.config` (Vite assigns
 * the new server onto the old object); an unchanged one means it failed.
 * Under `deepspace dev` (which sets DEEPSPACE_DEV_SUPERVISED) the process
 * then exits, and `deepspace dev` starts a fresh one on the next file change.
 */
export function reportFailedRestarts(server: RestartableServerLike): void {
  const restart = server.restart
  server.restart = async function (this: RestartableServerLike, ...args: [boolean?]) {
    const target = this ?? server
    const before = target.config
    await restart.apply(target, args)
    if (target.config !== before) return
    if (process.env.DEEPSPACE_DEV_SUPERVISED === '1') {
      target.config.logger.error(
        '[deepspace] The dev server could not restart (see the error above). Stopping it so ' +
          '`deepspace dev` can start it fresh once you fix the error.',
      )
      process.exit(DEV_RESTART_FAILED_EXIT_CODE)
    }
    target.config.logger.error(
      '[deepspace] The dev server could not restart (see the error above) and is no longer ' +
        'serving the Worker. Fix the error, then restart the dev server.',
    )
  }
}

interface ResolvedIdLike {
  id: string
  external?: boolean | 'absolute' | 'relative'
}

interface ResolveContextLike {
  environment?: { config?: { consumer?: string } }
  resolve(
    source: string,
    importer: string | undefined,
    options: Record<string, unknown>,
  ): Promise<ResolvedIdLike | null>
}

/** The Cloudflare plugin's CompiledWasm rule, which it tests on the raw specifier. */
const CLOUDFLARE_WASM_SPECIFIER = /\.wasm(\?module)?$/

/**
 * Resolve `import wasm from 'pkg/wasm?module'` — a package export that maps
 * to a `.wasm` file — so the Cloudflare plugin compiles it as a WebAssembly
 * module.
 *
 * The plugin matches its CompiledWasm rule against the specifier before
 * resolution, so only a specifier that itself ends in `.wasm` or
 * `.wasm?module` is recognized. A package-export specifier like
 * `@jitl/quickjs-wasmfile-release-sync/wasm?module` built, but `deepspace dev`
 * exited at boot with "Failed to parse source for import analysis … .wasm?module
 * file format" because the module runner fetched the binary as JavaScript.
 * This resolves the specifier without its query and, when it lands on a
 * `.wasm` file, re-resolves the absolute `….wasm?module` path so the
 * Cloudflare plugin's own rule handles it, in dev and in builds alike.
 * Client code is left alone: `?module` is a Worker-only import form.
 */
export async function resolveWasmModuleExport(
  this: ResolveContextLike,
  source: string,
  importer: string | undefined,
  options: Record<string, unknown>,
): Promise<ResolvedIdLike | null> {
  if (!source.endsWith('?module') || CLOUDFLARE_WASM_SPECIFIER.test(source)) return null
  if (this.environment?.config?.consumer === 'client') return null
  const resolved = await this.resolve(source.slice(0, -'?module'.length), importer, {
    ...options,
    skipSelf: true,
  })
  if (!resolved || resolved.external) return null
  const file = resolved.id.split('?')[0]
  if (!file.endsWith('.wasm')) return null
  return this.resolve(`${file}?module`, importer, { ...options, skipSelf: true })
}

export type DeepspaceBuildOptions = ResolveAppIdOptions

/** Vite flattens nested plugin arrays, so an app lists this call like one plugin. */
export function deepspaceBuild(
  options: DeepspaceBuildOptions,
): [VitePluginLike, PrerenderedCssPlugin] {
  return [appBuild(options), prerenderedCss()]
}

function appBuild(options: DeepspaceBuildOptions): VitePluginLike {
  const distDir = resolve(options.appDir, 'dist')
  return {
    name: 'deepspace-build',
    enforce: 'post',
    config() {
      return {
        define: appIdDefine(options),
        resolve: { dedupe: [...CLIENT_DEDUPE] },
      }
    },
    // `order: 'pre'` runs this before Vite's resolver; this plugin's other
    // hooks stay `post`.
    resolveId: { order: 'pre', filter: { id: /\?module$/ }, handler: resolveWasmModuleExport },
    configureServer: reportFailedRestarts,
    closeBundle() {
      // Cloudflare emits a preview-only `.dev.vars` beside each built worker.
      // Sweep every worker dir before reporting an unsafe one: an early throw
      // would leave the plaintext copies after it in place (fail-open).
      if (!existsSync(distDir)) return
      const unsafe: string[] = []
      for (const entry of readdirSync(distDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        try {
          removeBuildDevVars(join(distDir, entry.name))
        } catch (err) {
          unsafe.push(err instanceof Error ? err.message : String(err))
        }
      }
      if (unsafe.length > 0) throw new Error(unsafe.join('\n'))
    },
  }
}
