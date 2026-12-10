/** Shared document, ACL, folder, and navigation model for the Documents feature. */

export interface DocumentsDocumentFields {
  title: string
  ownerId: string
  collaborators?: string
  editors?: string
  folderId?: string
}

export interface DocFolderFields {
  name: string
  ownerId: string
}

export interface InviteAclDiff {
  /** Users dropped from `collaborators` entirely. */
  removedUserIds: string[]
  /** Users who lost the editor role but remain collaborators (now viewers). */
  demotedUserIds: string[]
  /** Existing collaborators who gained the editor role. */
  promotedUserIds: string[]
}

/** A document's sharing lists, as stored: every editor is also a collaborator. */
export interface DocumentAccess {
  collaborators: string[]
  editors: string[]
}

/** The lists as they will be stored: no blanks or repeats, and editors only among collaborators. */
export function normalizeAccess({ collaborators, editors }: DocumentAccess): DocumentAccess {
  const unique = (ids: string[]) => [...new Set(ids.filter(Boolean))]
  const nextCollaborators = unique(collaborators)
  const members = new Set(nextCollaborators)
  return {
    collaborators: nextCollaborators,
    editors: unique(editors).filter((id) => members.has(id)),
  }
}

/** Who lost access, lost edit rights, or gained them between two stored access lists. */
export function diffInviteAcl(prev: DocumentAccess, next: DocumentAccess): InviteAclDiff {
  const nextMembers = new Set(next.collaborators)
  const nextEditors = new Set(next.editors)
  return {
    removedUserIds: prev.collaborators.filter((id) => !nextMembers.has(id)),
    demotedUserIds: prev.editors.filter((id) => nextMembers.has(id) && !nextEditors.has(id)),
    promotedUserIds: next.editors.filter(
      (id) => prev.collaborators.includes(id) && !prev.editors.includes(id),
    ),
  }
}

export function hasAclChange(diff: InviteAclDiff): boolean {
  return (
    diff.removedUserIds.length > 0 ||
    diff.demotedUserIds.length > 0 ||
    diff.promotedUserIds.length > 0
  )
}

export type LibraryNavSelection =
  | { kind: 'all' }
  | { kind: 'shared' }
  | { kind: 'favorites' }
  | { kind: 'uncategorized' }
  | { kind: 'folder'; folderId: string }

/** Record controls are usable only after both the initial query and mutation
 * transport are ready. Keep that boundary identical across feature pages. */
export function recordsReadyForMutation(queryStatus: string, mutationsReady: boolean): boolean {
  return queryStatus === 'ready' && mutationsReady
}

export function parseDocumentsIdList(raw: string | undefined): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}
