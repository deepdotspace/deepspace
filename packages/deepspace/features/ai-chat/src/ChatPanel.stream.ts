import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import {
  getAuthToken,
  readAiStream,
  type AiStreamAction,
} from 'deepspace'

export type ToolInvocation = {
  toolName: string
  state: 'call' | 'result' | 'interrupted'
  args?: unknown
  result?: unknown
}

export type ToolInvocationPart = {
  type: 'tool-invocation'
  toolInvocation: ToolInvocation
  toolCallId: string
}

export type MessagePart =
  | { type: 'text'; text: string }
  | ToolInvocationPart

export type InFlightMessage = {
  id: string
  role: 'user' | 'assistant'
  content: string
  parts: MessagePart[]
  /** The persisted assistant record id returned in `X-Asst-Id`. */
  serverId?: string
  /** Prevents an old chat's overlay from leaking into the active chat. */
  forChatId: string
}

type UseStreamingChatOptions = {
  chatId: string | null
  modelId?: string
  onChatCreated?: (id: string) => void
}

/**
 * Applies one decoded stream action to the in-flight overlay.
 *
 * This is deliberately pure: the SDK owns wire decoding, this reducer owns
 * overlay semantics, and the hook below owns transport and React lifecycle.
 */
export function reduceStreamMessages(
  messages: InFlightMessage[],
  action: AiStreamAction,
  assistantId: string,
): InFlightMessage[] {
  switch (action.type) {
    case 'append-text':
      return messages.map((message) => {
        if (message.id !== assistantId) return message
        const last = message.parts[message.parts.length - 1]
        const parts: MessagePart[] = last?.type === 'text'
          ? [
              ...message.parts.slice(0, -1),
              { type: 'text', text: last.text + action.delta },
            ]
          : [...message.parts, { type: 'text', text: action.delta }]
        return {
          ...message,
          content: message.content + action.delta,
          parts,
        }
      })

    case 'upsert-tool-call':
      return upsertToolInvocation(messages, assistantId, action.toolCallId, {
        toolName: action.toolName,
        state: 'call',
        args: action.input,
      })

    case 'finalize-tool-call':
      return finalizeToolInvocation(
        messages,
        assistantId,
        action.toolCallId,
        action.result,
      )

    case 'fail-tool-input':
      return upsertToolInvocation(messages, assistantId, action.toolCallId, {
        toolName: action.toolName,
        state: 'result',
        args: action.input,
        result: { success: false, error: action.errorText },
      })

    case 'fail-tool-output':
      return finalizeToolInvocation(messages, assistantId, action.toolCallId, {
        success: false,
        error: action.errorText,
      })

    case 'stream-error':
    case 'abort':
      // A disconnected client cannot know whether an in-progress write
      // committed. Leave completed results alone and stop pending indicators.
      return messages.flatMap((message) => {
        if (message.id !== assistantId) return [message]
        // A provider error can precede tool events. Keep the empty
        // assistant until the stream settles so late receipts have a home.
        if (!message.parts.length) return action.type === 'abort' ? [] : [message]
        const parts = message.parts.map((part): MessagePart =>
          part.type === 'tool-invocation' && part.toolInvocation.state === 'call'
            ? { ...part, toolInvocation: { ...part.toolInvocation, state: 'interrupted' } }
            : part,
        )
        return [{ ...message, parts }]
      })

    default: {
      const exhaustive: never = action
      return exhaustive
    }
  }
}

function upsertToolInvocation(
  messages: InFlightMessage[],
  assistantId: string,
  toolCallId: string,
  invocation: ToolInvocation,
): InFlightMessage[] {
  const part: ToolInvocationPart = {
    type: 'tool-invocation',
    toolInvocation: invocation,
    toolCallId,
  }

  return messages.map((message) => {
    if (message.id !== assistantId) return message
    const index = message.parts.findIndex(
      (candidate) =>
        candidate.type === 'tool-invocation' && candidate.toolCallId === toolCallId,
    )
    if (index < 0) return { ...message, parts: [...message.parts, part] }

    const parts = message.parts.slice()
    parts[index] = part
    return { ...message, parts }
  })
}

function finalizeToolInvocation(
  messages: InFlightMessage[],
  assistantId: string,
  toolCallId: string,
  result: unknown,
): InFlightMessage[] {
  return messages.map((message) => {
    if (message.id !== assistantId) return message
    const parts = message.parts.map((part): MessagePart => {
      if (part.type !== 'tool-invocation' || part.toolCallId !== toolCallId) {
        return part
      }
      return {
        ...part,
        toolInvocation: {
          ...part.toolInvocation,
          state: 'result',
          result,
        },
      }
    })
    return { ...message, parts }
  })
}

export function useStreamingChat({
  chatId,
  modelId,
  onChatCreated,
}: UseStreamingChatOptions) {
  const [inFlight, setInFlight] = useState<InFlightMessage[]>([])
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const active = useRef<{ controller: AbortController; assistantId?: string } | null>(null)
  const [input, setInput] = useState('')
  const promotedChat = useRef<string | null>(null)
  const previousChatIdRef = useRef<string | null>(chatId)

  useEffect(() => {
    const previousChatId = previousChatIdRef.current
    previousChatIdRef.current = chatId
    if (previousChatId === chatId) return
    // Only the id returned by this send's create request is a promotion.
    // Selecting an existing chat while creation is pending cancels the send.
    const promoted = previousChatId === null && chatId === promotedChat.current
    promotedChat.current = null
    if (promoted) return
    active.current?.controller.abort()
    active.current = null
    setIsLoading(false)
    setInFlight([])
    setError(null)
    setInput('')
  }, [chatId])

  useEffect(() => () => active.current?.controller.abort(), [])

  const send = useCallback(
    async (content: string) => {
      // Claim the slot synchronously so two first sends cannot create two chats.
      if (active.current) return
      const controller = new AbortController()
      const request: { controller: AbortController; assistantId?: string } = { controller }
      active.current = request
      setIsLoading(true)
      setError(null)

      function reportFailure(error: Error) {
        setError(error)
        // Let the user inspect the prompt and completed writes before resending.
        setInput((draft) => draft || content)
      }

      try {
        let activeChatId = chatId
        if (!activeChatId) {
          activeChatId = await createChat(controller.signal)
          if (controller.signal.aborted) return
          promotedChat.current = activeChatId
          onChatCreated?.(activeChatId)
        }

        const localTimestamp = Date.now()
        const userMessageId =
          `usr-${localTimestamp}-${Math.random().toString(36).slice(2, 8)}`
        const assistantId = `asst-pending-${localTimestamp}`
        request.assistantId = assistantId
        setInFlight([
          {
            id: userMessageId,
            role: 'user',
            content,
            parts: [],
            forChatId: activeChatId,
          },
          {
            id: assistantId,
            role: 'assistant',
            content: '',
            parts: [],
            forChatId: activeChatId,
          },
        ])

        const token = await getAuthToken()
        if (controller.signal.aborted) return
        const response = await fetch('/api/ai/chat', {
          method: 'POST',
          headers: authHeaders(token),
          body: JSON.stringify({
            chatId: activeChatId,
            userMessageId,
            content,
            modelId,
          }),
          signal: controller.signal,
        })
        if (!response.ok || !response.body) {
          const detail = response.body
            ? await response.text().catch(() => '')
            : ''
          throw new Error(detail || `Request failed: ${response.status}`)
        }

        if (controller.signal.aborted) return
        const serverId = response.headers.get('X-Asst-Id')
        if (serverId) {
          setInFlight((messages) =>
            messages.map((message) =>
              message.id === assistantId ? { ...message, serverId } : message,
            ),
          )
        }

        let failed = false
        for await (const action of readAiStream(response.body)) {
          if (controller.signal.aborted) return
          setInFlight((messages) => reduceStreamMessages(messages, action, assistantId))
          if (action.type === 'stream-error') {
            failed = true
            reportFailure(new Error(action.errorText))
          }
          if (action.type === 'abort') reportFailure(new Error('The response was interrupted.'))
        }
        if (failed && !controller.signal.aborted) {
          setInFlight((messages) => reduceStreamMessages(messages, { type: 'abort' }, assistantId))
        }
      } catch (cause) {
        if (controller.signal.aborted) return
        const { assistantId } = request
        if (assistantId) {
          setInFlight((messages) =>
            reduceStreamMessages(messages, { type: 'abort' }, assistantId),
          )
        }
        reportFailure(toError(cause))
      } finally {
        // A stopped request may finish after another send has claimed the slot.
        if (active.current === request) {
          active.current = null
          setIsLoading(false)
        }
      }
    },
    [chatId, modelId, onChatCreated],
  )

  const stop = useCallback(() => {
    if (!active.current) return
    const { controller, assistantId } = active.current
    controller.abort()
    active.current = null
    setIsLoading(false)
    if (assistantId) {
      setInFlight((messages) =>
        reduceStreamMessages(messages, { type: 'abort' }, assistantId),
      )
    }
  }, [])

  return { send, stop, isLoading, error, inFlight, input, setInput }
}

async function createChat(signal: AbortSignal): Promise<string> {
  const token = await getAuthToken()
  signal.throwIfAborted()
  const response = await fetch('/api/ai/chats', {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({}),
    signal,
  })
  if (!response.ok) throw new Error(`Failed to create chat: ${response.status}`)
  const data = (await response.json()) as { chat?: { recordId?: unknown } }
  if (typeof data.chat?.recordId !== 'string') {
    throw new Error('Failed to create chat: response is missing chat.recordId')
  }
  return data.chat.recordId
}

function authHeaders(token: string | null): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
}

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause))
}
