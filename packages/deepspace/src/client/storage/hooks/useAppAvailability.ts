import { useSyncExternalStore } from 'react'
import {
  getAppAvailability,
  subscribeAppAvailability,
  type AppAvailability,
} from '../../platform/app-availability'

export type { AppAvailability }

/**
 * Whether this app can run right now: `available`, `paused` (its owner's
 * apps are paused for billing) or `gone` (nothing is deployed at its
 * address). The SDK's sockets learn it from the platform and reconnect on
 * their own once the app is back, so this is only for showing a message.
 *
 * ```tsx
 * const availability = useAppAvailability()
 * if (availability === 'paused') return <Banner>This app is paused.</Banner>
 * ```
 */
export function useAppAvailability(): AppAvailability {
  return useSyncExternalStore(subscribeAppAvailability, getAppAvailability, getAppAvailability)
}
