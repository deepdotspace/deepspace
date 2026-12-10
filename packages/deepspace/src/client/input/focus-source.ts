/**
 * Marks <html> with `data-pointer-focus` while focus last came from a pointer,
 * for the `focus-ring` variant in `deepspace/focus.css`. Call it once at
 * startup, from `deepspace/focus` (the scaffold's main.tsx does); it returns
 * a function that removes its listeners.
 *
 * Browsers mark a mouse-clicked button `:focus-visible` as soon as any key is
 * pressed while it keeps focus (a shortcut, Shift, an arrow), so apps with
 * keyboard shortcuts get a stray ring on whatever was clicked last. A pointer
 * press therefore sets the attribute, and it is removed only when focus moves
 * while a key is down: Tab, F6, arrows or typeahead in a menu, Escape
 * returning focus to a trigger, a shortcut that focuses a field. A key that
 * leaves focus where it is changes nothing, and neither do modifier keys on
 * their own, a later programmatic focus() after the key is released, or
 * switching back to the window (leaving it forgets the key).
 */
const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta'])
const CAPTURE = { capture: true }
const ATTRIBUTE = 'data-pointer-focus'

export function installFocusSource(root: HTMLElement = document.documentElement): () => void {
  let keyPressed = false
  const pointer = () => {
    keyPressed = false
    root.setAttribute(ATTRIBUTE, '')
  }
  const key = (event: KeyboardEvent) => {
    if (!MODIFIERS.has(event.key)) keyPressed = true
  }
  // keyup, and leaving the window (only the window's own blur reaches a
  // non-capturing listener: element blur does not bubble), forget the key.
  const release = () => {
    keyPressed = false
  }
  const focus = () => {
    if (keyPressed) root.removeAttribute(ATTRIBUTE)
  }
  window.addEventListener('pointerdown', pointer, CAPTURE)
  window.addEventListener('keydown', key, CAPTURE)
  window.addEventListener('keyup', release, CAPTURE)
  window.addEventListener('focusin', focus, CAPTURE)
  window.addEventListener('blur', release)
  return () => {
    window.removeEventListener('pointerdown', pointer, CAPTURE)
    window.removeEventListener('keydown', key, CAPTURE)
    window.removeEventListener('keyup', release, CAPTURE)
    window.removeEventListener('focusin', focus, CAPTURE)
    window.removeEventListener('blur', release)
  }
}
