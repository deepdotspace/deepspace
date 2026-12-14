/**
 * RecordStore
 *
 * Manages query subscriptions and their snapshots.
 * Uses external store pattern for React integration.
 */

import { MSG } from '../../shared/protocol/constants'
import type { RecordData, Query } from './types'

/**
 * Immutable snapshot handed to `useSyncExternalStore`. A new object is minted
 * on every state transition (see `commit`), so a change to `status`/`error` —
 * not just `records` — flips the snapshot reference and re-renders the hook.
 * Without `status`/`error` in the snapshot, an error that arrives before the
 * first result (records reference unchanged) never propagates and the UI is
 * stuck in "loading" forever.
 */
export interface QuerySnapshot<T = unknown> {
  status: 'loading' | 'ready' | 'error'
  records: RecordData<T>[]
  error?: string
}

interface QueryState {
  subscribers: number
  subscriptionId: string
  snapshot: QuerySnapshot
  queryKey: string
  query: Query
  windowed: boolean
  refresh: 'idle' | 'pending' | 'dirty'
}

type Send = (message: { type: string; payload: unknown }) => void

// Stable empty array - never changes reference
const EMPTY_RECORDS: RecordData[] = []
// Stable snapshot for queries that don't exist yet.
const EMPTY_SNAPSHOT: QuerySnapshot = { status: 'loading', records: EMPTY_RECORDS }

export class RecordStore {
  // The key used by React and the ID echoed by the server index the same state.
  private queries = new Map<string, QueryState>()
  private byId = new Map<string, QueryState>()
  private listeners = new Map<string, Set<() => void>>()
  private nextId = 0

  get subscriptions(): IterableIterator<QueryState> {
    return this.byId.values()
  }

  registerSubscription = (subscriptionId: string, queryKey: string): QueryState => {
    let entry = this.queries.get(queryKey)
    if (!entry) {
      const query: Query = JSON.parse(queryKey)
      entry = {
        queryKey,
        query,
        subscriptionId,
        windowed: query.orderBy !== undefined || query.limit !== undefined,
        refresh: 'idle',
        subscribers: 0,
        snapshot: EMPTY_SNAPSHOT,
      }
      this.queries.set(queryKey, entry)
    } else {
      this.byId.delete(entry.subscriptionId)
      entry.subscriptionId = subscriptionId
      entry.refresh = 'idle'
    }
    this.byId.set(subscriptionId, entry)
    return entry
  }

  unregisterSubscription = (id: string): void => {
    const entry = this.byId.get(id)
    if (entry && entry.subscribers <= 0) this.queries.delete(entry.queryKey)
    this.byId.delete(id)
  }

  subscribe(queryKey: string, listener: () => void, send?: Send): () => void {
    const set = this.listeners.get(queryKey) ?? new Set()
    set.add(listener)
    this.listeners.set(queryKey, set)
    if (send) this.initQuery(queryKey, send)
    return () => {
      set.delete(listener)
      if (set.size === 0) this.listeners.delete(queryKey)
      if (send) this.releaseQuery(queryKey, send)
    }
  }

  /**
   * Snapshot for `useSyncExternalStore`. Bundles records + status + error so a
   * transition in any of them re-renders the hook. Returns a stable reference
   * until the next `commit()`.
   */
  getSnapshot(queryKey: string): QuerySnapshot {
    return this.queries.get(queryKey)?.snapshot ?? EMPTY_SNAPSHOT
  }

  /** While a page is in flight, any number of changes need just one follow-up. */
  requestPage(subscriptionId: string, send: Send): void {
    const entry = this.byId.get(subscriptionId)
    if (!entry) return
    if (entry.refresh !== 'idle') {
      entry.refresh = 'dirty'
      return
    }
    const { query } = entry
    if (entry.windowed) entry.refresh = 'pending'
    send({ type: MSG.SUBSCRIBE, payload: { subscriptionId, query } })
  }

  finishPage(subscriptionId: string, send: Send): string | undefined {
    const entry = this.byId.get(subscriptionId)
    if (!entry) return
    const dirty = entry.refresh === 'dirty'
    entry.refresh = 'idle'
    if (dirty) this.requestPage(subscriptionId, send)
    return entry.queryKey
  }

  /** IDs belong to a query lifetime, not to the component that first requested it. */
  initQuery(queryKey: string, send?: Send): boolean {
    const active = this.queries.get(queryKey)
    if (active) {
      active.subscribers++
      return false
    }
    const id = `sub-${++this.nextId}`
    this.registerSubscription(id, queryKey).subscribers = 1
    if (send) this.requestPage(id, send)
    return true
  }

  releaseQuery(queryKey: string, send?: Send): boolean {
    const active = this.queries.get(queryKey)
    if (!active) return true
    if (--active.subscribers > 0) return false
    const { subscriptionId } = active
    this.byId.delete(subscriptionId)
    this.queries.delete(queryKey)
    send?.({ type: MSG.UNSUBSCRIBE, payload: { subscriptionId } })
    return true
  }

  setSubscriptionId(queryKey: string, subscriptionId: string): void {
    this.registerSubscription(subscriptionId, queryKey)
  }

  getSubscriptionId(queryKey: string): string | undefined {
    return this.queries.get(queryKey)?.subscriptionId
  }

  private commit(queryKey: string, snapshot: QuerySnapshot): void {
    const active = this.queries.get(queryKey)
    if (!active) return
    active.snapshot = snapshot
    this.notify(queryKey)
  }

  // Handle QUERY_RESULT from server
  setQueryResult(queryKey: string, records: RecordData[]): void {
    this.commit(queryKey, { status: 'ready', records })
  }

  /** Check if a record exists in a query's results */
  hasRecord(queryKey: string, recordId: string): boolean {
    const state = this.queries.get(queryKey)
    if (!state) return false
    return state.snapshot.records.some((r) => r.recordId === recordId)
  }

  // Handle RECORD_CHANGE from server
  applyChange(
    queryKey: string,
    record: RecordData,
    changeType: 'create' | 'update' | 'delete',
  ): void {
    const state = this.queries.get(queryKey)
    if (!state) return
    const records = state.snapshot.records

    let newRecords: RecordData[]

    if (changeType === 'delete') {
      newRecords = records.filter((r) => r.recordId !== record.recordId)
    } else if (changeType === 'create') {
      // Check if record already exists (prevent duplicates from race conditions)
      const exists = records.some((r) => r.recordId === record.recordId)
      if (exists) {
        // If it exists, treat as update instead
        newRecords = records.map((r) => (r.recordId === record.recordId ? record : r))
      } else {
        // Append (correct for asc order, which is the common case for real-time data)
        newRecords = [...records, record]
      }
    } else {
      // update
      newRecords = records.map((r) => (r.recordId === record.recordId ? record : r))
    }

    // Carry the existing status AND error through: a RECORD_CHANGE can arrive
    // while a query is in `status: 'error'`, and dropping `error` here would
    // leave consumers reading an error state with no message.
    this.commit(queryKey, {
      status: state.snapshot.status,
      records: newRecords,
      error: state.snapshot.error,
    })
  }

  /**
   * Reset a query to loading state (used on WebSocket reconnect).
   * Preserves stale records so the UI can show them while reconnecting.
   */
  resetToLoading(queryKey: string): void {
    const current = this.queries.get(queryKey)
    if (!current) return
    this.commit(queryKey, { status: 'loading', records: current.snapshot.records })
  }

  setError(queryKey: string, error: string): void {
    const records = this.queries.get(queryKey)?.snapshot.records ?? EMPTY_RECORDS
    this.commit(queryKey, { status: 'error', records, error })
  }

  // Cleanup when query is no longer needed
  removeQuery(queryKey: string): void {
    const id = this.getSubscriptionId(queryKey)
    if (id) this.unregisterSubscription(id)
    this.queries.delete(queryKey)
    this.listeners.delete(queryKey)
  }

  private notify(queryKey: string): void {
    const set = this.listeners.get(queryKey)
    if (set) {
      set.forEach((fn) => fn())
    }
  }
}
