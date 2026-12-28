import { isStepCount, streamText, type ModelMessage, type PrepareStepFunction, type ToolSet } from 'ai'
import {
  DEEPSPACE_AI_EFFORTS,
  resolveDeepSpaceAgentModel,
  type DeepSpaceAIEffort,
  type DeepSpaceAgentProfile,
  type DeepSpaceAgentProfileId,
  type ResolvedDeepSpaceAgentModel,
} from '../../shared/ai-models'
import type { SandboxScope } from '../../shared/sandbox'
import { createDeepSpaceAI, type DeepSpaceAIEnv } from './ai'
import { DEFAULT_CONTEXT_CONFIG, capToolResultSize } from './chat-context'
import { errorChain } from './error-chain'

type StreamTextOptions<TOOLS extends ToolSet> = Parameters<typeof streamText<TOOLS>>[0]

export type DeepSpaceAgentStreamOptions<TOOLS extends ToolSet> = Omit<
  StreamTextOptions<TOOLS>,
  'model' | 'providerOptions' | 'reasoning' | 'stopWhen'
> & {
  profile: DeepSpaceAgentProfileId
  modelId?: unknown
  authToken?: string
  /** Scope for sandbox files and containers this turn creates (see `createDeepSpaceAI`). */
  sandboxScope?: SandboxScope
  /**
   * Tool calls allowed in one turn before the agent must reply (default 20,
   * 1 to 100). Only the application profile accepts an override.
   */
  maxToolCalls?: number
  /**
   * Reasoning effort defaults to the catalog value for models that
   * support it. Other models ignore this setting.
   */
  effort?: DeepSpaceAIEffort
}

export interface DeepSpaceAgentStream<TOOLS extends ToolSet> {
  selection: ResolvedDeepSpaceAgentModel
  result: ReturnType<typeof streamText<TOOLS>>
}

export class DeepSpaceAgentModelError extends Error {
  readonly code = 'unsupported_agent_model'

  constructor(readonly modelId: unknown, readonly profile: DeepSpaceAgentProfileId) {
    super(
      `Model ${typeof modelId === 'string' ? JSON.stringify(modelId) : String(modelId)} ` +
        `is not compatible with the ${profile} agent profile`,
    )
    this.name = 'DeepSpaceAgentModelError'
  }
}

export class DeepSpaceAgentProfileError extends Error {
  readonly code = 'agent_profile_violation'

  constructor(readonly profile: DeepSpaceAgentProfileId, readonly toolName: string) {
    super(`The ${profile} agent profile does not allow tool ${JSON.stringify(toolName)}`)
    this.name = 'DeepSpaceAgentProfileError'
  }
}

export class DeepSpaceAgentToolLimitError extends Error {
  readonly code = 'invalid_agent_tool_limit'

  constructor(
    readonly profile: DeepSpaceAgentProfileId,
    readonly maxToolCalls: unknown,
    ceiling: number | undefined,
  ) {
    super(
      ceiling === undefined
        ? `The ${profile} agent profile does not accept a maxToolCalls override`
        : `maxToolCalls must be a whole number from 1 to ${ceiling}, got ${String(maxToolCalls)}`,
    )
    this.name = 'DeepSpaceAgentToolLimitError'
  }
}

export class DeepSpaceAgentEffortError extends Error {
  readonly code = 'invalid_agent_effort'

  constructor(readonly effort: unknown) {
    super(`effort must be one of ${DEEPSPACE_AI_EFFORTS.join(', ')}, got ${String(effort)}`)
    this.name = 'DeepSpaceAgentEffortError'
  }
}

/** The sole provider/model/tool-loop implementation for every DeepSpace agent surface. */
export function streamDeepSpaceAgent<TOOLS extends ToolSet>(
  env: DeepSpaceAIEnv,
  options: DeepSpaceAgentStreamOptions<TOOLS>,
): DeepSpaceAgentStream<TOOLS> {
  const {
    profile,
    modelId,
    authToken,
    sandboxScope,
    maxToolCalls: requestedLimit,
    effort,
    ...streamOptions
  } = options
  const selection = resolveDeepSpaceAgentModel(modelId, profile)
  if (!selection) throw new DeepSpaceAgentModelError(modelId, profile)
  const maxToolCalls = resolveToolCallLimit(selection.profile, requestedLimit)
  if (effort !== undefined && !DEEPSPACE_AI_EFFORTS.includes(effort)) {
    throw new DeepSpaceAgentEffortError(effort)
  }
  if (selection.profile.allowedTools !== 'application-defined') {
    const allowed = selection.profile.allowedTools as readonly string[]
    for (const toolName of Object.keys(streamOptions.tools ?? {})) {
      if (!allowed.includes(toolName)) {
        throw new DeepSpaceAgentProfileError(profile, toolName)
      }
    }
  }

  const provider = createDeepSpaceAI(env, selection.provider, {
    ...(authToken ? { authToken } : {}),
    ...(sandboxScope ? { sandboxScope } : {}),
  })
  const { prepareStep, tools, ...remainingStreamOptions } = streamOptions
  const boundedTools = limitToolExecutions(capToolOutputs(tools), maxToolCalls)
  const result = streamText<TOOLS>({
    ...remainingStreamOptions,
    ...(boundedTools ? { tools: boundedTools } : {}),
    model: provider(selection.modelId),
    stopWhen: isStepCount(maxToolCalls + 1),
    prepareStep: enforceToolCallLimit(prepareStep, maxToolCalls, selection.provider),
    providerOptions: agentProviderOptions(selection, effort),
  } as StreamTextOptions<TOOLS>)

  return { selection, result }
}

function agentProviderOptions(
  selection: ResolvedDeepSpaceAgentModel,
  effort: DeepSpaceAIEffort | undefined,
): StreamTextOptions<ToolSet>['providerOptions'] {
  if (selection.model.transport === 'responses')
    return { openai: { reasoningEffort: effort ?? selection.model.agentEffort } }
  if (!selection.model.agentEffort) return undefined
  return { anthropic: { effort: effort ?? selection.model.agentEffort } }
}

/**
 * Cap every tool's output where it enters the model's context. This is the
 * one place the model-facing budget applies, so it covers app-defined tools
 * as well as record tools, while the code inside a tool (and the executor it
 * calls) reads whole results.
 *
 * A streaming tool returns an async iterable: the AI SDK sends every yield to
 * the UI as a preliminary result and gives the model only the last one. It
 * stays an iterable here (the SDK detects streaming from `execute`'s direct
 * return value), and only that final value is capped.
 */
function capToolOutputs<TOOLS extends ToolSet>(tools: TOOLS | undefined): TOOLS | undefined {
  if (!tools) return tools
  return Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => {
      if (typeof definition.execute !== 'function') return [name, definition]
      const execute = definition.execute
      return [
        name,
        {
          ...definition,
          execute: (...args: Parameters<typeof execute>) => {
            const output: unknown = execute(...args)
            if (output !== null && typeof output === 'object' && Symbol.asyncIterator in output) {
              return capFinalYield(output as AsyncIterable<unknown>)
            }
            return Promise.resolve(output).then((value) =>
              capToolResultSize(value, DEFAULT_CONTEXT_CONFIG.toolResultCap, definition.outputSchema ? undefined : name),
            )
          },
        },
      ]
    }),
  ) as TOOLS
}

/**
 * Re-yield a streaming tool's values unchanged, so the UI sees each one as it
 * arrives, and when the final value is over the model budget, yield its
 * capped form after it — the AI SDK hands the model the last value yielded.
 */
async function* capFinalYield(iterable: AsyncIterable<unknown>): AsyncGenerator<unknown> {
  let last: unknown
  let yielded = false
  for await (const value of iterable) {
    last = value
    yielded = true
    yield value
  }
  if (!yielded) return
  const capped = capToolResultSize(last, DEFAULT_CONTEXT_CONFIG.toolResultCap)
  if (capped !== last) yield capped
}

function resolveToolCallLimit(profile: DeepSpaceAgentProfile, requested: unknown): number {
  const { maxToolCalls, maxToolCallsCeiling } = profile
  if (requested === undefined) return maxToolCalls
  const valid =
    maxToolCallsCeiling !== undefined &&
    Number.isInteger(requested) &&
    (requested as number) >= 1 &&
    (requested as number) <= maxToolCallsCeiling
  if (!valid) throw new DeepSpaceAgentToolLimitError(profile.id, requested, maxToolCallsCeiling)
  return requested as number
}

/**
 * The model-facing instruction for the step after the limit. Claude 5 models
 * reply with nothing when tools vanish mid-task unless told why, so the user
 * would see an empty answer.
 */
function toolLimitReachedMessage(maxToolCalls: number): string {
  return (
    `You have used all ${maxToolCalls} tool calls allowed in this turn, so tools are now ` +
    'unavailable. Reply to the user now using what you found so far: say what you did, ' +
    'what is still unfinished, and that they can ask you to continue.'
  )
}

function enforceToolCallLimit<TOOLS extends ToolSet>(
  prepareStep: PrepareStepFunction<TOOLS> | undefined,
  maxToolCalls: number,
  provider: ResolvedDeepSpaceAgentModel['provider'],
): PrepareStepFunction<TOOLS> {
  return async (context) => {
    const prepared = await prepareStep?.(context)
    const completedToolCalls = context.steps.reduce(
      (count, step) => count + step.toolCalls.length,
      0,
    )
    if (completedToolCalls < maxToolCalls) return prepared
    // toolChoice 'none' makes the final step a text reply. The Anthropic
    // provider sends 'none' by dropping the tools, and Claude Fable 5.2
    // refuses a replayed thinking block once the tools change, so the final
    // Claude step omits thinking. Responses needs its encrypted reasoning
    // alongside the final tool result, even when tools are now disabled.
    const messages = prepared?.messages ?? context.messages
    return {
      ...prepared,
      toolChoice: 'none',
      messages: [
        ...(provider === 'anthropic' ? withoutReasoning(messages) : messages),
        { role: 'user', content: toolLimitReachedMessage(maxToolCalls) },
      ],
    }
  }
}

function withoutReasoning(messages: ModelMessage[]): ModelMessage[] {
  return messages.map((message) =>
    message.role === 'assistant' && Array.isArray(message.content)
      ? { ...message, content: message.content.filter((part) => part.type !== 'reasoning') }
      : message,
  )
}

function limitToolExecutions<TOOLS extends ToolSet>(
  tools: TOOLS | undefined,
  maxToolCalls: number,
): TOOLS | undefined {
  if (!tools) return tools
  let executions = 0
  return Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => {
      if (typeof definition.execute !== 'function') return [name, definition]
      const execute = definition.execute
      return [
        name,
        {
          ...definition,
          execute: (...args: Parameters<typeof execute>) => {
            if (executions >= maxToolCalls) {
              return Promise.resolve({
                error: `The agent tool-call limit of ${maxToolCalls} has been reached`,
              })
            }
            executions++
            return execute(...args)
          },
        },
      ]
    }),
  ) as TOOLS
}

export interface DeepSpaceAgentDiagnosticContext {
  profile?: DeepSpaceAgentProfileId
  provider?: string
  modelId?: string
}

/** At most this many entries: the context line plus the error chain. */
const MAX_ERROR_DETAILS = 8

/** Preserve safe structured provider diagnostics in bounded Worker logs. */
export function deepSpaceAgentErrorSummary(
  error: unknown,
  context: DeepSpaceAgentDiagnosticContext = {},
): string {
  const details = [contextSummary(context)].filter((part) => part !== '')
  for (const current of errorChain(error)) {
    if (details.length >= MAX_ERROR_DETAILS) break
    details.push(describeError(current))
  }
  return details.join(' <- ') || 'Unknown error'
}

function contextSummary({ profile, provider, modelId }: DeepSpaceAgentDiagnosticContext): string {
  return [
    profile ? `profile=${profile}` : undefined,
    provider ? `provider=${safeLogToken(provider)}` : undefined,
    modelId ? `model=${safeLogToken(modelId)}` : undefined,
  ]
    .filter(Boolean)
    .join(' ')
}

function describeError(current: unknown): string {
  if (typeof current !== 'object' || current === null) return String(current)
  const record = current as Record<string, unknown>
  const name =
    typeof record.name === 'string' ? record.name : current instanceof Error ? current.name : undefined
  const parts = [
    name === undefined ? undefined : `name=${safeLogToken(name)}`,
    safeErrorMessage(current, record),
    typeof record.statusCode === 'number' ? `status=${record.statusCode}` : undefined,
    typeof record.code === 'string' ? `code=${safeLogToken(record.code)}` : undefined,
    typeof record.requestId === 'string' ? `requestId=${safeLogToken(record.requestId)}` : undefined,
    ...safeProviderResponseMetadata(record.responseBody),
  ].filter(Boolean)
  return parts.join(' ') || Object.prototype.toString.call(current)
}

function safeErrorMessage(current: object, record: Record<string, unknown>): string | undefined {
  if (record.responseBody !== undefined) return undefined
  const message = current instanceof Error ? current.message : record.message
  if (typeof message !== 'string' || !message.trim()) return undefined
  return `message=${safeLogText(message)}`
}

function safeProviderResponseMetadata(responseBody: unknown): string[] {
  if (typeof responseBody !== 'string') return []
  try {
    const parsed = JSON.parse(responseBody) as Record<string, unknown>
    const error =
      parsed.error && typeof parsed.error === 'object'
        ? (parsed.error as Record<string, unknown>)
        : undefined
    const code =
      typeof error?.code === 'string'
        ? error.code
        : typeof error?.type === 'string'
          ? error.type
          : undefined
    const requestId = typeof parsed.request_id === 'string' ? parsed.request_id : undefined
    const message = typeof error?.message === 'string' ? error.message : ''
    return [
      code ? `upstreamCode=${safeLogToken(code)}` : undefined,
      requestId ? `upstreamRequestId=${safeLogToken(requestId)}` : undefined,
      providerHint(code, message),
    ].filter((part): part is string => Boolean(part))
  } catch {
    return []
  }
}

/**
 * Providers answer region and policy blocks with codes that read like auth
 * failures (`forbidden`, `permission_error`). Name the usual cause so a
 * developer checks where the request came from before rotating keys.
 */
function providerHint(code: string | undefined, message: string): string | undefined {
  const text = `${code ?? ''} ${message}`.toLowerCase()
  // The providers' own wording for a location block, not any mention of a
  // "region" (a model or bucket region in an unrelated error).
  if (/unsupported_country|unsupported_region|country, region,? or territory|not (available|supported) in your (country|region|location)/.test(text)) {
    return 'hint=provider_region_blocked (the provider refuses the region the request reached Cloudflare from; callers there see the same, deployed or not)'
  }
  if (code === 'forbidden' || code === 'permission_error' || code === 'permission_denied') {
    return 'hint=provider_refused (often a region or account policy block rather than a bad key; compare with a call from another region)'
  }
  return undefined
}

function safeLogToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9._:/-]/g, '_').slice(0, 120)
}

function safeLogText(value: string): string {
  const withoutControlCharacters = Array.from(value, (character) => {
    const codePoint = character.codePointAt(0) ?? 0
    return codePoint <= 31 || codePoint === 127 ? ' ' : character
  }).join('')

  return withoutControlCharacters
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(
      /\b(api[_ -]?key|authorization|password|secret|token)\b\s*[:=]\s*\S+/gi,
      '$1=[redacted]',
    )
    .trim()
    .slice(0, 300)
}
