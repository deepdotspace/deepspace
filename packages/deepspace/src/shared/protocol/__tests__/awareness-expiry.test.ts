import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { Awareness } from '../yjs'

const peers: Awareness[] = []
const make = () => {
  const a = new Awareness(new Y.Doc(), { outdatedTimeoutMs: 30_000 })
  peers.push(a)
  return a
}

afterEach(() => {
  peers.splice(0).forEach((a) => a.destroy())
  vi.useRealTimers()
})

describe('Awareness expiry', () => {
  it('drops a remote peer that stops renewing its state', () => {
    vi.useFakeTimers()
    const a = make()
    const b = make()
    b.setLocalState({ name: 'b' })
    a.applyUpdate(b.encodeUpdate([b.clientID]))
    expect(a.getStates().has(b.clientID)).toBe(true)
    // b goes silent (crashed tab): no more updates reach a.
    const removed: number[] = []
    a.on('change', (changes, origin) => {
      if (origin === 'timeout') removed.push(...changes.removed)
    })
    vi.advanceTimersByTime(31_000)
    expect(a.getStates().has(b.clientID)).toBe(false)
    expect(removed).toEqual([b.clientID])
  })

  it('keeps an idle but connected peer by renewing its local state', () => {
    vi.useFakeTimers()
    const a = make()
    const b = make()
    // b relays every update it emits (as the room hook does).
    b.on('update', (_changes, origin) => {
      if (origin === 'local') a.applyUpdate(b.encodeUpdate([b.clientID]))
    })
    b.setLocalState({ name: 'b' })
    vi.advanceTimersByTime(120_000)
    expect(a.getStates().get(b.clientID)).toEqual({ name: 'b' })
  })

  it('does not revive an expired peer from a replayed old update', () => {
    vi.useFakeTimers()
    const a = make()
    const b = make()
    b.setLocalState({ name: 'b' })
    const old = b.encodeUpdate([b.clientID])
    a.applyUpdate(old)
    vi.advanceTimersByTime(31_000)
    a.applyUpdate(old)
    expect(a.getStates().has(b.clientID)).toBe(false)
  })

  it('reports remote and timeout origins so hooks only broadcast local changes', () => {
    const a = make()
    const b = make()
    const origins: Array<string | undefined> = []
    a.on('update', (_c, origin) => origins.push(origin))
    a.setLocalState({ name: 'a' })
    b.setLocalState({ name: 'b' })
    a.applyUpdate(b.encodeUpdate([b.clientID]))
    expect(origins).toEqual(['local', 'remote'])
  })

  it('keeps renewing when reused after destroy (StrictMode effect re-run)', () => {
    vi.useFakeTimers()
    const a = make()
    const b = make()
    b.destroy()
    b.on('update', (_changes, origin) => {
      if (origin === 'local') a.applyUpdate(b.encodeUpdate([b.clientID]))
    })
    b.setLocalState({ name: 'b' })
    vi.advanceTimersByTime(120_000)
    expect(a.getStates().get(b.clientID)).toEqual({ name: 'b' })
  })

  it('can be disabled', () => {
    vi.useFakeTimers()
    const a = new Awareness(new Y.Doc(), { outdatedTimeoutMs: 0 })
    peers.push(a)
    const b = make()
    b.setLocalState({ name: 'b' })
    a.applyUpdate(b.encodeUpdate([b.clientID]))
    vi.advanceTimersByTime(600_000)
    expect(a.getStates().has(b.clientID)).toBe(true)
  })

  it('tells peers when the local state is removed, and they accept a later state', () => {
    const a = make()
    const b = make()
    b.setLocalState({ name: 'b' })
    a.applyUpdate(b.encodeUpdate([b.clientID]))
    // Leaving must be newer than the last state, or peers ignore it.
    b.setLocalState(null)
    a.applyUpdate(b.encodeUpdate([b.clientID]))
    expect(a.getStates().has(b.clientID)).toBe(false)
    // Coming back must be newer still.
    b.setLocalState({ name: 'b again' })
    a.applyUpdate(b.encodeUpdate([b.clientID]))
    expect(a.getStates().get(b.clientID)).toEqual({ name: 'b again' })
  })

  it('starts no timer until there is a state to expire or renew', () => {
    vi.useFakeTimers()
    const before = vi.getTimerCount()
    // Created and dropped without destroy(), as a StrictMode double render does.
    new Awareness(new Y.Doc())
    expect(vi.getTimerCount()).toBe(before)
  })
})
