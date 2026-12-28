// Run offline with npm run test:agent. Only the model is scripted. Any tool
// you add here will really execute, so use synthetic data and local stores.
import { tool } from 'ai'
import { createAgentTestProvider } from 'deepspace/testing/ai'
import { streamDeepSpaceAgent } from 'deepspace/worker'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'

it('executes the requested tool once and sends its result back to the model', async () => {
  const provider = createAgentTestProvider([
    { type: 'tool-call', toolName: 'lookup', input: { key: 'sky' } },
    { type: 'text', text: 'Blue.' },
  ])
  const lookup = vi.fn(async ({ key }: { key: string }) => ({ color: key === 'sky' ? 'blue' : 'unknown' }))
  const { result } = streamDeepSpaceAgent(provider.env, {
    profile: 'application',
    modelId: provider.modelId,
    prompt: 'Look up sky.',
    tools: { lookup: tool({ inputSchema: z.object({ key: z.string() }), execute: lookup }) },
  })
  expect(await result.text).toBe('Blue.')
  expect(lookup).toHaveBeenCalledOnce()
  expect(provider.requests).toHaveLength(2)
  expect(JSON.stringify(provider.requests[1].messages)).toContain('blue')
})
