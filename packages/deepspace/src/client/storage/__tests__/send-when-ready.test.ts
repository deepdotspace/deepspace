/**
 * sendWhenReady: a confirmed write that waits for its room belongs to the
 * (user, room) it was made for, anonymous included.
 */

import { describe, expect, it, vi } from 'vitest'
import { sendWhenReady, type WriteScope } from '../RecordScope'
import { WriteCancelledError } from '../errors'
import { newRequestId, type RecordSocket } from '../record-socket'

function scopeOf(userProfileId: string | null, userProfileLoading: boolean): WriteScope {
  return {
    socketRef: { current: null },
    socketWaitersRef: { current: new Set() },
    unmountedRef: { current: false },
    userProfileIdRef: { current: userProfileId },
    userProfileLoadingRef: { current: userProfileLoading },
    roomIdRef: { current: 'app:room' },
  }
}

const accepting = { sendConfirmed: vi.fn(async () => ({ ok: true })) } as unknown as RecordSocket
const message = { type: 'put', payload: {} }

/** Sign `userId` in while the write waits, then hand the scope a socket. */
async function signInThenConnect(scope: WriteScope, userId: string): Promise<void> {
  await Promise.resolve()
  scope.userProfileIdRef.current = userId
  scope.userProfileLoadingRef.current = false
  scope.socketRef.current = accepting
  for (const wake of [...scope.socketWaitersRef.current]) wake()
}

describe('sendWhenReady', () => {
  it('cancels an anonymous write when someone signs in before it is sent', async () => {
    const scope = scopeOf(null, false)
    const write = sendWhenReady(scope, message, 1000, 5000)
    await signInThenConnect(scope, 'user-b')
    await expect(write).rejects.toBeInstanceOf(WriteCancelledError)
  })

  it('sends a write made while the profile loads as the user it turns out to be', async () => {
    const scope = scopeOf(null, true)
    const write = sendWhenReady(scope, message, 1000, 5000)
    await signInThenConnect(scope, 'user-a')
    await expect(write).resolves.toEqual({ ok: true })
  })
})

describe('newRequestId', () => {
  it('falls back when the runtime has no crypto (Hermes) or no randomUUID (insecure origin)', () => {
    vi.stubGlobal('crypto', undefined)
    try {
      const ids = new Set(Array.from({ length: 100 }, newRequestId))
      expect(ids.size).toBe(100)
    } finally {
      vi.unstubAllGlobals()
    }
    vi.stubGlobal('crypto', {})
    try {
      expect(newRequestId()).toMatch(/^[0-9a-z]+-[0-9a-z]{16}$/)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
