import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { deepSpaceDocumentation, serveDocumentationOutput } from '../vite'

function fakeResponse() {
  const response = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: undefined as Buffer | string | undefined,
    setHeader(name: string, value: string) {
      response.headers[name.toLowerCase()] = value
    },
    end(body?: Buffer | string) {
      response.body = body
    },
  }
  return response
}

describe('DeepSpace documentation Vite bridge', () => {
  it('compiles production assets into Vite public output', () => {
    const appDir = mkdtempSync(join(tmpdir(), 'deepspace-documentation-build-'))
    writeFileSync(
      join(appDir, 'documentation.json'),
      JSON.stringify({
        name: 'Build fixture',
        navigation: [{ group: 'Guides', pages: ['index'] }],
      }),
    )
    mkdirSync(join(appDir, 'documentation'))
    writeFileSync(join(appDir, 'documentation', 'index.mdx'), '# Built documentation')
    const plugin = deepSpaceDocumentation()
    expect(plugin).not.toHaveProperty('apply')
    plugin.config({ root: appDir }, { command: 'build' })

    const manifestPath = join(appDir, 'public', '_documentation', 'manifest.json')
    expect(existsSync(manifestPath)).toBe(true)
    expect(JSON.parse(readFileSync(manifestPath, 'utf-8'))).toMatchObject({ pageCount: 1 })
  })

  it('prints stale-translation warnings once and keeps other compiler warnings quiet', () => {
    const appDir = mkdtempSync(join(tmpdir(), 'deepspace-documentation-stale-'))
    writeFileSync(
      join(appDir, 'documentation.json'),
      JSON.stringify({
        name: 'Stale fixture',
        navigation: { groups: [{ group: 'Guides', pages: ['index'] }] },
        locales: { default: 'en', alternates: [{ code: 'fr', label: 'Français', navigationLabels: { Guides: 'Guides' } }] },
      }),
    )
    mkdirSync(join(appDir, 'documentation', 'fr'), { recursive: true })
    writeFileSync(join(appDir, 'documentation', 'index.md'), '# Built documentation')
    writeFileSync(
      join(appDir, 'documentation', 'fr', 'index.md'),
      '---\nsourceHash: "0000000000000000"\n---\n# Documentation',
    )
    const plugin = deepSpaceDocumentation()
    plugin.config({ root: appDir }, { command: 'build' })
    const warnings: string[] = []
    const logger = { warn: (message: string) => warnings.push(message) }
    plugin.configResolved({ root: appDir, logger })
    plugin.configResolved({ root: appDir, logger })

    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/^\[deepspace\] fr\/index\.md was translated from an earlier index\.md/)
  })

  it('uses the same ASSETS source in development and removes obsolete private caches', () => {
    const appDir = mkdtempSync(join(tmpdir(), 'deepspace-documentation-serve-'))
    writeFileSync(
      join(appDir, 'documentation.json'),
      JSON.stringify({ name: 'Dev fixture', navigation: [{ group: 'Guides', pages: ['index'] }] }),
    )
    mkdirSync(join(appDir, 'documentation'))
    writeFileSync(join(appDir, 'documentation', 'index.mdx'), '# Development documentation')
    mkdirSync(join(appDir, '.deepspace', 'documentation'), { recursive: true })
    writeFileSync(join(appDir, '.deepspace', 'documentation', 'stale.txt'), 'stale')

    const config = deepSpaceDocumentation().config({ root: appDir }, { command: 'serve' })

    expect(existsSync(join(appDir, 'public', '_documentation', 'manifest.json'))).toBe(true)
    expect(existsSync(join(appDir, '.deepspace', 'documentation'))).toBe(false)
    expect(config).toMatchObject({
      server: {
        watch: {
          ignored: ['**/.deepspace/documentation*/**', '**/public/_documentation*/**'],
        },
      },
    })
  })

  it('stamps release URLs when deploy provides the public base URL', () => {
    const appDir = mkdtempSync(join(tmpdir(), 'deepspace-documentation-baseurl-'))
    writeFileSync(
      join(appDir, 'documentation.json'),
      JSON.stringify({ name: 'Base fixture', navigation: [{ group: 'Guides', pages: ['index'] }] }),
    )
    mkdirSync(join(appDir, 'documentation'))
    writeFileSync(join(appDir, 'documentation', 'index.mdx'), '# Released documentation')

    process.env.DEEPSPACE_DOCUMENTATION_BASE_URL = 'https://fixture.app.space/docs'
    try {
      deepSpaceDocumentation().config({ root: appDir }, { command: 'build' })
    } finally {
      delete process.env.DEEPSPACE_DOCUMENTATION_BASE_URL
    }

    expect(readFileSync(join(appDir, 'public', '_documentation', 'sitemap.xml'), 'utf8')).toContain(
      'https://fixture.app.space/docs',
    )
  })

  it('compiles the same root variant in development and production', () => {
    for (const command of ['serve', 'build'] as const) {
      const appDir = mkdtempSync(join(tmpdir(), `deepspace-documentation-${command}-`))
      writeFileSync(
        join(appDir, 'documentation.json'),
        JSON.stringify({
          name: 'Domain fixture',
          domains: ['docs.example.com'],
          navigation: [{ group: 'Guides', pages: ['index'] }],
        }),
      )
      mkdirSync(join(appDir, 'documentation'))
      writeFileSync(join(appDir, 'documentation', 'index.mdx'), '# Domain documentation')

      deepSpaceDocumentation().config({ root: appDir }, { command })
      const rootOutput = join(appDir, 'public', '_documentation-root')
      expect(existsSync(join(rootOutput, 'manifest.json'))).toBe(true)
      expect(readFileSync(join(rootOutput, 'index.html'), 'utf8')).toContain('href="/assets/')
    }
  })

  it('stops suppressing source add events after the initial watcher replay', async () => {
    const appDir = mkdtempSync(join(tmpdir(), 'deepspace-documentation-watcher-'))
    writeFileSync(
      join(appDir, 'documentation.json'),
      JSON.stringify({
        name: 'Watcher fixture',
        navigation: [{ group: 'Guides', pages: ['index'] }],
      }),
    )
    mkdirSync(join(appDir, 'documentation'))
    const sourcePath = join(appDir, 'documentation', 'index.mdx')
    writeFileSync(sourcePath, '# Original source')

    const plugin = deepSpaceDocumentation()
    plugin.config({ root: appDir }, { command: 'serve' })
    let onAll: ((event: string, path: string) => void) | undefined
    let onReady: (() => void) | undefined
    plugin.configureServer({
      async restart() {},
      watcher: {
        add() {},
        on: ((event: string, handler: (...args: string[]) => void) => {
          if (event === 'all') onAll = handler
          if (event === 'ready') onReady = handler
        }) as Parameters<typeof plugin.configureServer>[0]['watcher']['on'],
      },
      config: {
        logger: {
          info() {},
          error(message) {
            throw new Error(message)
          },
        },
      },
    })
    onReady!()
    writeFileSync(sourcePath, '# Recreated source')
    onAll!('add', sourcePath)
    await new Promise((resolve) => setTimeout(resolve, 180))

    expect(readFileSync(join(appDir, 'public', '_documentation', 'index.md'), 'utf8')).toContain(
      'Recreated source',
    )
  })

  it('restarts the Worker only when documentation domains change', async () => {
    const appDir = mkdtempSync(join(tmpdir(), 'deepspace-documentation-domains-'))
    const configPath = join(appDir, 'documentation.json')
    const config = (domains: string[], name = 'Domain fixture') =>
      JSON.stringify({ name, domains, navigation: ['index'] })
    writeFileSync(configPath, config([]))
    mkdirSync(join(appDir, 'documentation'))
    writeFileSync(join(appDir, 'documentation', 'index.mdx'), '# Domain fixture')

    const plugin = deepSpaceDocumentation()
    plugin.config({ root: appDir }, { command: 'serve' })
    let onAll: ((event: string, path: string) => void) | undefined
    let restarts = 0
    plugin.configureServer({
      async restart() {
        restarts++
      },
      watcher: {
        add() {},
        on: ((event: string, handler: (...args: string[]) => void) => {
          if (event === 'all') onAll = handler
        }) as Parameters<typeof plugin.configureServer>[0]['watcher']['on'],
      },
      config: { logger: { info() {}, error() {} } },
    })

    writeFileSync(configPath, config(['docs.example.com']))
    onAll!('change', configPath)
    await new Promise((resolve) => setTimeout(resolve, 180))
    expect(restarts).toBe(1)

    writeFileSync(configPath, config(['docs.example.com'], 'Renamed fixture'))
    onAll!('change', configPath)
    await new Promise((resolve) => setTimeout(resolve, 180))
    expect(restarts).toBe(1)
  })

  it("serves chunks a rebuild added after startup, right after Vite's public middleware", () => {
    const appDir = mkdtempSync(join(tmpdir(), 'deepspace-documentation-assets-'))
    writeFileSync(
      join(appDir, 'documentation.json'),
      JSON.stringify({ name: 'Asset fixture', navigation: ['index'] }),
    )
    mkdirSync(join(appDir, 'documentation'))
    writeFileSync(join(appDir, 'documentation', 'index.mdx'), '# Assets')
    const plugin = deepSpaceDocumentation()
    plugin.config({ root: appDir }, { command: 'serve' })

    function viteServePublicMiddleware() {}
    function cloudflareDispatch() {}
    const stack: Array<{ route: string; handle: unknown }> = [
      { route: '', handle: viteServePublicMiddleware },
      { route: '', handle: cloudflareDispatch },
    ]
    const postHook = plugin.configureServer({
      async restart() {},
      watcher: { add() {}, on() {} },
      middlewares: { stack, use: (handle) => stack.push({ route: '', handle }) },
      config: { logger: { info() {}, error() {} } },
    })
    expect(typeof postHook).toBe('function')
    ;(postHook as () => void)()
    expect((stack[1].handle as { name: string }).name).toBe('deepSpaceDocumentationOutput')
    expect(stack[2].handle).toBe(cloudflareDispatch)

    // A hashed chunk written by a rebuild after the server started.
    const assets = join(appDir, 'public', '_documentation', 'assets')
    mkdirSync(assets, { recursive: true })
    writeFileSync(join(assets, 'documentation-page-NEW.js'), 'export const page = 1')
    const serve = stack[1].handle as ReturnType<typeof serveDocumentationOutput>
    const response = fakeResponse()
    const next = vi.fn()
    serve({ method: 'GET', url: '/_documentation/assets/documentation-page-NEW.js?v=1' }, response, next)
    expect(next).not.toHaveBeenCalled()
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(String(response.body)).toBe('export const page = 1')
  })

  it('passes through anything that is not an existing documentation output file', () => {
    const publicDir = mkdtempSync(join(tmpdir(), 'deepspace-documentation-public-'))
    mkdirSync(join(publicDir, '_documentation'))
    writeFileSync(join(publicDir, 'secret.txt'), 'outside')
    const serve = serveDocumentationOutput(publicDir)
    for (const url of [
      '/_documentation/missing.js',
      '/_documentation/../secret.txt',
      '/_documentation/%2e%2e/secret.txt',
      '/_documentation/',
      '/assets/app.js',
    ]) {
      const next = vi.fn()
      serve({ method: 'GET', url }, fakeResponse(), next)
      expect(next, url).toHaveBeenCalledOnce()
    }
    const post = vi.fn()
    serve({ method: 'POST', url: '/_documentation/missing.js' }, fakeResponse(), post)
    expect(post).toHaveBeenCalledOnce()
  })

  it('keeps the dev server up when a page is broken, and rebuilds once it is fixed', async () => {
    const appDir = mkdtempSync(join(tmpdir(), 'deepspace-documentation-broken-'))
    writeFileSync(
      join(appDir, 'documentation.json'),
      JSON.stringify({ name: 'Broken fixture', navigation: ['index', 'integrations/connectors'] }),
    )
    mkdirSync(join(appDir, 'documentation'))
    writeFileSync(join(appDir, 'documentation', 'index.mdx'), '# Index')
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const plugin = deepSpaceDocumentation()
      expect(() => plugin.config({ root: appDir }, { command: 'serve' })).not.toThrow()
      expect(errors.mock.calls[0]?.[0]).toMatch(/no page exists for it/)

      let onAll: ((event: string, path: string) => void) | undefined
      plugin.configureServer({
        async restart() {},
        watcher: {
          add() {},
          on: ((event: string, handler: (...args: string[]) => void) => {
            if (event === 'all') onAll = handler
          }) as Parameters<typeof plugin.configureServer>[0]['watcher']['on'],
        },
        config: { logger: { info() {}, error() {} } },
      })
      expect(onAll).toBeDefined()
      const page = join(appDir, 'documentation', 'integrations', 'connectors.mdx')
      mkdirSync(join(appDir, 'documentation', 'integrations'))
      writeFileSync(page, '# Connectors')
      onAll!('add', page)
      await new Promise((resolve) => setTimeout(resolve, 180))
      expect(existsSync(join(appDir, 'public', '_documentation', 'manifest.json'))).toBe(true)
    } finally {
      errors.mockRestore()
    }
  })

  it('still fails a build on a broken page, because deploy ships it', () => {
    const appDir = mkdtempSync(join(tmpdir(), 'deepspace-documentation-broken-build-'))
    writeFileSync(
      join(appDir, 'documentation.json'),
      JSON.stringify({ name: 'Broken fixture', navigation: ['missing'] }),
    )
    mkdirSync(join(appDir, 'documentation'))
    writeFileSync(join(appDir, 'documentation', 'index.mdx'), '# Index')
    expect(() => deepSpaceDocumentation().config({ root: appDir }, { command: 'build' })).toThrow(
      /no page exists for it/,
    )
  })

  it('says what is wrong, not only which file, when a diagnostic names just its subject', () => {
    const appDir = mkdtempSync(join(tmpdir(), 'deepspace-documentation-empty-'))
    writeFileSync(
      join(appDir, 'documentation.json'),
      JSON.stringify({ name: 'Empty fixture', navigation: ['index'] }),
    )
    mkdirSync(join(appDir, 'documentation'))
    expect(() => deepSpaceDocumentation().config({ root: appDir }, { command: 'build' })).toThrow(
      /No \.md or \.mdx pages found in documentation/,
    )
  })
})
