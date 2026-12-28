import { listDeepSpaceAgentModels } from '../shared/ai-models'

/** One provider response. A tool call normally needs a second step for the reply. */
export type AgentTestStep =
  | { type: 'tool-call'; toolName: string; input: Record<string, unknown> }
  | { type: 'text'; text: string }
  | { type: 'stream-error'; text: string }
  | { type: 'insufficient-credits' }

/**
 * Script one test's model requests at the API service binding. The real
 * adapter, tool executor and history conversion run. Use synthetic tools,
 * because execute() can still have real side effects.
 */
export function createAgentTestProvider(steps: readonly AgentTestStep[]) {
  const model = listDeepSpaceAgentModels('application').find((item) => item.provider === 'anthropic')
  if (!model) throw new Error('No supported Anthropic model for the test provider.')
  const modelId = model.id
  const requests: Array<{ messages: unknown[] }> = []
  let cursor = 0
  async function fetch(input: RequestInfo | URL, init?: RequestInit) {
    const request = new Request(input, init)
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/api/proxy/anthropic/v1/messages') {
      return Response.json({ error: 'Unexpected agent test request' }, { status: 400 })
    }
    const body = await request.json() as { stream?: boolean; messages?: unknown[]; model?: string }
    if (body?.stream !== true || body.model !== modelId || !Array.isArray(body.messages)) {
      return Response.json({ error: 'Expected a streaming request for the test model' }, { status: 400 })
    }
    const step = steps[cursor++]
    requests.push({ messages: body.messages })
    if (!step) return Response.json({ error: 'No scripted response left' }, { status: 400 })
    if (step.type === 'insufficient-credits') {
      return Response.json({ error: 'Insufficient credits', required: 1, available: 0 }, { status: 402 })
    }
    return modelResponse(modelId, cursor, step)
  }

  return {
    modelId,
    get requests(): readonly { messages: unknown[] }[] { return requests.slice() },
    // The SDK only calls fetch. No production URL, credentials or fallback.
    env: {
      APP_OWNER_JWT: 'test-only',
      API_WORKER: {
        fetch,
        connect(): never { throw new Error('Agent tests cannot open sockets') },
      },
    },
  }
}

function modelResponse(
  model: string,
  index: number,
  step: Exclude<AgentTestStep, { type: 'insufficient-credits' }>,
): Response {
  const tool = step.type === 'tool-call'
  const events = [
    {
      type: 'message_start',
      message: {
        id: `message-${index}`, type: 'message', role: 'assistant', model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    {
      type: 'content_block_start', index: 0,
      content_block: tool
        ? { type: 'tool_use', id: `call-${index}`, name: step.toolName, input: {} }
        : { type: 'text', text: '' },
    },
    {
      type: 'content_block_delta', index: 0,
      delta: tool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(step.input) }
        : { type: 'text_delta', text: step.text },
    },
    { type: 'content_block_stop', index: 0 },
  ]
  const end = step.type === 'stream-error'
    ? [{ type: 'error', error: { type: 'api_error', message: 'Synthetic provider failure' } }]
    : [
        {
          type: 'message_delta',
          delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
          usage: { output_tokens: 1 },
        },
        { type: 'message_stop' },
      ]
  const body = [...events, ...end].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
}
