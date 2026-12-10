/**
 * Whether the app this client talks to can run: `available`, `paused` (its
 * owner's apps are paused for billing) or `gone` (nothing is deployed at the
 * host). Framework-free; `useAppAvailability()` is the React view.
 *
 * Every SDK socket asks the dispatcher to hold it while the app is paused
 * (`APP_WAIT_PARAM`, shared/protocol/app-availability.ts). A held socket gets
 * one `app_paused` frame, then is closed with `CLOSE_APP_RESUMED` once the
 * app runs again; a socket to a host with no app is closed with
 * `CLOSE_APP_NOT_FOUND`. The socket loops report what they hear here, and
 * read it back to decide whether to reconnect.
 *
 * When no held socket is open while the app is not available (one dropped,
 * or the host has no app), a fallback re-check asks the app itself after
 * about 5 and 30 seconds, then every five minutes, and at once when the app
 * comes back to the foreground or the network returns. The early checks
 * catch a "no app" that was only the dispatcher's route table catching up
 * with a new deploy or domain. See docs/platform/app-pausing.md, "What open
 * clients do".
 */

import {
  APP_PAUSED_TYPE,
  APP_WAIT_PARAM,
  CLOSE_APP_NOT_FOUND,
  CLOSE_APP_NOT_FOUND_REASON,
  CLOSE_APP_RESUMED,
} from '../../shared/protocol/app-availability'
import { subscribeToForeground } from './foreground'
import { subscribeToOnline } from './online'
import { appOrigin } from './origin'

export type AppAvailability = 'available' | 'paused' | 'gone'

/** Fallback re-checks: the first ones soon after the re-check starts, then
 *  every `RECHECK_EVERY_MS`. Each gets up to a tenth more at random, so tabs
 *  that lost the app together do not ask together. */
export const RECHECK_FIRST_DELAYS_MS = [5_000, 30_000] as const
export const RECHECK_EVERY_MS = 5 * 60_000

/** A re-check with no answer by then is dropped and the schedule goes on, so
 *  one hung request (a captive portal, a half-dead connection after sleep)
 *  cannot hold up every trigger after it. */
export const RECHECK_TIMEOUT_MS = 10_000

let state: AppAvailability = 'available'
const listeners = new Set<(state: AppAvailability) => void>()
let heldSockets = 0
let recheckTimer: ReturnType<typeof setTimeout> | null = null
let rechecksScheduled = 0
let stopTriggers: (() => void) | null = null
let probing = false

export function getAppAvailability(): AppAvailability {
  return state
}

/** Calls `listener` on every change. Returns an unsubscribe function. */
export function subscribeAppAvailability(listener: (state: AppAvailability) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function setState(next: AppAvailability): void {
  if (next === state) return
  state = next
  for (const listener of [...listeners]) listener(next)
  updateRecheck()
}

export function markAppPaused(): void {
  setState('paused')
}

export function markAppGone(): void {
  setState('gone')
}

export function markAppAvailable(): void {
  setState('available')
}

/** Ask the dispatcher to hold this socket while the app is paused. */
export function withAppWaitFlag(url: URL): URL {
  url.searchParams.set(APP_WAIT_PARAM, '1')
  return url
}

/** The dispatcher's frame on a held socket: the app is paused. */
export function isAppPausedFrame(data: unknown): boolean {
  if (typeof data !== 'string' || !data.includes(APP_PAUSED_TYPE)) return false
  try {
    return (JSON.parse(data) as { type?: unknown }).type === APP_PAUSED_TYPE
  } catch {
    return false
  }
}

/**
 * Count a socket the dispatcher is holding; call the returned function once
 * it closes. The fallback re-check waits while any is held, since the
 * dispatcher closes held sockets itself when the app runs again.
 */
export function holdStarted(): () => void {
  heldSockets += 1
  updateRecheck()
  let released = false
  return () => {
    if (released) return
    released = true
    heldSockets -= 1
    updateRecheck()
  }
}

// ── one socket loop's view ──────────────────────────────────────────────────

/** A held socket that lived this long dropped for an ordinary reason (the
 *  dispatcher restarted, the network changed): reconnect the usual way and
 *  be held again. One that dropped sooner waits for the re-check, so a hold
 *  that keeps failing costs a request every few minutes, not every second. */
export const HELD_LONG_ENOUGH_MS = 60_000

/** What a socket loop does after a close. */
export type AfterClose = 'now' | 'backoff' | 'wait'

/** The parts of a `CloseEvent` a hold reads. */
export interface SocketClose {
  code: number
  reason: string
}

export interface AppHold {
  /** True when `data` is the dispatcher's paused frame: the socket is now
   *  held, and the loop reports itself not connected. `close` closes the
   *  held socket; it is called with `CLOSE_APP_RESUMED` as soon as anything
   *  in this client learns the app is back, so every loop reconnects
   *  together instead of each at its own next check. */
  frame(data: unknown, close: (code: number) => void): boolean
  /** The socket closed: reconnect `now` (the app is back), with the loop's
   *  usual `backoff`, or `wait` (then call `wait`). The dispatcher's codes
   *  count only where the dispatcher could have sent them: `CLOSE_APP_RESUMED`
   *  on a held socket, `CLOSE_APP_NOT_FOUND` on a held socket or with its
   *  reason. From the app itself they are ordinary closes. */
  closed(event: SocketClose | undefined): AfterClose
  /** Call `reconnect` once the app may be reachable: back, or paused again
   *  after it was gone. Replaces any earlier wait. */
  wait(reconnect: () => void): void
  /** A connect is starting: stop waiting. */
  stopWaiting(): void
  /** The loop is torn down: stop waiting and let go of the hold. */
  end(): void
}

/** Per-socket-loop tracking of the dispatcher's hold. */
export function createAppHold(): AppHold {
  let release: (() => void) | null = null
  let heldAt = 0
  let stopWaiting: (() => void) | null = null
  const letGo = () => {
    release?.()
    release = null
  }
  const cancelWait = () => {
    stopWaiting?.()
    stopWaiting = null
  }
  return {
    frame(data, close) {
      if (!isAppPausedFrame(data)) return false
      markAppPaused()
      if (!release) {
        heldAt = Date.now()
        const stopHolding = holdStarted()
        const stopListening = subscribeAppAvailability((next) => {
          if (next === 'available') close(CLOSE_APP_RESUMED)
        })
        release = () => {
          stopListening()
          stopHolding()
        }
      }
      return true
    },
    closed(event) {
      const wasHeld = release !== null
      const heldFor = Date.now() - heldAt
      letGo()
      const code = event?.code ?? 0
      if (code === CLOSE_APP_RESUMED && wasHeld) {
        markAppAvailable()
        return 'now'
      }
      if (
        code === CLOSE_APP_NOT_FOUND &&
        (wasHeld || event?.reason === CLOSE_APP_NOT_FOUND_REASON)
      ) {
        markAppGone()
        return 'wait'
      }
      if (!wasHeld || heldFor >= HELD_LONG_ENOUGH_MS) return 'backoff'
      return state === 'available' ? 'now' : 'wait'
    },
    wait(reconnect) {
      cancelWait()
      const unsubscribe = subscribeAppAvailability((next) => {
        if (next === 'gone') return
        cancelWait()
        reconnect()
      })
      stopWaiting = unsubscribe
    },
    stopWaiting: cancelWait,
    end() {
      cancelWait()
      letGo()
    },
  }
}

// ── fallback re-check ────────────────────────────────────────────────────────

function updateRecheck(): void {
  const wanted = state !== 'available' && heldSockets === 0
  if (wanted && !stopTriggers) {
    rechecksScheduled = 0
    const stopForeground = subscribeToForeground(() => void recheckNow())
    const stopOnline = subscribeToOnline(() => void recheckNow())
    stopTriggers = () => {
      stopForeground()
      stopOnline()
    }
    scheduleRecheck()
  } else if (!wanted && stopTriggers) {
    stopTriggers()
    stopTriggers = null
    if (recheckTimer) clearTimeout(recheckTimer)
    recheckTimer = null
  }
}

function rechecking(): boolean {
  return stopTriggers !== null
}

function scheduleRecheck(): void {
  if (recheckTimer) clearTimeout(recheckTimer)
  const base = RECHECK_FIRST_DELAYS_MS[rechecksScheduled] ?? RECHECK_EVERY_MS
  rechecksScheduled += 1
  recheckTimer = setTimeout(() => void recheckNow(), base + Math.floor(Math.random() * base * 0.1))
}

/**
 * Ask the app whether it runs, by the same request every client makes first.
 * The dispatcher answers for a paused app (503, `code: 'app_paused'`) and for
 * a host with no app (404); any other answer comes from the app itself.
 */
async function recheckNow(): Promise<void> {
  if (probing || !rechecking()) return
  probing = true
  const controller = new AbortController()
  const giveUp = setTimeout(() => controller.abort(), RECHECK_TIMEOUT_MS)
  try {
    const res = await fetch(`${appOrigin()}/api/auth/token`, {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
    })
    const paused = res.status !== 404 && (await isPausedResponse(res))
    // Dropped while reading the body: the answer is unknown, not "available".
    if (controller.signal.aborted) return
    if (res.status === 404) markAppGone()
    else if (paused) markAppPaused()
    else markAppAvailable()
  } catch {
    // Offline, blocked or timed out: nothing learned. The next trigger asks again.
  } finally {
    clearTimeout(giveUp)
    probing = false
    // The answer may have ended the re-check (the app is back).
    if (rechecking()) scheduleRecheck()
  }
}

/** A 503 the dispatcher sent for a paused app (not the app's own outage). */
export async function isPausedResponse(res: Response): Promise<boolean> {
  if (res.status !== 503) return false
  try {
    const body = (await res.clone().json()) as { code?: unknown }
    return body.code === APP_PAUSED_TYPE
  } catch {
    return false
  }
}

/** Back to a fresh page load. Tests only. */
export function resetAppAvailabilityForTests(): void {
  if (stopTriggers) stopTriggers()
  stopTriggers = null
  if (recheckTimer) clearTimeout(recheckTimer)
  recheckTimer = null
  rechecksScheduled = 0
  listeners.clear()
  heldSockets = 0
  probing = false
  state = 'available'
}
