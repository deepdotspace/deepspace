/**
 * `import wasm from 'pkg/wasm?module'` through a package export (OnlyBuddy
 * ledger #40). The Cloudflare plugin only recognizes specifiers that end in
 * `.wasm(?module)`, so `deepspaceBuild()` re-resolves such an import to the
 * absolute `….wasm?module` path for it.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEV_RESTART_FAILED_EXIT_CODE,
  deepspaceBuild,
  reportFailedRestarts,
  resolveWasmModuleExport,
} from '../plugin'

const WASM = '/app/node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm'

function context(consumer: 'client' | 'server' = 'server') {
  const calls: string[] = []
  return {
    calls,
    environment: { config: { consumer } },
    async resolve(source: string) {
      calls.push(source)
      if (source === '@jitl/quickjs-wasmfile-release-sync/wasm') return { id: WASM }
      if (source === `${WASM}?module`) {
        // What the Cloudflare plugin's CompiledWasm rule answers.
        return { id: `__CLOUDFLARE_MODULE__CompiledWasm__${WASM}__CLOUDFLARE_MODULE__`, external: true }
      }
      if (source === 'some-lib/worker') return { id: '/app/node_modules/some-lib/worker.js' }
      return null
    },
  }
}

describe('resolveWasmModuleExport', () => {
  it('hands a package-export wasm import to the Cloudflare plugin as a CompiledWasm module', async () => {
    const ctx = context()
    const resolved = await resolveWasmModuleExport.call(
      ctx,
      '@jitl/quickjs-wasmfile-release-sync/wasm?module',
      '/app/src/engine.ts',
      {},
    )
    expect(resolved).toEqual({
      id: `__CLOUDFLARE_MODULE__CompiledWasm__${WASM}__CLOUDFLARE_MODULE__`,
      external: true,
    })
    expect(ctx.calls).toEqual(['@jitl/quickjs-wasmfile-release-sync/wasm', `${WASM}?module`])
  })

  it('leaves specifiers the Cloudflare plugin already matches, non-wasm targets and client code alone', async () => {
    const server = context()
    expect(await resolveWasmModuleExport.call(server, './engine.wasm?module', undefined, {})).toBeNull()
    expect(await resolveWasmModuleExport.call(server, 'some-lib/worker?module', undefined, {})).toBeNull()
    expect(await resolveWasmModuleExport.call(server, 'missing/pkg?module', undefined, {})).toBeNull()
    expect(server.calls).toEqual(['some-lib/worker', 'missing/pkg'])

    const client = context('client')
    expect(
      await resolveWasmModuleExport.call(client, '@jitl/quickjs-wasmfile-release-sync/wasm?module', undefined, {}),
    ).toBeNull()
    expect(client.calls).toEqual([])
  })

  it('runs before Vite resolves the specifier', () => {
    const [plugin] = deepspaceBuild({ appDir: '/app' })
    expect(plugin.resolveId.order).toBe('pre')
    expect(plugin.resolveId.filter.id.test('pkg/wasm?module')).toBe(true)
  })
})

describe('reportFailedRestarts', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete process.env.DEEPSPACE_DEV_SUPERVISED
  })

  // Vite's restart: on success it assigns the new server (and its config)
  // onto the old object; on failure it logs and returns, config unchanged.
  function fakeServer(succeeds: boolean) {
    const errors: string[] = []
    const logger = { error: (message: string) => errors.push(message) }
    const server = {
      config: { logger },
      async restart() {
        if (succeeds) Object.assign(server, { config: { logger } })
      },
    }
    reportFailedRestarts(server)
    return { server, errors }
  }

  it('stays quiet when the restart worked', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    process.env.DEEPSPACE_DEV_SUPERVISED = '1'
    const { server, errors } = fakeServer(true)
    await server.restart()
    expect(errors).toEqual([])
    expect(exit).not.toHaveBeenCalled()
  })

  it('exits for a fresh start under deepspace dev when the restart failed', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    process.env.DEEPSPACE_DEV_SUPERVISED = '1'
    const { server, errors } = fakeServer(false)
    await server.restart()
    expect(exit).toHaveBeenCalledWith(DEV_RESTART_FAILED_EXIT_CODE)
    expect(errors[0]).toMatch(/could not restart/)
  })

  it('only explains the failure under plain vite', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const { server, errors } = fakeServer(false)
    await server.restart()
    expect(exit).not.toHaveBeenCalled()
    expect(errors[0]).toMatch(/no longer serving the Worker/)
  })
})
