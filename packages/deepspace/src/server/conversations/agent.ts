/// <reference types="@cloudflare/workers-types" />
import { z } from 'zod'
import {
  ConversationWebhookError,
  type ConversationOptions,
  type ConversationStatus,
  type ConversationTurn,
  type ConversationEvidence,
  type SendResult,
} from './contract'
import {
  accepted,
  applyPlan,
  clock,
  eligible,
  initial,
  intakeFor,
  isConversationStop,
  invalidate,
  mergeHistory,
  openObjectives,
  objectives,
  pause,
  receive,
  reconcile,
  retainUnsent,
  type ConversationState,
} from './state'

const key = 'deepspace:conversation:v1'
const minute = 60_000
const objectiveId = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,80}$/)
  .refine((k) => !Object.hasOwn(Object.prototype, k))
const date = z.number().int().positive()
type Storage = Pick<DurableObjectStorage, 'transaction' | 'get'>

/** Give each conversation its own SQLite Durable Object and alarm.
 * Only webhook() is public HTTP. Keep control methods behind owner authorization. */
export class ConversationAgent {
  private readonly binding: string
  private readonly options: ConversationOptions
  private readonly definition: string
  constructor(
    private readonly storage: Storage,
    options: ConversationOptions,
  ) {
    const { name, channel, consent, objectives = [], daily, maxTurnsPerDay, mode } = options
    z.number().int().nonnegative().optional().parse(options.revision)
    z.string().trim().min(1).max(100).parse(name)
    z.string().min(1).parse(channel.identity)
    z.string().min(1).parse(channel.recipient)
    z.enum(['review', 'automatic']).optional().parse(mode)
    z.number().int().min(1).max(500).optional().parse(maxTurnsPerDay)
    z.array(
      z.object({
        id: objectiveId,
        description: z.string().trim().min(1).max(1000),
        speakers: z.array(objectiveId).min(1).max(31).optional(),
      }),
    )
      .max(32)
      .parse(objectives)
    if (objectives.some((task) => task.speakers?.some((id) => !channel.speakers?.includes(id))))
      throw Error('Unknown objective speaker')
    if (new Set(objectives.map((t) => t.id)).size !== objectives.length)
      throw Error('Duplicate objective')
    const intake = options.intake
    if (intake === 'recipient') {
      if (channel.speakers) throw Error('Direct intake requires one contact')
    } else if (intake !== undefined) {
      const ids = z.array(objectiveId).min(1).max(31)
      z.object({ editors: ids, assignees: ids }).strict().parse(intake)
      if ([...intake.editors, ...intake.assignees].some((id) => !channel.speakers?.includes(id)))
        throw Error('Unknown intake participant')
    }
    if (
      consent &&
      date.parse(consent.since) >=
        (consent.until === undefined ? Infinity : date.parse(consent.until))
    )
      throw Error('Invalid consent interval')
    if (daily) {
      z.object({
        timeZone: z.string().min(1),
        hour: z.number().int().min(0).max(23),
        minute: z.number().int().min(0).max(59).optional(),
        windowMinutes: z.number().int().min(5).max(1440).optional(),
      }).parse(daily)
      clock(options, Date.now())
      if (!objectives.length) throw Error('Daily check requires objectives')
    }
    // Never follow a caller reusing their options object for another recipient.
    this.options = {
      ...options,
      objectives: structuredClone(objectives),
      daily: structuredClone(daily),
      consent: structuredClone(consent),
      intake: structuredClone(intake),
    }
    this.binding = JSON.stringify([channel.identity, channel.recipient])
    this.definition = JSON.stringify([
      name,
      objectives,
      mode ?? 'review',
      daily,
      ...(intake ? [intake] : []),
    ])
  }

  private state(saved?: ConversationState, access: 'write' | 'status' | 'stop' = 'write') {
    const { channel } = this.options
    if (
      JSON.stringify([channel.identity, channel.recipient]) !== this.binding ||
      (saved && saved.binding !== this.binding)
    )
      throw Error('Conversation identity changed')
    // A delayed alarm or verified callback from an expired enrollment must
    // never reset the inbox, alarms or outstanding drafts of its successor.
    const activeSince = this.options.consent?.since
    if (
      saved?.enrolled !== undefined &&
      (activeSince === undefined || activeSince < saved.enrolled)
    ) {
      // Verified STOP applies to the immutable route even across enrollment boundaries.
      if (access === 'stop') return saved
      if (access === 'status' && activeSince === undefined)
        return { ...initial(this.binding), stopped: saved.stopped, paused: true }
      throw Error('Stale conversation enrollment')
    }
    const state = saved ?? initial(this.binding)
    // A renewal clears conversational tasks. Disabling future additions does
    // not silently discard work from the current enrollment.
    if (state.enrolled !== activeSince) state.additions = undefined
    if (
      state.enrolled === activeSince &&
      state.revision !== undefined &&
      (this.options.revision === undefined ||
        this.options.revision < state.revision ||
        (this.options.revision === state.revision && state.definition !== this.definition))
    ) {
      if (access === 'stop') return state
      throw Error('Stale conversation policy')
    }
    if (state.definition !== this.definition || state.revision !== this.options.revision) {
      state.revision = this.options.revision
      invalidate(state)
      state.definition = this.definition
      const active = objectives(state, this.options)
      if (active.length > 32 || new Set(active.map((t) => t.id)).size !== active.length)
        throw Error('Conflicting objectives')
      state.evidence = Object.fromEntries(
        Object.entries(state.evidence).filter(([key, evidence]) => {
          const task = active.find((o) => o.id === key)
          return (
            task &&
            (evidence.source === 'owner' ||
              !task.speakers ||
              (!!evidence.speaker && task.speakers.includes(evidence.speaker)))
          )
        }),
      )
    }
    const since = this.options.consent?.since
    if (state.enrolled !== since) {
      // Keep pre-enrollment owner facts only on first activation. A renewed
      // objective can reuse an ID for a different purpose.
      const renewed = state.enrolled !== undefined
      // A STOP belongs to the route and survives either transition.
      invalidate(state)
      state.checked = undefined
      const opening = channel.opening
      if (!renewed && opening && since !== undefined && opening.at >= since) {
        // The authenticated opener is already on the wire. Track it without replay
        // and retain earlier, crossed inbound rows until history fills this cursor.
        const local = clock(this.options, opening.at)
        if (local.due) state.checked = local.windowDay
        state.sentIds.push(opening.id)
        state.lastDelivery = { id: opening.id, at: opening.at, status: 'accepted' }
      }
      state.enrolled = since
      state.pending = []
      state.dailyArmed = false
      state.answering = undefined
      state.reviewNext = undefined
      state.messages = []
      state.evidence = renewed
        ? {}
        : Object.fromEntries(
            Object.entries(state.evidence).filter(([, value]) => value.source === 'owner'),
          )
      state.disputed = undefined
      state.presence = undefined
      state.quiet = state.typing = state.activity = 0
      state.lease = undefined
    }
    return state
  }

  private change<T>(
    fn: (s: ConversationState) => T,
    delay?: number,
    access: 'write' | 'stop' = 'write',
  ) {
    return this.storage.transaction(async (tx) => {
      const s = this.state(await tx.get<ConversationState>(key), access)
      const result = fn(s)
      await tx.put(key, s)
      const since = this.options.consent?.since ?? 0
      if (delay !== undefined && eligible(s, this.options, Math.max(Date.now(), since))) {
        const wake = Math.max(since, Date.now() + Math.max(1, delay))
        const alarm = await tx.getAlarm()
        if (alarm === null || alarm > wake) await tx.setAlarm(wake)
      }
      return result
    })
  }

  /** Call once after enrollment. Schedules a sweep even if all callbacks are lost. */
  async start() {
    await this.change((s) => {
      if (
        !this.options.consent ||
        Date.now() >= (this.options.consent.until ?? Infinity) ||
        s.stopped
      )
        throw Error('Enrollment required')
      s.dailyArmed = true
    }, 1)
  }

  async status(): Promise<ConversationStatus> {
    const {
      additions,
      dailyArmed,
      paused,
      stopped,
      messages,
      evidence,
      draft,
      pending,
      lastDelivery,
      issue,
      sending,
    } = this.state(await this.storage.get<ConversationState>(key), 'status')
    return {
      ...(additions?.length ? { additions } : {}),
      paused,
      dailyArmed,
      stopped,
      messages,
      evidence,
      draft,
      pending,
      lastDelivery,
      issue,
      held: sending ? { id: sending.id, at: sending.at } : undefined,
    }
  }

  /** Owner-only diagnostic. Evaluate the exact paused handoff on a snapshot,
   * including the real evidence and addition checks, without reserving a send. */
  async previewHandoff(ids: readonly number[]) {
    const read = async () => {
      const snapshot = this.state(await this.storage.get<ConversationState>(key), 'status')
      if (
        !ids.length ||
        !snapshot.paused ||
        snapshot.stopped ||
        snapshot.sending ||
        snapshot.draft ||
        snapshot.issue !== 'handoff' ||
        JSON.stringify(snapshot.pending) !== JSON.stringify(ids)
      )
        throw Error('Review current handoff')
      snapshot.paused = false
      if (!eligible(snapshot, this.options)) throw Error('Expired handoff')
      return snapshot
    }
    const snapshot = await read()
    const turn = this.claim(snapshot)
    if (!turn || turn.reason !== 'reply') throw Error('Handoff not ready')
    const signal = AbortSignal.timeout(40000)
    const plan = await this.options.plan(structuredClone(turn), signal)
    if (signal.aborted || (await read()).version !== snapshot.version)
      throw Error('Handoff changed')
    applyPlan(snapshot, this.options, turn, plan, Date.now())
    return plan
  }

  async webhook(request: Request) {
    try {
      const event = await this.options.channel.verify(request)
      if (event) {
        const outcome = await this.change(
          (s) => {
            const composing = !!s.composeUntil
            const overflow = receive(s, this.options, event, Date.now()) === 'overflow'
            return { overflow, interrupt: composing && (!s.composeUntil || s.typing > Date.now()) }
          },
          100,
          event.type === 'stop' ||
            (event.type === 'message' && isConversationStop(event.message.text))
            ? 'stop'
            : 'write',
        )
        if (outcome.interrupt) await this.indicate(false)
        if (outcome.overflow) return new Response(null, { status: 503 })
      }
      return new Response(null, { status: 204 })
    } catch (e) {
      if (e instanceof ConversationWebhookError) return new Response(null, { status: e.status })
      return new Response(null, { status: 503 })
    }
  }

  async pause() {
    const composing = await this.change((s) => {
      const active = !!s.composeUntil
      pause(s)
      return active
    })
    if (composing) await this.indicate(false)
  }

  /** Close an ambiguous reservation after manual reconciliation. Never resend it. */
  async closeHeld(id: string) {
    await this.change((s) => {
      if (s.sending?.id !== id || (s.lease && s.lease.until > Date.now()))
        throw Error('No matching idle reservation')
      s.sending = undefined
      s.answering = undefined
      // A newer review-only answer must still be explicitly approved.
      if (!s.draft) invalidate(s)
      s.issue = undefined
    }, 1)
  }

  /** A human has handled this exact batch, including an over-capacity inbox. */
  async acknowledge(ids: readonly number[]) {
    await this.change((s) => {
      const expired = s.pending.filter((id) =>
        s.messages.some((m) => m.id === id && m.at <= Date.now() - 86400000),
      )
      if (
        !s.paused ||
        !ids.length ||
        (JSON.stringify(s.pending) !== JSON.stringify(ids) &&
          JSON.stringify(expired) !== JSON.stringify(ids))
      )
        throw Error('Review the paused batch first')
      s.pending = s.pending.filter((id) => !ids.includes(id))
      s.reviewNext = undefined
      invalidate(s)
    })
  }

  async resume() {
    await this.change((s) => {
      if (
        !this.options.consent ||
        Date.now() >= (this.options.consent.until ?? Infinity) ||
        s.stopped ||
        s.pending.some((id) => s.disputed?.includes(id)) ||
        s.sending
      )
        throw Error('Conversation is blocked')
      invalidate(s)
      s.paused = false
      s.issue = undefined
    }, 1)
  }

  /** Record a scoped fact from another verified conversation. Never copy the whole thread. */
  async recordEvidence(
    objective: string,
    evidence: Pick<ConversationEvidence, 'status' | 'at' | 'quote'>,
  ) {
    const fact = z
      .object({
        status: z.enum(['open', 'in_progress', 'done']),
        at: date,
        quote: z.string().trim().min(1).max(500),
      })
      .parse(evidence)
    if (fact.at > Date.now()) throw Error('Invalid evidence')
    await this.change((s) => {
      if (!objectives(s, this.options).some((o) => o.id === objective))
        throw Error('Invalid evidence')
      const addedAt = s.additions?.find((t) => t.id === objective)?.at
      if (addedAt !== undefined && fact.at < addedAt) return
      if ((s.evidence[objective]?.at ?? 0) >= fact.at) return
      if (s.draft?.reason === 'daily') s.checked = undefined
      invalidate(s)
      s.evidence[objective] = { ...fact, source: 'owner' }
    }, 1)
  }

  /** Prepare an exact owner-authored opener or follow-up, even without objectives
   * or a schedule. This never auto-approves or replaces unfinished work. */
  async prepareText(text: string) {
    if (!text.trim() || text !== text.trim() || text.length > 1600) throw Error('Invalid text')
    return this.change((s) => {
      const now = Date.now()
      const o = this.options
      if (
        !eligible(s, o, now) ||
        s.sending ||
        s.pending.length ||
        s.draft ||
        s.waitingForReply ||
        s.reviewNext ||
        s.issue ||
        s.lastDelivery?.status === 'junk'
      )
        throw Error('Conversation is not ready for outreach')
      invalidate(s)
      s.draft = {
        id: crypto.randomUUID(),
        reason: 'outreach',
        text,
        recipient: o.channel.recipient,
        approved: false,
        createdAt: now,
        expiresAt: Math.min(o.consent?.until ?? Infinity, now + 60 * minute),
      }
      return structuredClone(s.draft)
    }, 1)
  }

  async approve(id: string, recipient: string, text: string) {
    await this.change((s) => {
      const d = s.draft
      if (
        !eligible(s, this.options) ||
        !d ||
        s.sending ||
        d.id !== id ||
        d.approved ||
        d.recipient !== this.options.channel.recipient ||
        d.recipient !== recipient ||
        d.text !== text ||
        Date.now() >= d.expiresAt
      )
        throw Error('Approval does not match the active draft')
      d.approved = true
    }, 1)
  }

  async dismiss(id: string) {
    await this.change((s) => {
      if (!s.draft || s.draft.id !== id) throw Error('Stale draft')
      s.pending = []
      s.reviewNext = undefined
      invalidate(s)
    })
  }

  private async indicate(active: boolean) {
    try {
      await this.options.channel.typing?.(active)
    } catch {
      /* Presence is advisory. */
    }
  }

  /** Wire this to alarm(). A lease fences a suspended alarm after recovery.
   * No storage transaction spans model, history, or send I/O. */
  async tick() {
    const lease = crypto.randomUUID()
    const acquired = await this.change(
      (s) => {
        const now = Date.now()
        if (!eligible(s, this.options, now) || (s.lease && s.lease.until > now)) return false
        s.lease = { id: lease, until: now + 4 * minute }
        return true
      },
      5 * minute + 1000,
    )
    if (!acquired) return
    let delay = 5 * minute
    const edit = <T>(fn: (s: ConversationState) => T) =>
      this.change((s) => {
        if (s.lease?.id !== lease || s.lease.until <= Date.now())
          throw Error('Expired conversation lease')
        return fn(s)
      })
    try {
      delay = await this.run(edit)
    } catch {
      await this.change((s) => {
        if (s.lease?.id === lease && !s.issue) s.issue = 'provider'
      })
      delay = minute
    } finally {
      await this.change((s) => {
        if (s.lease?.id === lease) s.lease = undefined
      }, delay)
    }
  }

  private async run(edit: Edit): Promise<number> {
    const o = this.options
    const channel = o.channel
    const sync = async () => {
      if ((await channel.ready()) === 'stopped') {
        await edit((s) => receive(s, o, { type: 'stop' }, Date.now()))
        return false
      }
      const after = await edit((s) => s.through)
      const page = await channel.history(after)
      return edit((s) => {
        if (page.stopped) {
          receive(s, o, { type: 'stop' }, Date.now())
          return false
        }
        mergeHistory(s, o, page.messages, page.through, Date.now())
        if (s.issue === 'provider') s.issue = undefined
        return !page.more && eligible(s, o)
      })
    }
    if (!(await sync())) return 1000
    const snapshot = await edit((s) => s)
    if (snapshot.sending) {
      // A worker may have died after reserving a send. Only scoped history
      // can resolve it, never another POST. Retain crossed inbound records.
      await edit((s) => {
        s.issue = 'uncertain'
      })
      if (!snapshot.pending.length || Date.now() - snapshot.sending.at < 2 * minute) return minute
    }
    // after_id does not replay delivery, read or fallback changes. Keep tracking all
    // recent sends, including those superseded by a later outbound.
    const tracking = snapshot.messages.filter(
      (m) =>
        m.direction === 'out' &&
        m.delivery !== 'junk' &&
        Date.now() - m.at < 86400000 &&
        (m.delivery !== 'read' || !m.confirmedAt),
    )
    if (tracking.length) {
      const reports = channel.receipts
        ? await channel.receipts(tracking).catch(() => undefined)
        : new Map(
            await Promise.all(
              tracking.map(
                async (m) => [m.id, await channel.receipt(m.id).catch(() => undefined)] as const,
              ),
            ),
          )
      if (reports)
        await edit((s) => {
          for (const [id, report] of reports) if (report) reconcile(s, id, report, Date.now())
        })
    }
    const waiting = await edit((s) => this.wait(s))
    if (waiting > 0) return waiting
    if (!(await edit((s) => !!s.draft))) {
      const { turn, version } = await edit((s) => ({ turn: this.claim(s), version: s.version }))
      if (!turn) return 5 * minute
      const signal = AbortSignal.timeout(40000)
      try {
        const plan = await Promise.race([
          o.plan(structuredClone(turn), signal),
          new Promise<never>((_, reject) =>
            signal.addEventListener('abort', () => reject(Error('Conversation timeout')), {
              once: true,
            }),
          ),
        ])
        await edit((s) => {
          if (s.version === version && eligible(s, o) && !signal.aborted) {
            applyPlan(s, o, turn, plan, Date.now())
            if (s.sending && s.draft) {
              s.draft.approved = false
              s.issue = 'uncertain'
            }
          }
        })
      } catch {
        await edit((s) => {
          if (s.version !== version) return
          s.issue = 'model'
          if (s.attempts >= 2) {
            s.checked = clock(o, Date.now()).windowDay
          }
        })
        return 10000
      }
    }
    const current = await edit((s) => s)
    if (
      channel.speakers &&
      snapshot.pending.length &&
      !current.pending.length &&
      !current.draft &&
      current.dailyArmed &&
      eligible(current, o) &&
      clock(o, Date.now()).due &&
      current.checked !== clock(o, Date.now()).windowDay
    )
      return 1000
    if (!eligible(current, o) || !current.draft?.approved)
      return current.pending.length ? 1000 : 5 * minute
    const draft = current.draft
    if (draft.reason === 'reply' && !current.composeUntil && !current.retry) {
      const ms = Math.min(14000, Math.max(4000, draft.text.length * 100))
      const show = await edit((s) => {
        if (s.draft?.id !== draft.id || this.wait(s) > 0) return false
        s.composeUntil = Date.now() + ms
        return s.messages.filter((m) => m.direction === 'in').at(-1)?.service === 'iMessage'
      })
      if (show) {
        await this.indicate(true)
        if (await edit((s) => !s.composeUntil || s.typing > Date.now())) await this.indicate(false)
      }
      return ms
    }
    // Re-check the remote thread after generation, before the atomic local reservation.
    if (!(await sync())) return 1000
    if (current.retry) {
      const { failed, after } = current.retry
      const history = await channel.history(after)
      const [attempt] = history.messages
      const proven =
        !history.more &&
        history.messages.length === 1 &&
        attempt.id === failed &&
        attempt.direction === 'out' &&
        attempt.noHandoff &&
        attempt.status === 'failed' &&
        attempt.text === draft.text &&
        (await channel.receipt(failed)) === 'failed'
      if (!proven) {
        await edit((s) => {
          if (s.draft?.id === draft.id) {
            s.reviewNext = true
            pause(s, 'failed')
          }
        })
        return minute
      }
    }
    // Remote checks can take seconds. A STOP, correction or expired lease during
    // those reads must still be able to cancel dispatch without a held attempt.
    const dispatch = channel.prepareSend
      ? await channel.prepareSend(draft.text)
      : () => channel.send(draft.text)
    if (dispatch === 'stopped') {
      await edit((s) => receive(s, o, { type: 'stop' }, Date.now()))
      return minute
    }
    const reserved = await edit((s) => {
      if (
        s.draft?.id !== draft.id ||
        s.draft.recipient !== channel.recipient ||
        !s.draft.approved ||
        s.version !== current.version ||
        !eligible(s, o) ||
        this.wait(s) > 0 ||
        s.sending
      )
        return false
      const now = Date.now()
      if (!s.draft || now >= draft.expiresAt) return false
      const local = clock(o, now)
      if (local.due) s.checked = local.windowDay
      s.sending = {
        id: draft.id,
        text: draft.text,
        at: now,
        version: s.version,
        after: s.through,
        retry: !!s.retry,
      }
      s.answering = s.pending
      s.reviewNext = undefined
      s.pending = []
      s.lastDelivery = { at: now, status: 'uncertain' }
      s.draft = undefined
      s.composeUntil = undefined
      s.retry = undefined
      return true
    })
    if (!reserved) return 1000
    const result: SendResult | undefined = await dispatch().catch(() => undefined)
    await edit((s) => {
      const attempt = s.sending
      if (attempt?.id !== draft.id) return
      if (!result) {
        s.issue = 'uncertain'
        return
      }
      if (result.status === 'accepted') {
        accepted(s, result.id, attempt.at)
        return
      }
      s.sending = undefined
      if (result.status === 'stopped') {
        receive(s, o, { type: 'stop' }, Date.now())
        return
      }
      if (result.status === 'refused') {
        s.waitingForReply = result.awaitingReply && !s.pending.length
        s.lastDelivery = { at: attempt.at, status: 'failed' }
        retainUnsent(s, 'refused')
        return
      }
      s.sentIds.push(result.id)
      s.lastDelivery = { status: 'failed', id: result.id, at: attempt.at }
      s.issue = 'failed'
      if (
        !attempt.retry &&
        result.transient &&
        draft.reason === 'reply' &&
        s.version === attempt.version &&
        eligible(s, o)
      ) {
        s.pending = s.answering ?? []
        s.answering = undefined
        s.draft = { ...draft, id: crypto.randomUUID(), approved: o.mode === 'automatic' }
        s.retry = { failed: result.id, after: attempt.after }
        s.quiet = Math.max(s.quiet, Date.now() + 2000)
      } else retainUnsent(s, 'failed')
    })
    return 2000
  }

  private wait(s: ConversationState) {
    const now = Date.now()
    if (!eligible(s, this.options, now)) return 5 * minute
    if (s.messages.some((m) => s.pending.includes(m.id) && m.at <= now - 86400000)) {
      pause(s, 'expired')
      return 5 * minute
    }
    const local = clock(this.options, now)
    if (
      s.draft &&
      (s.draft.expiresAt <= now ||
        (s.draft.reason === 'daily' && (!local.due || local.windowDay !== s.checked)))
    ) {
      if (s.draft.reason === 'reply' && s.pending.length) {
        pause(s, 'expired')
        return 5 * minute
      }
      invalidate(s)
    }
    if (s.draft && !s.draft.approved) return Math.min(5 * minute, s.draft.expiresAt - now)
    return Math.max(s.quiet, s.typing, s.composeUntil ?? 0) - now
  }

  private claim(s: ConversationState): ConversationTurn | undefined {
    const o = this.options
    const now = Date.now()
    const { day, due, windowDay } = clock(o, now)
    if (day !== s.day) {
      s.turns = 0
      s.day = day
      if (!s.pending.length) s.attempts = 0
    }
    const reason = s.pending.length ? 'reply' : 'daily'
    if (!eligible(s, o) || s.draft || (s.sending && !s.pending.length) || this.wait(s) > 0) return
    if (s.attempts >= 2) return
    if (
      reason === 'daily' &&
      (!s.dailyArmed ||
        s.waitingForReply ||
        s.issue === 'failed' ||
        s.issue === 'refused' ||
        s.lastDelivery?.status === 'junk' ||
        !due ||
        s.checked === windowDay ||
        !openObjectives(s, o))
    )
      return
    if (s.turns >= (o.maxTurnsPerDay ?? 30)) {
      s.issue = 'limit'
      return
    }
    s.turns++
    s.attempts++
    return {
      name: o.name,
      reason,
      now,
      objectives: objectives(s, o),
      ...(o.intake && reason === 'reply' ? { intake: intakeFor(s, o) } : {}),
      evidence: s.evidence,
      messages: s.messages.filter(
        (m) => !s.disputed?.includes(m.id) && m.delivery !== 'failed' && m.delivery !== 'junk',
      ),
      pending: s.pending,
    }
  }
}

type Edit = <T>(fn: (s: ConversationState) => T) => Promise<T>
