// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatPanel } from '../ChatPanel'

const { queryWheres, getAuthToken } = vi.hoisted(() => ({
  getAuthToken: vi.fn(async (): Promise<string | null> => null),
  queryWheres: [] as Array<{ chatId?: string; userId?: string }>,
}))

vi.mock('deepspace', async () => {
  // The SSE codec is pure; run the real one so the stubbed wire bytes below
  // exercise the same decode path production streams take.
  const stream = await vi.importActual<typeof import('@/client/ai-stream')>('@/client/ai-stream')
  return {
    readAiStream: stream.readAiStream,
    getAuthToken,
    listDeepSpaceAgentModels: () => [
      { id: 'model-a', label: 'Model A', providerLabel: 'Provider' },
    ],
    useQuery: (_collection: string, options: { where: { chatId?: string; userId?: string } }) => {
      queryWheres.push(options.where)
      return { records: [] as Array<{ recordId: string; data: Record<string, unknown> }> }
    },
  }
})

// The turn renderer pulls app-level markdown deps (react-markdown,
// remark-breaks) that feature.json ships to scaffolded apps but the SDK
// workspace does not install. This suite is about ChatPanel.tsx's chat
// lifecycle, not rendering — substitute minimal, queryable turns.
vi.mock('../ChatPanel.messages', () => ({
  EmptyState: () => <div data-empty-state="">Empty state</div>,
  MessageTurn: ({ role, content, parts }: { role: string; content: string; parts: unknown }) => (
    <div data-turn={role} data-parts={JSON.stringify(parts)}>{content}</div>
  ),
  ThinkingIndicator: () => <div data-thinking="" />,
}))
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
let parentRenders = 0
let chatCreates = 0
let streamBodies: Array<Record<string, unknown>> = []

/**
 * A parent stuck at `chatId={null}` — no `onChatCreated`, no state. The panel
 * must run the whole first-chat lifecycle without a single parent rerender.
 */
function Parent() {
  parentRenders += 1
  return <ChatPanel chatId={null} userId="user-1" />
}

beforeEach(() => {
  parentRenders = 0
  chatCreates = 0
  streamBodies = []
  queryWheres.length = 0

  window.requestAnimationFrame = (callback) => window.setTimeout(callback, 0)
  window.cancelAnimationFrame = (handle) => window.clearTimeout(handle)
  // jsdom implements no element scrolling; the panel pins its log to the bottom.
  window.HTMLElement.prototype.scrollTo = () => {}

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/ai/chats') {
        chatCreates += 1
        return Response.json({ chat: { recordId: 'chat-new' } })
      }
      if (url === '/api/ai/chat') {
        streamBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return new Response(
          `data: ${JSON.stringify({ type: 'text-delta', delta: 'Hi.' })}\n\ndata: [DONE]\n\n`,
          { headers: { 'X-Asst-Id': `asst-${streamBodies.length}` } },
        )
      }
      throw new Error(`unexpected fetch: ${url}`)
    }),
  )

  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

/** Drain the send's microtask chain (create → stream → settle) until idle. */
async function flushUntil(ready: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (ready()) return
    await act(async () => {
      await Promise.resolve()
    })
  }
  throw new Error('panel never settled after send')
}

async function enterAndSubmit(content: string): Promise<void> {
  const textarea = container.querySelector('textarea')
  expect(textarea).not.toBeNull()
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    setValue?.call(textarea, content)
    textarea?.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    container.querySelector('form')?.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    )
  })
}

async function sendMessage(content: string): Promise<void> {
  await enterAndSubmit(content)
  await flushUntil(() => container.querySelector('[aria-label="Send message"]') !== null)
}

describe('ChatPanel first-chat lifecycle with chatId={null}', () => {
  it('renders the first exchange from its own chat without a parent rerender', async () => {
    await act(async () => root.render(<Parent />))
    expect(container.querySelector('[data-empty-state]')).not.toBeNull()

    await sendMessage('Hello from a fresh mount')

    expect(container.querySelector('[data-empty-state]')).toBeNull()
    const turns = [...container.querySelectorAll('[data-turn]')]
    expect(turns.map((turn) => turn.getAttribute('data-turn'))).toEqual(['user', 'assistant'])
    expect(turns[0]?.textContent).toBe('Hello from a fresh mount')
    expect(turns[1]?.textContent).toBe('Hi.')
    expect(parentRenders).toBe(1)

    // The persisted-messages query re-keys onto the promoted chat id.
    expect(queryWheres[0]?.chatId).toBe('__none__')
    expect(queryWheres.at(-1)?.chatId).toBe('chat-new')
  })

  it('reuses the promoted chat for the second send instead of creating another', async () => {
    await act(async () => root.render(<Parent />))

    await sendMessage('First message')
    await sendMessage('Second message')

    expect(chatCreates).toBe(1)
    expect(streamBodies.map((body) => body.chatId)).toEqual(['chat-new', 'chat-new'])
    const userTurns = [...container.querySelectorAll('[data-turn="user"]')]
    expect(userTurns.at(-1)?.textContent).toBe('Second message')
  })
})

function stream(...chunks: unknown[]): Response {
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n')
}

describe('recovering a failed turn', () => {
  it('keeps the failed prompt editable and never sends it in another chat', async () => {
    await act(async () => root.render(<ChatPanel chatId="a" userId="one" />))
    vi.mocked(fetch).mockResolvedValueOnce(stream({ type: 'error', errorText: 'Billing unavailable' }))
    await sendMessage('Private draft')
    expect(container.querySelector('[role=alert]')?.textContent).toContain('Billing unavailable')
    expect(container.querySelector('textarea')?.value).toBe('Private draft')
    await act(async () => root.render(<ChatPanel chatId="b" userId="one" />))
    expect(container.querySelector('[role=alert]')).toBeNull()
    expect(container.querySelector('textarea')?.value).toBe('')
    expect(container.textContent).not.toContain('Private draft')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('keeps the first error after a completed tool and asks for review before resending', async () => {
    await act(async () => root.render(<ChatPanel chatId="a" userId="one" />))
    vi.mocked(fetch).mockResolvedValueOnce(stream(
      { type: 'tool-input-available', toolCallId: 't', toolName: 'save', input: {} },
      { type: 'tool-output-available', toolCallId: 't', output: { saved: true } },
      { type: 'error', errorText: 'Billing unavailable' },
      { type: 'finish', finishReason: 'error' },
    ))
    await sendMessage('Save it')
    const alert = container.querySelector('[role=alert]')
    expect(alert?.textContent).toContain('Billing unavailable')
    expect(alert?.textContent).toMatch(/check.*saved/i)
    expect(alert?.querySelector('button')).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('settles a tool that arrives after an error (receipt %s)', async (received) => {
    await act(async () => root.render(<ChatPanel chatId="a" userId="one" />))
    vi.mocked(fetch).mockResolvedValueOnce(stream(
      { type: 'error', errorText: 'Interrupted' },
      { type: 'tool-input-available', toolCallId: 't', toolName: 'save', input: {} },
      ...(received ? [{ type: 'tool-output-available', toolCallId: 't', output: { saved: true } }] : []),
    ))
    await sendMessage('Save')
    const parts = container.querySelector('[data-turn="assistant"]')?.getAttribute('data-parts')
    expect(JSON.parse(parts!)).toMatchObject([{
      toolInvocation: received ? { state: 'result', result: { saved: true } } : { state: 'interrupted' },
    }])
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('leaves a newer draft untouched when the previous request fails', async () => {
    await act(async () => root.render(<ChatPanel chatId="a" userId="one" />))
    vi.mocked(fetch).mockImplementationOnce(async () => {
      const input = container.querySelector('textarea')!
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, 'New draft')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return stream({ type: 'error', errorText: 'Denied' })
    })
    await sendMessage('Old draft')
    expect(container.querySelector('textarea')?.value).toBe('New draft')
  })

  it('ignores an old error that arrives after the user switches accounts', async () => {
    await act(async () => root.render(<ChatPanel chatId="a" userId="one" />))
    const pending = Promise.withResolvers<Response>()
    vi.mocked(fetch).mockReturnValueOnce(pending.promise)
    await enterAndSubmit('Private draft')
    await act(async () => root.render(<ChatPanel chatId="a" userId="two" />))
    await act(async () => pending.resolve(stream({ type: 'error', errorText: 'Old error' })))
    expect(container.querySelector('[role=alert]')).toBeNull()
    expect(container.querySelector('textarea')?.value).toBe('')
    expect(container.textContent).not.toContain('Private draft')
  })

  it('treats a remote abort as an interrupted response', async () => {
    await act(async () => root.render(<ChatPanel chatId="a" userId="one" />))
    vi.mocked(fetch).mockResolvedValueOnce(stream({ type: 'abort' }))
    await sendMessage('Try this')
    expect(container.querySelector('[role=alert]')?.textContent).toContain('interrupted')
    expect(container.querySelector('textarea')?.value).toBe('Try this')
  })

  it('shows the first error before EOF and lets the user stop a stalled stream', async () => {
    await act(async () => root.render(<ChatPanel chatId="a" userId="one" />))
    const response = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"error","errorText":"Declined"}\n\n'))
      },
    })
    vi.mocked(fetch).mockResolvedValueOnce(new Response(response))
    await enterAndSubmit('Save')
    expect(container.querySelector('[role=alert]')?.textContent).toContain('Declined')
    expect(container.querySelector('textarea')?.value).toBe('Save')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Stop generating"]')?.click())
    expect(container.querySelector('[aria-label="Send message"]')).not.toBeNull()
  })

  it.each(['a', null])('frees a send blocked on auth in %s without cancelling the next chat', async (from) => {
    const auth = Promise.withResolvers<string | null>()
    const pending = Promise.withResolvers<Response>()
    getAuthToken.mockReturnValueOnce(auth.promise)
    vi.mocked(fetch).mockReturnValueOnce(pending.promise)
    await act(async () => root.render(<ChatPanel chatId={from} userId="one" />))
    await enterAndSubmit('Previous')
    await act(async () => root.render(<ChatPanel chatId="b" userId="one" />))
    await enterAndSubmit('Current')
    expect(fetch).toHaveBeenCalledTimes(1)
    await act(async () => auth.resolve(null))
    expect(container.querySelector('[aria-label="Stop generating"]')).not.toBeNull()
    expect(fetch).toHaveBeenCalledTimes(1)
    await act(async () => pending.resolve(stream({ type: 'text-delta', delta: 'Current answer' })))
    expect(container.textContent).toContain('Current answer')
    expect(container.textContent).not.toContain('Previous')
  })

  it('reports a connection ending before the completion marker', async () => {
    await act(async () => root.render(<ChatPanel chatId="a" userId="one" />))
    vi.mocked(fetch).mockResolvedValueOnce(new Response('data: {"type":"text-delta","delta":"Partial"}\n\n'))
    await sendMessage('Test')
    expect(container.textContent).toContain('Partial')
    expect(container.querySelector('[role=alert]')?.textContent).toMatch(/interrupted/)
  })
})
