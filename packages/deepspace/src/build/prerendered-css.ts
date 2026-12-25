/**
 * Link every prerendered page's own CSS in its `<head>`.
 *
 * Each file in `src/pages/` is a lazy chunk, and Vite puts the CSS a page
 * imports in that chunk's stylesheet. Vite links only the entry stylesheet in
 * index.html, and the app's prerender.ts copies that head to every page it
 * writes. A visitor therefore saw finished markup without the page's styles
 * until JavaScript loaded the route.
 *
 * prerender.ts is copied into each app, so the links are added here, after it
 * has run: a version bump fixes apps that already exist.
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** The parts of a Vite output chunk (or asset) this reads. */
interface OutputLike {
  fileName: string
  imports?: string[]
  moduleIds?: string[]
  viteMetadata?: { importedCss?: Set<string> }
}

interface ContextLike {
  environment: {
    config: {
      root: string
      base: string
      build: { outDir: string }
      html?: { cspNonce?: string }
    }
    logger: { warn(message: string): void }
  }
  resolve(source: string): Promise<{ id: string } | null>
}

export interface PrerenderedCssPlugin {
  name: string
  applyToEnvironment(environment: { name: string }): boolean
  writeBundle(this: ContextLike, options: unknown, bundle: Record<string, OutputLike>): void
  closeBundle: { order: 'post'; sequential: true; handler(this: ContextLike): Promise<void> }
}

/** The last `/src/pages/…` in a module id: the key generouted gives that page. */
const PAGE_FILE = /^.*(\/src\/pages\/.+\.(?:jsx|tsx|mdx))$/
/** prerender.ts marks the root of each page it writes with the page's route. */
const PRERENDERED_ROOT = /<div id="root" data-prerendered="([^"]+)"/

/** A chunk's stylesheets in the order Vite loads them: its imports' first. */
function chunkCss(
  file: string,
  bundle: Record<string, OutputLike>,
  seen = new Set<string>(),
): string[] {
  if (seen.has(file)) return []
  seen.add(file)
  const { imports = [], viteMetadata } = bundle[file] ?? {}
  return [
    ...imports.flatMap((imported) => chunkCss(imported, bundle, seen)),
    ...(viteMetadata?.importedCss ?? []),
  ]
}

/**
 * Look up a URL's stylesheets, its layouts' before its page's. The app's own
 * router answers, so route groups, params and dotted names follow the rules
 * the browser uses.
 */
async function stylesheetLookup(
  context: ContextLike,
  pageCss: Map<string, string[]>,
): Promise<(route: string) => string[] | undefined> {
  const load = async (name: string) => {
    const resolved = await context.resolve(name)
    if (!resolved) throw new Error(`${name} is not installed`)
    return import(pathToFileURL(resolved.id).href)
  }
  const generouted = await load('@generouted/react-router/core')
  const router = await load('react-router')
  const routes = generouted.generateRegularRoutes(
    Object.fromEntries(pageCss),
    // generouted's lazy runtime marks nested index files the same way.
    (css: string[], file: string) => ({
      css,
      ...(/\/pages\/.+\/index\.\w+$/.test(file) && { index: true }),
    }),
  )
  return (route) =>
    router
      .matchRoutes(routes, route)
      ?.flatMap((match: { route: { css?: string[] } }) => match.route.css ?? [])
}

export function prerenderedCss(): PrerenderedCssPlugin {
  const pageCss = new Map<string, string[]>()
  return {
    name: 'deepspace-prerendered-css',
    applyToEnvironment: (environment) => environment.name === 'client',
    writeBundle(_options, bundle) {
      for (const [file, { moduleIds = [] }] of Object.entries(bundle)) {
        for (const id of moduleIds) {
          const page = PAGE_FILE.exec(id)?.[1]
          if (page) pageCss.set(page, chunkCss(file, bundle))
        }
      }
    },
    closeBundle: {
      // After the app's prerender() plugin, which writes the pages in this hook.
      // Rollup (Vite 7) also needs `sequential` to wait for it.
      order: 'post',
      sequential: true,
      async handler() {
        // Also skips a failed build, which has no output to read.
        if (pageCss.size === 0) return
        let pages: Map<string, string>
        try {
          pages = await linkPageCss(this, pageCss)
        } catch (error) {
          // The site still works without the links, so keep the build.
          this.environment.logger.warn(
            `[deepspace] Prerendered pages may show unstyled until JavaScript loads; their CSS could not be linked: ${error}`,
          )
          return
        }
        // Outside the try: a page cut short by a failed write must fail the build.
        for (const [path, html] of pages) writeFileSync(path, html)
      },
    },
  }
}

/** Each prerendered page's path and its HTML with the missing links added. */
async function linkPageCss(
  context: ContextLike,
  pageCss: Map<string, string[]>,
): Promise<Map<string, string>> {
  const pages = new Map<string, string>()
  const { root, base, build, html: htmlOptions } = context.environment.config
  const nonce = htmlOptions?.cspNonce ? ` nonce="${htmlOptions.cspNonce}"` : ''
  const clientDir = resolve(root, build.outDir)
  let stylesheetsFor: Awaited<ReturnType<typeof stylesheetLookup>> | undefined
  for (const entry of readdirSync(clientDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.html')) continue
    const path = join(entry.parentPath, entry.name)
    const html = readFileSync(path, 'utf8')
    const route = PRERENDERED_ROOT.exec(html)?.[1]
    if (!route) continue
    stylesheetsFor ??= await stylesheetLookup(context, pageCss)
    const css = stylesheetsFor(route)
    if (!css) {
      context.environment.logger.warn(
        `[deepspace] No page in src/pages matches the prerendered route ${route}, so its own CSS loads only with JavaScript.`,
      )
      continue
    }
    // Vite's loader skips a stylesheet that is already linked at this URL.
    const links = [...new Set(css)]
      .map((name) => `href="${base}${name}"`)
      .filter((href) => !html.includes(href))
      .map((href) => `  <link rel="stylesheet" crossorigin${nonce} ${href}>\n  `)
    pages.set(
      path,
      html.replace('</head>', () => `${links.join('')}</head>`),
    )
  }
  return pages
}
