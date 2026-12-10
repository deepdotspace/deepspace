/**
 * MessageItem -- Single message row with avatar, grouped timestamps,
 * desktop hover toolbar, mobile long-press delegation, thread reply count,
 * presence indicator, and user profile popover.
 */

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { useUserLookup, isWriterRole, useUser, usePresence } from 'deepspace'
import type { GroupedReaction, Message, RecordData, UserInfo } from 'deepspace'
import { Check, Pencil, Reply, Trash2, X } from 'lucide-react'
import { UserProfilePopover } from './UserProfilePopover'
import { useLongPress } from '../hooks/useLongPress'

const QUICK_EMOJIS = [
  '\u{1F44D}',
  '\u2764\uFE0F',
  '\u{1F602}',
  '\u{1F389}',
  '\u{1F525}',
  '\u{1F440}',
]

export interface MessageRect {
  top: number
  left: number
  width: number
  height: number
}

interface MessageItemProps {
  message: RecordData<Message>
  reactions: GroupedReaction[]
  threadCount: number
  onToggleReaction: (emoji: string) => void
  onOpenThread: () => void
  onEdit: (newContent: string) => void
  onDelete: () => void
  isFirstInGroup: boolean
  onLongPress?: (rect: MessageRect) => void
  forceEdit?: boolean
  onEditDone?: () => void
  isHighlighted?: boolean
}

function messageTimes(createdAt: string): { time: string; dateTime: string } {
  const timestamp = new Date(createdAt)
  const time = timestamp.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const date = timestamp.toLocaleDateString(undefined, {
    month: '2-digit',
    day: '2-digit',
    year: '2-digit',
  })
  return { time, dateTime: `${date}, ${time}` }
}

/** Who wrote the message, and what the signed-in viewer may do with it. */
function useMessageAuthorship(message: RecordData<Message>) {
  const { getUser } = useUserLookup()
  const { user: viewer } = useUser()
  const { isOnline } = usePresence()
  const authorId = message.data.authorId || message.createdBy
  return {
    authorId,
    author: getUser(authorId),
    online: isOnline(authorId),
    isOwn: viewer?.id === authorId || viewer?.id === message.createdBy,
    canWrite: isWriterRole(viewer?.role),
  }
}

/**
 * Inline editing of one message. `forceEdit` (the mobile action sheet's Edit)
 * opens the editor from outside; a click outside the editor cancels it.
 */
function useMessageEditing(
  content: string,
  { forceEdit, onEdit, onEditDone }: Pick<MessageItemProps, 'forceEdit' | 'onEdit' | 'onEditDone'>,
) {
  const [isEditing, setIsEditing] = useState(false)
  const [draft, setDraft] = useState(content)
  const containerRef = useRef<HTMLDivElement>(null)

  const start = useCallback(() => {
    setDraft(content)
    setIsEditing(true)
  }, [content])

  const exit = useCallback(() => {
    setIsEditing(false)
    onEditDone?.()
  }, [onEditDone])

  const save = useCallback(() => {
    const trimmed = draft.trim()
    if (trimmed && trimmed !== content) onEdit(trimmed)
    exit()
  }, [content, draft, exit, onEdit])

  useEffect(() => {
    if (forceEdit && !isEditing) start()
  }, [forceEdit, isEditing, start])

  useEffect(() => {
    if (!isEditing) return
    function cancelOnOutsideClick(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) exit()
    }
    // Listen from the next tick, so the press that opened the editor is not
    // read as a click outside it.
    const timer = setTimeout(() => document.addEventListener('mousedown', cancelOnOutsideClick), 0)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('mousedown', cancelOnOutsideClick)
    }
  }, [isEditing, exit])

  return { isEditing, draft, setDraft, start, save, cancel: exit, containerRef }
}

export function MessageItem({
  message,
  reactions,
  threadCount,
  onToggleReaction,
  onOpenThread,
  onEdit,
  onDelete,
  isFirstInGroup,
  onLongPress,
  forceEdit = false,
  onEditDone,
  isHighlighted = false,
}: MessageItemProps) {
  const { authorId, author, online, isOwn, canWrite } = useMessageAuthorship(message)
  const editing = useMessageEditing(message.data.content, { forceEdit, onEdit, onEditDone })
  const contentRef = useRef<HTMLDivElement>(null)
  const { time, dateTime } = messageTimes(message.createdAt)

  const longPressHandlers = useLongPress(
    () => {
      if (!canWrite || !contentRef.current) return
      const { top, left, width, height } = contentRef.current.getBoundingClientRect()
      onLongPress?.({ top, left, width, height })
    },
    { delay: 500, threshold: 10 },
  )

  const rowClass = `group relative flex gap-4 px-4 py-0.5 select-none ${isFirstInGroup ? 'mt-4' : ''}`

  // Soft-deleted messages render as a tombstone — the row stays so threads,
  // read-receipts, and parent links remain coherent, but no content/actions.
  if (message.data.deleted) {
    return (
      <div data-testid={`message-${message.recordId}`} className={rowClass}>
        <div className="shrink-0 w-10" />
        <p data-testid="deleted-tombstone" className="text-sm italic text-muted-foreground/70">
          This message was deleted.
        </p>
      </div>
    )
  }

  return (
    <div
      data-testid={`message-${message.recordId}`}
      className={`${rowClass} hover:bg-muted/30 transition-colors`}
      {...longPressHandlers}
    >
      {/* Avatar column: the avatar opens a group, later rows show their time on hover */}
      <div className="shrink-0 w-10">
        {isFirstInGroup ? (
          <UserProfilePopover userId={authorId}>
            <MessageAvatar author={author} online={online} />
          </UserProfilePopover>
        ) : (
          <span className="w-full pt-1 flex justify-center text-[10px] text-muted-foreground/0 group-hover:text-muted-foreground/70 transition-colors select-none">
            {time}
          </span>
        )}
      </div>

      {/* Content column */}
      <div ref={contentRef} className={`flex-1 min-w-0 ${isHighlighted ? 'invisible' : ''}`}>
        {isFirstInGroup ? (
          <MessageHeader authorId={authorId} name={author?.name} dateTime={dateTime} />
        ) : null}

        {editing.isEditing ? (
          <MessageEditor
            containerRef={editing.containerRef}
            value={editing.draft}
            onChange={editing.setDraft}
            onSave={editing.save}
            onCancel={editing.cancel}
          />
        ) : (
          <MessageText content={message.data.content} edited={Boolean(message.data.edited)} />
        )}

        <MessageReactions
          messageId={message.recordId}
          reactions={reactions}
          canWrite={canWrite}
          onToggle={onToggleReaction}
        />

        {/* Thread reply count */}
        {threadCount > 0 ? (
          <button
            type="button"
            data-testid={`thread-count-${message.recordId}`}
            onClick={onOpenThread}
            className="mt-1 text-xs text-primary hover:underline"
          >
            {threadCount} {threadCount === 1 ? 'reply' : 'replies'}
          </button>
        ) : null}
      </div>

      {!editing.isEditing && canWrite ? (
        <MessageToolbar
          messageId={message.recordId}
          isOwn={isOwn}
          onToggleReaction={onToggleReaction}
          onOpenThread={onOpenThread}
          onEdit={editing.start}
          onDelete={onDelete}
        />
      ) : null}
    </div>
  )
}

function MessageHeader({
  authorId,
  name,
  dateTime,
}: {
  authorId: string
  name: string | undefined
  dateTime: string
}) {
  return (
    <div className="flex items-baseline gap-2 mb-0.5">
      <UserProfilePopover userId={authorId}>
        <span className="text-sm font-semibold text-foreground hover:underline cursor-pointer">
          {name ?? 'Unknown'}
        </span>
      </UserProfilePopover>
      <span className="text-xs text-muted-foreground">{dateTime}</span>
    </div>
  )
}

function MessageText({ content, edited }: { content: string; edited: boolean }) {
  return (
    <p
      className="text-sm text-foreground/90 whitespace-pre-wrap break-words leading-relaxed"
      data-testid="message-content"
    >
      {content}
      {edited ? (
        <span className="text-[10px] ml-1.5 text-muted-foreground italic">(edited)</span>
      ) : null}
    </p>
  )
}

function MessageAvatar({ author, online }: { author: UserInfo | null; online: boolean }) {
  return (
    <div className="relative">
      {author?.imageUrl ? (
        <img src={author.imageUrl} alt="" className="w-10 h-10 rounded-full" />
      ) : (
        <div className="w-10 h-10 rounded-full bg-primary/20 flex items-center justify-center text-sm font-semibold text-primary">
          {(author?.name ?? '?')[0]?.toUpperCase()}
        </div>
      )}
      <span
        className={`absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full border-2 border-background ${
          online ? 'bg-success' : 'bg-muted-foreground/30'
        }`}
      />
    </div>
  )
}

function MessageEditor({
  containerRef,
  value,
  onChange,
  onSave,
  onCancel,
}: {
  containerRef: RefObject<HTMLDivElement | null>
  value: string
  onChange: (value: string) => void
  onSave: () => void
  onCancel: () => void
}) {
  return (
    <div ref={containerRef} className="mt-1" data-testid="edit-container">
      <div className="flex items-end gap-1.5">
        <textarea
          data-testid="edit-message-input"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              onSave()
            }
            if (e.key === 'Escape') onCancel()
          }}
          className="flex-1 bg-background border border-border rounded-lg px-3 py-2 text-sm text-foreground resize-none outline-none focus-ring-none focus:border-primary/50 min-h-[44px]"
          rows={Math.max(2, value.split('\n').length)}
          autoFocus
        />
        <div className="flex flex-col gap-1 pb-0.5">
          <button
            type="button"
            data-testid="save-edit-btn"
            onClick={onSave}
            className="p-1.5 rounded-md bg-primary/10 text-primary hover:bg-primary/20 transition-colors"
            title="Save"
          >
            <Check className="w-4 h-4" strokeWidth={2} />
          </button>
          <button
            type="button"
            data-testid="cancel-edit-btn"
            onClick={onCancel}
            className="p-1.5 rounded-md bg-muted text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-colors"
            title="Cancel"
          >
            <X className="w-4 h-4" strokeWidth={2} />
          </button>
        </div>
      </div>
    </div>
  )
}

function MessageReactions({
  messageId,
  reactions,
  canWrite,
  onToggle,
}: {
  messageId: string
  reactions: GroupedReaction[]
  canWrite: boolean
  onToggle: (emoji: string) => void
}) {
  if (reactions.length === 0) return null
  return (
    <div className="flex flex-wrap gap-1 mt-1" data-testid="message-reactions">
      {reactions.map((r) => (
        <button
          type="button"
          key={r.emoji}
          data-testid={`reaction-${messageId}-${r.emoji}`}
          onClick={() => onToggle(r.emoji)}
          disabled={!canWrite}
          aria-pressed={r.currentUserReacted}
          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs border transition-colors ${
            r.currentUserReacted
              ? 'bg-primary/15 border-primary/30 text-primary'
              : 'bg-accent/60 border-border/40 text-muted-foreground hover:border-primary/25'
          }`}
        >
          <span>{r.emoji}</span>
          <span className="font-medium">{r.count}</span>
        </button>
      ))}
    </div>
  )
}

const toolbarButton =
  'p-1.5 rounded-md hover:bg-muted text-muted-foreground hover:text-foreground transition-colors'

/** Desktop hover toolbar; it also shows while a button in the row has keyboard focus. */
function MessageToolbar({
  messageId,
  isOwn,
  onToggleReaction,
  onOpenThread,
  onEdit,
  onDelete,
}: {
  messageId: string
  isOwn: boolean
  onToggleReaction: (emoji: string) => void
  onOpenThread: () => void
  onEdit: () => void
  onDelete: () => void
}) {
  return (
    <div
      data-testid={`hover-toolbar-${messageId}`}
      className="absolute -top-3 right-5 flex items-center gap-0.5 bg-card border border-border/60 rounded-lg shadow-sm p-0.5 transition-all duration-100 opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto"
    >
      {QUICK_EMOJIS.map((emoji) => (
        <button
          type="button"
          key={emoji}
          data-testid={`toolbar-emoji-${emoji}`}
          onClick={() => onToggleReaction(emoji)}
          aria-label={`React with ${emoji}`}
          className="shrink-0 w-7 h-7 rounded-md flex items-center justify-center text-sm hover:bg-muted transition-colors"
        >
          {emoji}
        </button>
      ))}
      <div className="shrink-0 w-px h-4 bg-border/40 mx-0.5" />
      <button
        type="button"
        data-testid={`reply-btn-${messageId}`}
        onClick={onOpenThread}
        className={toolbarButton}
        title="Reply in thread"
      >
        <Reply className="w-3.5 h-3.5" strokeWidth={1.5} />
      </button>
      {isOwn ? (
        <>
          <button
            type="button"
            data-testid={`edit-btn-${messageId}`}
            onClick={onEdit}
            className={toolbarButton}
            title="Edit message"
          >
            <Pencil className="w-3.5 h-3.5" strokeWidth={1.5} />
          </button>
          <button
            type="button"
            data-testid={`delete-btn-${messageId}`}
            onClick={onDelete}
            className="p-1.5 rounded-md hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition-colors"
            title="Delete message"
          >
            <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
          </button>
        </>
      ) : null}
    </div>
  )
}
