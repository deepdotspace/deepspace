// @vitest-environment jsdom

import { act, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthOverlay } from '../AuthOverlay'

vi.mock('../hooks', () => ({
  useAuth: () => ({ isLoaded: true, isSignedIn: false, userId: null, sessionId: null }),
}))
const signIn = vi.hoisted(() => ({
  email: vi.fn(async () => ({ error: null })),
  social: vi.fn(async () => ({ data: { url: '', redirect: true }, error: null })),
}))
vi.mock('../client', () => ({ signIn }))
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

async function render(element: ReactElement): Promise<HTMLElement> {
  await act(async () => {
    root.render(element)
    await Promise.resolve()
  })
  const overlay = container.querySelector<HTMLElement>('[data-testid="auth-overlay"]')
  expect(overlay).not.toBeNull()
  return overlay!
}

describe('AuthOverlay branding', () => {
  it('renders neutral defaults when no branding props are given', async () => {
    const overlay = await render(<AuthOverlay />)
    expect(overlay.querySelector('h2')?.textContent).toBe('Sign in')
    expect(overlay.textContent).toContain('Sync your data across devices')
    expect(overlay.textContent).toContain('Powered by DeepSpace')
  })

  it('can hide the DeepSpace attribution line', async () => {
    const overlay = await render(<AuthOverlay poweredBy={false} />)
    expect(overlay.textContent).not.toContain('Powered by DeepSpace')
  })

  it('renders a custom title, description, and logo', async () => {
    const overlay = await render(
      <AuthOverlay
        title="Sign in to Orbital"
        description="Pick up your boards on any device"
        logo={<span data-testid="custom-logo">◎</span>}
      />,
    )
    expect(overlay.textContent).toContain('Sign in to Orbital')
    expect(overlay.textContent).not.toContain('Sign in to DeepSpace')
    expect(overlay.textContent).toContain('Pick up your boards on any device')
    expect(overlay.querySelector('[data-testid="custom-logo"]')).not.toBeNull()
    // DeepSpace is the auth provider, so its ToS/Privacy attribution stays
    // even on a host-branded card.
    expect(overlay.textContent).toContain('Terms of Service')
    expect(overlay.textContent).toContain('Privacy Policy')
  })
})

describe('AuthOverlay email sign-in', () => {
  afterEach(() => window.history.replaceState(null, '', '/'))

  it('offers only OAuth by default', async () => {
    const overlay = await render(<AuthOverlay />)
    expect(overlay.textContent).toContain('Continue with GitHub')
    expect(overlay.textContent).toContain('Continue with Google')
    expect(overlay.querySelector('[data-testid="auth-email-toggle"]')).toBeNull()
    expect(overlay.querySelector('input[type="email"]')).toBeNull()
    expect(overlay.textContent).not.toMatch(/\bor\b/)
  })

  it('shows the email form when the host opts in', async () => {
    const overlay = await render(<AuthOverlay emailSignIn />)
    expect(overlay.querySelector('[data-testid="auth-email-toggle"]')).not.toBeNull()
  })

  it('shows the email form for ?auth=email', async () => {
    window.history.replaceState(null, '', '/home?auth=email')
    const overlay = await render(<AuthOverlay />)
    expect(overlay.querySelector('[data-testid="auth-email-toggle"]')).not.toBeNull()
  })

  it('lets an explicit emailSignIn={false} win over the URL', async () => {
    window.history.replaceState(null, '', '/home?auth=email')
    const overlay = await render(<AuthOverlay emailSignIn={false} />)
    expect(overlay.querySelector('[data-testid="auth-email-toggle"]')).toBeNull()
  })
})

describe('AuthOverlay after Back', () => {
  it('re-enables the buttons when the page comes back from the back/forward cache', async () => {
    const overlay = await render(<AuthOverlay />)
    const github = [...overlay.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('GitHub'),
    )!
    await act(async () => github.click())
    expect(signIn.social).toHaveBeenCalledWith({ provider: 'github' })
    expect(github.disabled).toBe(true)

    const restored = new Event('pageshow') as PageTransitionEvent
    Object.defineProperty(restored, 'persisted', { value: true })
    await act(async () => {
      window.dispatchEvent(restored)
    })
    expect(github.disabled).toBe(false)
  })
})
