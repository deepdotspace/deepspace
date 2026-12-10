// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Doc = {
  recordId: string
  data: { title: string; ownerId: string; folderId?: string; collaborators?: string }
  createdBy: string
  createdAt: string
  updatedAt: string
}

const state = vi.hoisted(() => ({
  documents: [] as Doc[],
  status: 'ready' as 'loading' | 'ready' | 'error',
  put: vi.fn(async () => {}),
  navigate: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('deepspace', () => ({
  ROLES: { VIEWER: 'viewer', MEMBER: 'member', ADMIN: 'admin' },
  useUser: () => ({ user: { id: 'u1', name: 'Ada Lovelace', role: 'member' } }),
  useQuery: (collection: string) =>
    collection === 'documents'
      ? { records: state.documents, status: state.status }
      : { records: [], status: 'ready' },
  useMutations: () => ({
    ready: true,
    put: state.put,
    create: vi.fn(),
    remove: vi.fn(),
    createConfirmed: vi.fn(),
  }),
}))
vi.mock('react-router-dom', () => ({ useNavigate: () => state.navigate }))
vi.mock('@/components/ui', () => ({ useToast: () => ({ error: state.toastError }) }))

const { default: DocumentsListPage } = await import('../DocumentsListPage')
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

function doc(recordId: string, title: string, createdAt: string, updatedAt: string): Doc {
  return {
    recordId,
    data: { title, ownerId: 'u1' },
    createdBy: 'u1',
    createdAt,
    updatedAt,
  }
}

let container: HTMLDivElement
let root: Root

function render() {
  act(() => root.render(<DocumentsListPage />))
}

function cardTitles(): string[] {
  return [...container.querySelectorAll('h3')].map((h) => h.textContent ?? '')
}

function click(el: Element) {
  act(() => el.dispatchEvent(new MouseEvent('click', { bubbles: true })))
}

function cardTitled(title: string): Element {
  return [...container.querySelectorAll('[role="button"]')].find((c) =>
    c.querySelector('h3')?.textContent?.includes(title),
  )!
}

/** Opens a card's menu, picks Rename, and types a new title; returns the input. */
function startRename(title: string, next: string): HTMLInputElement {
  click(cardTitled(title).querySelector('button[title="More"]')!)
  click([...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Rename'))!)
  const input = container.querySelector('input:not([type="search"])') as HTMLInputElement
  act(() => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setValue.call(input, next)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  return input
}

function pressEnter(el: Element) {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
}

beforeEach(() => {
  localStorage.clear()
  state.status = 'ready'
  state.put.mockReset().mockResolvedValue(undefined)
  state.navigate.mockReset()
  state.toastError.mockReset()
  state.documents = [
    doc('old-edit', 'Created first, edited last', '2026-01-01T00:00:00Z', '2026-03-01T00:00:00Z'),
    doc('new-idle', 'Created last, never edited', '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z'),
  ]
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('DocumentsListPage', () => {
  it('orders "Last modified" by updatedAt, not by creation', () => {
    render()
    expect(container.textContent).toContain('Last modified')
    expect(cardTitles().slice(1)).toEqual([
      'Created first, edited last',
      'Created last, never edited',
    ])
  })

  it('commits a card rename with Enter without opening the document', () => {
    render()
    const input = startRename('Created first', 'Renamed')
    act(() => pressEnter(input))

    expect(state.put).toHaveBeenCalledWith('old-edit', { title: 'Renamed', ownerId: 'u1' })
    expect(state.navigate).not.toHaveBeenCalled()
  })

  it('still opens a document with Enter on the card itself', () => {
    render()
    act(() => pressEnter(cardTitled('Created first')))
    expect(state.navigate).toHaveBeenCalledWith('/documents/old-edit')
  })

  it('reports a rename the room refuses instead of dropping it', async () => {
    state.put.mockRejectedValue(new Error('not_ready'))
    render()
    const input = startRename('Created first', 'Renamed')
    await act(async () => pressEnter(input))
    expect(state.toastError).toHaveBeenCalledWith('Document not renamed', 'not_ready')
  })

  it('says the library failed to load instead of claiming it is empty', () => {
    state.status = 'error'
    state.documents = []
    render()
    expect(container.textContent).toContain('Documents could not load')
    expect(container.textContent).not.toContain('No documents yet')
  })
})
