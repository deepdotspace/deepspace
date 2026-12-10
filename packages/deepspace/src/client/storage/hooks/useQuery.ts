/**
 * useQuery Hook
 *
 * Subscribe to a query with real-time updates.
 * Resolves the correct scope via ScopeRegistry (multi-scope)
 * or uses the nearest RecordScope context during registry transitions.
 */

import { useEffect, useCallback, useId, useMemo, useSyncExternalStore } from 'react'
import { useCollectionScope } from './useCollectionScope'
import type { Query, RecordData } from '../types'
import { MSG } from '@/shared/protocol/constants'

/**
 * Subscribe to a query with real-time updates.
 *
 * @example
 * ```tsx
 * const { records, status } = useQuery('tasks', {
 *   where: { userId: me },
 *   orderBy: 'createdAt',
 *   orderDir: 'desc',
 *   limit: 50
 * })
 * ```
 */
export function useQuery<T = unknown>(
  collection: string,
  options?: {
    where?: Record<string, unknown>
    orderBy?: string
    orderDir?: 'asc' | 'desc'
    limit?: number
  },
): {
  records: RecordData<T>[]
  status: 'loading' | 'ready' | 'error'
  error?: string
} {
  const {
    store,
    sendMessage,
    registerSubscription: registerSub,
    unregisterSubscription: unregisterSub,
  } = useCollectionScope(collection, 'useQuery')

  const optionsKey = JSON.stringify(options ?? null)

  const query: Query = useMemo(
    () => ({
      collection,
      where: options?.where,
      orderBy: options?.orderBy,
      orderDir: options?.orderDir,
      limit: options?.limit,
      // Keyed by the serialized optionsKey rather than the raw options object
      // (a fresh object each render) so the query — and its WS subscription —
      // is only rebuilt when the options actually change.
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on serialized optionsKey, not raw options.where/orderBy/orderDir/limit objects, to avoid rebuilding the WS subscription every render
    [collection, optionsKey],
  )

  const queryKey = useMemo(() => JSON.stringify(query), [query])

  // Unique among this page's mounted queries for as long as this one is.
  const subscriptionId = `sub-${useId()}`

  useEffect(() => {
    const isFirst = store.initQuery(queryKey)

    if (isFirst) {
      store.setSubscriptionId(queryKey, subscriptionId)
      registerSub(subscriptionId, queryKey)
      sendMessage({ type: MSG.SUBSCRIBE, payload: { subscriptionId, query } })
    }

    return () => {
      const activeSubId = store.getSubscriptionId(queryKey) ?? subscriptionId
      const isLast = store.releaseQuery(queryKey)

      if (isLast) {
        sendMessage({ type: MSG.UNSUBSCRIBE, payload: { subscriptionId: activeSubId } })
        unregisterSub(activeSubId)
      }
    }
  }, [queryKey, query, store, sendMessage, registerSub, unregisterSub, subscriptionId])

  const subscribe = useCallback(
    (onStoreChange: () => void) => store.subscribe(queryKey, onStoreChange),
    [store, queryKey],
  )

  const getSnapshot = useCallback(() => store.getSnapshot(queryKey), [store, queryKey])

  // The snapshot bundles records + status + error, so a transition in any of
  // them (e.g. an error before the first result) re-renders. Reading them off
  // the store separately would miss those transitions when `records` is
  // reference-stable.
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const records = snapshot.records as RecordData<T>[]
  const { status, error } = snapshot

  // Memoize the return object so consumers get a stable reference
  // (same rationale as useMutations — prevents spurious effect re-runs).
  return useMemo(() => ({ records, status, error }), [records, status, error])
}
