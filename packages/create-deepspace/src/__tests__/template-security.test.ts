import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { installStaleChunkRecovery } from '../../templates/base/src/stale-chunk-recovery'
import * as migrationProtocol from '../../../deepspace/src/shared/protocol/app-migrations'

describe('base scaffold static headers', () => {
  it('uses the Cloudflare static-assets header contract without constraining app integrations', () => {
    const headers = readFileSync(
      fileURLToPath(new URL('../../templates/base/public/_headers', import.meta.url)),
      'utf8',
    )
    expect(headers).toContain(
      "Content-Security-Policy: object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
    )
    expect(headers).toContain('Referrer-Policy: strict-origin-when-cross-origin')
    expect(headers).toContain('X-Content-Type-Options: nosniff')
    expect(headers).toContain('X-Frame-Options: DENY')
    const config = readFileSync(fileURLToPath(new URL('../../templates/base/vite.config.ts', import.meta.url)), 'utf8')
    expect(config).toMatch(/headersAndRedirectsDevModeSupport:\s*true/)
  })

  it('keeps every full-height wrapper on the visible viewport', () => {
    const read = (path: string) => readFileSync(fileURLToPath(new URL('../../templates/' + path, import.meta.url)), 'utf8')
    expect(read('base/src/styles.css')).toMatch(/html, body, #root\s*\{\s*min-height: 100dvh;/)
    for (const path of ['base/src/pages/_app.tsx', 'base/src/pages/[...all].tsx', 'starter/src/pages/index.tsx', 'copilot/src/pages/index.tsx']) {
      expect(read(path)).toContain('min-h-dvh')
      expect(read(path)).not.toContain('h-screen')
    }
    const landing = read('../../deepspace/features/landing/src/LandingPage.tsx')
    expect(landing).not.toMatch(/h-screen|100vh/)
    for (const template of ['starter', 'copilot', 'public-board']) {
      expect(read(template + '/src/pages/(app)/_layout.tsx')).toContain('h-dvh')
    }
  })
})

describe('base scaffold user visibility', () => {
  it('does not let regular members enumerate full users rows', () => {
    const schema = readFileSync(
      fileURLToPath(new URL('../../templates/base/src/schemas/users-schema.ts', import.meta.url)),
      'utf8',
    )

    expect(schema).toContain("member: { read: 'own', create: false, update: 'own', delete: false }")
    expect(schema).not.toContain('member: { read: true')
  })
})

describe('base scaffold dependency contract', () => {
  it('uses the same Zod major as the SDK-owned agent runtime', () => {
    const template = JSON.parse(
      readFileSync(
        fileURLToPath(new URL('../../templates/base/package.json', import.meta.url)),
        'utf8',
      ),
    ) as { dependencies: Record<string, string> }
    const sdk = JSON.parse(
      readFileSync(
        fileURLToPath(new URL('../../../deepspace/package.json', import.meta.url)),
        'utf8',
      ),
    ) as { dependencies: Record<string, string> }

    expect(template.dependencies.zod).toMatch(/^\^4\./)
    expect(template.dependencies.zod).toBe(sdk.dependencies.zod)
  })

  it('approves only the install scripts required by the build runtime', () => {
    const template = JSON.parse(
      readFileSync(
        fileURLToPath(new URL('../../templates/base/package.json', import.meta.url)),
        'utf8',
      ),
    ) as { allowScripts?: Record<string, boolean> }

    // fsevents ships a prebuilt binary; npm only infers a `node-gyp rebuild`
    // script from its binding.gyp. Declining it explicitly stops npm 11 from
    // asking on every install whether to run it.
    expect(template.allowScripts).toEqual({ esbuild: true, workerd: true, fsevents: false })
  })

  it('does not install unused model providers in every generated app', () => {
    const template = JSON.parse(
      readFileSync(
        fileURLToPath(new URL('../../templates/base/package.json', import.meta.url)),
        'utf8',
      ),
    ) as { dependencies: Record<string, string> }

    expect(template.dependencies.ai).toBeDefined()
    expect(template.dependencies['@ai-sdk/anthropic']).toBeUndefined()
    expect(template.dependencies['@ai-sdk/openai']).toBeUndefined()
    expect(template.dependencies['@ai-sdk/openai-compatible']).toBeUndefined()
  })
})

describe('worker error handler', () => {
  // Nothing type-checks or executes the template's worker.ts in this repo, so
  // the wiring is pinned at the source level: dropping the handler would run
  // Hono's default `console.error(err)`, whose message Workers Logs drops.
  // The handler's own contract (HTTPException responses kept, string-logged
  // 500s for the rest) lives in the SDK's workerErrorHandler and is pinned by
  // packages/deepspace/src/server/__tests__/worker-error.test.ts.
  it('registers the SDK onError handler', () => {
    const worker = readFileSync(
      fileURLToPath(new URL('../../templates/base/worker.ts', import.meta.url)),
      'utf8',
    )
    expect(worker).toContain("app.onError(workerErrorHandler('error'))")
    expect(worker).toMatch(/import \{[^}]*\bworkerErrorHandler\b[^}]*\} from 'deepspace\/worker'/)
  })
})

describe('base scaffold lint directives', () => {
  it('disables only rules the template lints, so dev never shows an unused-directive overlay', () => {
    // The template's eslint.config.js enables react-hooks/rules-of-hooks and
    // nothing else, and ESLint reports a directive for any other rule as
    // unused. vite-plugin-checker turns that into a full-page overlay.
    const root = fileURLToPath(new URL('../../templates/base/', import.meta.url))
    const offenders: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'router.ts') continue
        const path = join(dir, entry.name)
        if (entry.isDirectory()) walk(path)
        else if (/\.(ts|tsx|js|mjs)$/.test(entry.name) && entry.name !== 'eslint.config.js') {
          for (const match of readFileSync(path, 'utf8').matchAll(/eslint-disable(?:-next-line|-line)?\s+([^\n*]*)/g)) {
            const rules = match[1].split('--')[0].split(',').map((rule) => rule.trim()).filter(Boolean)
            if (rules.length === 0 || rules.some((rule) => !rule.startsWith('react-hooks/')))
              offenders.push(`${path.slice(root.length)}: ${match[0].trim()}`)
          }
        }
      }
    }
    walk(root)
    expect(offenders).toEqual([])
  })
})

describe('base scaffold migration ledger', () => {
  it('stamps every migration the CLI guides, so a fresh app has none pending', () => {
    // A new scaffold already contains each change. Without its id here,
    // `deepspace app update` would tell a fresh app to apply it again.
    const guided = Object.entries(migrationProtocol)
      .filter(([name, value]) => name.endsWith('_MIGRATION_ID') && typeof value === 'string')
      .map(([, value]) => value as string)
    const ledger = JSON.parse(
      readFileSync(
        fileURLToPath(new URL('../../templates/base/deepspace.migrations.json', import.meta.url)),
        'utf8',
      ),
    ) as string[]
    expect(guided.length).toBeGreaterThanOrEqual(13)
    expect(guided.filter((id) => !ledger.includes(id))).toEqual([])
    expect(new Set(ledger).size).toBe(ledger.length)
  })
})

describe('base scaffold API 404 guard', () => {
  const routes = readFileSync(
    fileURLToPath(new URL('../../templates/base/src/server/http-routes.ts', import.meta.url)),
    'utf8',
  )

  it('answers an unmatched /api call with JSON on every method, not just GET', () => {
    // A GET-only guard let a POST to a mistyped or rolled-back API route fall
    // through to Hono's plain-text 404 — the "text parsed as JSON" failure the
    // guard's own comment says must never happen.
    const guard = routes.slice(routes.indexOf('export function registerStaticRoutes'))
    const methodAgnostic = guard.indexOf("app.all('*'")
    const assetFallback = guard.indexOf("app.get('*'")
    expect(methodAgnostic).toBeGreaterThan(-1)
    expect(methodAgnostic).toBeLessThan(assetFallback)
    expect(guard).toContain("return c.json({ error: 'not_found' }, 404)")
  })

  it('keeps the prefix test in one place rather than re-checking it per method', () => {
    const assetFallback = routes.slice(routes.indexOf("app.get('*'"))
    expect(assetFallback).not.toContain('API_PREFIXES')
  })
})

describe('base scaffold toast viewport', () => {
  const toast = readFileSync(
    fileURLToPath(new URL('../../templates/base/src/components/ui/Toast.tsx', import.meta.url)),
    'utf8',
  )

  it('does not intercept clicks on the page underneath it', () => {
    // The viewport is a fixed z-100 layer over one corner of every page; without
    // this it swallowed real clicks for the lifetime of every toast.
    expect(toast).toContain('pointer-events-none fixed z-[100]')
  })

  it('still lets each toast take its own clicks, so dismiss works', () => {
    expect(toast.slice(toast.indexOf('function ToastItem'))).toContain('pointer-events-auto')
  })
})

describe('base scaffold route loading', () => {
  it('code-splits route modules so public pages do not preload the app graph', () => {
    const entry = readFileSync(
      fileURLToPath(new URL('../../templates/base/src/main.tsx', import.meta.url)),
      'utf8',
    )

    expect(entry).toContain("from '@generouted/react-router/lazy'")
    expect(entry).not.toContain("from '@generouted/react-router'")
  })

  it('keeps generouted out of production dependencies', () => {
    // Its Vite plugin pulls fast-glob -> micromatch -> braces, which has an
    // unpatched advisory (GHSA-vfj7-8cjw-p6xm). That code runs only in the
    // build; the lazy runtime Vite bundles imports just React and React Router.
    // As a production dependency it fails the release's npm audit gate.
    const template = JSON.parse(
      readFileSync(
        fileURLToPath(new URL('../../templates/base/package.json', import.meta.url)),
        'utf8',
      ),
    ) as { dependencies: Record<string, string>; devDependencies: Record<string, string> }
    expect(template.dependencies['@generouted/react-router']).toBeUndefined()
    expect(template.devDependencies['@generouted/react-router']).toBeDefined()
  })

  it('hydrates a prerendered page instead of repainting it', () => {
    const entry = readFileSync(
      fileURLToPath(new URL('../../templates/base/src/main.tsx', import.meta.url)),
      'utf8',
    )

    // The scaffold's prerender.ts marks the route it wrote on #root; the mount code
    // hydrates only that URL and renders every other route from scratch, and
    // waits for the router's lazy module first so hydration sees the real page.
    expect(entry).toContain('hydrateRoot(')
    // A hydration mismatch repaints silently otherwise; the entry names it.
    expect(entry).toContain('onRecoverableError(')
    expect(entry).toContain('root.dataset.prerendered === window.location.pathname')
    expect(entry).toContain('state.initialized')
    // No SDK import here: the entry chunk stays free of the client library.
    expect(entry).not.toContain("from 'deepspace'")
  })

  it('serves client routes the plain SPA shell before falling back to /', () => {
    const routes = readFileSync(
      fileURLToPath(new URL('../../templates/base/src/server/http-routes.ts', import.meta.url)),
      'utf8',
    )
    // Once `/` is prerendered it is the landing page, not a shell. The
    // fallback asks for the build's `_spa` shell first and only then for `/`,
    // so a build without the plugin behaves exactly as before.
    const shell = routes.indexOf('url.pathname = SPA_SHELL_PATH')
    const root = routes.indexOf("url.pathname = '/'")
    expect(shell).toBeGreaterThan(-1)
    expect(root).toBeGreaterThan(shell)
  })

  it('reloads only once when the initial lazy route fails twice', () => {
    const values = new Map<string, string>()
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    }
    let reloads = 0
    let firstFailure = (_event: Pick<Event, 'preventDefault'>) => {}
    installStaleChunkRecovery(
      { state: { initialized: false, errors: null }, subscribe: () => () => {} },
      {
        storage,
        reload: () => reloads++,
        onPreloadError: (listener) => (firstFailure = listener),
      },
    )

    const firstPreventDefault = vi.fn()
    firstFailure({ preventDefault: firstPreventDefault })
    expect(reloads).toBe(1)
    expect(firstPreventDefault).toHaveBeenCalledOnce()

    let retryFailure = (_event: Pick<Event, 'preventDefault'>) => {}
    installStaleChunkRecovery(
      { state: { initialized: false, errors: null }, subscribe: () => () => {} },
      {
        storage,
        reload: () => reloads++,
        onPreloadError: (listener) => (retryFailure = listener),
      },
    )
    const retryPreventDefault = vi.fn()
    retryFailure({ preventDefault: retryPreventDefault })

    expect(reloads).toBe(1)
    expect(retryPreventDefault).not.toHaveBeenCalled()
  })

  it('surfaces the preload error when storage cannot guard against a reload loop', () => {
    const storage = {
      getItem: () => {
        throw new Error('storage denied')
      },
      setItem: () => {
        throw new Error('storage denied')
      },
      removeItem: () => {
        throw new Error('storage denied')
      },
    }
    let failure = (_event: Pick<Event, 'preventDefault'>) => {}
    const reload = vi.fn()

    expect(() =>
      installStaleChunkRecovery(
        { state: { initialized: false, errors: null }, subscribe: () => () => {} },
        { storage, reload, onPreloadError: (listener) => (failure = listener) },
      ),
    ).not.toThrow()

    const preventDefault = vi.fn()
    failure({ preventDefault })
    expect(reload).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
  })
})

describe('base scaffold focus ring', () => {
  it('uses the SDK focus ring: deepspace/focus.css and installFocusSource from deepspace/focus', () => {
    const base = (path: string) => readFileSync(fileURLToPath(new URL(`../../templates/base/src/${path}`, import.meta.url)), 'utf8')
    const styles = base('styles.css')
    // After the theme, whose --color-ring and --color-background it reads.
    expect(styles.indexOf('@import "deepspace/focus.css";')).toBeGreaterThan(styles.indexOf('@import "./themes.css";'))
    expect(styles).not.toMatch(/@custom-variant focus-ring|outline-offset/)
    expect(base('main.tsx')).toContain("import { installFocusSource } from 'deepspace/focus'")
  })

  it('leaves the ring to the SDK: only Checkbox and Switch move it (2px outside), and no outline-none leaves the band', () => {
    const roots = ['../../templates/', '../../../deepspace/features/'].map((path) => fileURLToPath(new URL(path, import.meta.url)))
    const sources = roots.flatMap((root) =>
      (readdirSync(root, { recursive: true }) as string[])
        .filter((file) => file.endsWith('.tsx') && !file.includes('node_modules'))
        .map((file) => join(root, file)),
    )
    expect(sources.length).toBeGreaterThan(20)
    const movesRing: string[] = []
    for (const file of sources) {
      const source = readFileSync(file, 'utf8')
      // A second ring of its own doubles the SDK's, and outside it is clipped by overflow-hidden parents.
      expect(source, file).not.toMatch(/(?<![\w-])(focus|focus-visible):(ring|outline)/)
      if (source.includes('focus-ring:outline-offset-2')) movesRing.push(file.split('/').at(-1)!)
      // outline-none alone leaves the band: opting out is focus-ring-none.
      for (const line of source.split('\n')) {
        if (/(?<![\w:-])outline-none(?![\w-])/.test(line)) expect(line, file).toContain('focus-ring-none')
      }
    }
    // Too small for the inset band; an overflow-hidden parent with no room around them clips their ring.
    expect(movesRing.sort()).toEqual(['Checkbox.tsx', 'Switch.tsx'])
  })

  it('keeps every theme’s ring visible: ring against background, background against fills', () => {
    const tokens = (css: string) =>
      Object.fromEntries([...css.matchAll(/--color-(background|primary|destructive|ring):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]))
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => {
        const c = parseInt(hex.slice(i, i + 2), 16) / 255
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const contrast = (a: string, b: string) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
      return (hi + 0.05) / (lo + 0.05)
    }
    const styles = readFileSync(fileURLToPath(new URL('../../templates/base/src/styles.css', import.meta.url)), 'utf8')
    const themes = readFileSync(fileURLToPath(new URL('../../templates/base/src/themes.css', import.meta.url)), 'utf8')
    const slate = tokens(styles.slice(styles.indexOf('@theme {'), styles.indexOf('}', styles.indexOf('@theme {'))))
    // Each theme block on its own, over the slate defaults it inherits.
    const blocks = Object.fromEntries(
      [...themes.matchAll(/\[data-theme="([^"]+)"\]\s*\{([^}]*)\}/g)].map((m) => [m[1], { ...slate, ...tokens(m[2]) }]),
    )
    expect(Object.keys(blocks)).toContain('paper')
    for (const [name, theme] of Object.entries({ slate, ...blocks })) {
      expect(Object.keys(theme).sort(), name).toEqual(['background', 'destructive', 'primary', 'ring'])
      expect(contrast(theme.ring, theme.background), `${name} ring`).toBeGreaterThanOrEqual(3)
      expect(contrast(theme.background, theme.primary), `${name} primary`).toBeGreaterThanOrEqual(3)
      expect(contrast(theme.background, theme.destructive), `${name} destructive`).toBeGreaterThanOrEqual(3)
    }
  })
})
