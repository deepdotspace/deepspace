/**
 * INT-1 (per-token pricing label) and FEAT-13 (paid-invoke confirmation gate).
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { Readable } from 'node:stream'
import type { CommandDef } from 'citty'
import { oneSpelling } from '../../lib/command'
import integrations, {
  billingUnit,
  costGate,
  exampleBody,
  fetchCatalogResilient,
  isInteractive,
  priceLabel,
  requireEndpoint,
  runInvoke,
} from '../integrations'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiError } from '../../lib/api'

describe('integration catalog on a flaky network', () => {
  const catalog = { integrations: { 'speech/speech-to-text': { billing: 'per_call' } } }
  const unreachable = () => new ApiError('Could not fetch the integration catalog: fetch failed', 0, 'catalog_unavailable')

  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('retries a transient failure and caches the catalog it gets', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'ds-catalog-'))
    let calls = 0
    const result = fetchCatalogResilient({
      baseUrl: 'https://api.deep.space',
      fetchCatalog: async () => {
        calls++
        if (calls < 3) throw unreachable()
        return catalog
      },
      cacheDir,
    })
    await vi.advanceTimersByTimeAsync(2500)
    expect(await result).toEqual(catalog)
    expect(calls).toBe(3)

    // The next outage falls back to that copy, and says how old it is.
    const warnings: string[] = []
    const offline = fetchCatalogResilient({
      baseUrl: 'https://api.deep.space',
      fetchCatalog: async () => {
        throw unreachable()
      },
      cacheDir,
      warn: (message) => warnings.push(message),
    })
    await vi.advanceTimersByTimeAsync(2500)
    expect(await offline).toEqual(catalog)
    expect(warnings[0]).toMatch(/showing the catalog fetched \d{4}-/)
  })

  it('still fails with no cached copy, and never masks a non-transient refusal', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'ds-catalog-'))
    const outage = expect(
      fetchCatalogResilient({
        baseUrl: 'https://api.deep.space',
        fetchCatalog: async () => {
          throw unreachable()
        },
        cacheDir,
      }),
    ).rejects.toMatchObject({ code: 'catalog_unavailable' })
    await vi.advanceTimersByTimeAsync(2500)
    await outage

    let calls = 0
    await expect(
      fetchCatalogResilient({
        baseUrl: 'https://api.deep.space',
        fetchCatalog: async () => {
          calls++
          throw new ApiError('The integration catalog returned an invalid shape.', 200, 'invalid_catalog')
        },
        cacheDir,
      }),
    ).rejects.toMatchObject({ code: 'invalid_catalog' })
    expect(calls).toBe(1)
  })
})

// The one call that needs a login: a confirmed invoke reaching the POST.
vi.mock('../../auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../auth')>()),
  ensureToken: vi.fn(async () => 'test-jwt'),
}))

describe('integrations command surface', () => {
  it('exposes list, info, and invoke as distinct canonical commands', () => {
    const subCommands = integrations.subCommands as Record<string, CommandDef>
    expect(Object.keys(subCommands)).toEqual(['list', 'info', 'invoke'])

    const invokeArgs = subCommands.invoke.args as Record<
      string,
      { type: string; required?: boolean }
    >
    expect(invokeArgs.target).toMatchObject({ type: 'positional', required: true })
    expect(invokeArgs).not.toHaveProperty('list')
    expect(invokeArgs).not.toHaveProperty('info')
  })
})

describe('shared body/input flag spellings', () => {
  it('accepts --input / --input-file on integrations invoke and --body / --body-file on agent invoke', async () => {
    const { parseArgs } = await import('citty')
    const { unknownOptionNames } = await import('../../lib/command')
    const agent = (await import('../agent')).default
    const integrationArgs = (integrations.subCommands as Record<string, CommandDef>).invoke.args as Parameters<typeof parseArgs>[1]
    const agentArgs = (agent.subCommands as Record<string, CommandDef>).invoke.args as Parameters<typeof parseArgs>[1]

    const viaInput = parseArgs(['openai/chat-completion', '--input', '{"a":1}'], integrationArgs) as Record<string, unknown>
    expect(oneSpelling(viaInput, 'body', 'input')).toBe('{"a":1}')
    expect(unknownOptionNames(viaInput, integrationArgs)).toEqual([])

    const viaBodyFile = parseArgs(['app', 'tool', '--body-file', 'in.json'], agentArgs) as Record<string, unknown>
    expect(oneSpelling(viaBodyFile, 'input-file', 'body-file')).toBe('in.json')
    expect(unknownOptionNames(viaBodyFile, agentArgs)).toEqual([])
  })

  it('refuses both spellings at once, through the real parser, short aliases and attached values included', async () => {
    const { parseArgs } = await import('citty')
    const agent = (await import('../agent')).default
    const integrationArgs = (integrations.subCommands as Record<string, CommandDef>).invoke.args as Parameters<typeof parseArgs>[1]
    const agentArgs = (agent.subCommands as Record<string, CommandDef>).invoke.args as Parameters<typeof parseArgs>[1]
    const integration = (...argv: string[]) => parseArgs(['openai/chat-completion', ...argv], integrationArgs) as Record<string, unknown>
    const agentCall = (...argv: string[]) => parseArgs(['app', 'tool', ...argv], agentArgs) as Record<string, unknown>

    for (const parsed of [integration('--input', 'a', '--body', 'b'), integration('-yd', 'a', '--input', 'b'), integration('--input=a', '-db')]) {
      expect(() => oneSpelling(parsed, 'body', 'input')).toThrow(expect.objectContaining({ code: 'conflicting_option' }))
    }
    expect(() => oneSpelling(agentCall('-f', 'x.json', '--body-file', 'y.json'), 'input-file', 'body-file')).toThrow(
      expect.objectContaining({ code: 'conflicting_option' }),
    )
    // One option under its own spellings: the last value wins, as for any repeated flag.
    expect(oneSpelling(agentCall('-d', 'a', '--input', 'b'), 'input', 'body')).toBe('b')
    expect(oneSpelling(integration('-y', '--body', '{}'), 'body', 'input')).toBe('{}')
  })
})

describe('billingUnit (INT-1)', () => {
  it('renders per_token as "per token", not "per call"', () => {
    expect(billingUnit('per_token')).toBe('per token')
  })
  it('renders per_call as "per call"', () => {
    expect(billingUnit('per_call')).toBe('per call')
  })
  it('renders an unknown per_* model generically', () => {
    expect(billingUnit('per_request')).toBe('per request')
    expect(billingUnit('per_1k_tokens')).toBe('per 1k tokens')
  })
  it('passes a non-per_ model through unchanged', () => {
    expect(billingUnit('flat')).toBe('flat')
  })
})

describe('priceLabel', () => {
  it('discloses platform markup for metered calls', () => {
    expect(priceLabel({ model: 'per_actual_cost', baseCost: null, currency: 'USD' }))
      .toBe("metered at the provider's actual cost plus platform markup")
  })
  it('calls an input-dependent figure a base rate, not a floor', () => {
    expect(
      priceLabel({
        model: 'per_token',
        baseCost: 0.000052,
        currency: 'USD',
        variesWithInput: true,
      }),
    ).toBe('base $52 per 1M tokens (some inputs cost less or more)')
  })
  it('keeps tiny per-token prices readable', () => {
    expect(priceLabel({
      model: 'per_token', baseCost: 0.00000005733, currency: 'USD',
    })).toBe('$0.05733 per 1M tokens')
  })
  it('shows both tier prices when the free tier costs more', () => {
    expect(priceLabel({
      model: 'per_actual_cost', baseCost: null, currency: 'USD',
      freeTierPriceDiffers: true,
    })).toBe("metered at the provider's actual cost plus platform markup; free-tier pricing differs")
    expect(priceLabel({
      model: 'per_request', baseCost: 0.4, paidBaseCost: 0.13, currency: 'USD',
      freeTierPriceDiffers: true,
    })).toBe('paid tier: $0.13 per request; free tier: $0.4 per request')
    expect(priceLabel({
      model: 'per_request', baseCost: 0.4, paidBaseCost: 0.13, currency: 'USD',
      freeTierPriceDiffers: true, variesWithInput: true,
    })).toBe('paid tier: base $0.13 per request (some inputs cost less or more); free tier: base $0.4 per request (some inputs cost less or more)')
  })
})

describe('costGate (FEAT-13 — nothing paid is ever billed silently)', () => {
  const base = { json: false, interactive: true, baseCost: 0.01 as number | null }

  it('asks a person at an interactive terminal', () => {
    expect(costGate(base)).toBe('confirm')
  })
  it('refuses a piped / CI caller without --yes', () => {
    expect(costGate({ ...base, interactive: false })).toBe('refuse')
  })
  it('refuses --json (an agent) without --yes, even at a terminal', () => {
    expect(costGate({ ...base, json: true })).toBe('refuse')
  })
  it('treats a metered (null) price as paid — --yes skips the gate entirely', () => {
    expect(costGate({ ...base, baseCost: null, interactive: false })).toBe('refuse')
    expect(costGate({ ...base, baseCost: null, json: true })).toBe('refuse')
  })
  it('proceeds on a free endpoint (baseCost 0) without asking', () => {
    expect(costGate({ ...base, baseCost: 0, interactive: false })).toBe('proceed')
  })
})

describe('--body-file - streaming input', () => {
  function stubStdin(chunks: string[]): void {
    let index = 0
    const stream = new Readable({
      read() {
        setTimeout(() => this.push(index < chunks.length ? chunks[index++] : null), 1)
      },
    })
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(stream as unknown as typeof process.stdin)
  }

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('distinguishes an empty producer from malformed JSON before any billed call', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    stubStdin([])

    await expect(
      runInvoke({ target: 'stripe/charge', bodyFile: '-', json: true } as never),
    ).rejects.toMatchObject({ code: 'empty_input' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('waits for malformed content before reporting the JSON error', async () => {
    vi.stubGlobal('fetch', vi.fn())
    stubStdin(['{"a":', 'not-json}'])

    await expect(
      runInvoke({ target: 'stripe/charge', bodyFile: '-', json: true } as never),
    ).rejects.toMatchObject({ code: 'invalid_body_json' })
  })
})

describe('runInvoke refuses a paid call outside a terminal', () => {
  it('names the price and --yes, and never POSTs', async () => {
    const calls: string[] = []
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      calls.push(String(input))
      return Response.json({
        integrations: {
          wikipedia: [
            {
              endpoint: 'get-page-summary',
              billing: { model: 'per_request', baseCost: 0.001, currency: 'USD' },
              inputSchema: null,
              example: null,
            },
          ],
        },
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const stdin = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true })
    try {
      await expect(
        runInvoke({ target: 'wikipedia/get-page-summary', body: '{"title":"Cheese"}', json: true }),
      ).rejects.toMatchObject({
        code: 'cost_confirmation_required',
        message: expect.stringMatching(/\$0\.001 per request.*--yes/s),
      })
    } finally {
      vi.unstubAllGlobals()
      if (stdin) Object.defineProperty(process.stdin, 'isTTY', stdin)
      else delete (process.stdin as { isTTY?: boolean }).isTTY
    }
    // Only the catalog was read; the billed endpoint was never called.
    expect(calls.every((url) => !url.includes('/api/integrations/wikipedia/'))).toBe(true)
  })
})

describe('exampleBody (info never shows `{}` for an endpoint that rejects it)', () => {
  it('keeps the catalog example when it has fields', () => {
    expect(exampleBody({ example: { title: 'Cheese' }, inputSchema: null })).toEqual({
      title: 'Cheese',
    })
  })
  it('synthesizes required keys from the schema, preferring its own example/default/enum', () => {
    expect(
      exampleBody({
        example: {},
        inputSchema: {
          type: 'object',
          required: ['title', 'lang', 'mode', 'limit', 'exact'],
          properties: {
            title: { type: 'string' },
            lang: { type: 'string', default: 'en' },
            mode: { type: 'string', enum: ['summary', 'full'] },
            limit: { type: 'integer', example: 5 },
            exact: { type: 'boolean' },
          },
        },
      }),
    ).toEqual({ title: '<string>', lang: 'en', mode: 'summary', limit: 5, exact: false })
  })
  it('passes the catalog value through when the schema requires nothing', () => {
    expect(exampleBody({ example: null, inputSchema: { type: 'object' } })).toBeNull()
    expect(exampleBody({ example: {}, inputSchema: null })).toEqual({})
  })
})

describe('isInteractive (FEAT-13 — both streams must be a TTY)', () => {
  it('is interactive only when stdin AND stdout are TTYs', () => {
    expect(isInteractive({ isTTY: true }, { isTTY: true })).toBe(true)
  })
  it('is NOT interactive when stdin is piped even if stdout is a terminal', () => {
    // The bug this guards: prompting here would hang forever waiting on stdin.
    expect(isInteractive({ isTTY: false }, { isTTY: true })).toBe(false)
  })
  it('is NOT interactive when stdout is redirected', () => {
    expect(isInteractive({ isTTY: true }, { isTTY: false })).toBe(false)
  })
  it('is NOT interactive when neither is a TTY (CI)', () => {
    expect(isInteractive({}, {})).toBe(false)
  })
})

describe('runInvoke reads only a JSON object as the result', () => {
  it.each([['null', 'null'], ['an array', '[1]'], ['non-JSON', 'not json']])(
    'refuses %s from a 2xx as invalid_response instead of crashing on it',
    async (_label, text) => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(text, { status: 200 })))
      try {
        await expect(
          runInvoke({ target: 'wikipedia/get-page-summary', body: '{}', json: true, yes: true }),
        ).rejects.toMatchObject({ code: 'invalid_response' })
      } finally {
        vi.unstubAllGlobals()
      }
    },
  )

  it('treats a refusal whose body is null as a refusal, as before, not as invalid_response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('null', { status: 401 })))
    try {
      await expect(
        runInvoke({ target: 'wikipedia/get-page-summary', body: '{}', json: true, yes: true }),
      ).rejects.toMatchObject({ code: 'integration_call_failed', message: expect.stringContaining('(401,') })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('retired integrations (the catalog carries the API\'s message)', () => {
  const catalog = {
    integrations: { fal: [] },
    retired: {
      freepik: {
        'remove-background': 'The Freepik integration was retired. Use pixelcut/background-removal instead.',
        '*': 'The Freepik integration was retired. Use fal/run-model instead.',
      },
    },
  }

  it('refuses with the endpoint\'s message, or the integration-wide one', () => {
    expect(() => requireEndpoint(catalog, 'freepik', 'remove-background')).toThrow(
      expect.objectContaining({
        code: 'integration_retired',
        message: 'The Freepik integration was retired. Use pixelcut/background-removal instead.',
      }),
    )
    expect(() => requireEndpoint(catalog, 'freepik', 'text-to-image-classic')).toThrow(
      expect.objectContaining({
        code: 'integration_retired',
        message: 'The Freepik integration was retired. Use fal/run-model instead.',
      }),
    )
  })

  it('refuses a retired endpoint of a live integration, and only that endpoint', () => {
    const search = {
      endpoint: 'search',
      billing: { model: 'per_actual_cost', baseCost: 1, currency: 'USD' },
      inputSchema: null,
      example: null,
    }
    const partly = {
      integrations: { exa: [search] },
      retired: { exa: { research: 'The exa/research endpoint was retired. Use exa/search instead.' } },
    }
    expect(() => requireEndpoint(partly, 'exa', 'research')).toThrow(
      expect.objectContaining({
        code: 'integration_retired',
        message: 'The exa/research endpoint was retired. Use exa/search instead.',
      }),
    )
    expect(requireEndpoint(partly, 'exa', 'search')).toBe(search)
    expect(() => requireEndpoint(partly, 'exa', 'answer-v2')).toThrow(
      expect.objectContaining({ code: 'unknown_endpoint' }),
    )
  })

  it('never resolves a name through Object.prototype', () => {
    expect(() => requireEndpoint(catalog, 'constructor', 'name')).toThrow(
      expect.objectContaining({ code: 'unknown_integration' }),
    )
    expect(() => requireEndpoint(catalog, 'freepik', 'constructor')).toThrow(
      expect.objectContaining({ message: 'The Freepik integration was retired. Use fal/run-model instead.' }),
    )
  })

  it('invoke shows the message before any call', async () => {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        calls.push(String(input))
        return Response.json(catalog)
      }),
    )
    try {
      await expect(
        runInvoke({ target: 'freepik/remove-background', body: '{}', json: true }),
      ).rejects.toMatchObject({ code: 'integration_retired' })
    } finally {
      vi.unstubAllGlobals()
    }
    expect(calls.every((url) => !url.includes('/api/integrations/freepik/'))).toBe(true)
  })
})
