import { jsonSchema, tool, type ToolSet } from 'ai'
import { MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test'
import { describe, expect, it, vi } from 'vitest'
import type { DeepSpaceAIEnv } from '../ai'

const state: { model?: MockLanguageModelV4 } = {}

vi.mock('../ai', () => ({
  createDeepSpaceAI: () => () => state.model,
}))

import { streamDeepSpaceAgent } from '../agent'
import { DEFAULT_CONTEXT_CONFIG } from '../chat-context'
import { decodeAiStreamChunk, type AiStreamChunk } from '../../../client/ai-stream'

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

function modelStep(parts: unknown[], finish: 'tool-calls' | 'stop') {
  return {
    stream: convertArrayToReadableStream([
      { type: 'stream-start', warnings: [] },
      ...parts,
      { type: 'finish', finishReason: { unified: finish, raw: finish }, usage },
    ]),
  }
}

const toolCall = (id: string) => ({ type: 'tool-call', toolCallId: id, toolName: 'work', input: '{}' })

describe('streamDeepSpaceAgent tool-call limit in the AI SDK loop', () => {
  it('stops parallel calls at the limit and asks for a reply, over the caller prepareStep', async () => {
    const calls: Array<{ tools?: unknown; toolChoice?: unknown; prompt: Array<{ role: string; content: unknown }> }> = []
    state.model = new MockLanguageModelV4({
      doStream: async (options) => {
        calls.push(options as (typeof calls)[number])
        if (calls.length <= 2) {
          return modelStep(
            [
              { type: 'reasoning-start', id: `r${calls.length}`, providerMetadata: { anthropic: { signature: 'sig' } } },
              { type: 'reasoning-delta', id: `r${calls.length}`, delta: 'Planning.' },
              { type: 'reasoning-end', id: `r${calls.length}`, providerMetadata: { anthropic: { signature: 'sig' } } },
              toolCall(`a${calls.length}`),
              toolCall(`b${calls.length}`),
            ],
            'tool-calls',
          ) as never
        }
        return modelStep(
          [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'Did three of four.' },
            { type: 'text-end', id: 't' },
          ],
          'stop',
        ) as never
      },
    })
    const execute = vi.fn(async () => ({ ok: true }))

    const { result } = streamDeepSpaceAgent({} as DeepSpaceAIEnv, {
      profile: 'application',
      maxToolCalls: 3,
      prompt: 'Update everything',
      tools: { work: tool({ inputSchema: jsonSchema({ type: 'object' }), execute }) } as ToolSet,
      prepareStep: async ({ stepNumber }) =>
        stepNumber === 2 ? { activeTools: ['work'], toolChoice: 'required' as const } : undefined,
    })

    expect(await result.text).toBe('Did three of four.')
    expect(execute).toHaveBeenCalledTimes(3)
    expect(calls).toHaveLength(3)
    const final = calls[2]
    expect(final.toolChoice).toEqual({ type: 'none' })
    expect(JSON.stringify(calls[1].prompt)).toContain('"reasoning"')
    expect(JSON.stringify(final.prompt)).not.toContain('"reasoning"')
    expect(JSON.stringify(final.prompt.at(-1))).toContain('You have used all 3 tool calls')
    const saved = (await result.steps).flatMap((step) => step.response.messages)
    expect(JSON.stringify(saved)).not.toContain('You have used all')
  })
})

describe('streaming tools in the AI SDK loop', () => {
  it('streams preliminary results to the UI and gives the model only a capped final result', async () => {
    const calls: Array<{ prompt: Array<{ role: string; content: unknown }> }> = []
    state.model = new MockLanguageModelV4({
      doStream: async (options) => {
        calls.push(options as (typeof calls)[number])
        if (calls.length === 1) return modelStep([toolCall('t1')], 'tool-calls') as never
        return modelStep(
          [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'Summarized.' },
            { type: 'text-end', id: 't' },
          ],
          'stop',
        ) as never
      },
    })
    const records = Array.from({ length: 400 }, (_, index) => ({ id: index, note: 'x'.repeat(200) }))
    async function* execute() {
      yield { status: 'asking the project assistant' }
      yield { records }
    }

    const { result } = streamDeepSpaceAgent({} as DeepSpaceAIEnv, {
      profile: 'application',
      prompt: 'Delegate',
      tools: { work: tool({ inputSchema: jsonSchema({ type: 'object' }), execute }) } as ToolSet,
    })

    const chunks: AiStreamChunk[] = []
    for await (const chunk of result.toUIMessageStream()) chunks.push(chunk as AiStreamChunk)
    const outputs = chunks.filter((chunk) => chunk.type === 'tool-output-available')
    expect(outputs.filter((chunk) => chunk.preliminary === true).length).toBeGreaterThan(0)

    // What the model saw on its next step: the capped final result only.
    const toolMessage = calls[1].prompt.find((message) => message.role === 'tool')
    expect(JSON.stringify(toolMessage).length).toBeLessThan(DEFAULT_CONTEXT_CONFIG.toolResultCap * 2)
    expect(JSON.stringify(toolMessage)).toContain('"truncated":true')
    expect(JSON.stringify(toolMessage)).not.toContain('asking the project assistant')

    // The client decoder keeps the call running through preliminary results
    // and finalizes it once, on the final one.
    const actions = outputs.map((chunk) => decodeAiStreamChunk(chunk))
    const finalized = actions.filter((action) => action?.type === 'finalize-tool-call')
    expect(finalized).toHaveLength(1)
    expect(JSON.stringify(finalized[0])).toContain('"truncated":true')
    const progress = outputs
      .map((chunk) => decodeAiStreamChunk(chunk, { toolProgress: true }))
      .filter((action) => action?.type === 'update-tool-progress')
    expect(progress[0]).toEqual({
      type: 'update-tool-progress',
      toolCallId: 't1',
      output: { status: 'asking the project assistant' },
    })
  })
})
