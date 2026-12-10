// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { installFocusSource } from '../focus-source'

// Real DOM events in jsdom: focus() fires focusin, and keys and pointers reach
// window listeners the way a browser delivers them.
describe('installFocusSource', () => {
  const html = document.documentElement
  let stop: (() => void) | undefined
  afterEach(() => {
    stop?.()
    html.removeAttribute('data-pointer-focus')
    document.body.replaceChildren()
  })

  function buttons() {
    const [first, second] = ['first', 'second'].map((label) => {
      const button = document.createElement('button')
      button.textContent = label
      document.body.append(button)
      return button
    })
    return { first, second }
  }
  const pointerFocus = (target: HTMLElement) => {
    target.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    target.focus()
  }
  const keyDown = (key: string) => window.dispatchEvent(new KeyboardEvent('keydown', { key }))
  const keyUp = (key: string) => window.dispatchEvent(new KeyboardEvent('keyup', { key }))
  const pointerSource = () => html.hasAttribute('data-pointer-focus')

  it('keeps the pointer mark through a shortcut, a modifier, a later focus() and a window switch', () => {
    const { first, second } = buttons()
    stop = installFocusSource()
    pointerFocus(first)
    expect(pointerSource()).toBe(true)

    keyDown('k') // a shortcut that leaves focus on the clicked button
    keyUp('k')
    second.focus() // a programmatic focus() after the key was released
    expect(pointerSource()).toBe(true)

    keyDown('Shift')
    first.focus()
    expect(pointerSource()).toBe(true)

    keyDown('k')
    window.dispatchEvent(new Event('blur')) // leave the window with the key down
    second.focus()
    expect(pointerSource()).toBe(true)
  })

  it('clears it when focus moves while a key is down, and sets it again on the next pointer press', () => {
    const { first, second } = buttons()
    stop = installFocusSource()
    pointerFocus(first)
    keyDown('Tab')
    second.focus()
    expect(pointerSource()).toBe(false)
    pointerFocus(first)
    expect(pointerSource()).toBe(true)
  })

  it('does nothing once stopped', () => {
    const { first, second } = buttons()
    stop = installFocusSource()
    pointerFocus(first)
    stop()
    keyDown('Tab')
    second.focus()
    expect(pointerSource()).toBe(true)
  })
})
