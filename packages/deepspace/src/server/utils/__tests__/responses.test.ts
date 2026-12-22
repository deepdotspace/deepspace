import { DEEPSPACE_AI_MODELS } from '../../../shared/ai-models'
import { expect, it, vi } from 'vitest'
import { isStepCount, tool, ToolLoopAgent } from 'ai'
import { z } from 'zod'
import { createDeepSpaceAI, type DeepSpaceAIEnv } from '../ai'
import { streamDeepSpaceAgent } from '../agent'

const model = 'gpt-6.3-astra'
const usage = { input_tokens: 10, output_tokens: 8, total_tokens: 18 }
const call = {
  type: 'function_call',
  id: 'fc_1',
  name: 'lookup',
  call_id: 'call_1',
  arguments: '{"key":"blue"}',
  status: 'completed',
}
const answer = {
  type: 'message',
  id: 'msg_2',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text: '42', annotations: [] }],
}

const agents = DEEPSPACE_AI_MODELS.filter(
  (m) => m.provider === 'openai' && m.agentSupport === 'multi-step',
)
it.each([...agents.map((m) => m.id), 'gpt-6-sol-2026-09-01'])(
  'uses stateless Responses for both steps of a %s tool loop',
  async (model) => {
    const execute = vi.fn(async ({ key }: { key: string }) => (key === 'blue' ? 42 : 0))
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
      const first = fetch.mock.calls.length === 1
      return Response.json({
        id: first ? 'resp_1' : 'resp_2',
        model,
        created_at: 0,
        status: 'completed',
        usage,
        output: first
          ? [{ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque' }, call]
          : [answer],
      })
    })
    const env = { APP_OWNER_JWT: 'owner', API_WORKER: { fetch } } as unknown as DeepSpaceAIEnv
    const agent = new ToolLoopAgent({
      model: createDeepSpaceAI(env, 'openai')(model),
      instructions: 'Use the lookup tool.',
      providerOptions: { openai: { reasoningEffort: 'low' } },
      tools: { lookup: tool({ inputSchema: z.object({ key: z.string() }), execute }) },
      stopWhen: isStepCount(2),
    })
    const result = await agent.generate({ prompt: 'What is blue?' })
    expect(result.text).toBe('42')
    expect(execute).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledTimes(2)
    for (const [url, init] of fetch.mock.calls) {
      expect(new URL(url).pathname).toBe('/api/proxy/openai/v1/responses')
      expect(new Headers(init.headers).get('X-Auth-Token')).toBe('owner')
      const body = JSON.parse(String(init.body))
      expect(body).toMatchObject({ model, store: false, reasoning: { effort: 'low' } })
      expect(body.include).toContain('reasoning.encrypted_content')
      expect(body.previous_response_id).toBeUndefined()
      expect(body.input.some((i: { type: string }) => i.type === 'item_reference')).toBe(false)
    }
    const body = JSON.parse(String(fetch.mock.calls[1][1].body))
    expect(body.input).toContainEqual(
      expect.objectContaining({ type: 'reasoning', encrypted_content: 'opaque' }),
    )
    expect(body.input).toContainEqual(
      expect.objectContaining({ type: 'function_call_output', call_id: 'call_1', output: '42' }),
    )
  },
)

it('lets the agent recover from a failed application function without stored state', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
    const first = fetch.mock.calls.length === 1
    return Response.json({
      id: first ? 'resp_1' : 'resp_2',
      model,
      created_at: 0,
      status: 'completed',
      usage,
      output: first ? [call] : [answer],
    })
  })
  const env = { APP_OWNER_JWT: 'owner', API_WORKER: { fetch } } as unknown as DeepSpaceAIEnv
  const agent = new ToolLoopAgent({
    model: createDeepSpaceAI(env, 'openai')(model),
    tools: {
      lookup: tool({
        inputSchema: z.object({ key: z.string() }),
        execute: async (): Promise<number> => {
          throw new Error('Lookup unavailable')
        },
      }),
    },
    stopWhen: isStepCount(2),
    maxRetries: 0,
  })
  const result = await agent.generate({ prompt: 'What is blue?' })
  expect(result.steps[0].content.some((c) => c.type === 'tool-error')).toBe(true)
  expect(fetch).toHaveBeenCalledTimes(2)
  const body = JSON.parse(String(fetch.mock.calls[1][1].body))
  expect(body.input).toContainEqual(
    expect.objectContaining({
      type: 'function_call_output',
      call_id: 'call_1',
      output: expect.stringContaining('Lookup unavailable'),
    }),
  )
  expect(body.store).toBe(false)
  expect(body.previous_response_id).toBeUndefined()
})

it('streams Responses through the shared application runner', async () => {
  const events = [
    {
      type: 'response.created',
      response: { id: 'resp_2', model, created_at: 0, status: 'in_progress', output: [] },
    },
    { type: 'response.output_item.added', output_index: 0, item: { ...answer, content: [] } },
    {
      type: 'response.output_text.delta',
      item_id: answer.id,
      output_index: 0,
      content_index: 0,
      delta: '42',
    },
    { type: 'response.output_item.done', output_index: 0, item: answer },
    {
      type: 'response.completed',
      response: {
        id: 'resp_2',
        model,
        created_at: 0,
        status: 'completed',
        usage,
        output: [answer],
      },
    },
  ]
  const fetch = vi.fn(
    async (_url: string, _init: RequestInit) =>
      new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''), {
        headers: { 'content-type': 'text/event-stream' },
      }),
  )
  const env = { APP_OWNER_JWT: 'owner', API_WORKER: { fetch } } as unknown as DeepSpaceAIEnv
  const { result } = streamDeepSpaceAgent(env, {
    profile: 'application',
    modelId: model,
    prompt: 'Hello',
    maxRetries: 0,
  })
  expect(await result.text).toBe('42')
  const request = JSON.parse(String(fetch.mock.calls[0][1].body))
  expect(request).toMatchObject({ model, stream: true, store: false, reasoning: { effort: 'low' } })
})
