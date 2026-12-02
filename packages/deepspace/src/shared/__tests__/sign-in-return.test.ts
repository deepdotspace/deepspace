import { describe, expect, it } from 'vitest'
import { signInReturnPath } from '../sign-in-return'

const ORIGIN = 'https://app.example.space'

describe('signInReturnPath', () => {
  it('keeps a path on this origin with its query and fragment', () => {
    expect(signInReturnPath('/projects/1?tab=files#notes', ORIGIN)).toBe('/projects/1?tab=files#notes')
    expect(signInReturnPath('/', ORIGIN)).toBe('/')
  })

  it('turns an absolute URL on this origin into its path', () => {
    expect(signInReturnPath(`${ORIGIN}/settings?x=1`, ORIGIN)).toBe('/settings?x=1')
  })

  it('refuses other origins, including the forms URL parsing sends elsewhere', () => {
    for (const value of [
      'https://evil.example/',
      '//evil.example/path',
      '/\\evil.example/path',
      '\\\\evil.example',
      'http://app.example.space/',
      'javascript:alert(1)',
      'data:text/html,hi',
    ]) {
      expect(signInReturnPath(value, ORIGIN), value).toBeNull()
    }
  })

  it('refuses paths whose dot segments resolve to a protocol-relative //host', () => {
    // URL parsing removes the dot segment and leaves a path starting with
    // `//`, which a relative redirect would send to evil.example.
    for (const value of [
      '/.//evil.example',
      '/..//evil.example/path',
      '/%2e//evil.example',
      '/a/..//evil.example',
      '/./\\evil.example',
      `${ORIGIN}/.//evil.example`,
    ]) {
      expect(signInReturnPath(value, ORIGIN), value).toBeNull()
    }
  })

  it('never returns a path that resolves to another origin', () => {
    for (const value of ['/a', '/a//b', '/./a', '/a/../b', '/%2F%2Fevil.example', '/.%2F/evil.example']) {
      const path = signInReturnPath(value, ORIGIN)
      if (path !== null) expect(new URL(path, ORIGIN).origin, value).toBe(ORIGIN)
    }
  })

  it('refuses API routes', () => {
    expect(signInReturnPath('/api', ORIGIN)).toBeNull()
    expect(signInReturnPath('/api/auth/sign-out', ORIGIN)).toBeNull()
    expect(signInReturnPath('/apiary', ORIGIN)).toBe('/apiary')
  })

  it('refuses API routes spelled with percent-encoding, which the router decodes', () => {
    for (const value of ['/%61pi/auth/sign-out', '/%61%70%69', '/a%70i/x', '/api%2Fauth']) {
      expect(signInReturnPath(value, ORIGIN), value).toBeNull()
    }
    expect(signInReturnPath('/%61piary', ORIGIN)).toBe('/%61piary')
  })

  it('returns null for nothing to return to', () => {
    expect(signInReturnPath(undefined, ORIGIN)).toBeNull()
    expect(signInReturnPath(null, ORIGIN)).toBeNull()
    expect(signInReturnPath('', ORIGIN)).toBeNull()
  })
})
