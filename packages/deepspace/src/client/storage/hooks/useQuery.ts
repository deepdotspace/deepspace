/**
 * useQuery Hook
 *
 * Subscribe to a query with real-time updates.
 * Resolves the correct scope via ScopeRegistry (multi-scope)
 * or uses the nearest RecordScope context during registry transitions.
 */

import { useCallback, useSyncExternalStore } from 'react'
import { useCollectionScope } from './useCollectionScope'
import type { Query } from '../types'
import type { QuerySnapshot } from '../store'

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
): QuerySnapshot<T> {
  const { store, sendMessage } = useCollectionScope(collection, 'useQuery')

  const queryKey = JSON.stringify({
    collection,
    where: options?.where,
    orderBy: options?.orderBy,
    orderDir: options?.orderDir,
    limit: options?.limit,
  } satisfies Query)

  const subscribe = useCallback(
    (onStoreChange: () => void) => store.subscribe(queryKey, onStoreChange, sendMessage),
    [store, queryKey, sendMessage],
  )

  const getSnapshot = useCallback(() => store.getSnapshot(queryKey), [store, queryKey])

  // The snapshot bundles records + status + error, so a transition in any of
  // them (e.g. an error before the first result) re-renders. Reading them off
  // the store separately would miss those transitions when `records` is
  // reference-stable.
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot) as QuerySnapshot<T>
}
