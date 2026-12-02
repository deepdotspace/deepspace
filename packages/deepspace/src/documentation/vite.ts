import { existsSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { extname, relative, resolve, sep } from 'node:path'
import { buildDocumentation } from './build'
import { DOCUMENTATION_CONFIG_FILE, type DocumentationBuildResult } from './types'

const IGNORED_DOCUMENTATION_WATCH_PATH =
  /^(?:\.deepspace|\.git|\.wrangler|dist|node_modules|public\/_documentation(?:-root)?|src\/router\.ts)(?:\/|$)/

/** Connect's middleware handle, as far as this plugin calls it. */
type DocumentationMiddleware = (
  req: { url?: string; method?: string },
  res: {
    statusCode: number
    setHeader(name: string, value: string): void
    end(body?: Buffer | string): void
  },
  next: () => void,
) => void

interface DocumentationViteServer {
  restart(): Promise<void>
  watcher: {
    add(paths: string[]): void
    on(event: 'all', handler: (event: string, path: string) => void): void
    on(event: 'ready', handler: () => void): void
  }
  /** Vite's Connect app. Optional so a structural test double may omit it. */
  middlewares?: {
    stack: Array<{ route: string; handle: unknown }>
    use(handle: DocumentationMiddleware): void
  }
  config: {
    logger: DocumentationViteLogger & {
      info(message: string): void
      error(message: string): void
    }
  }
}

interface DocumentationViteLogger {
  warn?(message: string): void
}

/**
 * Vite bridge for the app Worker's ASSETS binding.
 *
 * Both development and production write Vite's reserved public namespace so
 * the Cloudflare ASSETS binding has one identical source in both environments.
 * Documentation's feature metadata sets `run_worker_first = true`, leaving the
 * app Worker as the single router while binding reads bypass it as assets.
 */
export function deepSpaceDocumentation(): {
  name: string
  config(
    config: { root?: string },
    _environment: { command: 'build' | 'serve' },
  ): {
    server: { watch: { ignored: string[] } }
  }
  configResolved(config: { root: string; logger?: DocumentationViteLogger }): void
  configureServer(server: DocumentationViteServer): (() => void) | void
} {
  let appDir = process.cwd()
  let outputDir = resolve(appDir, '.deepspace', 'documentation')
  let result: DocumentationBuildResult | null = null
  let reported: DocumentationBuildResult | null = null

  // Other compiler warnings stay silent; a stale translation needs a person.
  const reportStaleTranslations = (logger: DocumentationViteLogger | undefined): void => {
    if (!result || result === reported || !logger?.warn) return
    reported = result
    for (const warning of result.warnings) {
      if (warning.code === 'translation_stale') logger.warn(`[deepspace] ${warning.message}`)
    }
  }

  const rebuild = (): DocumentationBuildResult | null => {
    if (!existsSync(resolve(appDir, DOCUMENTATION_CONFIG_FILE))) {
      rmSync(outputDir, { recursive: true, force: true })
      rmSync(`${outputDir}-root`, { recursive: true, force: true })
      result = null
      return null
    }
    // Deploy supplies the public origin so this one compile is the release
    // artifact; development leaves it unset and keeps relative URLs.
    const baseUrl = process.env.DEEPSPACE_DOCUMENTATION_BASE_URL
    result = buildDocumentation({
      appDir,
      outputDir,
      ...(baseUrl ? { baseUrl } : {}),
    })
    if (result.manifest.domains.length) {
      buildDocumentation({
        appDir,
        outputDir: `${outputDir}-root`,
        basePath: '',
        baseUrl: `https://${result.manifest.domains[0]}`,
      })
    } else rmSync(`${outputDir}-root`, { recursive: true, force: true })
    return result
  }

  return {
    name: 'deepspace-documentation',
    config(config, environment) {
      appDir = resolve(config.root ?? process.cwd())
      outputDir = resolve(appDir, 'public', '_documentation')
      if (environment.command === 'serve') {
        rmSync(resolve(appDir, '.deepspace', 'documentation'), { recursive: true, force: true })
        rmSync(resolve(appDir, '.deepspace', 'documentation-root'), {
          recursive: true,
          force: true,
        })
      }
      try {
        rebuild()
      } catch (error) {
        // A build must fail on broken documentation — deploy ships it. The
        // dev server must not: one bad page would stop the whole app's
        // `deepspace dev` for everyone sharing it. Serve the app, report the
        // error, and rebuild when a documentation file changes.
        if (environment.command !== 'serve') {
          // Vite reports only the message; keep the per-file diagnostics.
          throw new Error(documentationBuildErrorMessage(error), { cause: error })
        }
        result = null
        console.error(
          `[deepspace] documentation build failed; the app runs without its documentation until this is fixed:\n${documentationBuildErrorMessage(error)}`,
        )
      }
      return {
        server: {
          watch: {
            ignored: ['**/.deepspace/documentation*/**', '**/public/_documentation*/**'],
          },
        },
      }
    },
    configResolved(config) {
      const resolvedRoot = resolve(config.root)
      const rootChanged = !pathsReferToSameDirectory(appDir, resolvedRoot)
      appDir = resolvedRoot
      outputDir = resolve(appDir, 'public', '_documentation')
      if (rootChanged) rebuild()
      reportStaleTranslations(config.logger)
    },
    configureServer(server) {
      const configPath = resolve(appDir, DOCUMENTATION_CONFIG_FILE)
      // No documentation in this app: nothing to watch or serve.
      if (!result && !existsSync(configPath)) return
      const sourceDir = () => result?.sourceDir ?? configuredSourceDir(appDir)
      const customRuntimePath = resolve(appDir, 'documentation.tsx')
      const watchedPaths = [configPath, customRuntimePath, sourceDir()]
      const initialPaths = currentDocumentationPaths(appDir)
      server.watcher.add(watchedPaths)
      const initialReplayTimeout = setTimeout(() => initialPaths.clear(), 10_000)
      initialReplayTimeout.unref()
      server.watcher.on('ready', () => {
        clearTimeout(initialReplayTimeout)
        initialPaths.clear()
      })
      let timer: ReturnType<typeof setTimeout> | undefined
      server.watcher.on('all', (event, path) => {
        const changed = canonicalPath(path)
        if ((event === 'add' || event === 'addDir') && initialPaths.delete(changed)) return
        if (!shouldRebuildDocumentation(appDir, configPath, sourceDir(), changed)) return
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          try {
            const previousDomains = result?.manifest.domains ?? []
            const next = rebuild()
            if (next) {
              server.config.logger.info(
                `[deepspace] rebuilt ${next.manifest.pageCount} documentation page(s)`,
              )
              reportStaleTranslations(server.config.logger)
              if (
                changed === canonicalPath(configPath) &&
                !sameDomains(previousDomains, next.manifest.domains)
              ) {
                void server.restart().catch((error) => {
                  server.config.logger.error(
                    `[deepspace] development Worker restart failed: ${error instanceof Error ? error.message : String(error)}`,
                  )
                })
              }
            }
          } catch (error) {
            server.config.logger.error(
              `[deepspace] documentation rebuild failed: ${documentationBuildErrorMessage(error)}`,
            )
          }
        }, 120)
      })

      // Post hook: runs after Vite installs its own middlewares.
      return () => installDocumentationAssetServer(server, appDir)
    },
  }
}

/**
 * Serve the documentation output from disk where Vite would have served it
 * from its public file set.
 *
 * In `deepspace dev` the app Worker reads documentation through
 * `env.ASSETS`, which is Vite's middleware stack, and Vite's public-file
 * middleware answers only files it knew at startup or saw added by its
 * watcher. This plugin keeps `public/_documentation*` out of that watcher —
 * each rebuild rewrites it — so every chunk a rebuild added answered 404
 * until the server restarted, and the reader silently stopped hydrating
 * (search, assistant, theme toggle). Placed directly after Vite's
 * `viteServePublicMiddleware`, this answers exactly those misses. Browser
 * requests never reach it: the Worker runs first and keeps refusing the
 * private `/_documentation` namespace, as in production.
 */
function installDocumentationAssetServer(server: DocumentationViteServer, appDir: string): void {
  const middlewares = server.middlewares
  if (!middlewares) return
  const handle = serveDocumentationOutput(resolve(appDir, 'public'))
  const publicIndex = middlewares.stack.findIndex(
    (layer) =>
      typeof layer.handle === 'function' && layer.handle.name === 'viteServePublicMiddleware',
  )
  if (publicIndex === -1) middlewares.use(handle)
  else middlewares.stack.splice(publicIndex + 1, 0, { route: '', handle })
}

const DOCUMENTATION_OUTPUT_PATH = /^\/(_documentation(?:-root)?)\/./u

const CONTENT_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

export function serveDocumentationOutput(publicDir: string): DocumentationMiddleware {
  return function deepSpaceDocumentationOutput(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    let pathname: string
    try {
      pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname)
    } catch {
      return next()
    }
    const match = DOCUMENTATION_OUTPUT_PATH.exec(pathname)
    if (!match) return next()
    const root = resolve(publicDir, match[1])
    const file = resolve(publicDir, `.${pathname}`)
    if (file === root || !isWithinPath(root, file)) return next()
    let size: number
    try {
      const stat = statSync(file)
      if (!stat.isFile()) return next()
      size = stat.size
    } catch {
      return next()
    }
    res.statusCode = 200
    res.setHeader('Content-Type', CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream')
    res.setHeader('Content-Length', String(size))
    res.setHeader('Cache-Control', 'no-cache')
    res.end(req.method === 'HEAD' ? undefined : readFileSync(file))
  }
}

/**
 * The documentation source directory named by documentation.json, for
 * watching when the last build failed and left no result to read it from.
 */
function configuredSourceDir(appDir: string): string {
  const fallback = resolve(appDir, 'documentation')
  try {
    const config = JSON.parse(readFileSync(resolve(appDir, DOCUMENTATION_CONFIG_FILE), 'utf8')) as {
      source?: unknown
    }
    if (typeof config.source !== 'string' || !config.source.trim()) return fallback
    const dir = resolve(appDir, config.source.trim())
    return isWithinPath(appDir, dir) ? dir : fallback
  } catch {
    return fallback
  }
}

export function documentationBuildErrorMessage(error: unknown): string {
  const diagnostics =
    error && typeof error === 'object' && 'diagnostics' in error
      ? (error as { diagnostics?: Array<{ file?: string; line?: number; message: string }> })
          .diagnostics
      : undefined
  const summary = error instanceof Error ? error.message : String(error)
  if (!diagnostics?.length) return summary
  // A diagnostic often names only its subject (the page, link or folder) and
  // the error says what is wrong with it, so print both: printed alone, a
  // missing page read "documentation.json: integrations/connectors".
  const located = diagnostics.map(
    (diagnostic) =>
      `${diagnostic.file ?? 'documentation.json'}${diagnostic.line ? `:${diagnostic.line}` : ''}: ${diagnostic.message}`,
  )
  return [summary, ...located.map((line) => `  ${line}`)].join('\n')
}

function sameDomains(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const expected = new Set(right)
  return left.every((domain) => expected.has(domain))
}

function currentDocumentationPaths(appDir: string): Set<string> {
  const paths = new Set<string>()
  const directories = [appDir]
  for (const directory of directories) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name)
      const relativePath = relative(appDir, path).split(sep).join('/')
      if (IGNORED_DOCUMENTATION_WATCH_PATH.test(relativePath)) continue
      paths.add(canonicalPath(path))
      if (entry.isDirectory()) directories.push(path)
    }
  }
  return paths
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function pathsReferToSameDirectory(left: string, right: string): boolean {
  return canonicalPath(left) === canonicalPath(right)
}

function isWithinPath(root: string, candidate: string): boolean {
  if (!root) return false
  const path = relative(resolve(root), resolve(candidate))
  return path !== '..' && !path.startsWith(`..${sep}`)
}

function shouldRebuildDocumentation(
  appDir: string,
  configPath: string,
  sourceDir: string,
  changed: string,
): boolean {
  appDir = canonicalPath(appDir)
  configPath = canonicalPath(configPath)
  sourceDir = canonicalPath(sourceDir)
  if (
    changed === configPath ||
    changed === resolve(appDir, 'documentation.tsx') ||
    isWithinPath(sourceDir, changed)
  ) {
    return true
  }
  if (!isWithinPath(appDir, changed) || !/\.(?:css|js|jsx|ts|tsx)$/i.test(changed)) return false
  const relativePath = relative(appDir, changed).split(sep).join('/')
  return !IGNORED_DOCUMENTATION_WATCH_PATH.test(relativePath)
}
