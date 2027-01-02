import {
  planSchema,
  type ConversationEvent,
  type ConversationDelivery,
  type ConversationMessage,
  type ConversationOptions,
  type AddedObjective,
  type ConversationPlan,
  type ConversationStatus,
  type ConversationTurn,
} from './contract'

export interface ConversationState extends ConversationStatus {
  binding: string
  definition?: string
  revision?: number
  disputed?: number[]
  enrolled?: number
  waitingForReply?: boolean
  version: number
  through: number
  presence?: Record<string, { at: number; until: number }>
  activity: number
  quiet: number
  typing: number
  day: string
  turns: number
  checked?: string
  lease?: { id: string; until: number }
  attempts: number
  composeUntil?: number
  sending?: { id: string; text: string; at: number; after: number; version: number; retry: boolean }
  retry?: { failed: number; after: number }
  sentIds: number[]
  /** Reply IDs awaiting a definite provider outcome. Never replay an uncertain send. */
  answering?: number[]
  reviewNext?: boolean
}

export function initial(binding: string): ConversationState {
  return {
    binding,
    version: 0,
    dailyArmed: false,
    through: 0,
    activity: 0,
    quiet: 0,
    typing: 0,
    day: '',
    turns: 0,
    attempts: 0,
    paused: false,
    stopped: false,
    messages: [],
    pending: [],
    sentIds: [],
    evidence: {},
  }
}

export function clock(options: Pick<ConversationOptions, 'daily'>, now: number) {
  const schedule = options.daily
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: schedule?.timeZone ?? 'UTC',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const local = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  const day = [local.year, local.month, local.day].join('-')
  const offset =
    (Number(local.hour) - (schedule?.hour ?? 0)) * 60 +
    Number(local.minute) -
    (schedule?.minute ?? 0)
  const window = schedule?.windowMinutes ?? 60
  const elapsed = (offset + 1440) % 1440
  const previous = new Date(Date.parse(day + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10)
  return {
    day,
    windowDay: offset < 0 ? previous : day,
    due: !!schedule && elapsed < window,
    remaining: (window - elapsed) * 60000 - (now % 60000),
  }
}

export function eligible(s: ConversationState, o: ConversationOptions, now = Date.now()) {
  return (
    !s.stopped &&
    !s.paused &&
    !!o.consent &&
    o.consent.since <= now &&
    now < (o.consent.until ?? Infinity)
  )
}

export function invalidate(s: ConversationState) {
  s.version++
  s.draft = undefined
  s.retry = undefined
  s.composeUntil = undefined
  s.attempts = 0
}

export function pause(s: ConversationState, issue?: ConversationStatus['issue']) {
  invalidate(s)
  s.paused = true
  s.issue = issue
}

export function isConversationStop(text: string) {
  return (
    /^(?:please[,\s]+)?(?:stop(?:\s*all)?|unsubscribe|cancel|end|quit|revoke|opt[- ]?out|remove me|leave me alone)(?:,? please)?(?:[.!?,\n]|$)/i.test(
      text.trim(),
    ) ||
    /\b(?:wrong number(?!\s+of\b)|stop (?:texting|messaging|contacting|sending)|(?:do not|don['’]?t|never) (?:text|contact|message)|take me off|no more (?:texts|messages)|unsubscribe me)\b/i.test(
      text,
    )
  )
}

function presence(s: ConversationState, speaker: string, time: number, active: boolean) {
  const members = (s.presence ??= {})
  const last = Object.hasOwn(members, speaker) ? members[speaker].at : 0
  if (last > time || (active && last === time)) return
  members[speaker] = { at: time, until: active ? time + 60000 : 0 }
  s.typing = Math.max(...Object.values(members).map((x) => x.until))
}

export function receive(
  s: ConversationState,
  o: ConversationOptions,
  event: ConversationEvent,
  now: number,
) {
  if (s.stopped) return
  if (
    event.type === 'stop' ||
    (event.type === 'message' && isConversationStop(event.message.text))
  ) {
    pause(s)
    s.stopped = true
    return
  }
  if (!o.consent || now >= (o.consent.until ?? Infinity)) return
  const at = event.type === 'typing' ? event.at : event.message.at
  if (at < o.consent.since) return
  if (at > now + 60000) {
    // Keep the row for human reconciliation instead of losing it behind the cursor.
    if (event.type === 'typing') return
    pause(s, 'clock')
  }
  const time = Math.min(at, now)
  if (event.type === 'typing') {
    if (o.channel.speakers) {
      if (event.speaker && o.channel.speakers.includes(event.speaker)) {
        presence(s, event.speaker, time, event.active)
        if (!event.active) s.quiet = Math.max(s.quiet, time + 1000)
      }
      return
    }
    if (time > s.activity || (time === s.activity && !event.active)) {
      s.activity = time
      s.typing = event.active ? time + 60000 : 0
      if (!event.active) s.quiet = Math.max(s.quiet, time + 1000)
    }
    return
  }
  const m = event.message
  if (o.channel.speakers) {
    const prior = s.messages.find((row) => row.id === m.id)
    if (
      (m.direction === 'in' && (!m.speaker || !o.channel.speakers.includes(m.speaker))) ||
      (prior &&
        (prior.direction !== m.direction || prior.speaker !== m.speaker || prior.text !== m.text))
    ) {
      if (prior) {
        s.disputed = [...new Set([...(s.disputed ?? []), m.id])].slice(-60)
        s.evidence = Object.fromEntries(
          Object.entries(s.evidence).filter(([, e]) => e.messageId !== m.id),
        )
      }
      pause(s, 'intervention')
      return
    }
  }
  if (event.type === 'outbound') {
    if (m.delivery === 'read' && m.confirmedAt)
      reconcile(s, m.id, { status: 'read', at: m.confirmedAt }, now)
    if (m.id <= s.through || s.sentIds.includes(m.id)) return
    if (s.sending && m.text === s.sending.text && m.at >= s.sending.at && m.id > s.sending.after) {
      accepted(s, m.id, s.sending.at)
    } else {
      pause(s, 'intervention')
      s.sentIds.push(m.id)
    }
    return
  }
  if (
    m.direction !== 'in' ||
    m.status !== 'received' ||
    m.id <= s.through ||
    s.messages.some((row) => row.id === m.id)
  )
    return
  if (s.pending.length + (s.answering?.length ?? 0) >= 40) {
    pause(s, 'limit')
    return 'overflow'
  }
  if (m.speaker && o.channel.speakers) presence(s, m.speaker, time, false)
  else if (time >= s.activity) {
    s.activity = time
    s.typing = 0
  }
  s.waitingForReply = false
  if (o.channel.speakers && s.draft?.reason === 'daily') s.checked = undefined
  s.quiet = Math.max(s.quiet, now + 8000)
  invalidate(s)
  if (m.unsupported) {
    pause(s, 'unsupported')
  } else s.pending.push(m.id)
  append(s, m)
}

function append(s: ConversationState, m: ConversationMessage) {
  s.messages.push(m)
  s.messages.sort((a, b) => a.at - b.at || a.id - b.id)
  if (s.messages.length > 60) {
    const index = s.messages.findIndex(
      (row) => !s.pending.includes(row.id) && !s.answering?.includes(row.id),
    )
    if (index >= 0) s.messages.splice(index, 1)
  }
}

/** A send receipt never advances this cursor. Read all rows including crossed inbound messages. */
export function mergeHistory(
  s: ConversationState,
  o: ConversationOptions,
  rows: ConversationMessage[],
  through: number,
  now: number,
) {
  const fresh = rows.filter((m) => m.at >= (o.consent?.since ?? Infinity))
  if (fresh.some((m) => m.direction === 'in' && isConversationStop(m.text))) {
    receive(s, o, { type: 'stop' }, now)
    return
  }
  for (const m of fresh) {
    if (m.direction === 'in') {
      if (receive(s, o, { type: 'message', message: m }, now) === 'overflow') return
    } else if (m.at >= (o.consent?.since ?? Infinity) && !s.sentIds.includes(m.id)) {
      // Only the exact reserved text can be attributed to a lost send response.
      // An unrelated outbound is a human takeover, even while the agent is drafting.
      const attempt = s.sending
      if (attempt && m.id > attempt.after && m.at >= attempt.at && m.text === attempt.text) {
        if (m.status === 'sent') accepted(s, m.id, attempt.at)
        // A timeout can leave a failed row without a GUID even when the text went out.
        // Keep the reservation until positive confirmation or explicit operator resolution.
      } else pause(s, 'intervention')
    }
    if (m.direction === 'out' && m.status === 'sent' && m.at >= (o.consent?.since ?? Infinity)) {
      const prior = s.messages.find((r) => r.id === m.id)
      if (prior) {
        if (prior.direction !== 'out' || prior.text !== m.text) pause(s, 'intervention')
        else {
          const { delivery, confirmedAt, ...content } = m
          Object.assign(prior, content)
          if (delivery === 'read' && confirmedAt)
            reconcile(s, m.id, { status: 'read', at: confirmedAt }, now)
          s.messages.sort((a, b) => a.at - b.at || a.id - b.id)
        }
      } else append(s, { ...m, delivery: m.delivery ?? 'accepted' })
    }
    s.through = m.id
  }
  s.through = through
  s.sentIds = s.sentIds.filter((id) => id > through)
}

export function accepted(s: ConversationState, id: number, at: number) {
  // A late echo changes the context even when a plan is still in flight.
  invalidate(s)
  s.answering = undefined
  if (s.sending && !s.messages.some((row) => row.id === id)) {
    append(s, {
      id,
      at,
      text: s.sending.text,
      direction: 'out',
      status: 'sent',
      delivery: 'accepted',
    })
  }
  s.lastDelivery = { id, at, status: 'accepted' }
  s.sentIds.push(id)
  s.sending = undefined
  if (s.issue === 'uncertain' || s.issue === 'failed') s.issue = undefined
}

export function reconcile(
  s: ConversationState,
  id: number,
  report: ConversationDelivery,
  now: number,
) {
  const m = s.messages.find((r) => r.direction === 'out' && r.id === id)
  if (!m) return
  const status = typeof report === 'object' ? report.status : report
  const stamp = typeof report === 'object' && 'at' in report ? report.at : undefined
  const sms = typeof report === 'object' && 'service' in report
  if (stamp !== undefined && (stamp < m.at || stamp > now || !Number.isSafeInteger(stamp))) return
  if (m.delivery === 'read' && status !== 'read') return
  if (m.delivery === 'delivered' && status !== 'read' && status !== 'delivered') return
  if (m.delivery === 'failed' && !sms && !['delivered', 'read'].includes(status)) return
  if (m.delivery === 'junk') return
  if (sms) m.service = 'SMS'
  const before = m.delivery
  const previousTime = m.confirmedAt
  if (stamp !== undefined) m.confirmedAt = Math.min(m.confirmedAt ?? Infinity, stamp)
  m.delivery = status
  if (s.lastDelivery?.id === id) s.lastDelivery.status = status
  if (before === status && previousTime === m.confirmedAt) return
  if (status === 'failed' || status === 'junk') s.issue = 'failed'
  else if (before === 'failed' && s.issue === 'failed' && s.lastDelivery?.id === id)
    s.issue = undefined
  if (
    status === 'failed' ||
    status === 'junk' ||
    before === 'failed' ||
    (previousTime !== m.confirmedAt && s.draft?.reason !== 'outreach')
  ) {
    if (s.draft?.reason === 'daily') s.checked = undefined
    invalidate(s)
  }
}

export function retainUnsent(s: ConversationState, issue: 'failed' | 'refused') {
  if (s.answering?.length) {
    s.pending = [...s.answering, ...s.pending]
    s.answering = undefined
    s.reviewNext = true
    pause(s, issue)
  } else s.issue = issue
}

export function objectives(s: ConversationState, o: ConversationOptions) {
  return [...(o.objectives ?? []), ...(s.additions ?? [])]
}

export function openObjectives(s: ConversationState, o: ConversationOptions) {
  return objectives(s, o).some((task) => s.evidence[task.id]?.status !== 'done')
}

export function intakeFor(
  s: ConversationState,
  o: ConversationOptions,
): ConversationTurn['intake'] {
  const scope = o.intake
  if (!scope || s.sending || s.stopped || s.paused) return
  const messageIds = s.messages
    .filter(
      (m) =>
        m.direction === 'in' &&
        s.pending.includes(m.id) &&
        !m.unsupported &&
        !s.disputed?.includes(m.id) &&
        !s.additions?.some((a) => a.messageId === m.id) &&
        (scope === 'recipient'
          ? !m.speaker && !o.channel.speakers
          : !!m.speaker && scope.editors.includes(m.speaker)),
    )
    .map((m) => m.id)
  if (!messageIds.length) return
  return {
    messageIds,
    assignees: scope === 'recipient' ? [] : [...scope.assignees],
    capacity: Math.min(8, 32 - objectives(s, o).length),
  }
}

function validateAdditions(
  s: ConversationState,
  o: ConversationOptions,
  turn: ConversationTurn,
  plan: ConversationPlan,
) {
  if (!plan.additions?.length) return
  const scope = intakeFor(s, o)
  if (
    turn.reason !== 'reply' ||
    !scope ||
    !plan.reply ||
    plan.handoff ||
    plan.additions.length > scope.capacity
  )
    throw Error('Objective intake unavailable')
  const active = objectives(s, o)
  const normalize = (value: string) =>
    value
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\s\p{P}]+/gu, ' ')
      .trim()
  const added: AddedObjective[] = []
  for (const { messageId, quote, description, speaker } of plan.additions) {
    const m = s.messages.find((row) => row.id === messageId)
    if (
      !m ||
      !scope.messageIds.includes(messageId) ||
      !m.text.includes(quote) ||
      (scope.assignees.length
        ? !speaker || !scope.assignees.includes(speaker)
        : speaker !== undefined)
    )
      throw Error('Invalid objective request')
    const title = normalize(description)
    if (!title || /\p{Cc}/u.test(description)) throw Error('Invalid objective description')
    if (
      active.some(
        (a) =>
          normalize(a.description) === title &&
          (speaker ? a.speakers?.includes(speaker) : !a.speakers),
      )
    )
      continue
    const id = 'task_' + messageId + '_' + added.length
    if (active.some((a) => a.id === id)) throw Error('Objective ID collision')
    const task: AddedObjective = {
      id,
      description,
      messageId,
      at: m.at,
      ...(speaker ? { speakers: [speaker], requestedBy: m.speaker } : {}),
    }
    added.push(task)
    active.push(task)
  }
  return added
}

export function applyPlan(
  s: ConversationState,
  o: ConversationOptions,
  turn: ConversationTurn,
  raw: ConversationPlan,
  now: number,
) {
  const plan = planSchema.parse(raw)
  const added = validateAdditions(s, o, turn, plan)
  const existing = objectives(s, o)
  const updated = new Set<string>()
  for (const change of plan.changes) {
    const task = existing.find((t) => t.id === change.objective)
    const addedAt = s.additions?.find((t) => t.id === change.objective)?.at
    const m = s.messages.find((row) => row.id === change.messageId)
    if (
      !m ||
      m.direction !== 'in' ||
      !s.pending.includes(m.id) ||
      !m.text.includes(change.quote) ||
      /^(?:yes|y|ok(?:ay)?|yep|yeah|sure|no|nope|👍)[.!\s]*$/i.test(m.text.trim()) ||
      !task ||
      (addedAt !== undefined && m.at < addedAt) ||
      (task.speakers && (!m.speaker || !task.speakers.includes(m.speaker))) ||
      updated.has(change.objective)
    )
      throw Error('Missing objective evidence')
    updated.add(change.objective)
    const old = s.evidence[change.objective]
    if (old?.messageId === m.id && old.status === change.status && old.quote === change.quote)
      continue
    if (old && (m.at < old.at || (m.at === old.at && m.id <= (old.messageId ?? Infinity))))
      throw Error('Stale evidence')
    s.evidence[change.objective] = {
      at: m.at,
      status: change.status,
      quote: change.quote,
      source: 'recipient',
      ...(m.speaker ? { speaker: m.speaker } : {}),
      messageId: m.id,
    }
  }
  const { windowDay, due, remaining } = clock(o, now)
  if (turn.reason === 'daily' && (!due || windowDay !== clock(o, turn.now).windowDay)) return
  if (added?.length) s.additions = [...(s.additions ?? []), ...added]
  if (turn.reason === 'daily' || (due && !o.channel.speakers)) s.checked = windowDay
  if (!plan.reply && !plan.handoff) s.pending = []
  s.attempts = 0
  s.issue = undefined
  if (plan.handoff) {
    pause(s, 'handoff')
    return
  }
  if (!plan.reply || (turn.reason === 'daily' && !openObjectives(s, o))) return
  s.draft = {
    id: crypto.randomUUID(),
    text: plan.reply,
    recipient: o.channel.recipient,
    reason: turn.reason,
    approved: o.mode === 'automatic' && !s.reviewNext,
    createdAt: now,
    expiresAt: Math.min(
      o.consent?.until ?? Infinity,
      now + (turn.reason === 'daily' ? remaining : 3600000),
    ),
  }
}
