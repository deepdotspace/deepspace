import { z } from 'zod'

export interface ConversationMessage {
  /** Stable, monotonically increasing provider row ID. May arrive out of order. */
  id: number
  at: number
  direction: 'in' | 'out'
  text: string
  /** Local participant identifier from the verified group roster. Never a model prediction. */
  speaker?: string
  service?: string
  status: 'received' | 'sent' | 'failed'
  /** No text equivalent. Requires a human or a channel-specific media adapter. */
  unsupported?: boolean
  /** Positive proof that a failed send had no fallback or device handoff. */
  noHandoff?: boolean
  delivery?: ConversationReceipt | 'accepted'
  confirmedAt?: number
}

export type ConversationEvent =
  | { type: 'message'; message: ConversationMessage }
  | { type: 'typing'; active: boolean; at: number; speaker?: string }
  | { type: 'stop' }
  | { type: 'outbound'; message: ConversationMessage }

export type SendResult =
  | { status: 'accepted'; id: number }
  | { status: 'failed'; id: number; transient: boolean }
  | { status: 'stopped' }
  | { status: 'refused'; awaitingReply: boolean }

export type ConversationReceipt =
  | 'delivered'
  | 'read'
  | 'failed'
  | 'unconfirmed'
  | 'handoff'
  | 'junk'
export type ConversationDelivery =
  | ConversationReceipt
  | { status: 'read' | 'delivered'; at: number }
  | { status: 'unconfirmed'; service: 'SMS' }

/** One immutable sender and destination. For groups the identity also binds the roster. */
export interface ConversationChannel {
  readonly identity: string
  readonly recipient: string
  /** A verified sent message that established this conversation, such as a group opener. */
  readonly opening?: Readonly<{ id: number; at: number; text: string }>
  /** Stable participant aliases used for group messages and evidence. */
  readonly speakers?: readonly string[]
  verify(request: Request): Promise<ConversationEvent | null>
  /** Fail closed on revocation, ownership changes or competing automation. */
  ready(): Promise<'ready' | 'stopped'>
  /** Ascending, scoped rows. Only a complete history page can authorize dispatch. */
  history(
    after: number,
  ): Promise<{ messages: ConversationMessage[]; through: number; more: boolean; stopped?: true }>
  /** Complete any network preflight before the final local reservation.
   * The returned one-use function must dispatch without further reads. */
  prepareSend?(text: string): Promise<'stopped' | (() => Promise<SendResult>)>
  send(text: string): Promise<SendResult>
  receipt(id: number): Promise<ConversationDelivery>
  /** Poll recent outgoing rows together, including late receipts and in-place fallback. */
  receipts?(
    rows: readonly ConversationMessage[],
  ): Promise<ReadonlyMap<number, ConversationDelivery>>
  typing?(active: boolean): Promise<void>
}

export class ConversationWebhookError extends Error {
  constructor(readonly status: 400 | 401 | 405 | 413) {
    super('Invalid conversation webhook')
  }
}

export const evidenceSchema = z.object({
  objective: z.string().min(1).max(80),
  status: z.enum(['open', 'in_progress', 'done']),
  messageId: z.number().int().positive(),
  quote: z.string().trim().min(1).max(500),
})
export const fixedPlanSchema = z.object({
  changes: z.array(evidenceSchema).max(32),
  reply: z.string().trim().min(1).max(1600).nullable(),
  handoff: z.boolean(),
})
export const planSchema = fixedPlanSchema.extend({
  additions: z
    .array(
      z
        .object({
          description: z.string().trim().min(1).max(180),
          speaker: z.string().min(1).max(80).optional(),
          messageId: z.number().int().positive(),
          quote: z.string().trim().min(1).max(500),
        })
        .strict(),
    )
    .max(8)
    .optional(),
})
export type ConversationPlan = z.infer<typeof planSchema>
export interface ConversationObjective {
  id: string
  description: string
  /** Restrict inbound evidence to these verified speakers. Owner evidence is separate. */
  speakers?: readonly string[]
}
export interface AddedObjective extends ConversationObjective {
  /** Verified source of the request, independent of the assigned speaker. */
  messageId: number
  requestedBy?: string
  at: number
}
export type ConversationEvidence = {
  status: 'open' | 'in_progress' | 'done'
  at: number
  quote: string
  source: 'owner' | 'recipient'
  speaker?: string
  messageId?: number
}
export interface ConversationTurn {
  name: string
  reason: 'daily' | 'reply'
  now: number
  objectives: readonly ConversationObjective[]
  evidence: Record<string, ConversationEvidence>
  messages: readonly ConversationMessage[]
  /** Only these new inbound records can change objective state. */
  pending: readonly number[]
  /** Only present on turns with authorized new requests. Empty assignees means a direct contact. */
  intake?: { messageIds: number[]; assignees: string[]; capacity: number }
}
export type ConversationPlanner = (
  turn: ConversationTurn,
  signal: AbortSignal,
) => Promise<ConversationPlan>

export interface ConversationOptions {
  /** Monotonic per enrollment. Set and increment for mutable policies to fence stale alarms. */
  revision?: number
  name: string
  channel: ConversationChannel
  plan: ConversationPlanner
  /** Use a durable consent record. Revocation must also call pause(). */
  consent: { since: number; until?: number } | null
  /** Defaults to exact, one-use owner approval. Automatic mode must be explicit. */
  mode?: 'review' | 'automatic'
  objectives?: readonly ConversationObjective[]
  /** Opt in to creating open objectives from explicit requests. Never grants routing or send authority. */
  intake?: 'recipient' | { editors: readonly string[]; assignees: readonly string[] }
  daily?: { timeZone: string; hour: number; minute?: number; windowMinutes?: number }
  maxTurnsPerDay?: number
}

export interface ConversationDraft {
  id: string
  recipient: string
  text: string
  reason: ConversationTurn['reason'] | 'outreach'
  createdAt: number
  expiresAt: number
  approved: boolean
}

export interface ConversationStatus {
  additions?: readonly AddedObjective[]
  paused: boolean
  stopped: boolean
  evidence: Record<string, ConversationEvidence>
  draft?: ConversationDraft
  /** Operator may close a held attempt without replaying it. */
  held?: { id: string; at: number }
  lastDelivery?: { status: ConversationReceipt | 'accepted' | 'uncertain'; id?: number; at: number }
  dailyArmed: boolean
  pending: number[]
  messages: ConversationMessage[]
  issue?:
    | 'model'
    | 'provider'
    | 'limit'
    | 'handoff'
    | 'unsupported'
    | 'intervention'
    | 'uncertain'
    | 'failed'
    | 'expired'
    | 'clock'
    | 'refused'
}
