import { expect, it } from 'vitest'
import { createDeepSpaceConversationPlanner } from '..'

const plan = { changes: [], reply: 'When will you collect it?', handoff: false }
function response(reason: string, proposed: object = plan) {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'fixture',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 20, output_tokens: 1 },
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'item', name: 'proposeTurn', input: {} },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(proposed) },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: reason, stop_sequence: null },
      usage: { output_tokens: 24 },
    },
    { type: 'message_stop' },
  ]
  return new Response(
    events
      .map((event) => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}
it('offers structured task additions only for an authorized request with room left', async () => {
  const proposed = {
    ...plan,
    additions: [
      { messageId: 7, quote: 'parcel', speaker: 'reader', description: 'Collect parcel' },
    ],
  }
  const schemas: boolean[] = []
  const planner = createDeepSpaceConversationPlanner(
    {
      APP_OWNER_JWT: 'fixture',
      API_WORKER: {
        fetch: async (url: string, init: RequestInit) => {
          const input = await new Request(url, init).json<{ tools: unknown[] }>()
          const editable = JSON.stringify(input.tools).includes('additions')
          schemas.push(editable)
          return response('tool_use', editable ? proposed : plan)
        },
      } as unknown as Fetcher,
    },
    { instructions: 'Track parcels.' },
  )
  const turn = {
    now: Date.now(),
    name: 'Alex',
    reason: 'reply' as const,
    pending: [7],
    messages: [],
    objectives: [],
    evidence: {},
  }
  const signal = new AbortController().signal
  const intake = { messageIds: [7], assignees: ['reader'], capacity: 8 }
  await expect(planner({ ...turn, intake }, signal)).resolves.toEqual(proposed)
  await expect(planner(turn, signal)).resolves.toEqual(plan)
  await expect(planner({ ...turn, intake: { ...intake, capacity: 0 } }, signal)).resolves.toEqual(
    plan,
  )
  expect(schemas).toEqual([true, false, false])
})
it.each(['tool_use', 'max_tokens'])(
  'runs the real SDK loop and checks terminal status %s',
  async (reason) => {
    const planner = createDeepSpaceConversationPlanner(
      {
        APP_OWNER_JWT: 'fixture',
        API_WORKER: {
          fetch: async (url: string, init: RequestInit) => {
            const input = (await new Request(url, init).json()) as {
              tool_choice?: { type: string }
            }
            expect(input.tool_choice?.type ?? 'auto').toBe('auto')
            return response(reason)
          },
        } as unknown as Fetcher,
      },
      { instructions: 'Ask about collection.', modelId: 'claude-sonnet-5-5' },
    )
    const result = planner(
      {
        now: Date.now(),
        name: 'Alex',
        reason: 'daily',
        pending: [],
        messages: [],
        objectives: [],
        evidence: {},
      },
      new AbortController().signal,
    )
    if (reason === 'tool_use') await expect(result).resolves.toEqual(plan)
    else await expect(result).rejects.toThrow()
  },
)
