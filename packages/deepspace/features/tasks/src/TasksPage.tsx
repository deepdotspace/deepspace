/**
 * Tasks Page (Challenges)
 *
 * Demonstrates:
 * - 'unclaimed-or-own' permission for claimable tasks
 * - writableFields for restricting which fields can be created or updated
 * - timestampTrigger for automatic timestamps
 * - Admin grading workflow
 */

import { useState, useMemo } from 'react'
import { ROLES, useMutations, useQuery, useUser, useUsers } from 'deepspace'
import { ClipboardCheck, Plus } from 'lucide-react'
import { Button, Modal, Badge, EmptyState, useToast } from '@/components/ui'
import { DIFFICULTY, DIFFICULTY_CONFIG, GRADE, GRADE_CONFIG, type Difficulty, type Grade, type BadgeVariant } from '../components/tasks/tasks-constants'

// Tailwind color classes for buttons (semantic colors)
const buttonColorClasses: Record<NonNullable<BadgeVariant>, string> = {
  default: 'text-primary',
  success: 'text-success',
  warning: 'text-warning',
  destructive: 'text-destructive',
  info: 'text-info',
  secondary: 'text-muted-foreground',
  outline: 'text-foreground',
}

// ============================================================================
// Types
// ============================================================================

interface Challenge {
  title: string
  description: string
  difficulty: string
  points: number
  claimedById?: string
  claimedAt?: string
  submitted: boolean
  submissionUrl?: string
  submissionNotes?: string
  submittedAt?: string
  grade?: string
  feedback?: string
  gradedById?: string
  gradedAt?: string
  createdById: string
}

interface TasksPageProps {
  className?: string
}

// ============================================================================
// Create Challenge Modal
// ============================================================================

interface CreateChallengeModalProps {
  isOpen: boolean
  onClose: () => void
  onCreate: (title: string, description: string, difficulty: Difficulty) => void
}

function CreateChallengeModal({ isOpen, onClose, onCreate }: CreateChallengeModalProps) {
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [difficulty, setDifficulty] = useState<Difficulty>(DIFFICULTY.MEDIUM)

  const handleSubmit = () => {
    if (title.trim() && description.trim()) {
      onCreate(title.trim(), description.trim(), difficulty)
      setTitle('')
      setDescription('')
      setDifficulty(DIFFICULTY.MEDIUM)
      onClose()
    }
  }

  return (
    <Modal open={isOpen} onClose={onClose} size="md">
      <Modal.Header>
        <Modal.Title>Create Challenge</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-muted-foreground mb-2">Title</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Challenge title"
              className="w-full px-3 py-2 bg-transparent border border-border rounded-lg text-foreground placeholder-muted-foreground"
              autoFocus
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-muted-foreground mb-2">Description</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Describe the challenge..."
              rows={3}
              className="w-full px-3 py-2 bg-transparent border border-border rounded-lg text-foreground placeholder-muted-foreground resize-none"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-muted-foreground mb-2">Difficulty</label>
            <div className="flex gap-2">
              {Object.values(DIFFICULTY).map((key) => {
                const config = DIFFICULTY_CONFIG[key]
                return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={difficulty === key}
                  onClick={() => setDifficulty(key)}
                  className={`flex-1 px-3 py-2 rounded-lg text-sm font-medium transition-all border ${buttonColorClasses[config.color ?? 'default']} ${
                    difficulty === key
                      ? 'border-primary/30 bg-primary/20'
                      : 'border-border bg-muted/40 hover:bg-muted/60'
                  }`}
                >
                  {config.title} ({config.points} pts)
                </button>
                )
              })}
            </div>
          </div>
        </div>
      </Modal.Body>
      <Modal.Footer>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={handleSubmit} disabled={!title.trim() || !description.trim()}>
          Create Challenge
        </Button>
      </Modal.Footer>
    </Modal>
  )
}

// ============================================================================
// Submit Modal
// ============================================================================

interface SubmitModalProps {
  isOpen: boolean
  onClose: () => void
  onSubmit: (url: string, notes: string) => void
  challenge: { recordId: string; data: Challenge } | null
}

function SubmitModal({ isOpen, onClose, onSubmit, challenge }: SubmitModalProps) {
  const [url, setUrl] = useState('')
  const [notes, setNotes] = useState('')

  const handleSubmit = () => {
    onSubmit(url.trim(), notes.trim())
    setUrl('')
    setNotes('')
    onClose()
  }

  if (!challenge) return null

  return (
    <Modal open={isOpen} onClose={onClose} size="md">
      <Modal.Header>
        <Modal.Title>Submit Challenge</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <div className="space-y-4">
          <div className="p-3 bg-muted/40 rounded-lg border border-border/30">
            <h4 className="font-medium text-foreground">{challenge.data.title}</h4>
            <p className="text-sm text-muted-foreground mt-1">{challenge.data.description}</p>
          </div>
          <div>
            <label className="block text-sm font-medium text-muted-foreground mb-2">Submission URL (optional)</label>
            <input
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://..."
              className="w-full px-3 py-2 bg-transparent border border-border rounded-lg text-foreground placeholder-muted-foreground"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-muted-foreground mb-2">Notes</label>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Describe your solution..."
              rows={3}
              className="w-full px-3 py-2 bg-transparent border border-border rounded-lg text-foreground placeholder-muted-foreground resize-none"
            />
          </div>
        </div>
      </Modal.Body>
      <Modal.Footer>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={handleSubmit}>Submit</Button>
      </Modal.Footer>
    </Modal>
  )
}

// ============================================================================
// Grade Modal (Admin only)
// ============================================================================

interface GradeModalProps {
  isOpen: boolean
  onClose: () => void
  onGrade: (grade: Grade, feedback: string) => void
  challenge: { recordId: string; data: Challenge } | null
}

function GradeModal({ isOpen, onClose, onGrade, challenge }: GradeModalProps) {
  const [grade, setGrade] = useState<Grade>(GRADE.PASS)
  const [feedback, setFeedback] = useState('')

  const handleSubmit = () => {
    onGrade(grade, feedback.trim())
    setGrade(GRADE.PASS)
    setFeedback('')
    onClose()
  }

  if (!challenge) return null

  return (
    <Modal open={isOpen} onClose={onClose} size="md">
      <Modal.Header>
        <Modal.Title>Grade Submission</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <div className="space-y-4">
          <div className="p-3 bg-muted/40 rounded-lg border border-border/30">
            <h4 className="font-medium text-foreground">{challenge.data.title}</h4>
            {challenge.data.submissionUrl && (
              <a
                href={challenge.data.submissionUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-sm text-primary hover:underline mt-1 block"
              >
                {challenge.data.submissionUrl}
              </a>
            )}
            {challenge.data.submissionNotes && (
              <p className="text-sm text-muted-foreground mt-2">{challenge.data.submissionNotes}</p>
            )}
          </div>
          <div>
            <label className="block text-sm font-medium text-muted-foreground mb-2">Grade</label>
            <div className="flex gap-2">
              {Object.values(GRADE).map((key) => {
                const config = GRADE_CONFIG[key]
                return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={grade === key}
                  onClick={() => setGrade(key)}
                  className={`flex-1 px-3 py-2 rounded-lg text-sm font-medium transition-all border ${buttonColorClasses[config.color ?? 'default']} ${
                    grade === key
                      ? 'border-primary/30 bg-primary/20'
                      : 'border-border bg-muted/40 hover:bg-muted/60'
                  }`}
                >
                  {config.title}
                </button>
                )
              })}
            </div>
          </div>
          <div>
            <label className="block text-sm font-medium text-muted-foreground mb-2">Feedback</label>
            <textarea
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              placeholder="Provide feedback..."
              rows={3}
              className="w-full px-3 py-2 bg-transparent border border-border rounded-lg text-foreground placeholder-muted-foreground resize-none"
            />
          </div>
        </div>
      </Modal.Body>
      <Modal.Footer>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={handleSubmit}>Save Grade</Button>
      </Modal.Footer>
    </Modal>
  )
}

// ============================================================================
// Challenge Card
// ============================================================================

type ChallengeRecord = { recordId: string; data: Challenge; createdAt: string }

/** Difficulty and grade arrive as record strings; only known values pick a config. */
function isDifficulty(value: string): value is Difficulty {
  return (Object.values(DIFFICULTY) as string[]).includes(value)
}

function isGrade(value: string | undefined): value is Grade {
  return value !== undefined && (Object.values(GRADE) as string[]).includes(value)
}

function challengeStatus(data: Challenge, currentUserId: string | undefined): { label: string; color: BadgeVariant } {
  if (isGrade(data.grade)) {
    const config = GRADE_CONFIG[data.grade]
    return { label: config.title, color: config.color ?? 'default' }
  }
  if (data.grade) return { label: 'Graded', color: 'default' }
  if (data.submitted) return { label: 'Submitted', color: 'info' }
  if (data.claimedById) {
    return { label: data.claimedById === currentUserId ? 'Claimed by you' : 'Claimed', color: 'warning' }
  }
  return { label: 'Available', color: 'success' }
}

interface ChallengeCardProps {
  challenge: ChallengeRecord
  currentUserId?: string
  /** Members claim and submit; admins grade. */
  canClaim: boolean
  isAdmin: boolean
  getUserName: (id: string) => string
  onClaim: () => void
  onUnclaim: () => void
  onSubmit: () => void
  onGrade: () => void
}

function ChallengeCard({ challenge, currentUserId, getUserName, ...actions }: ChallengeCardProps) {
  const { data } = challenge
  const difficulty = DIFFICULTY_CONFIG[isDifficulty(data.difficulty) ? data.difficulty : DIFFICULTY.MEDIUM]
  const status = challengeStatus(data, currentUserId)
  const claimedBySomeoneElse = data.claimedById && data.claimedById !== currentUserId

  return (
    <div className="p-4 bg-card/60 rounded-xl border border-border">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1">
            <h3 className="font-medium text-foreground truncate">{data.title}</h3>
            <Badge variant={difficulty.color} size="sm">
              {difficulty.title}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground line-clamp-2">{data.description}</p>
        </div>
        <div className="text-right shrink-0">
          <div className="text-lg font-bold text-primary">{data.points}</div>
          <div className="text-xs text-muted-foreground">points</div>
        </div>
      </div>

      {/* Status */}
      <div className="flex items-center justify-between mb-3">
        <Badge variant={status.color} size="sm">{status.label}</Badge>
        {claimedBySomeoneElse && (
          <span className="text-xs text-muted-foreground">
            by {getUserName(data.claimedById!)}
          </span>
        )}
      </div>

      {/* Feedback (if graded) */}
      {data.grade && data.feedback && (
        <div className="p-2 bg-muted/40 rounded-lg mb-3 border border-border/30">
          <p className="text-xs text-muted-foreground mb-1">Feedback</p>
          <p className="text-sm text-muted-foreground">{data.feedback}</p>
        </div>
      )}

      <ChallengeActions data={data} currentUserId={currentUserId} {...actions} />
    </div>
  )
}

function ChallengeActions({
  data,
  currentUserId,
  canClaim,
  isAdmin,
  onClaim,
  onUnclaim,
  onSubmit,
  onGrade,
}: Omit<ChallengeCardProps, 'challenge' | 'getUserName'> & { data: Challenge }) {
  const claimedByMe = Boolean(currentUserId) && data.claimedById === currentUserId
  return (
    <div className="flex gap-2">
      {canClaim && !data.claimedById && <Button size="sm" onClick={onClaim}>Claim</Button>}
      {claimedByMe && !data.submitted && (
        <>
          <Button size="sm" onClick={onSubmit}>Submit</Button>
          <Button size="sm" variant="secondary" onClick={onUnclaim}>Unclaim</Button>
        </>
      )}
      {isAdmin && data.submitted && !data.grade && <Button size="sm" onClick={onGrade}>Grade</Button>}
    </div>
  )
}

// ============================================================================
// Filters
// ============================================================================

type FilterId = 'all' | 'available' | 'mine' | 'pending'

interface ChallengeFilter {
  id: FilterId
  label: string
  adminOnly?: boolean
  matches: (data: Challenge, userId: string | undefined) => boolean
  emptyTitle: string
  /** The empty-state line; `null` falls back to the create / nothing-yet line. */
  emptyDescription: string | null
}

const FILTERS: ChallengeFilter[] = [
  {
    id: 'all',
    label: 'All',
    matches: () => true,
    emptyTitle: 'No challenges yet',
    emptyDescription: null,
  },
  {
    id: 'available',
    label: 'Available',
    matches: (data) => !data.claimedById,
    emptyTitle: 'No available challenges',
    emptyDescription: 'All challenges have been claimed',
  },
  {
    id: 'mine',
    label: 'My Claims',
    matches: (data, userId) => Boolean(userId) && data.claimedById === userId,
    emptyTitle: 'No claimed challenges',
    emptyDescription: "You haven't claimed any challenges yet",
  },
  {
    id: 'pending',
    label: 'Pending Review',
    adminOnly: true,
    matches: (data) => data.submitted && !data.grade,
    emptyTitle: 'No challenges pending review',
    emptyDescription: null,
  },
]

// ============================================================================
// Writes
// ============================================================================

/** Every challenge write; each needs a signed-in user and reports its own failure. */
function useChallengeWrites(userId: string | undefined) {
  const toast = useToast()
  const { create, put } = useMutations<Challenge>('challenges')

  const attempt = async (title: string, write: (userId: string) => Promise<unknown>) => {
    if (!userId) return
    try {
      await write(userId)
    } catch (err) {
      toast.error(title, err instanceof Error ? err.message : undefined)
    }
  }

  return {
    create: (title: string, description: string, difficulty: Difficulty) =>
      attempt('Challenge not created', (createdById) =>
        create({
          title,
          description,
          difficulty,
          points: DIFFICULTY_CONFIG[difficulty].points,
          submitted: false,
          createdById,
        }),
      ),
    claim: (challenge: ChallengeRecord) =>
      attempt('Challenge not claimed', (claimedById) => put(challenge.recordId, { ...challenge.data, claimedById })),
    unclaim: (challenge: ChallengeRecord) =>
      attempt('Challenge not released', () =>
        put(challenge.recordId, {
          ...challenge.data,
          // Empty strings are normalized to SQL NULL by the record writer. The
          // read model omits null database fields, so this also keeps Challenge's
          // optional-string shape honest.
          claimedById: '',
        }),
      ),
    submit: (challenge: ChallengeRecord, url: string, notes: string) =>
      attempt('Submission not saved', () =>
        put(challenge.recordId, {
          ...challenge.data,
          submitted: true,
          submissionUrl: url,
          submissionNotes: notes,
        }),
      ),
    grade: (challenge: ChallengeRecord, grade: Grade, feedback: string) =>
      attempt('Grade not saved', (gradedById) =>
        put(challenge.recordId, {
          ...challenge.data,
          grade,
          feedback: feedback || undefined,
          gradedById,
        }),
      ),
  }
}

// ============================================================================
// Main Page
// ============================================================================

export default function TasksPage({ className }: TasksPageProps) {
  const { user } = useUser()
  const { users } = useUsers()
  const isAdmin = user?.role === ROLES.ADMIN
  const isMember = user?.role === ROLES.MEMBER
  const canCreate = isMember || isAdmin

  const [showCreateModal, setShowCreateModal] = useState(false)
  const [submitChallenge, setSubmitChallenge] = useState<ChallengeRecord | null>(null)
  const [gradeChallenge, setGradeChallenge] = useState<ChallengeRecord | null>(null)
  const [filterId, setFilterId] = useState<FilterId>('all')
  const filter = FILTERS.find((f) => f.id === filterId) ?? FILTERS[0]

  const { records: challenges, status } = useQuery<Challenge>('challenges', {
    orderBy: 'createdAt',
    orderDir: 'desc',
  })
  const writes = useChallengeWrites(user?.id)

  const userNames = useMemo(() => new Map(users.map((u) => [u.id, u.name])), [users])
  const getUserName = (userId: string) => userNames.get(userId) ?? 'Unknown'

  const filteredChallenges = useMemo(
    () => challenges.filter((c) => filter.matches(c.data, user?.id)),
    [challenges, filter, user?.id],
  )

  return (
    <div className={`h-full bg-background overflow-y-auto ${className ?? ''}`}>
      {/* Header */}
      <div className="bg-card/60 backdrop-blur-md border-b border-border sticky top-0 z-10">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-4">
          <div className="flex items-center justify-between">
            <div>
              <h1 className="text-2xl font-bold text-foreground">Challenges</h1>
              <p className="text-muted-foreground mt-1">
                Claim tasks, submit solutions, earn points
              </p>
            </div>

            {canCreate && (
              <Button onClick={() => setShowCreateModal(true)}>
                <Plus className="w-4 h-4 mr-2" aria-hidden />
                New Challenge
              </Button>
            )}
          </div>

          {/* Filters */}
          <div className="flex gap-1 mt-4">
            {FILTERS.filter((f) => !f.adminOnly || isAdmin).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFilterId(f.id)}
                aria-pressed={filterId === f.id}
                className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors border ${
                  filterId === f.id
                    ? 'bg-primary/20 text-primary border-primary/30'
                    : 'text-muted-foreground hover:text-foreground hover:bg-muted/60 border-transparent'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Content */}
      <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {status === 'loading' ? (
          <div className="flex items-center justify-center py-16">
            <div className="w-8 h-8 border-2 border-primary/20 border-t-primary rounded-full animate-spin" />
          </div>
        ) : filteredChallenges.length === 0 ? (
          <EmptyState
            title={filter.emptyTitle}
            description={
              filter.emptyDescription ??
              (canCreate ? 'Create the first challenge to get started' : 'No challenges have been created yet')
            }
            icon={<ClipboardCheck className="w-12 h-12" strokeWidth={1.5} aria-hidden />}
          />
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            {filteredChallenges.map((challenge) => (
              <ChallengeCard
                key={challenge.recordId}
                challenge={challenge}
                currentUserId={user?.id}
                canClaim={isMember}
                isAdmin={isAdmin}
                getUserName={getUserName}
                onClaim={() => void writes.claim(challenge)}
                onUnclaim={() => void writes.unclaim(challenge)}
                onSubmit={() => setSubmitChallenge(challenge)}
                onGrade={() => setGradeChallenge(challenge)}
              />
            ))}
          </div>
        )}
      </div>

      {/* Modals */}
      <CreateChallengeModal
        isOpen={showCreateModal}
        onClose={() => setShowCreateModal(false)}
        onCreate={(title, description, difficulty) => void writes.create(title, description, difficulty)}
      />

      <SubmitModal
        isOpen={!!submitChallenge}
        onClose={() => setSubmitChallenge(null)}
        onSubmit={(url, notes) => {
          if (submitChallenge) void writes.submit(submitChallenge, url, notes)
        }}
        challenge={submitChallenge}
      />

      <GradeModal
        isOpen={!!gradeChallenge}
        onClose={() => setGradeChallenge(null)}
        onGrade={(grade, feedback) => {
          if (gradeChallenge) void writes.grade(gradeChallenge, grade, feedback)
        }}
        challenge={gradeChallenge}
      />
    </div>
  )
}
