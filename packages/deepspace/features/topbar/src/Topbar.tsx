/**
 * Topbar Component - Horizontal Navigation Bar
 *
 * A top navigation bar with:
 * - Logo/brand area
 * - Horizontal nav links
 * - Search (optional)
 * - User menu
 * - Notification bell
 */

import { useState, useRef, useEffect, type FormEvent, type ReactNode } from 'react'
import { Bell, ChevronDown, Search } from 'lucide-react'

// ============================================================================
// Types
// ============================================================================

export interface NavItem {
  id: string
  label: string
  path?: string
  icon?: ReactNode
  badge?: number | string
  onClick?: () => void
}

interface TopbarProps {
  /** Logo or brand element */
  logo?: ReactNode
  /** Navigation items */
  navItems?: NavItem[]
  /** Currently active item ID */
  activeId?: string
  /** Callback when nav item clicked */
  onNavigate?: (item: NavItem) => void
  /** Show search input */
  showSearch?: boolean
  /** Search placeholder */
  searchPlaceholder?: string
  /** Search callback */
  onSearch?: (query: string) => void
  /** Notification count */
  notificationCount?: number
  /** Notification click handler */
  onNotificationClick?: () => void
  /** User info */
  user?: {
    name?: string
    email?: string
    imageUrl?: string
  }
  /** User menu items */
  userMenuItems?: Array<{
    id: string
    label: string
    icon?: ReactNode
    onClick?: () => void
    danger?: boolean
  }>
  /** Custom right-side content */
  rightContent?: ReactNode
  /** Sticky positioning */
  sticky?: boolean
}

// ============================================================================
// Pieces
// ============================================================================

type TopbarUser = NonNullable<TopbarProps['user']>
type UserMenuItem = NonNullable<TopbarProps['userMenuItems']>[number]

function selectNavItem(item: NavItem, onNavigate: TopbarProps['onNavigate']) {
  item.onClick?.()
  onNavigate?.(item)
}

function NavButton({
  item,
  active,
  compact,
  onSelect,
}: {
  item: NavItem
  active: boolean
  /** The mobile strip: smaller, no badge. */
  compact: boolean
  onSelect: () => void
}) {
  const tone = active
    ? `bg-primary/10 text-primary${compact ? ' font-medium' : ''}`
    : compact
      ? 'text-muted-foreground'
      : 'text-muted-foreground hover:text-foreground hover:bg-muted'
  const size = compact
    ? 'px-3 py-1.5 whitespace-nowrap'
    : 'px-4 py-2 font-medium'
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={active ? 'page' : undefined}
      className={`flex items-center gap-2 rounded-lg text-sm transition-colors ${size} ${tone}`}
    >
      {item.icon}
      <span>{item.label}</span>
      {!compact && item.badge !== undefined && (
        <span
          className={`text-xs px-1.5 py-0.5 rounded-full ${
            active ? 'bg-primary/20 text-primary' : 'bg-muted text-muted-foreground'
          }`}
        >
          {item.badge}
        </span>
      )}
    </button>
  )
}

function SearchForm({
  placeholder,
  onSearch,
}: {
  placeholder: string
  onSearch: TopbarProps['onSearch']
}) {
  const [query, setQuery] = useState('')
  const submit = (e: FormEvent) => {
    e.preventDefault()
    onSearch?.(query)
  }
  return (
    <form onSubmit={submit} className="hidden sm:block" role="search">
      <div className="relative">
        <Search
          size={18}
          className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={placeholder}
          aria-label={placeholder}
          className="
            w-64 pl-10 pr-4 py-2 text-sm
            bg-muted border border-border rounded-lg
            text-foreground placeholder:text-muted-foreground
            focus:border-primary
          "
        />
      </div>
    </form>
  )
}

function NotificationBell({ count, onClick }: { count: number | undefined; onClick: () => void }) {
  const unread = count ?? 0
  return (
    <button
      type="button"
      onClick={onClick}
      title="Notifications"
      aria-label={unread > 0 ? `Notifications (${unread} unread)` : 'Notifications'}
      className="relative p-2 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
    >
      <Bell size={20} aria-hidden />
      {unread > 0 && (
        <span className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] flex items-center justify-center text-[10px] font-bold text-destructive-foreground bg-destructive rounded-full px-1">
          {unread > 99 ? '99+' : unread}
        </span>
      )}
    </button>
  )
}

function userInitial(user: TopbarUser): string {
  return (user.name?.[0] || user.email?.[0] || '?').toUpperCase()
}

/** Avatar button and its menu; an item, a click outside, or Escape closes it. */
function UserMenu({ user, items }: { user: TopbarUser; items: UserMenuItem[] }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    function closeOnOutsideClick(event: MouseEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false)
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', closeOnOutsideClick)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [open])

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        className="flex items-center gap-2 p-1.5 rounded-lg hover:bg-muted transition-colors"
      >
        {user.imageUrl ? (
          <img src={user.imageUrl} alt="" className="w-8 h-8 rounded-full" />
        ) : (
          <div className="w-8 h-8 rounded-full bg-primary/20 flex items-center justify-center">
            <span className="text-sm font-medium text-primary">{userInitial(user)}</span>
          </div>
        )}
        <span className="hidden lg:block text-sm text-muted-foreground">
          {user.name || user.email}
        </span>
        <ChevronDown size={16} className="text-muted-foreground" aria-hidden />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full mt-2 min-w-[200px] bg-card rounded-lg border border-border shadow-lg py-1 z-50"
        >
          <div className="px-4 py-3 border-b border-border">
            <div className="text-sm font-medium text-foreground">{user.name}</div>
            {user.email && (
              <div className="text-xs text-muted-foreground truncate">{user.email}</div>
            )}
          </div>
          <div className="py-1">
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false)
                  item.onClick?.()
                }}
                className={`w-full flex items-center gap-3 px-4 py-2 text-sm text-left transition-colors ${
                  item.danger
                    ? 'text-destructive hover:bg-destructive/10'
                    : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

// ============================================================================
// Topbar Component
// ============================================================================

export default function Topbar({
  logo,
  navItems = [],
  activeId,
  onNavigate,
  showSearch = false,
  searchPlaceholder = 'Search...',
  onSearch,
  notificationCount,
  onNotificationClick,
  user,
  userMenuItems = [],
  rightContent,
  sticky = true,
}: TopbarProps) {
  const navButtons = (compact: boolean) =>
    navItems.map((item) => (
      <NavButton
        key={item.id}
        item={item}
        active={activeId === item.id}
        compact={compact}
        onSelect={() => selectNavItem(item, onNavigate)}
      />
    ))

  return (
    <header
      className={`bg-card/80 backdrop-blur-xl border-b border-border z-40 ${sticky ? 'sticky top-0' : ''}`}
    >
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="flex items-center justify-between h-16">
          {/* Left: Logo + Nav */}
          <div className="flex items-center gap-8">
            {logo && <div className="flex-shrink-0">{logo}</div>}
            {navItems.length > 0 && (
              <nav className="hidden md:flex items-center gap-1">{navButtons(false)}</nav>
            )}
          </div>

          {/* Right: Search, Notifications, User */}
          <div className="flex items-center gap-3">
            {showSearch && <SearchForm placeholder={searchPlaceholder} onSearch={onSearch} />}
            {rightContent}
            {onNotificationClick && (
              <NotificationBell count={notificationCount} onClick={onNotificationClick} />
            )}
            {user && <UserMenu user={user} items={userMenuItems} />}
          </div>
        </div>
      </div>

      {navItems.length > 0 && (
        <nav className="md:hidden border-t border-border px-4 py-2 overflow-x-auto">
          <div className="flex gap-1">{navButtons(true)}</div>
        </nav>
      )}
    </header>
  )
}
