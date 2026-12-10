/**
 * DO-backed AI chat surface.
 *
 * Pass `chatId={null}` to create a chat on first send. The panel keeps the
 * created id itself; `onChatCreated` merely notifies, and a parent-passed
 * `chatId` — including a change back to null for "new chat" — always wins.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  AlertCircle,
  ArrowUp,
  Check,
  ChevronDown,
  Square,
} from 'lucide-react'
import { listDeepSpaceAgentModels, useQuery } from 'deepspace'
import { EmptyState, MessageTurn, ThinkingIndicator } from './ChatPanel.messages'
import { useStreamingChat } from './ChatPanel.stream'

export type ModelOption = {
  id: string
  label: string
  provider: string
}

type AiMessageData = {
  chatId: string
  userId: string
  role: 'user' | 'assistant' | 'system'
  content: string
  parts?: unknown[]
}

type RenderMessage = {
  id: string
  role: AiMessageData['role']
  content: string
  parts?: unknown[]
}

export type ChatPanelProps = {
  /** Active chat. `null` creates one on first send and the panel keeps it — a never-passed `chatId` means one chat per mount; remount with `key` for a new one. */
  chatId: string | null
  /** Current user id; scopes the messages query as defense in depth. */
  userId: string
  /** Notified with the id when the panel creates a chat on first send. */
  onChatCreated?: (chatId: string) => void
  /** Models shown in the picker. */
  models?: ModelOption[]
  /** Clickable prompts shown when the conversation is empty. */
  emptyStatePrompts?: string[]
  /** Applied to the outer container. */
  className?: string
  /** Optional content rendered above the messages. */
  header?: ReactNode
  /** Tighter spacing for narrow containers. */
  compact?: boolean
  /** Suspends send while a parent-owned create is in flight. */
  disabled?: boolean
}

const MODEL_STORAGE_KEY = 'deepspace-ai-model'
const DEFAULT_PROMPTS = [
  'What can you help with?',
  'Summarize recent activity',
  'List my collections',
]

const DEFAULT_MODELS: ModelOption[] = listDeepSpaceAgentModels('application').map((model) => ({
  id: model.id,
  label: model.label,
  provider: model.providerLabel,
}))

export function ChatPanel({
  chatId,
  userId,
  onChatCreated,
  models: modelOptions,
  emptyStatePrompts = DEFAULT_PROMPTS,
  className,
  header,
  compact = false,
  disabled = false,
}: ChatPanelProps) {
  const model = useModelSelection(modelOptions ?? DEFAULT_MODELS)
  const { activeChatId, handleChatCreated } = useKeptChatId(chatId, onChatCreated)
  const { send, stop, retry, isLoading, error, inFlight } = useStreamingChat({
    chatId: activeChatId,
    modelId: model.modelId,
    onChatCreated: handleChatCreated,
  })
  const messages = useChatMessages(activeChatId, userId, inFlight)
  const scrollRef = useStickToBottom(isLoading, messages)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const [input, setInput] = useState('')

  function selectPrompt(prompt: string) {
    setInput(prompt)
    inputRef.current?.focus()
  }

  const horizontalPadding = compact ? 'px-4' : 'px-6'

  return (
    <div
      className={`relative flex h-full min-h-0 flex-col bg-background text-foreground ${compact ? 'text-[13px]' : 'text-[14px]'} ${className ?? ''}`}
    >
      {header && <div className="shrink-0">{header}</div>}

      <div
        ref={scrollRef}
        role="log"
        aria-live="polite"
        aria-atomic="false"
        aria-label="Assistant conversation"
        className={`min-h-0 flex-1 overflow-y-auto ${horizontalPadding} py-8`}
      >
        {messages.length === 0 ? (
          <EmptyState prompts={emptyStatePrompts} onPick={selectPrompt} />
        ) : (
          <ChatTurns messages={messages} isLoading={isLoading} compact={compact} />
        )}
      </div>

      {error && <ChatError message={error.message} onRetry={retry} padding={horizontalPadding} />}

      <ChatComposer
        inputRef={inputRef}
        input={input}
        onInputChange={setInput}
        onSend={(content) => void send(content)}
        onStop={stop}
        isLoading={isLoading}
        disabled={disabled}
        padding={horizontalPadding}
        model={model}
      />
    </div>
  )
}

/** The conversation's turns; the last assistant turn streams, and a pending user turn shows the indicator. */
function ChatTurns({
  messages,
  isLoading,
  compact,
}: {
  messages: RenderMessage[]
  isLoading: boolean
  compact: boolean
}) {
  const lastMessage = messages[messages.length - 1]
  const streamingAssistantId = isLoading && lastMessage?.role === 'assistant' ? lastMessage.id : null
  return (
    <div className={`mx-auto flex max-w-[44rem] flex-col ${compact ? 'gap-6' : 'gap-8'}`}>
      {messages.map((message) => (
        <MessageTurn
          key={message.id}
          role={message.role}
          content={message.content}
          parts={message.parts}
          isStreaming={message.id === streamingAssistantId}
        />
      ))}
      {isLoading && lastMessage?.role === 'user' && <ThinkingIndicator />}
    </div>
  )
}

/**
 * The picked model, remembered across visits. A custom model list may change
 * at runtime, so an id the picker no longer offers is never kept (the worker
 * correctly rejects unknown ids).
 */
function useModelSelection(models: ModelOption[]) {
  const [modelId, setModelId] = useState<string | undefined>(() => initialModelId(models))

  useEffect(() => {
    if (modelId && models.some((model) => model.id === modelId)) return
    setModelId(models[0]?.id)
  }, [modelId, models])

  const grouped = useMemo(() => groupModelsByProvider(models), [models])
  const selectModel = useCallback((id: string) => {
    setModelId(id)
    try {
      window.localStorage.setItem(MODEL_STORAGE_KEY, id)
    } catch {
      // Storage can be unavailable in privacy modes; selection still works.
    }
  }, [])

  return {
    modelId,
    selected: models.find((model) => model.id === modelId),
    grouped,
    selectModel,
  }
}

/**
 * Uncontrolled fallback: with `chatId={null}` the panel keeps the chat it
 * auto-creates on first send, so the overlay, the messages query, and later
 * sends all target that chat. Any prop change — including back to null,
 * which means "new chat" — takes precedence and clears it.
 */
function useKeptChatId(chatId: string | null, onChatCreated?: (chatId: string) => void) {
  const [ownChatId, setOwnChatId] = useState<string | null>(null)
  const [seenChatId, setSeenChatId] = useState(chatId)
  if (seenChatId !== chatId) {
    setSeenChatId(chatId)
    setOwnChatId(null)
  }
  const handleChatCreated = useCallback(
    (id: string) => {
      setOwnChatId(id)
      onChatCreated?.(id)
    },
    [onChatCreated],
  )
  return { activeChatId: chatId ?? ownChatId, handleChatCreated }
}

/** Persisted messages, then the in-flight ones the server has not stored yet. */
function useChatMessages(
  activeChatId: string | null,
  userId: string,
  inFlight: ReturnType<typeof useStreamingChat>['inFlight'],
): RenderMessage[] {
  const queryWhere = useMemo(
    () => ({ chatId: activeChatId ?? '__none__', userId }),
    [activeChatId, userId],
  )
  const { records } = useQuery<AiMessageData>('ai-messages', {
    where: queryWhere,
    orderBy: 'createdAt',
    orderDir: 'asc',
  })
  // Kept apart from the overlay: in-flight messages change on every streamed
  // delta, and the persisted list should not be rebuilt for each one.
  const { persisted, persistedIds } = useMemo(() => {
    const list: RenderMessage[] = records.map((record) => ({
      id: record.recordId,
      role: record.data.role,
      content: record.data.content ?? '',
      parts: record.data.parts,
    }))
    return { persisted: list, persistedIds: new Set(list.map((message) => message.id)) }
  }, [records])
  return useMemo(() => {
    const overlay = inFlight.filter(
      (message) =>
        message.forChatId === activeChatId &&
        !persistedIds.has(message.id) &&
        !(message.serverId && persistedIds.has(message.serverId)),
    )
    return [...persisted, ...overlay]
  }, [activeChatId, inFlight, persisted, persistedIds])
}

/** Follows new messages while the reader is near the bottom of the log. */
function useStickToBottom(isLoading: boolean, messages: RenderMessage[]) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)

  useEffect(() => {
    const element = scrollRef.current
    if (!element) return
    const trackPosition = () => {
      const bottomGap = element.scrollHeight - element.scrollTop - element.clientHeight
      stickToBottomRef.current = bottomGap < 80
    }
    element.addEventListener('scroll', trackPosition, { passive: true })
    return () => element.removeEventListener('scroll', trackPosition)
  }, [])

  useEffect(() => {
    const element = scrollRef.current
    if (!element || !stickToBottomRef.current) return
    element.scrollTo({
      top: element.scrollHeight,
      behavior: isLoading ? 'auto' : 'smooth',
    })
  }, [isLoading, messages])

  return scrollRef
}

/** Grows the textarea with its content up to 200px; empty resets it. */
function useAutosize(inputRef: RefObject<HTMLTextAreaElement | null>, value: string) {
  useEffect(() => {
    const element = inputRef.current
    if (!element) return
    if (!value) {
      element.style.height = ''
      return
    }
    const frame = requestAnimationFrame(() => {
      element.style.height = 'auto'
      element.style.height = `${Math.min(element.scrollHeight, 200)}px`
    })
    return () => cancelAnimationFrame(frame)
  }, [inputRef, value])
}

function ChatError({
  message,
  onRetry,
  padding,
}: {
  message: string
  onRetry: () => void
  padding: string
}) {
  return (
    <div className={`mx-auto mb-2 w-full max-w-[44rem] ${padding}`} role="alert">
      <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <div className="flex-1 text-[13px] leading-relaxed">{message}</div>
        <button
          type="button"
          onClick={onRetry}
          className="rounded-md border border-destructive/30 px-2 py-0.5 text-[12px] font-medium transition-colors hover:bg-destructive/10"
        >
          Retry
        </button>
      </div>
    </div>
  )
}

function ChatComposer({
  inputRef,
  input,
  onInputChange,
  onSend,
  onStop,
  isLoading,
  disabled,
  padding,
  model,
}: {
  inputRef: RefObject<HTMLTextAreaElement | null>
  input: string
  onInputChange: (value: string) => void
  onSend: (content: string) => void
  onStop: () => void
  isLoading: boolean
  disabled: boolean
  padding: string
  model: ReturnType<typeof useModelSelection>
}) {
  useAutosize(inputRef, input)
  const canSend = input.trim().length > 0 && !isLoading && !disabled

  function submit() {
    if (!canSend) return
    const content = input.trim()
    onInputChange('')
    onSend(content)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter commits an active IME composition; it must not also send it.
    // Safari reports the committing keydown with isComposing false but
    // keyCode 229, so both are checked.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      submit()
    }
  }

  return (
    <div className={`shrink-0 border-t border-border/60 ${padding} pb-4 pt-3`}>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
        className="mx-auto w-full max-w-[44rem]"
      >
        <div className="relative rounded-2xl border border-border bg-background transition-colors focus-within:border-foreground/25 focus-within:ring-4 focus-within:ring-foreground/[0.04]">
          <textarea
            ref={inputRef}
            rows={1}
            value={input}
            onChange={(event) => onInputChange(event.target.value)}
            onKeyDown={handleKeyDown}
            disabled={disabled}
            placeholder={disabled ? 'Creating chat…' : 'Message the assistant…'}
            className="block w-full resize-none bg-transparent px-4 pt-3 pb-12 leading-[1.5] text-foreground placeholder:text-muted-foreground/60 outline-none focus-ring-none disabled:cursor-not-allowed"
          />

          <div className="pointer-events-none absolute inset-x-2 bottom-2 flex items-center justify-between">
            {model.grouped.length > 0 && model.modelId && model.selected ? (
              <ModelPicker
                grouped={model.grouped}
                modelId={model.modelId}
                label={model.selected.label}
                onChange={model.selectModel}
              />
            ) : (
              <span />
            )}

            {isLoading ? (
              <button
                type="button"
                onClick={onStop}
                aria-label="Stop generating"
                className="pointer-events-auto inline-flex h-8 w-8 items-center justify-center rounded-full bg-foreground text-background transition-opacity hover:opacity-90"
              >
                <Square className="h-3 w-3 fill-current" aria-hidden="true" />
              </button>
            ) : (
              <button
                type="submit"
                disabled={!canSend}
                aria-label="Send message"
                className="pointer-events-auto inline-flex h-8 w-8 items-center justify-center rounded-full bg-primary text-primary-foreground transition-all hover:opacity-90 disabled:bg-muted disabled:text-muted-foreground/60 disabled:cursor-not-allowed"
              >
                <ArrowUp className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </form>
    </div>
  )
}

function initialModelId(models: ModelOption[]): string | undefined {
  let saved: string | null = null
  try {
    saved = typeof window === 'undefined'
      ? null
      : window.localStorage.getItem(MODEL_STORAGE_KEY)
  } catch {
    // Storage is optional.
  }
  return saved && models.some((model) => model.id === saved)
    ? saved
    : models[0]?.id
}

function groupModelsByProvider(models: ModelOption[]): Array<[string, ModelOption[]]> {
  const groups = new Map<string, ModelOption[]>()
  for (const model of models) {
    const group = groups.get(model.provider) ?? []
    group.push(model)
    groups.set(model.provider, group)
  }
  return Array.from(groups.entries())
}

function ModelPicker({
  grouped,
  modelId,
  label,
  onChange,
}: {
  grouped: Array<[string, ModelOption[]]>
  modelId: string
  label: string
  onChange: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', closeOutside)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('mousedown', closeOutside)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [open])

  return (
    <div ref={containerRef} className="pointer-events-auto relative inline-flex">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[12px] text-muted-foreground transition-colors hover:text-foreground"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <span className="max-w-[10rem] truncate">{label}</span>
        <ChevronDown className="h-3 w-3 opacity-70" aria-hidden="true" />
      </button>

      {open && (
        <div
          role="menu"
          className="absolute bottom-full left-0 z-30 mb-2 w-64 max-h-[22rem] overflow-y-auto rounded-lg border border-border bg-popover text-popover-foreground shadow-lg"
        >
          {grouped.map(([provider, items], providerIndex) => (
            <div key={provider}>
              {providerIndex > 0 && <div className="border-t border-border/60" />}
              <div className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                {provider}
              </div>
              {items.map((model) => {
                const active = model.id === modelId
                return (
                  <button
                    key={model.id}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onChange(model.id)
                      setOpen(false)
                    }}
                    className={`flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left text-[12.5px] transition-colors ${active ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/50'}`}
                  >
                    <span className="truncate">{model.label}</span>
                    {active && <Check className="h-3 w-3 shrink-0 text-foreground/60" aria-hidden="true" />}
                  </button>
                )
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
