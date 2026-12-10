import { describe, expect, it } from 'vitest'
import { diffInviteAcl, hasAclChange, normalizeAccess } from '../documents-library-types'

describe('document access lists', () => {
  it('normalizes to unique, non-blank ids with editors only among collaborators', () => {
    expect(
      normalizeAccess({ collaborators: ['a', 'b', 'a', ''], editors: ['b', 'c', 'b'] }),
    ).toEqual({ collaborators: ['a', 'b'], editors: ['b'] })
  })

  it('names who lost access, who lost edit rights and who gained them', () => {
    const diff = diffInviteAcl(
      { collaborators: ['gone', 'demoted', 'promoted', 'same'], editors: ['demoted', 'same'] },
      {
        collaborators: ['demoted', 'promoted', 'same', 'new'],
        editors: ['promoted', 'same', 'new'],
      },
    )
    // A brand-new editor gained access, which is not a promotion of an existing peer.
    expect(diff).toEqual({
      removedUserIds: ['gone'],
      demotedUserIds: ['demoted'],
      promotedUserIds: ['promoted'],
    })
    expect(hasAclChange(diff)).toBe(true)
  })

  it('reports no change when nothing moved', () => {
    const access = { collaborators: ['a'], editors: ['a'] }
    expect(hasAclChange(diffInviteAcl(access, access))).toBe(false)
  })
})
