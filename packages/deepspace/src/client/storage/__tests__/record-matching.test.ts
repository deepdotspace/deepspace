import { describe, expect, it } from 'vitest'
import { recordMatchesWhere } from '../record-matching'
import type { RecordData } from '../types'

function row(data: Record<string, unknown>): RecordData {
  return { recordId: 'r1', createdBy: 'u1', data } as unknown as RecordData
}

describe('recordMatchesWhere', () => {
  it('matches a boolean filter against a boolean column, and the legacy 1/0 spelling', () => {
    expect(recordMatchesWhere(row({ pinned: true }), { pinned: true })).toBe(true)
    expect(recordMatchesWhere(row({ pinned: true }), { pinned: 1 })).toBe(true)
    expect(recordMatchesWhere(row({ pinned: false }), { pinned: 0 })).toBe(true)
    expect(recordMatchesWhere(row({ pinned: false }), { pinned: true })).toBe(false)
    expect(recordMatchesWhere(row({ pinned: true }), { pinned: 0 })).toBe(false)
  })

  it('keeps strict equality for other values', () => {
    expect(recordMatchesWhere(row({ count: 1 }), { count: 1 })).toBe(true)
    expect(recordMatchesWhere(row({ label: '1' }), { label: 1 })).toBe(false)
  })
})
