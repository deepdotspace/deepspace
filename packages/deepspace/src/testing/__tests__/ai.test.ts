import { describe, expect, it, vi } from 'vitest'
import { createAgentTestProvider } from '../ai'

describe('scripted agent provider', () => {
  it('rejects unexpected requests without spending steps or calling the network', async () => {
    const provider = createAgentTestProvider([{ type: 'insufficient-credits' }, { type: 'text', text: 'Ready' }])
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network call'))
    try {
      const url = 'https://test.invalid/api/proxy/anthropic/v1/messages'
      const call = (model = provider.modelId) => provider.env.API_WORKER.fetch(url, {
        method: 'POST',
        headers: { Authorization: 'Bearer synthetic-token' },
        body: JSON.stringify({ model, stream: true, messages: [], system: 'test-only instructions' }),
      })
      expect((await provider.env.API_WORKER.fetch(url)).status).toBe(400)
      expect((await call('unexpected')).status).toBe(400)
      expect(provider.requests).toEqual([])
      expect((await call()).status).toBe(402)
      const log = provider.requests
      expect(log).toEqual([{ messages: [] }])
      // Even JS callers inspecting the log destructively cannot rewind the script.
      Array.prototype.shift.call(log)
      expect(await (await call()).text()).toContain('Ready')
      expect((await call()).status).toBe(400)
      expect(network).not.toHaveBeenCalled()
    } finally {
      network.mockRestore()
    }
  })
})
