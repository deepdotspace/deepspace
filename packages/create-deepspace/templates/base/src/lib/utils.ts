import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}

/**
 * React delivers events from a portal to the components that rendered it, so
 * a click on a menu item or inside a dialog also reaches the trigger's
 * ancestors: a "Delete" item in a menu on a clickable card would also open
 * the card. Portal popups (menus, popovers, selects, dialogs) wrap their click
 * handlers with this so clicks stay inside. Pointer and key events still
 * bubble (global shortcuts and outside-press detection rely on them). Note
 * that this also stops the native click at React's root, so document-level
 * `click` listeners don't see clicks inside these popups.
 */
export function containClick<E extends { stopPropagation(): void }>(
  handler?: (event: E) => void,
): (event: E) => void {
  return (event) => {
    event.stopPropagation()
    handler?.(event)
  }
}
