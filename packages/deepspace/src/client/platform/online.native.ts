/**
 * Native replacement for `online.ts`, used only by the `deepspace/native`
 * bundle. React Native has no `online` event; coming back to the foreground
 * (`foreground.native.ts`) is the native client's cue to check again.
 */

export function subscribeToOnline(_onOnline: () => void): () => void {
  return () => {}
}
