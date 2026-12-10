/**
 * DocumentsListPage — documents2-style library: sidebar, folders, favorites, grid/list.
 * New documents default to “Untitled Document”; rename in editor (no modal).
 */

import { useMemo, useState, useCallback, useEffect, type KeyboardEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { ROLES, useMutations, useQuery, useUser, type RecordData } from 'deepspace'
import { useToast } from '@/components/ui'
import {
  FileText,
  Plus,
  Trash2,
  LayoutGrid,
  LayoutList,
  SortAsc,
  Search,
  Star,
  Folder,
  ChevronRight,
  MoreVertical,
  Pencil,
} from 'lucide-react'
import { LibrarySidebar, readSidebarCollapsed, writeSidebarCollapsed } from './LibrarySidebar'
import {
  parseDocumentsIdList,
  recordsReadyForMutation,
  type DocFolderFields,
  type DocumentsDocumentFields,
  type LibraryNavSelection,
} from './documents-library-types'
import './documents-ui.css'

type DocRecord = RecordData<DocumentsDocumentFields>
type FolderRecord = RecordData<DocFolderFields>
type SortOption = 'lastModified' | 'titleAZ' | 'titleZA'
type ViewMode = 'grid' | 'list'

/**
 * Document content lives in its Yjs room, so `updatedAt` moves on rename,
 * move and share, not on typing; the label says "modified" for that reason.
 */
const SORT_OPTIONS: {
  value: SortOption
  label: string
  compare: (a: DocRecord, b: DocRecord) => number
}[] = [
  {
    value: 'lastModified',
    label: 'Last modified',
    compare: (a, b) => b.updatedAt.localeCompare(a.updatedAt),
  },
  {
    value: 'titleAZ',
    label: 'Title A–Z',
    compare: (a, b) => a.data.title.localeCompare(b.data.title),
  },
  {
    value: 'titleZA',
    label: 'Title Z–A',
    compare: (a, b) => b.data.title.localeCompare(a.data.title),
  },
]

const VIEW_MODES: { mode: ViewMode; title: string; Icon: typeof LayoutGrid }[] = [
  { mode: 'grid', title: 'Grid view', Icon: LayoutGrid },
  { mode: 'list', title: 'List view', Icon: LayoutList },
]

const UNTITLED = 'Untitled Document'
const FAVORITES_KEY = 'deepspace-documents-favorites'

const accentBtn =
  'inline-flex h-9 items-center gap-2 rounded-lg px-4 text-[12px] font-bold text-white shadow-sm transition-opacity hover:opacity-90'
const ghostBtn =
  'inline-flex h-9 items-center gap-2 rounded-lg border px-4 text-[12px] font-semibold shadow-sm transition-colors'

function readFavorites(): Set<string> {
  try {
    const stored = localStorage.getItem(FAVORITES_KEY)
    return new Set(parseDocumentsIdList(stored ?? undefined))
  } catch {
    return new Set()
  }
}

function writeFavorites(favorites: Set<string>): void {
  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([...favorites]))
  } catch {
    // Favorites are local convenience state; storage denial must not break UI state.
  }
}

function greetingForTime(): string {
  const h = new Date().getHours()
  if (h < 12) return 'Good morning'
  if (h < 17) return 'Good afternoon'
  return 'Good evening'
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}

function isSharedWith(doc: DocRecord, userId: string | undefined): boolean {
  return Boolean(
    userId &&
    doc.data.ownerId !== userId &&
    parseDocumentsIdList(doc.data.collaborators).includes(userId),
  )
}

function matchesNav(
  nav: LibraryNavSelection,
  doc: DocRecord,
  viewer: { userId: string | undefined; favorites: Set<string> },
): boolean {
  const owned = doc.data.ownerId === viewer.userId
  const folderId = doc.data.folderId ?? ''
  switch (nav.kind) {
    case 'all':
      return owned
    case 'shared':
      return isSharedWith(doc, viewer.userId)
    case 'favorites':
      return viewer.favorites.has(doc.recordId)
    case 'uncategorized':
      return owned && folderId === ''
    case 'folder':
      return owned && folderId === nav.folderId
  }
}

function navHeading(nav: LibraryNavSelection, folderNames: Map<string, string>): string {
  switch (nav.kind) {
    case 'all':
      return 'My Documents'
    case 'shared':
      return 'Shared with me'
    case 'favorites':
      return 'Favorites'
    case 'uncategorized':
      return 'Uncategorized'
    case 'folder':
      return folderNames.get(nav.folderId)?.trim() || 'Folder'
  }
}

/** A record write's rejection (not ready, timed out, refused) as a toast instead of an unhandled rejection. */
async function reportFailure(
  toast: ReturnType<typeof useToast>,
  title: string,
  write: () => Promise<unknown>,
): Promise<void> {
  try {
    await write()
  } catch (err) {
    toast.error(title, err instanceof Error ? err.message : 'DeepSpace did not confirm the write.')
  }
}

/** The caller's documents and folders, and what the caller may do with them right now. */
function useDocumentsLibrary(userId: string | undefined, roleCanCreate: boolean) {
  const { records: documents, status } = useQuery<DocumentsDocumentFields>('documents', {
    orderBy: 'createdAt',
    orderDir: 'desc',
  })
  const documentMutations = useMutations<DocumentsDocumentFields>('documents')
  const { records: folderRecords, status: foldersStatus } = useQuery<DocFolderFields>(
    'doc_folders',
    { orderBy: 'createdAt', orderDir: 'asc' },
  )
  const folderMutations = useMutations<DocFolderFields>('doc_folders')

  const myFolders = useMemo(
    () => folderRecords.filter((f) => f.data.ownerId === userId),
    [folderRecords, userId],
  )
  const sortedFolders = useMemo(
    () => [...myFolders].sort((a, b) => (a.data.name ?? '').localeCompare(b.data.name ?? '')),
    [myFolders],
  )
  const canCreate = roleCanCreate && recordsReadyForMutation(status, documentMutations.ready)
  return {
    documents,
    status,
    myFolders,
    sortedFolders,
    documentMutations,
    folderMutations,
    canCreate,
    canManageFolders: canCreate && recordsReadyForMutation(foldersStatus, folderMutations.ready),
    canMoveDocuments: canCreate && foldersStatus === 'ready',
  }
}

type DocumentsLibrary = ReturnType<typeof useDocumentsLibrary>

/** Every write the library page makes; each one reports its own failure. */
function useLibraryActions(library: DocumentsLibrary, userId: string | undefined) {
  const toast = useToast()
  const navigate = useNavigate()
  const { documents, documentMutations, folderMutations, canCreate } = library
  const { canManageFolders, canMoveDocuments } = library

  const createDocument = useCallback(
    async (folderId: string) => {
      if (!userId || !canCreate) return
      // A confirmed write answers with an ack the provider-level onWriteError
      // never sees, so a refusal or timeout has to be reported here — otherwise
      // the click does nothing and the rejection is unhandled.
      let id: string
      try {
        id = await documentMutations.createConfirmed({
          title: UNTITLED,
          ownerId: userId,
          collaborators: '[]',
          editors: '[]',
          folderId,
        })
      } catch (err) {
        toast.error(
          'Document not created',
          err instanceof Error ? err.message : 'DeepSpace did not confirm the write.',
        )
        return
      }
      navigate(`/documents/${id}`)
    },
    [canCreate, documentMutations, navigate, toast, userId],
  )

  const deleteDocument = useCallback(
    async (docId: string) => {
      if (!canCreate || !confirm('Delete this document?')) return
      await reportFailure(toast, 'Document not deleted', () => documentMutations.remove(docId))
    },
    [canCreate, documentMutations, toast],
  )

  const renameDocument = useCallback(
    async (doc: DocRecord, title: string) => {
      const next = title.trim()
      if (!canCreate || !next || next === doc.data.title) return
      await reportFailure(toast, 'Document not renamed', () =>
        documentMutations.put(doc.recordId, { ...doc.data, title: next }),
      )
    },
    [canCreate, documentMutations, toast],
  )

  const moveDocument = useCallback(
    async (doc: DocRecord, folderId: string) => {
      if (!canMoveDocuments) return
      await reportFailure(toast, 'Document not moved', () =>
        documentMutations.put(doc.recordId, { ...doc.data, folderId }),
      )
    },
    [canMoveDocuments, documentMutations, toast],
  )

  const createFolder = useCallback(
    async (name: string) => {
      if (!userId || !canManageFolders) return
      await reportFailure(toast, 'Folder not created', () =>
        folderMutations.create({ name, ownerId: userId }),
      )
    },
    [canManageFolders, folderMutations, toast, userId],
  )

  /** Moves the caller's documents out of the folder first, so none are left pointing at it. */
  const deleteFolder = useCallback(
    async (folderId: string) => {
      if (!canManageFolders) return
      const contained = documents.filter(
        (d) => d.data.ownerId === userId && (d.data.folderId ?? '') === folderId,
      )
      await reportFailure(toast, 'Folder not deleted', async () => {
        await Promise.all(
          contained.map((d) => documentMutations.put(d.recordId, { ...d.data, folderId: '' })),
        )
        await folderMutations.remove(folderId)
      })
    },
    [canManageFolders, documentMutations, documents, folderMutations, toast, userId],
  )

  const renameFolder = useCallback(
    async (folder: FolderRecord, name: string) => {
      const next = name.trim()
      if (!canManageFolders || !next || next === (folder.data.name ?? '').trim()) return
      await reportFailure(toast, 'Folder not renamed', () =>
        folderMutations.put(folder.recordId, { ...folder.data, name: next }),
      )
    },
    [canManageFolders, folderMutations, toast],
  )

  return {
    createDocument,
    deleteDocument,
    renameDocument,
    moveDocument,
    createFolder,
    deleteFolder,
    renameFolder,
  }
}

function useFavorites(): [Set<string>, (docId: string) => void] {
  const [favorites, setFavorites] = useState<Set<string>>(readFavorites)
  useEffect(() => writeFavorites(favorites), [favorites])
  const toggle = useCallback((docId: string) => {
    setFavorites((prev) => {
      const next = new Set(prev)
      if (next.has(docId)) next.delete(docId)
      else next.add(docId)
      return next
    })
  }, [])
  return [favorites, toggle]
}

function useSidebarCollapsed(): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState(readSidebarCollapsed)
  useEffect(() => writeSidebarCollapsed(collapsed), [collapsed])
  const toggle = useCallback(() => setCollapsed((c) => !c), [])
  return [collapsed, toggle]
}

/** The selected library view; a folder that disappears (deleted, or never ours) falls back to all. */
function useLibraryNav(folders: FolderRecord[]) {
  const [nav, setNav] = useState<LibraryNavSelection>({ kind: 'all' })
  useEffect(() => {
    if (nav.kind === 'folder' && !folders.some((f) => f.recordId === nav.folderId)) {
      setNav({ kind: 'all' })
    }
  }, [nav, folders])
  return [nav, setNav] as const
}

function useFolderRename(
  folders: FolderRecord[],
  renameFolder: (folder: FolderRecord, name: string) => Promise<void>,
) {
  const [folderId, setFolderId] = useState<string | null>(null)
  const [value, setValue] = useState('')
  const start = useCallback((folder: FolderRecord) => {
    setFolderId(folder.recordId)
    setValue(folder.data.name ?? '')
  }, [])
  const cancel = useCallback(() => setFolderId(null), [])
  const commit = useCallback(async () => {
    setFolderId(null)
    const folder = folders.find((f) => f.recordId === folderId)
    if (folder) await renameFolder(folder, value)
  }, [folderId, folders, renameFolder, value])
  return { folderId, value, setValue, start, cancel, commit }
}

export default function DocumentsListPage() {
  const { user } = useUser()
  const navigate = useNavigate()
  const userId = user?.id
  const roleCanCreate = user?.role === ROLES.MEMBER || user?.role === ROLES.ADMIN
  const library = useDocumentsLibrary(userId, roleCanCreate)
  const actions = useLibraryActions(library, userId)

  const [searchQuery, setSearchQuery] = useState('')
  const [sortBy, setSortBy] = useState<SortOption>('lastModified')
  const [viewMode, setViewMode] = useState<ViewMode>('grid')
  const [favorites, toggleFavorite] = useFavorites()
  const [sidebarCollapsed, toggleSidebar] = useSidebarCollapsed()
  const [libraryNav, setLibraryNav] = useLibraryNav(library.sortedFolders)
  const folderRename = useFolderRename(library.sortedFolders, actions.renameFolder)

  const folderNames = useMemo(
    () => new Map(library.sortedFolders.map((f) => [f.recordId, f.data.name])),
    [library.sortedFolders],
  )
  const ownedDocumentCount = useMemo(
    () => library.documents.filter((d) => d.data.ownerId === userId).length,
    [library.documents, userId],
  )
  const visibleDocuments = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const compare = SORT_OPTIONS.find((o) => o.value === sortBy)?.compare
    return library.documents
      .filter((d) => matchesNav(libraryNav, d, { userId, favorites }))
      .filter((d) => !q || d.data.title.toLowerCase().includes(q))
      .sort(compare)
  }, [favorites, library.documents, libraryNav, searchQuery, sortBy, userId])

  const newDocument = () =>
    void actions.createDocument(libraryNav.kind === 'folder' ? libraryNav.folderId : '')
  const deleteFolder = async (folderId: string) => {
    await actions.deleteFolder(folderId)
    if (folderRename.folderId === folderId) folderRename.cancel()
  }

  const item: LibraryItemContext = {
    userId,
    favorites,
    folderNames,
    folders: library.sortedFolders,
    canCreate: library.canCreate,
    canMoveDocuments: library.canMoveDocuments,
    open: (docId) => navigate(`/documents/${docId}`),
    toggleFavorite,
    rename: actions.renameDocument,
    move: actions.moveDocument,
    remove: actions.deleteDocument,
  }

  return (
    <div
      className="documents-feature-scope flex min-h-full overflow-hidden"
      style={{ backgroundColor: 'var(--documents-el-bg)', color: 'var(--documents-el-text)' }}
    >
      {user ? (
        <LibrarySidebar
          selection={libraryNav}
          onSelect={setLibraryNav}
          folders={library.myFolders}
          canManageFolders={library.canManageFolders}
          collapsed={sidebarCollapsed}
          onToggleCollapsed={toggleSidebar}
          onCreateFolder={actions.createFolder}
          onDeleteFolder={deleteFolder}
          onStartRenameFolder={folderRename.start}
          renamingFolderId={folderRename.folderId}
          renameFolderValue={folderRename.value}
          setRenameFolderValue={folderRename.setValue}
          onCommitRenameFolder={folderRename.commit}
          onCancelRenameFolder={folderRename.cancel}
        />
      ) : null}

      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className="px-6 pb-10 pt-9 md:px-12 md:pb-12 md:pt-10 lg:px-16 lg:pb-16 lg:pt-12">
          <LibraryGreeting
            firstName={user?.name?.trim().split(/\s+/)[0] ?? 'there'}
            ownedCount={ownedDocumentCount}
          />
          <LibrarySearchBar
            query={searchQuery}
            onQueryChange={setSearchQuery}
            onNewDocument={library.canCreate ? newDocument : undefined}
          />
          {library.canCreate && library.sortedFolders.length > 0 ? (
            <FolderShortcuts
              folders={library.sortedFolders}
              selection={libraryNav}
              onSelect={setLibraryNav}
            />
          ) : null}

          <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <h2
              className="text-[11px] font-bold uppercase tracking-widest"
              style={{ color: 'var(--documents-el-muted)' }}
            >
              {navHeading(libraryNav, folderNames)}
            </h2>
            <div className="flex flex-wrap items-center gap-2 sm:gap-3">
              <SortMenu sortBy={sortBy} onChange={setSortBy} />
              <ViewModeToggle mode={viewMode} onChange={setViewMode} />
            </div>
          </div>

          <LibraryBody
            status={library.status}
            documents={visibleDocuments}
            viewMode={viewMode}
            searching={searchQuery !== ''}
            canCreate={library.canCreate}
            // The blank card creates into the current view, which only a
            // document list the caller owns can receive.
            onNewDocument={
              library.canCreate && libraryNav.kind !== 'shared' && libraryNav.kind !== 'favorites'
                ? newDocument
                : undefined
            }
            item={item}
          />
        </div>
      </div>
    </div>
  )
}

/** What a document card or row needs from the page. */
interface LibraryItemContext {
  userId: string | undefined
  favorites: Set<string>
  folderNames: Map<string, string>
  folders: FolderRecord[]
  canCreate: boolean
  canMoveDocuments: boolean
  open: (docId: string) => void
  toggleFavorite: (docId: string) => void
  rename: (doc: DocRecord, title: string) => Promise<void>
  move: (doc: DocRecord, folderId: string) => Promise<void>
  remove: (docId: string) => Promise<void>
}

function LibraryGreeting({ firstName, ownedCount }: { firstName: string; ownedCount: number }) {
  return (
    <>
      <div className="mb-1 flex min-w-0 items-center justify-between gap-4">
        <h1
          className="min-w-0 text-3xl font-bold leading-tight tracking-tight sm:text-4xl"
          style={{ color: 'var(--documents-el-text)' }}
        >
          {greetingForTime()}, {firstName}
        </h1>
      </div>
      <p className="mb-8 text-[13px] font-medium" style={{ color: 'var(--documents-el-muted)' }}>
        {ownedCount} {ownedCount === 1 ? 'document' : 'documents'} in your documents.
      </p>
    </>
  )
}

function LibrarySearchBar({
  query,
  onQueryChange,
  onNewDocument,
}: {
  query: string
  onQueryChange: (query: string) => void
  onNewDocument: (() => void) | undefined
}) {
  return (
    <div className="mb-8 flex w-full min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="relative min-w-0 max-w-md flex-1">
        <Search
          className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2"
          style={{ color: 'var(--documents-el-muted)' }}
          strokeWidth={2}
          aria-hidden
        />
        <input
          type="search"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="Search your library..."
          className="h-auto w-full rounded-lg py-2 pl-10 pr-10 text-[13px] shadow-sm"
          style={{
            backgroundColor: 'var(--documents-el-surface)',
            borderWidth: 1,
            borderStyle: 'solid',
            borderColor: 'var(--documents-el-line)',
            color: 'var(--documents-el-text)',
          }}
        />
        {query ? (
          <button
            type="button"
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md px-2 py-1 text-[11px] font-medium"
            style={{ color: 'var(--documents-el-muted)' }}
            onClick={() => onQueryChange('')}
          >
            Clear
          </button>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-3 sm:ml-auto">
        {onNewDocument ? (
          <button
            type="button"
            onClick={onNewDocument}
            className={accentBtn}
            style={{ backgroundColor: 'var(--documents-el-accent)' }}
          >
            <Plus className="h-4 w-4" strokeWidth={2.5} />
            New Document
          </button>
        ) : null}
      </div>
    </div>
  )
}

function FolderShortcuts({
  folders,
  selection,
  onSelect,
}: {
  folders: FolderRecord[]
  selection: LibraryNavSelection
  onSelect: (selection: LibraryNavSelection) => void
}) {
  return (
    <div className="mb-10 grid grid-cols-1 gap-3 md:grid-cols-4">
      {folders.map((folder) => {
        const selected = selection.kind === 'folder' && selection.folderId === folder.recordId
        return (
          <button
            key={folder.recordId}
            type="button"
            onClick={() => onSelect({ kind: 'folder', folderId: folder.recordId })}
            className="group flex min-w-0 items-center rounded-xl border p-3.5 text-left shadow-sm transition-all"
            style={{
              borderColor: selected
                ? 'color-mix(in srgb, var(--documents-el-accent) 50%, transparent)'
                : 'var(--documents-el-line)',
              backgroundColor: 'var(--documents-el-surface)',
              boxShadow: selected
                ? '0 0 0 2px color-mix(in srgb, var(--documents-el-accent) 15%, transparent)'
                : undefined,
            }}
          >
            <div
              className="rounded-lg p-2 transition-all group-hover:bg-[color-mix(in_srgb,var(--documents-el-accent)_5%,transparent)]"
              style={{
                backgroundColor: 'var(--documents-el-bg)',
                color: 'var(--documents-el-muted)',
              }}
            >
              <Folder className="h-4 w-4" />
            </div>
            <span className="min-w-0 flex-1 truncate pl-3 text-[13px] font-semibold">
              {folder.data.name}
            </span>
            <ChevronRight className="h-3 w-3 shrink-0 opacity-50" />
          </button>
        )
      })}
    </div>
  )
}

function SortMenu({
  sortBy,
  onChange,
}: {
  sortBy: SortOption
  onChange: (sort: SortOption) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className={ghostBtn}
        style={{
          borderColor: 'var(--documents-el-line)',
          backgroundColor: 'var(--documents-el-surface)',
          color: 'var(--documents-el-muted)',
        }}
      >
        <SortAsc className="h-3.5 w-3.5" />
        {SORT_OPTIONS.find((o) => o.value === sortBy)?.label}
      </button>
      {open ? (
        <>
          <button
            type="button"
            className="fixed inset-0 z-40 cursor-default bg-transparent"
            aria-label="Close menu"
            onClick={() => setOpen(false)}
          />
          <div
            className="absolute right-0 top-full z-50 mt-1 min-w-[168px] rounded-lg border py-1 shadow-lg"
            style={{
              borderColor: 'var(--documents-el-line)',
              backgroundColor: 'var(--documents-el-surface)',
            }}
          >
            {SORT_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => {
                  onChange(opt.value)
                  setOpen(false)
                }}
                className="w-full px-3 py-1.5 text-left text-sm transition-colors hover:bg-black/[0.03] dark:hover:bg-white/[0.05]"
                style={{
                  color:
                    sortBy === opt.value
                      ? 'var(--documents-el-accent)'
                      : 'var(--documents-el-text)',
                  fontWeight: sortBy === opt.value ? 600 : 400,
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </>
      ) : null}
    </div>
  )
}

function ViewModeToggle({
  mode,
  onChange,
}: {
  mode: ViewMode
  onChange: (mode: ViewMode) => void
}) {
  return (
    <div
      className="flex items-center rounded-lg p-0.5"
      style={{
        borderWidth: 1,
        borderStyle: 'solid',
        borderColor: 'var(--documents-el-line)',
        backgroundColor: 'color-mix(in srgb, var(--documents-el-text) 5%, transparent)',
      }}
    >
      {VIEW_MODES.map(({ mode: option, title, Icon }) => (
        <button
          key={option}
          type="button"
          onClick={() => onChange(option)}
          className="rounded-md p-1.5 transition-all"
          style={
            mode === option
              ? {
                  backgroundColor: 'var(--documents-el-surface)',
                  color: 'var(--documents-el-text)',
                  boxShadow: '0 1px 2px rgba(0,0,0,0.06)',
                }
              : { color: 'var(--documents-el-muted)' }
          }
          title={title}
          aria-pressed={mode === option}
        >
          <Icon className="h-[13px] w-[13px]" />
        </button>
      ))}
    </div>
  )
}

function LibraryBody({
  status,
  documents,
  viewMode,
  searching,
  canCreate,
  onNewDocument,
  item,
}: {
  status: DocumentsLibrary['status']
  documents: DocRecord[]
  viewMode: ViewMode
  searching: boolean
  canCreate: boolean
  onNewDocument: (() => void) | undefined
  item: LibraryItemContext
}) {
  if (status === 'loading') {
    return (
      <div className="flex items-center justify-center py-20">
        <div
          className="h-10 w-10 animate-spin rounded-full border-2"
          style={{
            borderColor: 'var(--documents-el-line)',
            borderTopColor: 'var(--documents-el-accent)',
          }}
        />
      </div>
    )
  }
  if (status === 'error') {
    return <EmptyLibrary title="Documents could not load" detail="Refresh the page to try again." />
  }
  if (documents.length === 0) {
    return (
      <EmptyLibrary
        title={searching ? 'No matches' : 'No documents yet'}
        detail={
          searching
            ? 'Try a different search'
            : canCreate
              ? 'Create your first document with New Document above'
              : 'No documents yet'
        }
      />
    )
  }
  if (viewMode === 'list') return <DocumentTable documents={documents} item={item} />
  return (
    <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-5">
      {onNewDocument ? <BlankDocumentCard onCreate={onNewDocument} /> : null}
      {documents.map((doc) => (
        <DocumentCard key={doc.recordId} doc={doc} item={item} />
      ))}
    </div>
  )
}

function EmptyLibrary({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="flex flex-col items-center justify-center px-4 py-16 text-center">
      <div
        className="mb-5 flex h-16 w-16 items-center justify-center rounded-2xl"
        style={{
          backgroundColor: 'var(--documents-el-surface)',
          boxShadow:
            '0 0 0 1px var(--documents-el-line), 0 1px 2px color-mix(in srgb, var(--documents-el-text) 8%, transparent)',
        }}
      >
        <FileText
          className="h-8 w-8"
          strokeWidth={1.5}
          style={{ color: 'var(--documents-el-muted)' }}
          aria-hidden
        />
      </div>
      <h3 className="mb-2 text-lg font-semibold" style={{ color: 'var(--documents-el-text)' }}>
        {title}
      </h3>
      <p className="mb-6 max-w-sm text-sm" style={{ color: 'var(--documents-el-muted)' }}>
        {detail}
      </p>
    </div>
  )
}

function BlankDocumentCard({ onCreate }: { onCreate: () => void }) {
  return (
    <button
      type="button"
      onClick={onCreate}
      className="group w-full cursor-pointer rounded-xl border-2 border-dashed p-4 text-left shadow-sm transition-all hover:shadow-md"
      style={{
        borderColor: 'var(--documents-el-line)',
        backgroundColor: 'color-mix(in srgb, var(--documents-el-surface) 20%, transparent)',
      }}
    >
      <div
        className="relative mb-4 aspect-[3/4] w-full overflow-hidden rounded-lg border shadow-sm"
        style={{
          borderColor: 'var(--documents-el-line)',
          backgroundColor: 'var(--documents-el-bg)',
        }}
      >
        <div className="flex h-full w-full items-center justify-center">
          <div
            className="flex h-10 w-10 items-center justify-center rounded-full ring-1 transition-colors group-hover:text-[color:var(--documents-el-accent)]"
            style={{
              backgroundColor: 'var(--documents-el-surface)',
              color: 'var(--documents-el-muted)',
              boxShadow: '0 0 0 1px var(--documents-el-line)',
            }}
          >
            <Plus className="h-5 w-5" strokeWidth={2.5} />
          </div>
        </div>
      </div>
      <h3
        className="truncate text-[13px] font-semibold leading-snug transition-colors group-hover:text-[color:var(--documents-el-accent)]"
        style={{ color: 'var(--documents-el-text)' }}
      >
        Blank doc
      </h3>
      <p className="mt-0.5 text-[10px] font-medium" style={{ color: 'var(--documents-el-muted)' }}>
        Creates “{UNTITLED}” — rename in editor
      </p>
    </button>
  )
}

/**
 * Enter or Space on the card itself opens the document. Keys typed in the
 * rename input or pressed on the card's own buttons bubble here too, and must
 * keep their own meaning instead of navigating away.
 */
function openOnKey(open: () => void) {
  return (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return
    if (e.key !== 'Enter' && e.key !== ' ') return
    e.preventDefault()
    open()
  }
}

function FavoriteButton({
  docId,
  item,
  className,
}: {
  docId: string
  item: LibraryItemContext
  className: string
}) {
  const isFav = item.favorites.has(docId)
  return (
    <button
      type="button"
      title={isFav ? 'Remove favorite' : 'Add favorite'}
      aria-pressed={isFav}
      onClick={(e) => {
        e.stopPropagation()
        item.toggleFavorite(docId)
      }}
      className={className}
      style={{ color: 'var(--documents-el-muted)' }}
    >
      <Star className={`h-4 w-4 ${isFav ? 'fill-yellow-500 text-yellow-500' : ''}`} />
    </button>
  )
}

function DocumentCard({ doc, item }: { doc: DocRecord; item: LibraryItemContext }) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [draftTitle, setDraftTitle] = useState<string | null>(null)
  const isOwner = doc.data.ownerId === item.userId
  const folderId = doc.data.folderId ?? ''
  const commitRename = () => {
    if (draftTitle === null) return
    setDraftTitle(null)
    void item.rename(doc, draftTitle)
  }

  return (
    <div
      role="button"
      tabIndex={0}
      // A transform makes the card the containing block of the menu's fixed
      // close-overlay, so the hover lift is off while the menu is open; the
      // z-index keeps the open menu above the next cards.
      className={`group relative cursor-pointer rounded-xl border p-4 shadow-sm transition-all hover:shadow-md ${menuOpen ? 'z-30' : 'hover:-translate-y-0.5'}`}
      style={{
        borderColor: 'var(--documents-el-line)',
        backgroundColor: 'var(--documents-el-surface)',
      }}
      onClick={() => item.open(doc.recordId)}
      onKeyDown={openOnKey(() => item.open(doc.recordId))}
    >
      <div
        className="relative mb-4 aspect-[3/4] w-full overflow-hidden rounded-lg border shadow-sm"
        style={{
          borderColor: 'var(--documents-el-line)',
          backgroundColor: 'var(--documents-el-bg)',
        }}
      >
        <div className="flex h-full w-full items-center justify-center">
          <FileText className="h-10 w-10 opacity-[0.18]" strokeWidth={1.25} />
        </div>
      </div>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          {draftTitle !== null ? (
            <input
              disabled={!item.canCreate}
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitRename()
                if (e.key === 'Escape') setDraftTitle(null)
              }}
              onClick={(e) => e.stopPropagation()}
              className="mb-0.5 w-full rounded-md border px-2 py-1 text-[13px] font-semibold disabled:cursor-not-allowed disabled:opacity-50"
              style={{
                borderColor: 'var(--documents-el-line)',
                backgroundColor: 'var(--documents-el-bg)',
                color: 'var(--documents-el-text)',
              }}
              autoFocus
            />
          ) : (
            <h3
              className="truncate text-[13px] font-semibold leading-snug transition-colors group-hover:text-[color:var(--documents-el-accent)]"
              style={{ color: 'var(--documents-el-text)' }}
            >
              {doc.data.title}
            </h3>
          )}
          <p
            className="mt-0.5 text-[10px] font-medium leading-4 tracking-tight"
            style={{ color: 'var(--documents-el-muted)' }}
          >
            {formatDate(doc.updatedAt)}
            {isOwner ? ' · You' : ' · Shared with you'}
            {folderId ? ` · ${item.folderNames.get(folderId) ?? 'Folder'}` : ''}
          </p>
        </div>
        {isOwner ? (
          <div className="flex shrink-0 items-center gap-0.5">
            <FavoriteButton
              docId={doc.recordId}
              item={item}
              className="rounded-lg p-1.5 transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.06]"
            />
            <div className="relative">
              <button
                type="button"
                title="More"
                disabled={!item.canCreate}
                onClick={(e) => {
                  e.stopPropagation()
                  setMenuOpen((open) => !open)
                }}
                className="rounded-lg p-1.5 disabled:cursor-not-allowed disabled:opacity-40"
                style={{ color: 'var(--documents-el-muted)' }}
              >
                <MoreVertical className="h-4 w-4" />
              </button>
              {item.canCreate && menuOpen ? (
                <DocumentActionsMenu
                  doc={doc}
                  item={item}
                  onClose={() => setMenuOpen(false)}
                  onRename={() => setDraftTitle(doc.data.title)}
                />
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}

function DocumentActionsMenu({
  doc,
  item,
  onClose,
  onRename,
}: {
  doc: DocRecord
  item: LibraryItemContext
  onClose: () => void
  onRename: () => void
}) {
  const [moveOpen, setMoveOpen] = useState(false)
  const folderId = doc.data.folderId ?? ''
  const destinations = [
    { id: '', name: 'Uncategorized' },
    ...item.folders.map((f) => ({ id: f.recordId, name: f.data.name })),
  ]
  const run = (action: () => void) => {
    onClose()
    action()
  }
  const itemClass =
    'flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-black/[0.04] dark:hover:bg-white/[0.06]'

  return (
    <>
      <button
        type="button"
        className="fixed inset-0 z-40 cursor-default bg-transparent"
        aria-label="Close"
        onClick={(e) => {
          e.stopPropagation()
          onClose()
        }}
      />
      <div
        className="absolute right-0 top-full z-50 mt-1 min-w-[160px] rounded-lg border py-1 shadow-lg"
        style={{
          borderColor: 'var(--documents-el-line)',
          backgroundColor: 'var(--documents-el-surface)',
          color: 'var(--documents-el-text)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <button type="button" className={itemClass} onClick={() => run(onRename)}>
          <Pencil className="h-3.5 w-3.5" /> Rename
        </button>
        <button type="button" className={itemClass} onClick={() => setMoveOpen((o) => !o)}>
          <Folder className="h-3.5 w-3.5" /> Move to…
        </button>
        {moveOpen ? (
          <div className="border-t px-2 py-1" style={{ borderColor: 'var(--documents-el-line)' }}>
            {destinations.map((dest) => (
              <button
                key={dest.id || 'uncategorized'}
                type="button"
                disabled={!item.canMoveDocuments || folderId === dest.id}
                className="block w-full rounded px-2 py-1 text-left text-xs hover:bg-black/[0.04] disabled:opacity-40"
                onClick={() => run(() => void item.move(doc, dest.id))}
              >
                {dest.name}
              </button>
            ))}
          </div>
        ) : null}
        <button
          type="button"
          className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-red-600 hover:bg-red-500/10"
          onClick={() => run(() => void item.remove(doc.recordId))}
        >
          <Trash2 className="h-3.5 w-3.5" /> Delete
        </button>
      </div>
    </>
  )
}

function DocumentTable({ documents, item }: { documents: DocRecord[]; item: LibraryItemContext }) {
  return (
    <div
      className="overflow-hidden rounded-xl border shadow-sm"
      style={{
        borderColor: 'var(--documents-el-line)',
        backgroundColor: 'var(--documents-el-surface)',
      }}
    >
      <div
        className="flex items-center gap-4 border-b px-4 py-2 text-[10px] font-bold uppercase tracking-widest"
        style={{
          borderColor: 'var(--documents-el-line)',
          backgroundColor: 'color-mix(in srgb, var(--documents-el-text) 3%, transparent)',
          color: 'var(--documents-el-muted)',
        }}
      >
        <div className="min-w-0 flex-1">Name</div>
        <div className="hidden w-28 shrink-0 md:block">Folder</div>
        <div className="hidden w-36 shrink-0 text-right md:block">Modified</div>
        <div className="w-24 shrink-0" />
      </div>
      {documents.map((doc) => (
        <DocumentRow key={doc.recordId} doc={doc} item={item} />
      ))}
    </div>
  )
}

function DocumentRow({ doc, item }: { doc: DocRecord; item: LibraryItemContext }) {
  const isOwner = doc.data.ownerId === item.userId
  const dateLabel = formatDate(doc.updatedAt)
  const folderId = doc.data.folderId ?? ''
  const folderName = folderId ? item.folderNames.get(folderId) : undefined

  return (
    <div
      role="button"
      tabIndex={0}
      className="group flex cursor-pointer items-center gap-4 border-b px-4 py-3 transition-colors last:border-b-0 hover:bg-black/[0.02] dark:hover:bg-white/[0.03]"
      style={{ borderColor: 'var(--documents-el-line)' }}
      onClick={() => item.open(doc.recordId)}
      onKeyDown={openOnKey(() => item.open(doc.recordId))}
    >
      <div className="flex min-w-0 flex-1 items-center gap-4">
        <div
          className="hidden h-14 w-11 shrink-0 overflow-hidden rounded-md border sm:block"
          style={{
            borderColor: 'var(--documents-el-line)',
            backgroundColor: 'var(--documents-el-bg)',
          }}
        >
          <div className="flex h-full w-full items-center justify-center">
            <FileText className="h-5 w-5 opacity-25" />
          </div>
        </div>
        <div className="min-w-0 flex-1">
          <h4
            className="line-clamp-2 text-[13px] font-semibold leading-snug transition-colors group-hover:text-[color:var(--documents-el-accent)]"
            style={{ color: 'var(--documents-el-text)' }}
          >
            {doc.data.title}
          </h4>
          <p
            className="mt-0.5 text-[10px] font-medium md:hidden"
            style={{ color: 'var(--documents-el-muted)' }}
          >
            {dateLabel}
            {isOwner ? ' · You' : ' · Shared with you'}
            {folderName ? ` · ${folderName}` : ''}
          </p>
        </div>
      </div>
      <div
        className="hidden w-28 shrink-0 truncate text-[12px] md:block"
        style={{ color: 'var(--documents-el-muted)' }}
      >
        {folderName ?? '—'}
      </div>
      <div
        className="hidden w-36 shrink-0 text-right text-[12px] md:block"
        style={{ color: 'var(--documents-el-muted)' }}
      >
        {dateLabel}
      </div>
      <div className="flex w-24 shrink-0 justify-end gap-1">
        {isOwner ? (
          <>
            <FavoriteButton docId={doc.recordId} item={item} className="rounded-lg p-1.5" />
            <button
              type="button"
              title="Delete"
              disabled={!item.canCreate}
              onClick={(e) => {
                e.stopPropagation()
                void item.remove(doc.recordId)
              }}
              className="rounded-lg p-1.5 opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-0"
              style={{ color: 'var(--documents-el-muted)' }}
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </>
        ) : null}
      </div>
    </div>
  )
}
