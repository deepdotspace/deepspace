/**
 * RecordScope
 *
 * Opens a direct WebSocket connection to a RecordRoom DO.
 * Manages subscriptions, reconnection, and state via RecordStore.
 * Registers collections in ScopeRegistry so hooks resolve to the right scope.
 *
 * @example
 * ```tsx
 * <RecordProvider>
 *   <RecordScope
 *     roomId="app:my-app"
 *     schemas={appSchemas}
 *     sharedScopes={[
 *       { roomId: 'chat:general', schemas: messagingSchemas },
 *     ]}
 *   >
 *     <App />
 *   </RecordScope>
 * </RecordProvider>
 * ```
 */

import {
  useEffect,
  useLayoutEffect,
  useState,
  useCallback,
  useRef,
  useMemo,
  useId,
  type ReactNode,
} from 'react'
import type { CollectionSchema } from '../../shared/types'
import { RecordContext, type RecordContextValue } from './context'
import { useRecordAuth } from './context'
import { RecordStore } from './store'
import { RecordSocket } from './record-socket'
import { RecordRoomNotReadyError, WriteCancelledError } from './errors'
import { useScopeRegistry, type ScopeEntry } from './ScopeRegistry'
import { getAuthToken } from '../auth'
import { subscribeToForeground } from '../platform/foreground'
import { wsLog } from './ws-log'
import type { RoomConnectionState, RoomUser } from './types'
import { MSG } from '@/shared/protocol/constants'

// ============================================================================
// Types
// ============================================================================

interface SharedScopeConfig {
  roomId: string
  schemas: CollectionSchema[]
}

interface RecordScopeProps {
  roomId: string
  schemas: CollectionSchema[]
  children?: ReactNode
  /** Additional scopes to connect (headless — no children, just register collections). */
  sharedScopes?: SharedScopeConfig[]
  /** WebSocket base URL override. Derived from window.location if omitted. */
  wsUrl?: string
  /** Path prefix for WebSocket route. Default: '/ws'. */
  wsPathPrefix?: string
  /** Don't register collections in ScopeRegistry (prevents name collisions). */
  isolated?: boolean
}

interface RoomState {
  identity: string
  store: RecordStore
  roomRole: string | null
  allUsers: RoomUser[]
  usersLoaded: boolean
  status: RoomConnectionState
  ready: boolean
  discoveredSchemas: CollectionSchema[]
}

function initialRoom(identity: string): RoomState {
  return {
    identity,
    store: new RecordStore(),
    roomRole: null,
    allUsers: [],
    usersLoaded: false,
    status: 'connecting',
    ready: false,
    discoveredSchemas: [],
  }
}

function ScopeConnection({
  roomId,
  schemas,
  children,
  wsUrl,
  wsPathPrefix = '/ws',
  isolated = false,
}: Omit<RecordScopeProps, 'sharedScopes'>) {
  const session = sessionOf(useRecordAuth())
  const registry = useScopeRegistry()

  const scopeId = useId()

  // Reset records and the handshake together before rendering children under
  // another identity. A reconnect to the same room keeps the existing store.
  const { allowAnonymous, userProfileId, userProfileLoading } = session
  const identity = JSON.stringify([roomId, userProfileId, wsUrl, wsPathPrefix])
  const [current, setRoom] = useState(() => initialRoom(identity))
  const room = current.identity === identity ? current : initialRoom(identity)
  if (current !== room) setRoom(room)
  const { store, roomRole, allUsers, usersLoaded, status, ready, discoveredSchemas } = room

  const { registerSubscription, unregisterSubscription } = store
  const schemasRef = useLatest(schemas)
  const activeStore = useLatest(store)
  const socketRef = useRef<RecordSocket | null>(null)
  // Persist across socket recreation (auth change) — hooks register these
  // on mount and never re-register for a socket swap.
  const binaryHandlersRef = useRef<Set<(data: ArrayBuffer) => void>>(new Set())
  const yjsJoinHandlersRef = useRef<Map<string, Set<(canWrite: boolean) => void>>>(new Map())

  // Auth refs (stable across renders)
  const getAuthTokenRef = useLatest(session.getAuthToken)
  const onWriteErrorRef = useLatest(session.onWriteError)

  // ── Socket lifecycle ─────────────────────────────────────────────────
  // The engine (RecordSocket) owns everything race-sensitive: connect-token
  // guard, backoff, resubscribe-on-open, pending-request settlement. This
  // component owns React state and recreates the socket when the connection
  // identity (room, URL, or signed-in user) changes.

  const userProfileIdRef = useLatest(userProfileId)
  const userProfileLoadingRef = useLatest(userProfileLoading)
  const roomIdRef = useLatest(roomId)
  /** Wakes writes waiting for a socket (none exists while the profile loads). */
  const socketWaitersRef = useRef(new Set<() => void>())

  // Detach the previous socket before a child's layout effect can write
  // through the new room's callbacks.
  useLayoutEffect(() => {
    // Still loading auth — wait (avoids an anonymous connect that is
    // immediately torn down when the profile lands).
    if (userProfileLoading) return

    const update = (patch: Partial<RoomState>) =>
      setRoom((prev) => (prev.store === store ? { ...prev, ...patch } : prev))

    const socket = new RecordSocket({
      roomId,
      store,
      schemas: schemasRef.current,
      binaryHandlers: binaryHandlersRef.current,
      yjsJoinHandlers: yjsJoinHandlersRef.current,
      getToken: () => (getAuthTokenRef.current ?? getAuthToken)(),
      wsUrl,
      wsPathPrefix,
      log: (event) => wsLog(event as Parameters<typeof wsLog>[0], roomId),
      listeners: {
        onStatus: (status) => update({ status }),
        onReady: (ready) => update({ ready }),
        onRole: (roomRole) => update({ roomRole }),
        onUsers: (allUsers) => update({ allUsers, usersLoaded: true }),
        onSchemas: (discoveredSchemas) => update({ discoveredSchemas }),
        onPermissionError: (title, detail) =>
          onWriteErrorRef.current?.({ kind: 'permission', title, detail }),
        onValidationError: (title, detail) =>
          onWriteErrorRef.current?.({ kind: 'validation', title, detail }),
      },
    })
    socketRef.current = socket
    // Writes waiting for a room (see sendConfirmed) move to the new socket.
    for (const wake of [...socketWaitersRef.current]) wake()

    if (userProfileId || allowAnonymous) {
      void socket.connect(userProfileId ?? '')
    }

    return () => {
      socketRef.current = null
      socket.destroy()
      update({ status: 'connecting', ready: false })
    }
  }, [
    roomId,
    store,
    schemasRef,
    wsUrl,
    wsPathPrefix,
    userProfileId,
    userProfileLoading,
    allowAnonymous,
    getAuthTokenRef,
    onWriteErrorRef,
  ])

  // A write through a callback that outlived the scope finds no socket; it is
  // cancelled like the writes the unmount dropped, not "still connecting".
  const unmountedRef = useRef(false)
  useEffect(() => {
    unmountedRef.current = false
    const waiters = socketWaitersRef.current
    return () => {
      unmountedRef.current = true
      // Waiting writes are cancelled now, not at their deadline.
      for (const wake of [...waiters]) wake()
    }
  }, [])

  // Reconnect when the tab (or native app) returns to the foreground
  useEffect(
    () =>
      subscribeToForeground(() => {
        if (!socketRef.current?.isOpen) {
          socketRef.current?.resetBackoff()
          void socketRef.current?.connect()
        }
      }),
    [],
  )

  // ── Send helpers (stable delegates to the engine) ────────────────────

  const sendMessage = useCallback(
    (message: { type: string; payload: unknown }) => {
      if (activeStore.current !== store || unmountedRef.current) {
        if (message.type === MSG.PUT || message.type === MSG.DELETE) throw new WriteCancelledError()
        return
      }
      socketRef.current?.sendMessage(message)
    },
    [activeStore, store],
  )

  const sendBinary = useCallback(
    (data: Uint8Array) => {
      if (activeStore.current === store) socketRef.current?.sendBinary(data)
    },
    [activeStore, store],
  )

  const onBinaryMessage = useCallback((handler: (data: ArrayBuffer) => void) => {
    binaryHandlersRef.current.add(handler)
    return () => {
      binaryHandlersRef.current.delete(handler)
    }
  }, [])

  const registerYjsJoinHandler = useCallback(
    (docKey: string, handler: (canWrite: boolean) => void) => {
      const handlers = yjsJoinHandlersRef.current
      if (!handlers.has(docKey)) handlers.set(docKey, new Set())
      handlers.get(docKey)!.add(handler)
      return () => {
        const set = handlers.get(docKey)
        if (set) {
          set.delete(handler)
          if (set.size === 0) handlers.delete(docKey)
        }
      }
    },
    [],
  )

  // See sendWhenReady for how a write waits for, and stays with, its room.
  const sendConfirmed = useCallback(
    (
      message: { type: string; payload: Record<string, unknown> },
      timeoutMs = 10000,
      waitForReadyMs = 0,
    ) => {
      if (activeStore.current !== store) return Promise.reject(new WriteCancelledError())
      return sendWhenReady(
        { socketRef, socketWaitersRef, unmountedRef, userProfileIdRef, userProfileLoadingRef, roomIdRef },
        message,
        timeoutMs,
        waitForReadyMs,
      )
    },
    [activeStore, store, userProfileIdRef, userProfileLoadingRef, roomIdRef],
  )

  const setUserRole = useCallback(
    (userId: string, role: string) => {
      sendMessage({ type: MSG.SET_ROLE, payload: { userId, role } })
    },
    [sendMessage],
  )

  const requestUserList = useCallback(() => {
    sendMessage({ type: MSG.USER_LIST, payload: {} })
  }, [sendMessage])

  // Auto-discover schemas
  useEffect(() => {
    if (ready) sendMessage({ type: MSG.LIST_SCHEMAS, payload: {} })
  }, [ready, sendMessage])

  // ── Context ──────────────────────────────────────────────────────────

  const registeredCollections = useMemo(() => new Set(schemas.map((s) => s.name)), [schemas])

  const value: RecordContextValue = useMemo(
    () => ({
      store,
      roomId,
      registeredCollections,
      userProfile: session.userProfile,
      userProfileLoading,
      refetchUserProfile: session.refetchUserProfile,
      roomRole,
      allUsers,
      usersLoaded,
      status,
      ready,
      discoveredSchemas,
      setUserRole,
      requestUserList,
      registerSubscription,
      unregisterSubscription,
      sendMessage,
      sendBinary,
      onBinaryMessage,
      registerYjsJoinHandler,
      sendConfirmed,
    }),
    [
      store,
      roomId,
      registeredCollections,
      session.userProfile,
      userProfileLoading,
      session.refetchUserProfile,
      roomRole,
      allUsers,
      usersLoaded,
      status,
      ready,
      discoveredSchemas,
      setUserRole,
      requestUserList,
      registerSubscription,
      unregisterSubscription,
      sendMessage,
      sendBinary,
      onBinaryMessage,
      registerYjsJoinHandler,
      sendConfirmed,
    ],
  )

  useScopeRegistration(isolated ? null : registry, scopeId, schemas, value)

  if (!children) return null
  return <RecordContext.Provider value={value}>{children}</RecordContext.Provider>
}

/** A ref that always holds the latest render's value, for callbacks that must stay stable. */
function useLatest<T>(value: T): { current: T } {
  const ref = useRef(value)
  ref.current = value
  return ref
}

const noRefetch = async () => {}

/** The provider's auth state with its defaults applied once (no provider: anonymous, not loading). */
function sessionOf(auth: ReturnType<typeof useRecordAuth>) {
  return {
    userProfile: auth?.userProfile ?? null,
    userProfileId: auth?.userProfile?.id ?? null,
    userProfileLoading: auth?.userProfileLoading ?? false,
    refetchUserProfile: auth?.refetchUserProfile ?? noRefetch,
    getAuthToken: auth?.getAuthToken ?? null,
    onWriteError: auth?.onWriteError,
    allowAnonymous: auth?.allowAnonymous ?? false,
  }
}

export interface WriteScope {
  socketRef: { current: RecordSocket | null }
  socketWaitersRef: { current: Set<() => void> }
  unmountedRef: { current: boolean }
  userProfileIdRef: { current: string | null }
  userProfileLoadingRef: { current: boolean }
  roomIdRef: { current: string }
}

/**
 * A confirmed write through the scope's current socket. With
 * `waitForReadyMs`, it waits for the scope's room, not for one socket: there
 * is none while the profile loads, and a write cancelled by a socket swap
 * before it was sent moves to the next socket. A write belongs to the (user,
 * room) it was made for: it is cancelled, never moved, when either changes,
 * or when the scope unmounts.
 */
export async function sendWhenReady(
  scope: WriteScope,
  message: { type: string; payload: Record<string, unknown> },
  timeoutMs: number,
  waitForReadyMs: number,
): Promise<unknown> {
  const deadline = Date.now() + waitForReadyMs
  const author = scope.userProfileIdRef.current
  // No profile id while it loads: the write is the signed-in user's, whoever
  // they turn out to be. None once loaded: an anonymous write, cancelled if
  // someone signs in before it is sent.
  const anonymous = author === null && !scope.userProfileLoadingRef.current
  const room = scope.roomIdRef.current
  const cancelled = () =>
    scope.unmountedRef.current ||
    (author !== null && scope.userProfileIdRef.current !== author) ||
    (anonymous && scope.userProfileIdRef.current !== null) ||
    scope.roomIdRef.current !== room
  for (;;) {
    if (cancelled()) throw new WriteCancelledError()
    const socket = scope.socketRef.current
    if (socket) {
      try {
        return await socket.sendConfirmed(message, timeoutMs, Math.max(0, deadline - Date.now()))
      } catch (error) {
        const replaced = scope.socketRef.current !== socket
        if (!(error instanceof WriteCancelledError && replaced && Date.now() < deadline))
          throw error
        continue
      }
    }
    if (Date.now() >= deadline) throw new RecordRoomNotReadyError()
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer)
        scope.socketWaitersRef.current.delete(wake)
        resolve()
      }
      const timer = setTimeout(wake, Math.max(0, deadline - Date.now()))
      scope.socketWaitersRef.current.add(wake)
    })
  }
}

/**
 * Register the scope's collections with the registry (re-registering when
 * the schema list changes) and unregister them on unmount or room change.
 * Runs during render on purpose: hooks resolving a collection read the
 * registry in the same render.
 */
function useScopeRegistration(
  registry: ReturnType<typeof useScopeRegistry> | null,
  scopeId: string,
  schemas: CollectionSchema[],
  entry: ScopeEntry,
): void {
  const current = useLatest(entry)
  const names = useMemo(() => schemas.map((s) => s.name), [schemas])
  // Publish the initial route before rendering siblings. Keep the same slot
  // through socket updates, so a background room cannot take another's name.
  const registration = useRef<typeof names | null>(null)
  if (registry && registration.current !== names) {
    registry.register(scopeId, names, current)
    registration.current = names
  }
  useLayoutEffect(() => {
    if (!registry || !names.length) return
    // React Strict Mode can replay cleanup and setup without a render.
    registry.register(scopeId, names, current)
    return () => {
      registry.unregister(scopeId, names)
      registry.notify()
    }
  }, [registry, scopeId, names, current])
  useLayoutEffect(() => {
    if (names.length) registry?.notify()
  }, [registry, entry, names])
}

// ============================================================================
// RecordScope (public API)
// ============================================================================

export function RecordScope({
  roomId,
  schemas,
  children,
  sharedScopes,
  wsUrl,
  wsPathPrefix = '/ws',
  isolated = false,
}: RecordScopeProps) {
  return (
    <>
      {sharedScopes?.map((shared) => (
        <ScopeConnection
          key={shared.roomId}
          roomId={shared.roomId}
          schemas={shared.schemas}
          wsUrl={wsUrl}
          wsPathPrefix={wsPathPrefix}
        />
      ))}
      <ScopeConnection
        roomId={roomId}
        schemas={schemas}
        wsUrl={wsUrl}
        wsPathPrefix={wsPathPrefix}
        isolated={isolated}
      >
        {children}
      </ScopeConnection>
    </>
  )
}
