/**
 * Yjs Sync Protocol Implementation
 * 
 * This implements the y-protocols sync and awareness protocols without
 * depending on y-websocket internal paths. Makes it easier to bundle
 * and template.
 * 
 * Protocol spec: https://github.com/yjs/y-protocols
 */

import * as Y from 'yjs'
import { MSG_YJS_AWARENESS, MSG_YJS_SYNC } from './constants'

// Message type constants
export const MSG_SYNC = 0
export const MSG_AWARENESS = 1

// Sync message subtypes
export const MSG_SYNC_STEP1 = 0  // Send state vector
export const MSG_SYNC_STEP2 = 1  // Send diff based on received state vector
export const MSG_SYNC_UPDATE = 2 // Send incremental update

// ============================================================================
// Binary Encoding Utilities (lib0 compatible)
// ============================================================================

export function createEncoder(): { data: number[] } {
  return { data: [] }
}

export function toUint8Array(encoder: { data: number[] }): Uint8Array {
  return new Uint8Array(encoder.data)
}

export function writeVarUint(encoder: { data: number[] }, num: number): void {
  while (num > 0x7f) {
    encoder.data.push((num & 0x7f) | 0x80)
    num = Math.floor(num / 128)
  }
  encoder.data.push(num & 0x7f)
}

export function writeVarUint8Array(encoder: { data: number[] }, arr: Uint8Array): void {
  writeVarUint(encoder, arr.length)
  for (let i = 0; i < arr.length; i++) {
    encoder.data.push(arr[i])
  }
}

export function createDecoder(data: Uint8Array): { data: Uint8Array; pos: number } {
  return { data, pos: 0 }
}

export function readVarUint(decoder: { data: Uint8Array; pos: number }): number {
  let num = 0
  let mult = 1
  const len = decoder.data.length
  while (decoder.pos < len) {
    const byte = decoder.data[decoder.pos++]
    num += (byte & 0x7f) * mult
    mult *= 128
    if (byte < 0x80) {
      return num
    }
  }
  throw new Error('Unexpected end of buffer')
}

export function readVarUint8Array(decoder: { data: Uint8Array; pos: number }): Uint8Array {
  const len = readVarUint(decoder)
  const arr = decoder.data.subarray(decoder.pos, decoder.pos + len)
  decoder.pos += len
  return arr
}

export function hasContent(decoder: { data: Uint8Array; pos: number }): boolean {
  return decoder.pos < decoder.data.length
}

// ============================================================================
// Sync Protocol
// ============================================================================

/** RecordRoom multiplexes fields by key. A dedicated YjsRoom needs no key. */
export function syncFrame(docKey: string | undefined, syncType: number, payload: Uint8Array): Uint8Array {
  const encoder = createEncoder()
  writeVarUint(encoder, docKey === undefined ? MSG_SYNC : MSG_YJS_SYNC)
  if (docKey !== undefined) writeVarUint8Array(encoder, new TextEncoder().encode(docKey))
  writeVarUint(encoder, syncType)
  writeVarUint8Array(encoder, payload)
  return toUint8Array(encoder)
}

export function awarenessFrame(docKey: string | undefined, payload: Uint8Array): Uint8Array {
  const encoder = createEncoder()
  writeVarUint(encoder, docKey === undefined ? MSG_AWARENESS : MSG_YJS_AWARENESS)
  if (docKey !== undefined) writeVarUint8Array(encoder, new TextEncoder().encode(docKey))
  writeVarUint8Array(encoder, payload)
  return toUint8Array(encoder)
}

export function encodeSyncStep1(doc: Y.Doc): Uint8Array {
  return syncFrame(undefined, MSG_SYNC_STEP1, Y.encodeStateVector(doc))
}

export function encodeSyncStep2(doc: Y.Doc, stateVector: Uint8Array): Uint8Array {
  return syncFrame(undefined, MSG_SYNC_STEP2, Y.encodeStateAsUpdate(doc, stateVector))
}

export function encodeUpdate(update: Uint8Array): Uint8Array {
  return syncFrame(undefined, MSG_SYNC_UPDATE, update)
}

export interface SyncResult {
  type: 'step1' | 'step2' | 'update'
  response?: Uint8Array
  stateVector?: Uint8Array
  update?: Uint8Array
}

/**
 * Handle an incoming sync message
 * Returns response to send (if any) and whether this was an update
 */
export function handleSyncMessage(doc: Y.Doc, data: Uint8Array): SyncResult {
  const decoder = createDecoder(data)
  const messageType = readVarUint(decoder)
  
  if (messageType !== MSG_SYNC) {
    throw new Error(`Expected sync message (${MSG_SYNC}), got ${messageType}`)
  }
  
  const syncType = readVarUint(decoder)
  const result = readSyncStep(doc, decoder, syncType)
  if (!result) throw new Error(`Unknown sync type: ${syncType}`)
  return result
}

/** Apply a sync frame after its room header. Preserve origin so a remote update cannot echo. */
export function readSyncStep(
  doc: Y.Doc,
  decoder: ReturnType<typeof createDecoder>,
  syncType: number,
  origin?: unknown,
  docKey?: string,
): SyncResult | undefined {
  if (syncType === MSG_SYNC_STEP1) {
    const stateVector = readVarUint8Array(decoder)
    const response = syncFrame(docKey, MSG_SYNC_STEP2, Y.encodeStateAsUpdate(doc, stateVector))
    return { type: 'step1', response, stateVector }
  }
  // Socket clients can receive newer steps before they upgrade.
  if (syncType !== MSG_SYNC_STEP2 && syncType !== MSG_SYNC_UPDATE) return
  const update = readVarUint8Array(decoder)
  Y.applyUpdate(doc, update, origin)
  return { type: syncType === MSG_SYNC_STEP2 ? 'step2' : 'update', update }
}

// ============================================================================
// Awareness Protocol
// ============================================================================

export interface AwarenessState {
  [key: string]: unknown
}

export interface AwarenessStates {
  [clientId: number]: AwarenessState
}

/**
 * Simple awareness implementation for presence/cursors
 */
type AwarenessChanges = { added: number[]; updated: number[]; removed: number[] }
/** Why awareness changed: `'timeout'` when a silent peer expired locally. */
export type AwarenessOrigin = 'local' | 'remote' | 'timeout'
type AwarenessListener = (changes: AwarenessChanges, origin?: AwarenessOrigin) => void

/** Peers that send nothing for this long are dropped (y-protocols' default). */
export const AWARENESS_OUTDATED_TIMEOUT_MS = 30_000

export class Awareness {
  doc: Y.Doc
  clientID: number
  states: Map<number, AwarenessState> = new Map()
  private meta: Map<number, { clock: number; lastUpdated: number }> = new Map()
  private updateListeners: Set<AwarenessListener> = new Set()
  private changeListeners: Set<AwarenessListener> = new Set()
  private readonly outdatedTimeoutMs: number
  private checkTimer: ReturnType<typeof setInterval> | null = null

  /**
   * Like y-protocols, a remote state that is not renewed within
   * `outdatedTimeoutMs` is removed (a tab that crashed or slept without a
   * clean disconnect stops showing up), and the local state is re-sent every
   * half timeout so idle collaborators stay visible. Pass 0 to disable.
   */
  constructor(doc: Y.Doc, options: { outdatedTimeoutMs?: number } = {}) {
    this.doc = doc
    this.clientID = doc.clientID
    this.outdatedTimeoutMs = options.outdatedTimeoutMs ?? AWARENESS_OUTDATED_TIMEOUT_MS
    // The timer starts with the first state, not here: an instance that is
    // created and discarded (React StrictMode runs useMemo twice) never
    // gets a destroy() call, and would keep its interval forever.
  }

  /** Starts the expiry timer if it isn't running; an instance reused after
   *  `destroy()` (StrictMode re-runs effects on the same object) keeps working. */
  private ensureTimer(): void {
    if (this.checkTimer || this.outdatedTimeoutMs <= 0) return
    this.checkTimer = setInterval(() => this.checkOutdated(), Math.max(1000, Math.floor(this.outdatedTimeoutMs / 10)))
    ;(this.checkTimer as { unref?: () => void }).unref?.()
  }

  /** Renews the local state and drops remote states older than the timeout. */
  checkOutdated(now = Date.now()): void {
    const local = this.states.get(this.clientID)
    const localMeta = this.meta.get(this.clientID)
    if (local && localMeta && now - localMeta.lastUpdated >= this.outdatedTimeoutMs / 2) this.setLocalState(local)
    const removed: number[] = []
    for (const [clientId, meta] of this.meta) {
      if (clientId === this.clientID || !this.states.has(clientId)) continue
      if (now - meta.lastUpdated >= this.outdatedTimeoutMs) {
        // Keep the clock so a late copy of the same update can't revive it.
        this.states.delete(clientId)
        removed.push(clientId)
      }
    }
    if (removed.length > 0) this.emit({ added: [], updated: [], removed }, 'timeout')
  }
  
  getStates(): Map<number, AwarenessState> {
    return this.states
  }
  
  getLocalState(): AwarenessState | null {
    return this.states.get(this.clientID) || null
  }
  
  setLocalState(state: AwarenessState | null): void {
    const clientID = this.clientID
    const prevState = this.states.get(clientID)
    
    if (state === null) {
      // Keep the clock and advance it, as y-protocols does: the "left"
      // update must be newer than the last state peers saw, and a state set
      // later must be newer still, or peers ignore both.
      const meta = this.meta.get(clientID)
      if (meta) {
        meta.clock++
        meta.lastUpdated = Date.now()
      }
      this.states.delete(clientID)
      if (prevState) {
        this.emit({ added: [], updated: [], removed: [clientID] })
      }
    } else {
      this.ensureTimer()
      const meta = this.meta.get(clientID) || { clock: 0, lastUpdated: Date.now() }
      meta.clock++
      meta.lastUpdated = Date.now()
      this.meta.set(clientID, meta)
      this.states.set(clientID, state)
      this.emit({
        added: prevState ? [] : [clientID],
        updated: prevState ? [clientID] : [],
        removed: [],
      })
    }
  }
  
  setLocalStateField(field: string, value: unknown): void {
    const state = this.getLocalState() || {}
    state[field] = value
    this.setLocalState(state)
  }
  
  on(event: 'update' | 'change', handler: AwarenessListener): void {
    if (event === 'update') {
      this.updateListeners.add(handler)
    } else if (event === 'change') {
      this.changeListeners.add(handler)
    }
  }

  off(event: 'update' | 'change', handler: AwarenessListener): void {
    if (event === 'update') {
      this.updateListeners.delete(handler)
    } else if (event === 'change') {
      this.changeListeners.delete(handler)
    }
  }

  private emit(changes: AwarenessChanges, origin: AwarenessOrigin = 'local'): void {
    for (const handler of this.updateListeners) {
      handler(changes, origin)
    }
    if (changes.added.length > 0 || changes.updated.length > 0 || changes.removed.length > 0) {
      for (const handler of this.changeListeners) {
        handler(changes, origin)
      }
    }
  }
  
  /**
   * Encode awareness update for specific clients
   */
  encodeUpdate(clientIds?: number[]): Uint8Array {
    const ids = clientIds || Array.from(this.states.keys())
    const encoder = createEncoder()
    writeVarUint(encoder, ids.length)
    
    for (const clientId of ids) {
      const state = this.states.get(clientId)
      const meta = this.meta.get(clientId) || { clock: 0, lastUpdated: Date.now() }
      
      writeVarUint(encoder, clientId)
      writeVarUint(encoder, meta.clock)
      
      const stateStr = state ? JSON.stringify(state) : 'null'
      const stateBytes = new TextEncoder().encode(stateStr)
      writeVarUint8Array(encoder, stateBytes)
    }
    
    return toUint8Array(encoder)
  }
  
  /**
   * Apply awareness update from another client
   */
  applyUpdate(data: Uint8Array): { added: number[]; updated: number[]; removed: number[] } {
    this.ensureTimer()
    const decoder = createDecoder(data)
    const len = readVarUint(decoder)
    
    const added: number[] = []
    const updated: number[] = []
    const removed: number[] = []
    
    for (let i = 0; i < len; i++) {
      const clientId = readVarUint(decoder)
      const clock = readVarUint(decoder)
      const stateBytes = readVarUint8Array(decoder)
      const stateStr = new TextDecoder().decode(stateBytes)
      const state = stateStr === 'null' ? null : JSON.parse(stateStr) as AwarenessState
      
      const prevMeta = this.meta.get(clientId)
      const prevState = this.states.get(clientId)
      
      // Only apply if this is a newer update
      if (!prevMeta || prevMeta.clock < clock) {
        this.meta.set(clientId, { clock, lastUpdated: Date.now() })
        
        if (state === null) {
          this.states.delete(clientId)
          if (prevState) {
            removed.push(clientId)
          }
        } else {
          this.states.set(clientId, state)
          if (prevState) {
            updated.push(clientId)
          } else {
            added.push(clientId)
          }
        }
      }
    }
    
    if (added.length > 0 || updated.length > 0 || removed.length > 0) {
      this.emit({ added, updated, removed }, 'remote')
    }
    
    return { added, updated, removed }
  }
  
  /**
   * Remove awareness states for disconnected clients
   */
  removeStates(clientIds: number[]): void {
    const removed: number[] = []
    for (const clientId of clientIds) {
      if (this.states.has(clientId)) {
        // The clock stays, so a delayed copy of the old state can't revive it.
        this.states.delete(clientId)
        removed.push(clientId)
      }
    }
    if (removed.length > 0) {
      this.emit({ added: [], updated: [], removed }, 'remote')
    }
  }

  /** Release all state and listeners owned by this awareness instance. */
  destroy(): void {
    if (this.checkTimer) clearInterval(this.checkTimer)
    this.checkTimer = null
    this.setLocalState(null)
    // Keep our own clock: an instance reused after destroy (StrictMode)
    // must send states newer than the ones peers already saw.
    const local = this.meta.get(this.clientID)
    this.states.clear()
    this.meta.clear()
    if (local) this.meta.set(this.clientID, local)
    this.updateListeners.clear()
    this.changeListeners.clear()
  }
}

/**
 * Encode a full awareness message
 */
export function encodeAwarenessMessage(awareness: Awareness, clientIds?: number[]): Uint8Array {
  return awarenessFrame(undefined, awareness.encodeUpdate(clientIds))
}

/**
 * Decode and apply awareness message
 */
export function handleAwarenessMessage(
  awareness: Awareness, 
  data: Uint8Array
): { added: number[]; updated: number[]; removed: number[] } {
  const decoder = createDecoder(data)
  const messageType = readVarUint(decoder)
  
  if (messageType !== MSG_AWARENESS) {
    throw new Error(`Expected awareness message (${MSG_AWARENESS}), got ${messageType}`)
  }
  
  const update = readVarUint8Array(decoder)
  return awareness.applyUpdate(update)
}

/**
 * Get message type from raw data
 */
export function getMessageType(data: Uint8Array): number {
  const decoder = createDecoder(data)
  return readVarUint(decoder)
}

// ============================================================================
// YjsRoom document lifecycle, shared by the room, its worker helpers and useYjsRoom
// ============================================================================

/** Close code a YjsRoom sends when its document is deleted (`clearDocument`). */
export const YJS_DOCUMENT_DELETED_CLOSE_CODE = 4410

/** A deleted document: its id stays retired. */
export class YjsDocumentDeletedError extends Error {
  readonly code = 'document_deleted'
  static readonly status = 410
  constructor() {
    super('This Yjs document was deleted. Deleted ids stay deleted; start a new document under a new id.')
    this.name = 'YjsDocumentDeletedError'
  }
}

/** An update built on changes the document doesn't have; it was not saved. */
export class YjsUpdateMissingDependenciesError extends Error {
  readonly code = 'missing_dependencies'
  static readonly status = 409
  constructor() {
    super('This Yjs update depends on changes the document does not have; it was not saved. Build updates from readYjsDocument.')
    this.name = 'YjsUpdateMissingDependenciesError'
  }
}

const YJS_ROOM_ERRORS = [YjsDocumentDeletedError, YjsUpdateMissingDependenciesError]

/** The HTTP status a YjsRoom answers one of its errors with, or undefined for any other error. */
export function yjsRoomErrorStatus(error: unknown): number | undefined {
  return YJS_ROOM_ERRORS.find((type) => error instanceof type)?.status
}

/** The error a YjsRoom answer stands for, or undefined for any other status. */
export function yjsRoomErrorFromStatus(status: number): Error | undefined {
  const type = YJS_ROOM_ERRORS.find((candidate) => candidate.status === status)
  return type ? new type() : undefined
}
